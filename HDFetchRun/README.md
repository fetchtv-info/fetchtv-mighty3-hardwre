# HDFR — a network tuner for the FetchTV M616T

HDFR turns a **FetchTV M616T** set-top box into a network TV tuner that Jellyfin, VLC, Plex (untested) and other
streaming video players can use for live TV.

The box has four tuners, one dedicated to Live TV and three for network play. Tuners tune to Multiplexes and
several streams on the same multiplex consumes only the single tuner. Tested with 10 concurrent streams so far.

| 9 VLC Streams, 3 Muxes, 3 Tuners | Web Status UI | Jellyfin LiveTV |
|---|---|---
| <img src="images/videowall.gif" width="260"> | <img src="images/hdfrui.gif" width="260"> | <img src="images/jellyfin.gif" width="260"> |

Written in Go (daemon) and C (tuner sidecar). MIT licensed.



## What it does

* **Shares a tuner by frequency.** Every service on one multiplex is served from **one tuning of that
  multiplex**, so watching three ABC channels costs one tuner, not three. Three viewers, three
  independent filters, one tuner lock.
  
* **Easy Setup in Jellyfin** Add it manually as an HDHomeRun Tuner with no authentication.

* **Easy Setup in VLC** Add it using the playlist, built and served from the box.

* **Live picture, fast** Streams are joined at an encoder keyframe rather than wherever the
  tuner happened to be, which removes the "video starts with a wall of decode errors" behaviour.

* **Guide data.** Serves XMLTV with channel numbers that match the lineup, per city, and can host
  the channel logos the media server displays. (Data source: xmltv.net)

* **Works without the vendor UI.** A single web page on the box replaces the retail surface.

Best use for this project: 
* You have or will set up a Jellyfin server for all your media, and you use a Smart TV, Android device, etc. to view it. HDFR becomes the LiveTV (and, optionally TV Guide) source for Jellyfin.
* You want to run VLC and capture TV streams directly on your computer for later use

Functional but not primary use case (yet?):
* Using the Fetch box to watch Live TV. Live TV still works directly from the box, however
native recording, time-shift, third-party app support etc has not been implemented. 
  
## Requirements

* A FetchTV M616T (the same hardware family as the included tuner sidecar; firmware 4.1.20-1.9 was
  used for development).
* A Linux build machine — Debian/Ubuntu, a VM, or WSL2 on Windows — with an ARM hard-float cross
  compiler and Go 1.21 or newer.
* **Six libraries copied off your own device.** They are proprietary and are not distributed here;
  `vendor/README.md` says exactly which files and where to find them.

## Build

```sh
# 1. put the vendor libraries in place (see vendor/README.md)
cp /path/to/from/device/* vendor/

# 2. build and verify everything
python3 build.py
```

That produces a deployable tree in `build/`:

    build/hdfr/      hdfrd, the web page, assets and the boot scripts
    build/recpump/   hdpump, the tuner sidecar

Full instructions, including installing onto the box: **[BUILDING.md](BUILDING.md)**.

Windows users run `.\build.ps1`, which does the same thing inside WSL2.

## How it fits together

```
Jellyfin / VLC / Plex
        |  HDHomeRun HTTP (discover, lineup, /auto/v<channel>)
        v
    hdfrd  (Go, static)  ---------  on-box web page, guide, PVR list
        |  loopback HTTP, one stream per viewer
        v
    hdpump (C sidecar)   ---------  talks to the vendor tuner stack
        |  DVB-T transport stream
        v
   the box's tuner hardware
```

`hdfrd` owns the protocol and the bookkeeping; `hdpump` owns the tuner. They are separate processes
because the tuner libraries need the device's 2013-era glibc, while the daemon is a static binary
with no dependencies at all. See [`docs/DESIGN.md`](docs/DESIGN.md).

## Repository layout

