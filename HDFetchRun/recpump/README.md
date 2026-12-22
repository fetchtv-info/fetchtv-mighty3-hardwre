# recpump — the tuner sidecar

`hdpump` tunes the M616T's own frontend and pumps transport stream straight off `NEXUS_Recpump`, so
a stream starts in about a second instead of waiting for the vendor recorder to allocate, tune and
write a file. It serves loopback HTTP only; `hdfrd` owns the IP Tuner surface and proxies to it.

It is a separate process because the tuner libraries need the device's glibc 2.18 userspace, while
the daemon is a static binary with no dependencies.

## Object model

    session  = (frequency_khz, bandwidth_mhz)      one tuner, one pump, refcounted
      |- tuner module (DTV_frontend_*) + parser band
      |- pump (NEXUS_Recpump): PSI + every ES PID found on the mux
      \- subscribers[]  one per HTTP client
            |- ring buffer of aligned 188-byte packets
            |- filter: whole mux, or one service (PAT rewritten to one programme)
            \- keyframe gate: video waits for a random access point, audio does not

Sessions are keyed by frequency, so every service on one multiplex shares one tuning. Filtering is
per subscriber, so a stalled client drops its own packets instead of stalling the pump. Lifetimes
are refcounts: the last viewer out stops the pump and frees the tuner — unless `--warm <secs>` is
set, in which case the multiplex is held for that long so a reconnect does not pay another tune
(see "Keep the multiplex tuned briefly after the last viewer").

## HTTP surface (loopback only)

| Path | Meaning |
|---|---|
| `/mux/<freq_khz>/<bw_mhz>` | whole multiplex, original PAT |
| `/stream/<freq_khz>/<bw_mhz>/<sid>` | one service, PAT rewritten to a single programme |
| `/status` | JSON: sessions, refs, subscribers, byte counts, drops, and the PID sets |

`--serve [port] [--warm secs]` starts the HTTP sidecar; the daemon passes `warm_seconds` from
`config.json`.

`/status` is the diagnostic that settles most "channel X is broken" reports:

```json
{"sessions":[{"freq":226500,"bw":7,"tuner":2,"refs":3,"state":"live",
  "subs":[{"sid":593,"pmt":256,"es":5,"es_pids":[512,650,750,576,5500],
           "bytes":131295064,"drops":0}, ...],
  "n_pids":52,"pids":[0,16,17,18,20,256,257,...]}]}
```

* `refs`/`subs` — viewers on that frequency; three services at `refs:3` on one tuner is sharing
  working.
* `pids`/`n_pids` — what the pump was told to open. Compare with `es_pids`: a service PID missing
  here is a discovery fault, not signal loss.
* `drops` — per-viewer ring overflow, i.e. a slow client rather than a tuner fault.
* `state` — `tuning`, `live` or `failed`.

## Build

`../build.py` compiles it with the rest of the project. The default target is the M616T
(`arm-linux-gnueabihf-gcc`, `-nostdlib`, `-D_TIME_BITS=32`, `-marm -march=armv7-a -mfpu=vfpv3-d16
-mfloat-abi=hard`, vendor `.so` files by path, `tools/arm-relocations.ld`). `python3 build.py --target
m605t` builds the same source for the gen2 M605T (`mipsel-linux-gnu-gcc`, `-EL -march=mips32 -mabi=32
-mfp32`, `-DHDFR_TARGET_M605T`, vendor uClibc libraries, `/lib/ld-uClibc.so.0`); the target switches
the NxClient/Recpump/frontend ABI constants, tuner module offsets, callback layout, library paths,
MAX_SESSIONS and the MIPS start-up stub. `hdfrd` starts `hdpump` directly on the gen2 (the gen3
starts it through `/lib/ld-linux-armhf.so.3`). See `BUILDING.md`.

## Findings worth keeping

### Join a service at an encoder keyframe, never mid-GOP

A decoder handed a slice without its SPS/PPS shows nothing until the next random access point,
which is what makes HD channels look stalled. PAT/PMT are forwarded immediately so the stream is
self-describing from the first byte; only video ES is held.

* **Gate video only.** Stream types 0x01/0x02/0x10/0x1b/0x24/0x42 wait for a keyframe; audio
  (0x03/0x0f/0x11) and teletext (0x06) are independently decodable and pass at once. Gating
  everything discards good audio frames and leaves the first of each truncated.
