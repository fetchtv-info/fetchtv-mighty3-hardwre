# HDFetchRun (HDFR) — Overview

The following was written by an enthusiastic AI. HDFetchRun is still a work in progress, but certainly quite usable. I just don't want to oversell it.

A word on the screenshots - they were taken *on the box* running HDFR, but automated captures can only capture the *UI elements* and not the media that was playing. Any media you see are examples - for example, I don't watch Beast Games - so many of the media posters are simulations of what it *would* look like.

HDFetchRun is a remote-driven replacement for the stock FetchTV interface on the FetchTV M616T. It keeps the box doing what you actually use it for — watching live TV, pausing and rewinding it, browsing a proper guide, recording programmes and series, playing them back, and adding Jellyfin and Internet TV streams — with a clean, dark, high-contrast interface built for a TV screen and the retail remote.

Everything below happens **on the box with the remote**. Live TV is the main screen, and the other screens appear over it when you ask for them. The companion web admin page (usually `http://<box-ip>:8081`) is only needed for initial setup and sources.

![HDFetchRun screens](images/overview/hero.gif)

*The HDFR screens: TV Guide, programme details, Jellyfin shows and seasons, Recordings, Internet TV and the channel picker.*

> The screenshots in this overview are captured from HDFR on the box. The soft blurred backdrop stands in for the live video picture behind the menus, which is a separate video layer and is not part of a screenshot.

---

## Live TV

Live TV fills the screen as soon as the box boots.

- **Type a channel number** (1–3 digits) to tune directly, or use **CH+** / **CH−** to step through channels.
- **BACK** swaps to the previous channel; press again to swap back. While digits are half-typed, **BACK** clears them instead.
- **OK** or **PLAY** pauses and resumes live TV (the live buffer). **STOP** returns to live instantly.
- **LEFT / RIGHT** jump back or forward 30 seconds in the live buffer.
- **UP** opens the three-box channel picker. **DOWN** opens the mini menu (Guide, Recordings, Scheduler, Internet TV, Jellyfin, weather, Settings).
- **INFO** shows the live Info panel. Press it again for the Engineering view; when a channel has more than one audio track, use **UP / DOWN** to choose one and **OK** to switch.
- **REC** records what you are watching. **GUIDE**, **APPS** and **MENU** open the guide, recordings and main menu.

### Channel picker

![Three-box channel picker](images/overview/01-channel-picker.png)

Press **UP** while watching live TV to see the previous, current and next channel side by side, with what is on now and what is on next. **LEFT / RIGHT** browse without changing the picture; **OK** tunes the selected channel; **BACK** closes the picker.

### Pause and rewind live TV

![Paused live TV](images/overview/02-live-timeshift.png)

HDFR keeps a rolling buffer for the channel you are watching, so live TV behaves like a recording. While paused, the Info panel shows the channel, programme, position, how far behind live you are, and a progress bar. A flurry of **LEFT / RIGHT** presses is previewed first and applied as one smooth jump. The buffer length is set under **Menu → Setup → Live buffer** (30–120 minutes; default 30).

---

## TV Guide

Press **GUIDE** for the full-screen guide. It shows a six-channel slice at a time over a three-hour window, with channel logos and numbers on the left and programmes positioned at their real start and finish times. A green line marks **now**, and the current programme is highlighted.

![TV Guide grid](images/overview/03-tv-guide.png)

- **LEFT / RIGHT** move between programmes; the timeline scrolls as you go.
- **UP / DOWN** change channel; **CH+ / CH−** page through the channel list.
- **OK** opens the programme detail card.
- **BACK** or **GUIDE** closes the guide and returns to live TV.

Where a channel has no guide listing but broadcast EIT data exists, HDFR fills that channel from EIT and marks it as **(EIT)** so you know where the listing came from.

### Programme details

![Programme detail popup](images/overview/04-guide-popup.png)

**OK** on a programme opens its detail card with the channel, date and time, title, episode/subtitle, rating and description. Choose:

