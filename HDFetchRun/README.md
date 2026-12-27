# HDFR — a (nearly) complete DVR and IP network tuner for the FetchTV M616T

HDFR replaces the stock PVR software on a **FetchTV M616T** set-top box 
and allows you to continue watching and recording FTA TV, as well as stream
and share the tuners with network players such as Jellyfin, Kodi, VLC and Plex.

The set top box has four tuners, one dedicated to Live TV and three for network play. HDFR
has been created with the idea of efficiently using the tuners as much as possible. One tuner
can be shared by several tasks, if they happen to all use the same "multiplex" (family of channels).

No reliance on external servers - the box can be used entirely from the original remote control and the
TV it is plugged into.

Advanced users can stream video to their preferred media system or player. No need to pick one feature or the other - why can't we have both?.
No need to set up external servers. But if you do, that's supported as well. Don't let me tell you what to do :D

I've run nine VLC streams, simultaneously, while viewing an additional stream in Jellyfin, all while the unit was playing Live TV.

[Read the Live TV Overview](OVERVIEW.md)

[Read the Jellyfin Integration](JELLYFIN.md)

| 9 VLC Streams, 3 Muxes, 3 Tuners | Web Status UI | Jellyfin LiveTV |
|---|---|---
| <img src="images/videowall.gif" width="260"> | <img src="images/hdfrui.gif" width="260"> | <img src="images/jellyfin.gif" width="260"> |


| Media player | Notes |
|---|---|
| The box itself | Tested, works great. No Youtube, Netflix etc. Today. No promises. |
| Jellyfin | Tested, works great. Plays LiveTV with no transcoding. Recommend transcoding for recorded shows (script provided) |
| VLC | Tested, works great. Give VLC the playlist (hosted on the box), and it'll show all the channels you've enabled. VLC plays with no transcoding. |
| Plex | Tested, works. Plex does not natively play TS video streams so it will transcode everything, leading to a stutter for a few seconds at the start of playback. |
| Kodi | Untested. TBC. |
| TVHeadEnd | Tested, works. Add it as an IPTV manually, it will not auto detect. |



Written in Go (daemon) and C (tuner sidecar). MIT licensed.

## Fresh Install?
Download the latest [Release Bundle](https://github.com/fetchtv-info/fetchtv-mighty3-hardwre/releases), then use the [Windows Installer](https://github.com/fetchtv-info/HDFetchRun).

or if you prefer a 'hands on' approach, follow the [Build instructions](/HDFetchRun/BUILDING.md).

Updates can be applied using the web interface. The installer is only needed for the initial install.

## Build Requirements

* A FetchTV M616T (the same hardware family as the included tuner sidecar; firmware 4.1.20-1.9 was
  used for development).
* A Linux build machine — Debian/Ubuntu, a VM, or WSL2 on Windows — with an ARM hard-float cross
  compiler and Go 1.21 or newer.
* **Six libraries copied off your own device**.
  
  The libraries are proprietary and are not distributed here; `vendor/README.md` says exactly which
  files and where to find them. 


## Why HDFetchRun?

* **Shares a tuner by frequency.** Every service on one multiplex is served from **one tuning of that
  multiplex**, so watching three ABC channels costs one tuner, not three. Three viewers, three
  independent filters, one tuner lock.
  
* **Easy Setup in Jellyfin** Add it manually as an HDHomeRun Tuner with no authentication.

* **Easy Setup in VLC** Add it using the playlist, built and served from the box.

* **Live picture, fast** Streams are joined at an encoder keyframe rather than wherever the
  tuner happened to be, which removes the "video starts with a wall of decode errors" behaviour.

* **Guide data.** Serves XMLTV with channel numbers that match the lineup, per city, and can host
  the channel logos the media server displays. (Data source: xmltv.net) Or, if you prefer, it will
  build the guide using ONLY the broadcast information.

* **Works without the vendor UI.** A single web page on the box replaces the retail surface. Uses no
  FetchTV infrastructure or services.

* **Works even if your device has been "Bricked"**. Hardware with four tuners is worth keeping out of the dump. It's
  still got life in there.


## How it fits together, technically

```
Jellyfin / VLC / Plex etc
        |  IP HTTP API calls (discover, lineup, /auto/v<channel>) 
        v
    hdfrd  (Go, static)  <-- on-box web page, guide, PVR local interface
        |  loopback HTTP, one stream per viewer
        v
    hdpump (C sidecar)   ---------  talks to the vendor tuner stack (Hybroad)
        |  DVB-T transport stream
        v
   the box's tuner hardware (Broadcom)
```

`hdfrd` controls the live tuner, the protocol and the bookkeeping; `hdpump` owns tuners 2,3,4. They are separate processes
because the tuner libraries need the device's 2013-era glibc, while the daemon is a static binary
with no dependencies at all. See [`docs/DESIGN.md`](docs/DESIGN.md).

## Repository layout

| Path | What it is |
|---|---|
| `hdfr/` | The daemon: minimal HDHomeRun protocol, lineup, guide, PVR |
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

The Recpump work is based on but is not a fork of the [PhoenixDVR](https://github.com/smd81734/PhoenixDVR) project. It's a great project and
very popular, check it out if this doesn't suit your needs.

And - wow - [Freetvbox](https://github.com/furey/freetvbox) is amazing! Why are you even messing with my project? :D

## Licence

MIT — see [LICENSE](LICENSE). The vendor libraries you copy from the device remain the property of
their owners and are not covered by this licence. Not affiliated with FetchTV, Hybroad, Silicondust
or Jellyfin.
