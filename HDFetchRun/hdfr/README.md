# hdfr — the daemon

A single static Go binary. It presents the box to media servers as an HDHomeRun, serves the on-box
web page, hosts the guide, and proxies playback to whichever stream source is configured (the
vendor recorder, or the `hdpump` sidecar in `../recpump`).

## Endpoints

| Path | Purpose |
|---|---|
| `/discover.json` | HDHomeRun identity: friendly name, device ID, tuner count, base URL |
| `/lineup.json`, `/lineup_status.json` | Channel list (`GuideNumber`, `GuideName`, codecs, stream URL) |
| `/auto/v<lcn>` | The stream a media server plays: locks a tuner, then returns MPEG-TS |
| `/tuner<n>/v<lcn>` | Two-phase lock used by some clients before they read the stream |
| `/` | The locked channel's transport stream (what ffmpeg opens as `-i`) |
| `/ui/` | The on-box web page, driven by the remote |
| `/api/state`, `/api/guide`, `/api/channels`, `/api/cmd`, `/api/log` | Page backing API |
| `/guide.xml` | XMLTV for the media server's guide, channel numbers offset to match the lineup |
| `/playlist.m3u` | Whole-multiplex playlist for VLC and similar |

Design notes that are easy to get wrong, and are implemented here: the stream is served at the
device root (not only at the lineup URL), `ModelNumber` avoids the substring that makes clients
transcode, `TunerCount` reports the real limit, and guide numbers can be offset so this tuner can
coexist with an IPTV lineup.

## Configuration

`config.json` beside the binary; the daemon validates it on start and on change.

| Key | Meaning |
|---|---|
| `http_port` | HTTP port (default 8080) |
| `friendly_name`, `device_id` | What the media server displays; device ID is 8 hex characters |
| `guide_city`, `guide_url`, `guide_refresh_hours` | Guide source |
| `guide_offset` | added to the LCN to form `GuideNumber`; **0 by default**, so clients see the LCN. Raising it renumbers every channel in every media server that already scanned the tuner |
| `stream_source` | `recorder` (vendor PVR) or `recpump` (the sidecar) |
| `hdpump_url` | Sidecar base URL when `stream_source` is `recpump` (default `http://127.0.0.1:9990`) |
| `warm_seconds` | Keep a tuner warm this long after the last viewer leaves |
| `ntp_server` | Clock source; the box's clock is wrong until this succeeds |
| `log_max_bytes`, `log_keep`, `debug` | Log rotation and verbosity |

## On the box

* Installed under `/root/HDFR` with its assets; the boot hook is a small wrapper around the vendor
  launcher, so removing `/root/HDFR/hdfrd` is a complete, reversible disable.
* The web page is served on loopback and pointed at by the box's home screen.
* Logs: `/root/HDFR/logs/hdfrd.log`, size-rotated.
* The sidecar (`hdpump`) is spawned on demand and logged to `logs/hdpump.log`; the daemon maps the
  sidecar's session list back to channel numbers for the page's "tuned channels" row.

## Channel identification and simulcasts

`hdfrd` resolves an LCN to a stream through `state/programs-pmt.json`: the program number each
channel records as, learned from the PMT of a recording it started. Program numbers are what the
stream endpoints need, and the box's own channel table does not carry them, so they are learned
rather than read.

That means a channel with no learned number cannot be served by the recpump path — `recpumpURL()`
has nothing to ask for. Two rules make that self-healing:

* **Fallback.** With `stream_source: recpump`, an LCN with no learned number is served from the
  recorder for that request. Starting the recording is what identifies the service; the next
  request takes the recpump path. The first play is slower by the recorder's start (~5 s measured).
* **Simulcast aliases.** When `learn()` refuses a program number because another LCN already owns
  it, that refusal is recorded in `state/aliases.json` as `lcn -> owner` and exposed in
  `/api/state` as `aliases`. An aliased LCN is then served through its owner's program number on
  recpump, so a simulcast plays at full speed instead of falling back to the recorder every time.

Both are keyed on observations from the same multiplex, which matters because program numbers are
unique per multiplex only, not globally.

What this cannot identify: an LCN the vendor will not record. Two measured cases, different causes:

* LCN 25 "ABC ADELAIDE" is an ABC **radio** service carried on the ABC multiplex — over a whole-mux
  capture its PMT carries only audio stream types (`0x03`/`0x05`), and ten such programs sit
  alongside the six TV ones. The vendor recorder does not record audio-only services.
* LCN 77 "TVSN" was a real channel whose operator went into liquidation in November 2026, so the
  service itself is gone from the multiplex.

Both were accepted by `Ag_record_start` (a report comes back with an id and `handle=0`) and never
produced a file, twice each, while LCN 2, 7 and 9 recorded normally in the same session. Neither can
be identified by this design, and neither belongs in the lineup.

### Channels the vendor will not record

Two failures look identical but mean different things: a start that writes nothing because the
whole recorder is wedged, and a start that writes nothing because *that service* cannot be
recorded. `noteNoFile` separates them with evidence, in this order:

* another channel on the same multiplex is recording → the tuner is fine, the service is the problem
* a start produced a file within the last hour → the recorder is fine, the service is the problem
  (the timestamp is persisted in `state/recorder-ok.txt`, so a restart does not turn a
  service-level refusal into a false stuck-tuner warning)
* otherwise → a stuck-tuner warning, and a reboot is the cure

A service-level refusal takes **two strikes**, so a single transient failure does not delete a
channel. On the second, the LCN goes into `state/audio-only.json`, is dropped from `lineup.json` and
`playlist.m3u`, and is answered 403 if a client asks for it directly. `/api/state` lists these under
`unrecordable`. A scan that moves the channel to a different multiplex clears the verdict (the old
observation no longer applies), and deleting the state file retries everything.

### Learning the program map

`state/programs-pmt.json` maps LCN -> program number, and only the recorder can
write it: the number is read from the PMT of a recording the daemon started, and
the vendor is what says which service an LCN means. On a fresh install the file is
empty, so the recpump engine has nothing to ask the sidecar for and every first
play falls back to the recorder. That works, but it makes a new box look broken
until each channel has been watched once - the LCN editor says "program not
learned" and, because `slots` only reports sidecar sessions, the status page says
"no streams" while the recorder is in fact streaming.

So the box learns by itself, once, after its first boot: 75 s after the daemon
starts it queues every advertised channel that has no program number, records each
one in turn (one tuner, ~4 s a channel) and stops it again. A channel that cannot
be recorded - the ABC radio service on LCN 25 is the local example - fails the
same way a viewer would and is dropped from the lineup by the two-strike rule.
`learnBootAttempts` caps this at three boots, so a box with a stuck recorder does
not keep taking a tuner for ever; after that the editor's **Learn unmapped** button
does it by hand. Both report through `/api/state` -> `learn` (running, done, total,
learned, failed, unmapped, attempts, last_run) and `state/learn.json` remembers the
attempts.

Measured on 10.1.1.94 (fetch M616T, 51 services, 26 advertised, empty map): pass
started 75 s after launch, 25 of 26 learned in 1 m 45 s, LCN 25 failed and was
dropped from the lineup on its second attempt. The lineup was fully playable with
no channel having been watched.

While the recpump engine is configured but a channel is still being served by the
recorder (a first play, or a learn run), those streams appear in `/api/state` as
`recorder_streams` and on the status page as "Recorder path" - the tuner cards show
sidecar sessions only, so without this the page looked idle while bytes flowed.

### Sidecar lifecycle

`hdpump` is started on demand, and the start path is single-flight: it waits for `/status` before
returning. A sidecar registers four tuners before it serves, so a short probe concludes "missing"
while the first copy is still coming up — that used to start a second copy, which failed with
`bind: Address already in use`, which the next request tried to fix the same way. Measured: 26 spawns
in under a minute, and afterwards nothing served at all.

If the port is bound but `/status` never answers for 10 s, the daemon finds the process holding the
LISTEN socket through `/proc/net/tcp` and kills it, then starts a fresh one; the request in flight
pays the restart (~13 s to first byte, measured) and the next one is normal. Without that, a hung
sidecar keeps the port and the box streams nothing until a reboot.

### Admin page (`ui_port`, default 8081)

The status page and LCN editor need their own listener: 8080's root answers `/` with a video
stream and everything else on that port is a tuner contract, and port 80 belongs to the vendor's web
server (`takin.elf`). The page is embedded in the binary (`assets/ui.html`) and talks to the daemon
in-process — no proxy, no second service. Unauthenticated by design: it is a LAN appliance page.

Services are identified by **(frequency, name)**. That started out as a grouping by program number
and was wrong: the multiplex carries one service under several program numbers with *identical
elementary PIDs*. Measured on this box, LCNs 7/70/71 are "7 Adelaide" with programs 1360/1364/1361
and PIDs 1345/1347/1348; 10/15 are "10 HD" with 1617/1620 and PIDs 511/649/575; the same holds for
ABC TV 2/21, 9HD 9/90, 9GemHD 92/95 and 9Go!HD 93/99. Only the program number and PMT PID differ, so
grouping by program listed each service two or three times. The frequency stays in the key because
the same name on another multiplex is a different transmitter.

Each service advertises one LCN by default (the lowest it reports), which collapses the duplicates:
this box's 59 tuner entries become 52 services and 34 advertised channels. `All` keeps every LCN,
`Off` drops the service from `lineup.json` and `playlist.m3u`. Choices live in
`state/lcn-overrides.json`, keyed by service, and **Disable all radio** sets `Off` for every
audio-only service in one action (the ABC/SBS radio entries this hardware cannot record).

A hidden LCN still *streams* if a client asks for its URL directly — the override controls what is
advertised, not what is reachable, so a media server holding an old URL keeps working.

The page reports the same view the API has (`/api/ui/state`), a per-service list, and the three feed
URLs a client needs: the HDHomeRun address, `/guide.xml` and `/playlist.m3u`.

## Tests

```sh
cd hdfr && go test ./...
```

The suite covers configuration validation, guide parsing, playlist and lineup generation, PVR
handle attribution, stream edges and boot counting; it uses no device.