- **View** — tune that channel live and close the guide.
- **Record** — schedule a one-off recording of that airing.
- **Record Series** — record that show on that channel and fill in upcoming episodes.

**LEFT / RIGHT** move between actions and **OK** activates one. A small amber note on the card confirms what happened (`Scheduled · …`, `Series link set · …`, or `Already scheduled`). **BACK** closes the card and returns to the guide.

---

## Recordings

### Recording

- Press **REC** on live TV to record the current programme until it ends, plus the **post-pad**.
- Press **REC twice within four seconds** on live TV to record now and set a series link for future episodes.
- From the guide, use **Record** for one airing or **Record Series** for the whole series.
- **Pre-pad** and **post-pad** are set under **Menu → Setup** (0–30 minutes each).
- If every tuner is busy, a `No Tuner Available` toast explains why the recording could not start.

### Recordings page

Press **APPS** for the Recordings page.

![Recordings grid](images/overview/05-recordings.png)

The options line controls **Sort** (Latest, Oldest, Alphabetical, Duration), **Group** (None or Show), **View** (List or Grid) and **Filter** (All or Unwatched), plus the **Scheduler** button. The colour buttons also cycle the matching options: **Blue** Sort, **Yellow** Group, **Green** View, **Red** Filter. Choices are remembered.

With **Group = Show**, recordings are collected under their show. Opening a group shows the show cover, description and episode list.

![Recording show page](images/overview/15-recording-show.png)

**OK** on a recording opens its detail card:

- **Resume from m:ss** (when you have already watched part of it)
- **Play** from the beginning
- **Mark Watched / Mark Unwatched**
- **Delete** (after a Yes/No confirmation, with **No** selected first)

Playback controls:

- **OK** or **PLAY** pauses and resumes.
- **LEFT / RIGHT** pause playback and preview a 30-second jump. Keep pressing to select a position; HDFR waits 500 ms after the last press, seeks once, briefly refreshes the picture, and stays paused. Press **OK / PLAY** to continue from there.
- **BACK** closes an open panel, or exits playback when it is paused with nothing on screen.
- **STOP** stops playback; reaching the end returns to Recordings.

Press **INFO** during recording playback for the lower-third overlay with the title, position, remaining time, description and technical details.

![Recording playback Info panel](images/overview/06-playback.png)

HDFR remembers where you stopped, puts a tick on watched recordings, marks a recording watched after 90% (or within three minutes of the end), and automatically removes the oldest watched recordings if the recorder disk gets low.

### Scheduler

![Scheduler](images/overview/07-scheduler.png)

The **Scheduler** is the second view inside Recordings (press **APPS** again, or choose **Scheduler** on the options line). It lists one-off recordings, series links and any links that currently have nothing to record (`UNSCHEDULED`), plus a **What's next** strip of upcoming airings.

**OK** on an item opens its detail card where you can cancel that recording, cancel a series, or close. Cancelling always asks for Yes/No confirmation first. Scheduled recordings start automatically even while you watch another channel.

---

## Jellyfin

Open the mini menu with **DOWN**, choose **Jellyfin**, and press **OK** to see your Jellyfin libraries. HDFR supports movies and TV shows with poster artwork, episode browsing, resume points, watched state and favourites.

### Movies and Shows

![Jellyfin shows in poster grid](images/overview/09-jellyfin-shows-grid.png)

Libraries open in a poster grid. Move with the arrow keys, **OK** opens the selected item, and **BACK** returns a level. Shows have a dedicated show page with the series poster, overview, **Next up** episode and a **Seasons** list.

![Jellyfin show page](images/overview/10-jellyfin-show.png)

Open a season to see its episodes with titles, runtimes and watched ticks.

![Jellyfin season episodes](images/overview/11-jellyfin-season.png)

