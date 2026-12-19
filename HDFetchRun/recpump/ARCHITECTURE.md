# hdpump architecture — sharing by frequency

Decision (4 Dec 2026): **build frequency-level sharing in from the start.** On a box
with three HDHR slots, two people watching two channels on the same multiplex must cost one
tuner, not two. The reference implementation does not do this (its `alloc()` takes the first
idle slot, no frequency match anywhere in `manager.c`), so this is our design, not a port.

## Object model

```
session  = (frequency_khz, bandwidth_mhz)          one tuner, one pump
  ├── tuner module (libzebra) + parser band
  ├── pump (NEXUS_Recpump) — opens PSI + every ES PID on the mux
  ├── refcount
  └── subscribers[]
        │
        └── sub = one HTTP client
              ├── ring buffer (aligned 188-byte packets)
              ├── filter: mux (all) | service (sid)
              └── PAT rewrite state (pmt_pid, es_pids) for service mode
```

* **The session owns the tuner and opens a superset of PIDs**: PSI (0/16/17/18/20) plus
  every elementary stream discovered from the PAT→PMT walk, capped at the pump's limit
  (96 in the reference; we record `pid_limit` rather than failing).
* **Filtering is per subscriber, not per session.** A viewer of 7TWO and a viewer of
  7mate on 177.5 MHz share one pump; each sub sees only its own PMT/ES PIDs and its own
  rewritten PAT.
* **Session lifetime is refcounted.** First subscriber tunes; the last one releases it — or, with
  a warm hold (`--warm`, from `warm_seconds`), leaves it tuned for a grace period so a reconnect
  attaches to a live session. A quarantined session (tune failure, pump error) refuses new
  subscribers and is torn down when its refcount reaches zero.
* **Backpressure is per subscriber.** Each sub has a fixed ring; if a client stalls, its
  own queue drops whole packets and counts them. One slow client must never stall the pump
  or the other viewers — this is the failure mode the reference implementation solves by
  giving each service its own thread and tuner.

## Concurrency

* One pump thread per session: `GetDataBuffer` → align to 188 → publish to every sub's
  ring → `DataReadComplete`.
* One writer thread per subscriber: drains its ring to the socket with `MSG_DONTWAIT` and
  a deadline; a dead socket marks the sub dead and releases its reference.
* A single registry mutex guards `sessions[]` and each session's subscriber list. Ring
  buffers are published under that mutex; the writer only touches its own ring.

## HTTP surface (loopback only)

| Path | Meaning |
|---|---|
| `/mux/<freq_khz>/<bw_mhz>` | whole multiplex, original PAT |
| `/stream/<freq_khz>/<bw_mhz>/<sid>` | one service, PAT rewritten to a single program |
| `/status` | JSON: sessions, refcounts, subscriber states, bytes, drops, pid_limit |

`/status` is what `hdfrd` will use for tuner accounting, and what the R4 switch test polls.

## Discovery

Before any byte reaches a subscriber: tune, lock, connect the parser band, open the pump
with the five PSI PIDs, and read until the PAT and its PMTs have been seen (6 s cap, 3 s
for PMTs). The pump is stopped while PID channels are added — adds are not live-mutable.
Only after that does the session start serving. An incomplete mux is never streamed: a
client gets an error rather than a plausible-looking partial stream.

## Why not one tuner per request (their model)

Their `/stream` allocates a slot per request and tunes again for the same frequency. That
costs a tuner per viewer and re-does lock + PAT/PMT on every zap. Ours costs one tune per
frequency and one PMT walk per subscriber.