* **Some services never send an IDR.** One Australian broadcaster's HD mux is intra-refresh: no
  NAL type 5 and no `random_access_indicator` anywhere in a 20 s capture, every slice NAL type 1,
  with SPS+PPS repeating every ~1.1 s. A gate waiting on RAI or IDR could only ever expire on its
  timer and join mid-GOP. The gate releases on **an SPS (NAL 7) that starts a PES** — the packet
  must have `payload_unit_start` set, so the SPS is the first NAL of a keyframe access unit with
  its PPS behind it. Matching an SPS in *any* packet is the trap: mid-PES SPS arrives without its
  PPS.
* Keep a timer fallback. PSI must never be withheld, and a late join beats no picture.

### The PID set: three phases, dedupe, and section bounds

Discovery is three-phase — open PSI, read the PAT, open the PMT PIDs, restart, read the PMTs, open
their ES PIDs, restart — because the pump cannot reveal a PID it is not filtering. Three defects in
that walk made a service look dead while its multiplex was healthy ("one channel spins, its
neighbours play", and a media server reporting only some muxes as scannable):

* **The ES loop bound was off by nine.** It compared a section-relative offset against
  `section_length - 9`, dropping the last ES entry of every PMT; the correct bound is
  `section_length - 1` (3 header bytes + L, minus the 4-byte CRC).
* **Phase 2 stopped at the first PMT that carried a stream.** Its stop condition was "any ES
  found", so the pump opened ES pids for whichever programmes happened to arrive in that window and
  served PSI-only for every other programme on the multiplex. It now waits until *every* PMT pid the
  PAT named has produced a PMT section (bounded window), so a 16-programme mux yields all 16.
* **Phase 2 re-derived the PMT list from the PAT inside the same window.** The PAT repeats far more
  slowly than the PMTs, so a buffer that held all the PMTs could hold no PAT — the walk then found
  no PMT pids and returned an empty ES set for the whole session. ES discovery now takes the PMT
  list the PAT already produced instead of re-parsing it.

Symptom of the last two together: `/status` shows the subscriber holds the right `es_pids` while the
session's `pids` list lacks them, and the stream carries PAT + PMT and nothing else. `hdpump` now
logs `SESSION_MISSING_PID` when a PMT names a PID the pump never opened, and `SESSION_PSI` reports
`pmt_pids`/`pmts_seen`/`es` per session so the two are distinguishable after the fact.

Also: phase 2 appends its discoveries to the phase-1 list and `discover()` only dedupes inside its
own slice, so a second `PidChannel` was being opened for the same PID (measured 61 entries for 33
unique). `dedupe()` now runs before every `open_pids_all`.

### Prune the service PMT, or the media server's probe throws

A channel that takes 30 s to appear while its neighbours start instantly is usually not a tuner
problem. Many multiplexes carry streams no player needs and ffprobe cannot classify — DSM-CC data
carousels (`stream_type` 0x0B/0x0C, MHEG/HbbTV), SL/FlexMux (0x12), private sections (0x05). Jellyfin
walks every PMT entry when it probes a live stream and dereferences a nullable aspect ratio on the
ones it cannot classify:

```
[ERR] Error probing live tv stream
System.InvalidOperationException: Nullable object must have a value.
   at ProbeResultNormalizer.GetAspectRatio(MediaStreamInfo info)
```

With no MediaInfo it abandons direct play and falls back to `-analyzeduration 3000000 -probesize 1G`,
and that transcode is the whole 30 s. Measured on one channel: 28 s and no picture before, 4.6 s and
direct play (no ffmpeg job at all) after.

The service stream therefore rewrites its own PMT: only entries a player can act on survive
(video 0x01/0x02/0x1B/0x24, audio 0x03/0x04/0x0F/0x11, private PES 0x06/0x81/0x82/0x86/0x87 — the same
allow-list the daemon's recorder path uses), the dropped PIDs are removed from the subscriber's
filter, and `section_length` and the CRC are recomputed. A PMT too large for one packet is left as is
rather than being sent malformed. `/mux` is untouched: a caller asking for the whole multiplex gets
the multiplex.

Check it with the consumer's own probe, not with picture quality:

```sh
ffprobe -v error -analyzeduration 3000000 -probesize 1000000000 \
  -show_entries stream=index,codec_name,codec_type -of default=nw=1 http://<device>/auto/v<lcn>
```

A `codec_type=unknown` entry is the bug. In the media server's log, a working stream shows
`Live tv media info probe took "0.3…" seconds` with no `[ERR]` above it.

### A silent pump hides a dead client — that is how a tuner leaks

The sidecar learns a subscriber is gone from `send()` failing, and the daemon learns its client is
gone from `write()` failing. If the pump stops producing bytes, neither ever finds out and the
tuner is held indefinitely. Three defences: subscriber threads `recv(MSG_PEEK|MSG_DONTWAIT)` while
idle (a FIN that `send()` never reports); a session whose pump yields nothing for 20 s aborts and
logs `SESSION_STALLED` with the frontend's frequency register and lock state; and the daemon's
proxy selects on the request context so a client leaving unblocks the upstream read.

### Measure where start latency goes

The slow-start symptom was the keyframe gate timer, not discovery: a second subscriber joining a
live session starts in ~0.25 s with no retune and no PSI walk. A per-frequency PAT/PMT cache buys
little against real staleness risk.

### Keep the multiplex tuned briefly after the last viewer

A player that opens the URL twice (a probe, then the transcoder), a scanner that retries, or a
viewer zapping back all pay the full tune + lock + PAT/PMT walk if the session is torn down the
instant the last subscriber leaves. `--warm <secs>` keeps the session instead: the pump keeps
reading and dropping, a new subscriber attaches to a live session, and a timer closes it when the
window expires. The daemon passes `warm_seconds` (default 90) from `config.json`, so one knob covers
both engines; `0` restores immediate release.

* **The timer is generation-stamped.** Every attach bumps `warm_gen`; a timer armed for an older
  idle period sees the change and returns instead of closing a session someone is watching. The
  same bump is how an out-of-band close (eviction) tells the timer to stand down, which is what
  stops two paths retiring the same struct.
* **A warm session is evictable.** With every slot taken, a new frequency evicts the
  longest-idle warm session rather than returning 503. A session with a viewer is never a
  candidate.
* **Cost is a tuner and a session thread** for `warm_secs` after the last viewer, the same trade
  the recorder engine already makes. `/status` reports `warm` and `idle_ms` per session, and the
  box UI shows the tuner as "warm, no viewer" instead of busy.

A/B on the box, LCN 70 (7 HD, HEVC), same binary both arms, only `--warm` changed, 10 opens per arm
alternating in two rounds, each open a 3 s read followed by a 4 s gap:

    warm=0   median 1.44 s   values 1.36 1.68 1.24 1.87 1.34 1.53 1.70 0.97 0.91 1.89
    warm=90  median 0.70 s   values 1.32 0.44 0.67 0.88 0.55 1.16 0.72 0.40 0.50 1.02

The first open of each warm arm is cold by construction (1.32, 1.16); every later one attached to
the warm session (`SUB_ATTACH … warm=1`) and started in 0.40–1.02 s. So the hold removes the tune
and the PSI walk, ~0.8 s, and what remains is the keyframe gate — the floor for any join. Sidecar
log lines added for this, and for attributing a later stall: `SUB_ATTACH`, `SUB_FIRSTVIDEO`
(client-visible start, ms from attach, gated or timer), `SESSION_WARM`, and
`SESSION_CLOSED … reason=warm-expired|evicted`.

## Measured

    cold start, 12 s pulls through the daemon:
      SBS   (184.5 MHz) ttfb 1.15 s   first video PES = AUD+SPS+PPS+SEI, 0 PPS errors
      Seven (177.5 MHz) ttfb 1.03 s
      second subscriber on a live session: ttfb 0.25 s

    concurrency:
      three services on one mux + one on another (20 s): 8.3 / 11.6 / 4.5 MB on one tuner,
      7.2 MB on a second tuner
      kill -9 of one client mid-stream: session released in ~4 s

    PMT pruning, one carousel-carrying channel, before -> after:
      28 s to picture, Jellyfin probe threw, h264->hevc transcode
      4.6 s to picture, probe clean, direct play (no ffmpeg job at all)

    whole mux vs one service, two clients on one tuner:
      /mux            39 794 900 bytes / 15 s   ~21 Mbit/s
      /stream/...     7 964 244 bytes / 15 s    ~4.2 Mbit/s

## Known residual

One broadcaster's HD mux logs roughly one `mmco: unref short failure` /
`number of reference frames (0+5) exceeds max (4)` line per second. The transport is intact — zero
continuity-counter gaps on the video PID, `"drops":0` — and the same lines appear when decoding from
well past the join, so this is the broadcast encoder declaring fewer reference frames than it uses,
not the pump.