- **OK** on an episode opens/plays the selected action (Play, Resume, Played, Favourite). The colour shortcuts also work: **Green** Play, **Yellow** Resume, **Red** toggle Watched, **Blue** toggle Favourite.
- On a movie page, **UP / DOWN** select the audio track and **OK / PLAY** starts playback; compatible audio tracks are shown with a direct-play indicator.

### Jellyfin playback

- **OK** pauses and opens the Info/Pause panel, including the movie or episode overview.
- **LEFT / RIGHT** pause and mark a new position; HDFR waits 500 ms, seeks, briefly refreshes the picture with audio muted, and stays paused. Press **OK / PLAY** to resume from the new position.
- **BACK** closes the Info panel or exits playback.
- HDFR plays compatible files directly on the box. When a source needs help it automatically switches to a compatible stream — including keeping 1080p video while transcoding only stereo E-AC-3 audio when needed — so playback still has sound.

---

## Internet TV (IPTV)

Open the mini menu with **DOWN**, choose **Internet TV** and press **OK**. You can keep several playlists — for example Australia IPTV, Australia Samsung TV, **Australia Plex** and USA XUMO.

![Australia Plex IP streams](images/overview/08-iptv-plex.png)

Choose a playlist card to open its stream grid. The example here is **Australia Plex** with 289 channels. Browse with the arrow keys, **OK** plays the selected stream, and **BACK** returns to the playlist list. Favourites and the view/filter/sort options are available on the options line; unavailable or geo-blocked channels are marked in the list.

---

## Weather, Menu and Signal

![Weather details](images/overview/14-weather.png)

The current weather summary appears in the mini menu alongside the other shortcuts. Selecting it opens a small forecast sheet with the current condition, minimum and maximum, and data source details. The location is chosen under **Menu → Setup**.

![Menu Status tab](images/overview/12-menu-status.png)

Press **MENU** for the main panel with three tabs:

- **Status** — current channel, tuner activity, network information, free recorder space and system details.
- **Signal** — per-multiplex reception bars and quality, with **Sample now** for a fresh sweep and a weak-signal guard threshold.

![Signal tab](images/overview/13-menu-signal.png)

- **Setup** — guide source/city, live buffer length, recording pre/post pads, weather location, channel scan and older-recording cleanup.

The footer of every screen reminds you which remote keys work there. Small black toasts in the lower-left confirm actions such as `Recording`, `Scheduled`, `Series Link Set` or `Recording cancelled`.

---

## Remote control quick reference

| Key | Live TV | Guide / Recordings / Scheduler | Popup or dialog |
| --- | --- | --- | --- |
| **OK** | Pause / resume live TV | Open selected programme/recording/item | Activate selected action |
| **UP / DOWN** | UP opens channel picker; DOWN opens mini menu | Move selection; UP at top enters the options line | Move between actions |
| **LEFT / RIGHT** | Seek −30 s / +30 s in live buffer | Move through channels, programmes, options or grid cells | Move between actions |
| **CH+ / CH−** | Next / previous channel | Page channels in the guide | — |
| **0–9** | Type a channel number | — | — |
| **BACK** | Swap to previous channel (or clear digits) | Go back / close page; exit paused recording with no panel | Close the panel or dialog |
| **GUIDE** | Open TV Guide | Open TV Guide | — |
| **REC** | Record now; press twice within 4 s for a series link | — | — |
| **APPS** | Open Recordings | Open Recordings / cycle to Scheduler | — |
| **MENU** | Open main menu | Switch to main menu | Close popup and open menu |
| **PLAY** | Pause / resume live TV | Pause / resume playback | — |
| **STOP** | Return to live TV | Stop playback | — |
| **INFO** | Open Info panel; again for Engineering | — | — |
| **Blue / Yellow / Green / Red** | — | Cycle Sort / Group / View / Filter (Recordings); episode shortcuts in Jellyfin | — |

---

*This overview covers the day-to-day on-box experience: the screens on your TV and the remote in your hand. The web admin page on port 8081 handles the underlying sources and network configuration.*