| Path | What it is |
|---|---|
| `hdfr/` | The daemon: HDHomeRun protocol, lineup, guide, PVR, on-box page |
| `recpump/` | The tuner sidecar: tunes the frontend, pumps TS, shares a tuner per frequency |
| `vendor/` | Empty until you put the device's libraries here (never committed) |
| `tools/` | ARM binary verifier and linker script |
| `docs/` | Design notes |
| `build.py`, `build.ps1` | One-command build |

# NOTE: The vendor's root-partition formatter

`/home/hybroad/local.rc` calls `mkfs.ext4` on the `/root` partition -- where HDFR installs -- in
three places, and one is reachable by accident. The guard under the boot-time mount is dead code
(`if [ "$?" != 32 ]` re-reads `$?` after the outer test has already run), so *any* failed mount of
`/root` formats it. The other two are a `/root/format_flag` marker file and the factory UI exiting
with status 142.

`hdfr/boot/harden-localrc.sh` rewrites those to an `e2fsck -p` followed by a remount, a second
`/root/ALLOW_FORMAT` marker, and a logged no-op. `install.sh` runs it when staged. It is idempotent,
backs up to `local.rc.bak-<timestamp>`, and restores the original if the result fails a syntax check.
A firmware update restores the stock file, so re-run the installer -- or just the script -- after one.

## How boot works

`/usr/local/bin/nxserver/nxserver` is a four-branch shell hook (see `boot/nxserver`):

1. Starts the development telnet shell on 2323.
2. If `/root/HDFR/hdfrd` is executable and `config.json` validates, it calls
   `hdfrd -configure` (which points `homepage_url` at `http://127.0.0.1:<port>/`) and starts
   `hdfrd -serve` with `setsid`.
3. Otherwise it puts `homepage_url` back to the stock offline page and boots stock.
4. It always ends with `exec .../nxserver.real`.

## Install / uninstall


**Got root?**

You will need root on the set top box already - refer to the Network Inject or UART instructions in [tools](/tools).

Refer to [BUILDING.md](/BUILDING.md) for details on building and installing.



## Logs

`hdfrd.log` is size-rotated by the daemon (default 256 KB, keep 3). `hdfrd-boot.log` is bounded by
the hook (32 KB, one rotation) because when HDFR is disabled no daemon exists to rotate it.

## Security

No authentication anywhere: the HDHomeRun protocol has none, telnet is a root shell, and the HTTP
daemon answers every interface. LAN only — never port-forward this box.



## Endpoints

| path | what it is |
|---|---|
| `/api/health.json` | structured health: `ok`, `problems[]`, `tuners_free/total`, each stream's `lcn`/`file`/`id`/`age_s`/`bytes`, `pvr_free_gb`, `config_error`, `last_error`, guide status |
| `/discover.json` | HDHomeRun discovery document |
| `/lineup.json` | HDHomeRun channel list (URL = `/auto/v<lcn>`) |
| `/lineup_status.json` | scan state for tuner setup (always "finished"; the vendor scan owns the list) |
| `/auto/v<lcn>` | any free tuner: lock that channel and stream MPEG-TS |
| `/tuner<N>/v<lcn>` | slot N (0-2): one viewer, a new request replaces the slot's stream |
| `/` | the stream itself, for clients that lock then read the device root (exact path only) |
| `/playlist.m3u` | M3U playlist of every TV channel on slot 0; `?tuner=N` for slot N, `?tuner=auto` for the pool |
| `/guide.xml` | XMLTV guide, `<lcn>` shifted by `guide_offset` |
| `/api/serverinfo`, `/api/channel/grid`, `/api/epg/events/grid` | TVH-compatible read-only API (phase 6) |
| `/ui/` | the on-box TV interface |
## AI Statement

This project has been created using AI. 

## Credits

The Recpump work is based on but is not a fork of the [PhoenixDVR](https://github.com/smd81734/PhoenixDVR) project. If you are looking for an easier install, and
want a closer functional match to the old Fetch experience but without any of the Fetch code then take a look.

## Licence

MIT — see [LICENSE](LICENSE). The vendor libraries you copy from the device remain the property of
their owners and are not covered by this licence. Not affiliated with FetchTV, Hybroad, Silicondust
or Jellyfin.
