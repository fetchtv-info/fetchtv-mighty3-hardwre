# HDFetchRun (HDFR) — Overview

HDFR is a complete, remote-driven replacement for the stock FetchTV interface on the
M616T. It keeps the box doing what you actually use it for — watching live TV, pausing
and rewinding it, browsing a proper guide, recording programmes and series, and playing
them back — with a clean, dark, high-contrast interface designed for a TV screen and the
retail remote.

Everything described here happens **on the box with the remote**. 

---

## Live TV

Live TV shows as soon as the box boots (will auto-tune on first run if needed). Changing channel is direct:

- **Type a channel number** (1–3 digits). The box tunes when the digit entry
  ends, or immediately on the third digit. **CH+** / **CH−** step through the complete channel
  list.
- **BACK** toggle between two channels (this one, and the one you were watching before).
- A brief channel banner appears when you tune, then gets out of the way.
- **OK** or **UP** opens the channel picker. Do you like to watch a channel, but also want to know
  what is on other channels, and how far through the show they are? Me too. This is for that.
- **Play/Pause** controls time but, alas, only in terms of pausing the live TV show. **STOP** snaps back to live,
  or left/right arrow will jump about. Buffer size of live TV is in the Settings menu.
- **REC** records what you are watching. Press it **once** and it'll record the current show, up
  to the end of it's scheduled ending. Press it **twice** and it'll schedule a series record.
- **GUIDE**, **APPS** and **MENU** open the guide, your recordings and the settings menu.

### The channel picker

Pressing **OK** or **UP** while watching live TV brings up the channel picker across the
bottom of the screen. It shows three channels side by side:

- **Left and right boxes**: the previous and next channel in the lineup.
- **Centre box**: the channel currently selected, larger and outlined in white.
- Each box shows the channel number and name, the programme on air now, and what is on
  next with its start time. The coloured fill behind the text is a progress bar for the
  current programme.
- A small clock in the top-right corner shows the current time.

![The three-box channel picker over live TV](images/mockups/01-channel-picker.png)

*Illustrative mock-up: the three-box channel picker.* [Real capture](images/live_tv_popup.jpg)

Browse with **LEFT** / **RIGHT** without disturbing what is playing. **OK** tunes the
selected channel and closes the picker; **BACK** closes it without changing channel.
The live picture keeps running underneath while the picker is open.

---

## Pause and rewind live TV (time shifting)

HDFR keeps a rolling live buffer for the channel you are watching, so live TV behaves
like a recording:

- **Play/Pause** pauses live TV. The pause banner appears at the bottom with the channel name,
  a progress bar, your current position and how far behind live you are.
- **Play/Pause** again resumes from that point, still behind live.
- **LEFT** / **RIGHT** jump back or forward 30 seconds. A quick flurry of presses is
  previewed on the progress bar first and then applied as a single jump, so scrubbing
  stays smooth rather than stuttering on every press.
- **STOP** returns you straight to live and hides the banner. Time shift still active.
- The buffer length is chosen in **Menu → Setup → Live buffer**: 30, 60, 90 or 120
  minutes. The default is 30 minutes.

![Paused live TV banner](images/mockups/02-live-timeshift.png)

*Illustrative mock-up: paused live TV, 42 seconds behind live.* [Real capture](images/live_tv_pause.jpg)

Changing channel clears the buffer and starts a fresh one on the new channel.

---

## TV Guide

Press **GUIDE** for the full-screen guide. It shows a six-channel slice at a time over a
three-hour window, with a channel column on the left and a timeline across the rest of
the screen:

- Each channel row carries its logo, channel number and name. Programme blocks sit on
  the timeline at their real start and finish times. If the XML guide has no current or
  upcoming listings for a channel but broadcast guide (EIT) data exists, HDFR falls back to EIT
  for that channel and marks it with **(EIT)** in the programme popup and channel
  picker so you know where the listings came from.
- Half-hour markers run along the top. A green line marks **now**, and the programme
  currently on air is tinted blue with its own progress bar.
- The selected channel row is highlighted green; the selected programme has a bright
  green outline.

![The on-box TV guide grid](images/mockups/03-tv-guide.png)

*Illustrative mock-up: the guide grid, with the current channel and a SpongeBob episode
selected.* [Real capture](images/guide.jpg)

**LEFT** / **RIGHT** step from programme to programme on the selected channel (the
three-hour window scrolls along with you, half an hour at a time, so you can walk right
through the evening). **UP** / **DOWN** change channel selection. **CH+** / **CH−** page through
the channel list. 

### Programme details

**OK** on a programme opens its detail card over the guide. It shows the channel, date
and start–finish time, the programme title, episode number and subtitle, the rating,
the description, and three actions:

- **View** — tunes that channel live and closes the guide.
- **Record** — schedules a one-off recording of that airing.
- **Record Series** — sets up a series link for that show on that channel.

![Programme detail popup with Record and Record Series](images/mockups/04-guide-popup.png)

*Illustrative mock-up: programme details with Record Series selected and a confirmation
note underneath.*

After you choose Record or Record Series, a small amber note on the card confirms what
happened: `Scheduled · Sat 19 Dec 16:15`, `Series link set · 53 scheduled`, or
`Already scheduled` if it was already set. **BACK** closes the card and returns to the
guide; **GUIDE** or **BACK** from the grid closes the guide and returns to live TV.

---

## Recording

### Recording what you are watching

Press **REC** while watching live TV. A short toast in the lower-left corner says
`Recording`, and the box records from that moment until the end of the current
programme, plus a configurable **post-pad** (so overruns don't clip the ending).
Pressing REC again later on the same channel while it is already recording does not
start a second copy (a quick second press sets a series link — see below).

The **pre-pad** and **post-pad** for recordings are set in **Menu → Setup** — each can
be 0, 1, 2, 3, 5, 10, 15, 20 or 30 minutes. The pre-pad is used for scheduled
recordings (from the guide or the Scheduler), which begin that many minutes before the
programme starts; every recording continues for the post-pad after the programme's
listed finish time.

If you try to record when every tuner is busy, HDFR tells you with a `No Tuner
Available` toast instead of silently failing.

### Series recording

There are two ways to set a series link:

1. **From the guide**: highlight a programme, press **OK**, choose **Record Series** and
   press **OK**. HDFR links that show on that channel and fills in every upcoming
   episode it can find in the guide — including the episode you selected.
2. **From live TV**: press **REC twice within four seconds**. The first press starts an
   instant recording as usual; the second sets a series link for the show currently on
   air. Because the instant recording already covers the current airing, the series link
   only schedules the *future* episodes — it does not record the same programme twice.
   A toast confirms `Series Link Set`, `Series Link Exists` or explains why it could not
   be set.

Series links are remembered across reboots. If a linked show is currently off-air or
has no more episodes in the guide, the link is kept but shown as **Unscheduled** in the
Scheduler (see below), so you can see it is still there and remove it if you no longer
want it.

### The Recordings page

Press **APPS** (from live TV or the menu) to open the Recordings panel. Its header shows
how many recordings you have, free space on the recorder's disk, and the current time.

The options line lets you change how the list looks; choices are remembered:

- **Sort**: `Latest`, `Oldest`, `Alphabetical` or `Duration`.
- **Group**: `None` or `Show`.
- **View**: `List` or `Grid`.
- **Filter**: `All` or `Unwatched`.
- **Scheduler**: opens the recording schedule (see next section).

These options carry coloured dots matching the remote's colour buttons;
pressing a colour button cycles its option directly. Repeated presses of
**APPS** cycle between the Recordings and Scheduler pages; **BACK** leaves the
panel.

In **List** view each recording has two columns: channel artwork or logo, channel name,
date and time, and a watched marker on the left; programme name, episode, rating,
duration and size on the right. **Grid** view shows the same records as 4×2 cover cards.
Artwork comes from an online TV show database when an exact show match exists, falling
back to the channel logo or the show's initials. The selected item is highlighted green.

![Recordings page in grid view](images/mockups/05-recordings.png)

*Illustrative mock-up: the Recordings grid, with watched ticks and the Scheduler button
on the options line.* [Real capture](images/recordings.jpg)

**Group = Show** collects episodes under one show (for example all recorded episodes of
*Bluey*) and shows the latest date and whether you have watched them all. Opening a
group shows a **Show page** with the cover, description, episode list, and two actions:
**Mark all played** and **Delete all**. Deleting the last episode drops you back to the
main Recordings list.

### Detail view, playback and watched tracking

**OK** on a recording opens its detail card: channel and date, programme name, episode
and subtitle, rating, duration, how many minutes it would take to watch, the approximate
time it would finish if you started it now (`if played now, ends 16:50`), and the saved
description. Actions are:

- **Resume from m:ss** (the default when you have already watched part of it) — jumps
  back to where you stopped.
- **Play** — starts from the beginning.
- **Mark Watched** / **Mark Unwatched** — correct the automatic watched state if you
  want.
- **Delete** — removes the recording after a Yes/No confirmation (default **No**).

Playback uses the same simple controls as live time shifting:

- **PLAY** pauses and resumes. While paused, a banner shows the recording title, a
  progress bar, `position / total`, and the approximate wall-clock time the recording
  will end.
- **LEFT** / **RIGHT** preview a 30-second jump; pause while scrubbing and the banner
  updates as you go. A single jump is applied once you stop pressing.
- **STOP**, **BACK** or **EXIT** stops playback and returns you to live TV; **MENU**
  stops playback and opens the menu. Reaching the end does the same automatically.

![Paused recording playback banner](images/mockups/06-playback.png)

*Illustrative mock-up: a paused recording, showing position and approximate finish time.*

HDFR remembers where you were in every recording. It marks a recording **watched**
automatically once you have played 90% of it, or when three minutes or less remain on a
recording longer than three minutes (or when you reach the end). Watched recordings get
a tick in List/Grid view and disappear from the `Unwatched` filter.

To protect the recorder's disk, when free space drops below a small safety floor
(around 10 GB) HDFR automatically removes old recordings, starting with the oldest
watched ones, then newer watched ones, and only then unwatched recordings — oldest
first. Anything currently recording is never deleted.

---

## Scheduler

The **Scheduler** is a sibling view inside the Recordings panel. From the Recordings
options line, highlight **Scheduler** and press **OK**. The top of the page lists
the scheduled programmes:

- Each series link appears **once**, showing its next airing and how many upcoming
  episodes are queued. If the guide lists the same episode more than once (a repeat
  later in the week), only the first airing is recorded; if you already have a
  recording of that episode, later repeat airings are skipped altogether.
- One-off recordings made with **Record** or **REC** 
- Series links with nothing left to record — shown as **UNSCHEDULED** (no upcoming
  episodes in the guide).
- Across the bottom is a **What's next** strip: one row of grid-style tiles showing
  the next few scheduled airings in time order, as many as fit on screen. It is a
  preview strip (not scrollable or selectable).

![Scheduler list](images/mockups/07-scheduler.png)

*Illustrative mock-up: the Scheduler listing upcoming series episodes and a dormant
series link under Unscheduled.* [Real capture](images/scheduler.jpg)

Its options line mirrors the Recordings page:

- **Sort**: `Next` (soonest first) or `Alphabetical`.
- **View**: `List` or `Grid`.
- **Filter**: `All` or `Unscheduled`.
- **Recordings**: returns to the Recordings page (as does **BACK**).

Each row shows the channel, date and start–finish time, title, episode/rating/duration,
and a status tag: `SCHEDULED`, `SERIES`, `RECORDING` or `UNSCHEDULED`. The selected row is
highlighted green. As with Recordings, **UP** at the top of the list moves to the options
line; **UP** / **DOWN** move through items.

**OK** on a scheduler item opens its detail card with a safe default of **Close**:

- For a one-off: **Cancel recording** or **Close**.
- For a series episode: **Cancel this recording**, **Cancel series** or **Close**.
- For an unscheduled series link: **Cancel series** or **Close**.

Cancelling asks a small Yes/No confirmation (default **No**). Cancelling a single series
episode only removes that airing; the series link stays for future episodes. Cancelling
a series removes the link and all of its upcoming episodes. Scheduled recordings start
automatically, even while you are watching another channel or using another screen —
you do not need to stay on the Scheduler page (or even on the same channel) for them to
fire.

---

## Info while playing a recording

Press **INFO** during playback for an overlay about the recording. Press **INFO** again for
Engineering / nerdy details: the stream list read from the file (video/audio/
subtitle PIDs, languages, codecs, teletext page), etc. 

## Signal tab (Menu → Signal)

The Signal tab shows each multiplex's reception bar and quality, with
**Sample now** to take a fresh sweep. Under it, **Weak signal threshold** sets
the live-TV guard (default `500 / 1000`; choose `Off` to disable it). If a
channel's live signal is below the guard after tuning, the screen shows
**Signal too weak to watch** with the channel and reading; the live buffer is
not started and the picture decoder is released. Choose **OK** to retry,
**BACK** for the previous channel, or **CH+/CH−** to change channel. The
message stays with the channel while you visit the menu, guide or recordings and
comes back when you leave them; **INFO** is disabled on a weak channel.

## Info panel (INFO button)

On live TV, press **INFO** to show a lower-third panel over the picture with the
channel, current programme, time/progress, description and what's on next, plus
a short technical line (resolution, audio tracks, signal level). Press **INFO**
again for the **Engineering** view: mux/frequency, guide source, live signal
level/quality/lock, sweep history range, video resolution, audio tracks with
PIDs/languages and audio-description availability, and timing/system details.
When a channel has more than one audio track, use **UP/DOWN** to select a track
in Engineering and **OK** to switch to it. The clean Info line shows the current
audio codec when known (MP2, AAC-LATM or AC-3), e.g. `1 audio track (eng, AC-3)`.
Press INFO again to return to the info view; **BACK** or **EXIT** closes it.
The panel hides itself after 20 s (info) or 60 s (engineering). It does not
currently show live bitrate.

## Menu: Status, Signal and Setup

Press **MENU** for the main panel. It has three tabs — **Status**, **Signal** and
**Setup** — and shows what is currently playing in its header. The footer always tells
you which remote keys work on the screen you are looking at.

- **Status** gives you a quick health check of the box: the channel currently being
  watched (with logo), what each tuner is doing, network information, free recorder
  space, uptime and firmware/device details.
- **Signal** is the reception meter (below).
- **Setup** holds the handful of knobs worth having:
  - **Guide source / Guide city** — where guide data comes from, or run a broadcast
    guide scan.
  - **Live buffer** — 30, 60, 90 or 120 minutes.
  - **Record pre-pad** and **Record post-pad** — 0 to 30 minutes each.
  - **Delete old recordings** — appears only when recordings from before HDFR exist on
    the box; choosing it removes them after a Yes/No confirmation, with progress shown
    on screen. It never touches recordings made by HDFR itself. **These are your old
    Fetch recordings**. If you want them, don't delete them.
  - **Channel scan** — re-scans the airwaves if channels go missing or a new service
    appears.

### Signal strength and quality meter

The **Signal** tab shows how well each broadcast multiplex is coming in. Each row is one
multiplex, with its frequency and network name, a horizontal **signal strength** bar, a
percentage and a quality reading (`q`). The multiplex currently being watched is
outlined in white and uses the live tuner's own reading rather than waiting for the
next sweep.

![Signal tab with strength bars and coverage summary](images/mockups/08-signal.png)

*Illustrative mock-up: the Signal tab, with per-multiplex strength bars, the tuned
multiplex highlighted, and a coverage summary.* [Real capture](images/signal_strength.jpg)

Below the bars you get a quick summary: how many multiplexes have readings, the weakest
one, when the last sweep ran and how often the background sampler runs. **Sample now**
takes a fresh reading across all multiplexes immediately. Weak signals turn the bar red,
so a marginal channel is easy to spot before it breaks up.

---

## Remote control quick reference

Keys do different things depending on what is on screen; the footer of each page reminds
you of the main ones.

| Key | Live TV | Guide / Recordings / Scheduler | Popup or dialog |
| --- | --- | --- | --- |
| **OK** | Open channel picker | Open selected programme/recording/scheduler item | Activate selected action |
| **UP / DOWN** | UP opens picker; DOWN does nothing | Move selection; UP at top enters the options line | — |
| **LEFT / RIGHT** | Seek −30 s / +30 s in the live buffer | Move through channels/programmes/options or grid cells | Move between actions |
| **CH+ / CH−** | Next / previous channel | Page channels in the guide | — |
| **0–9** | Type a channel number | — | — |
| **BACK** | Swap to previous channel (or clear digits) | Go back / close page | Dismiss (on confirms: No) |
| **EXIT** | Close overlay | Close page | Dismiss |
| **GUIDE** | Open TV guide | Open TV guide | — |
| **REC** | Record now; press twice within 4 s for a series link | — | — |
| **APPS** | Open Recordings | Open Recordings | — |
| **MENU** | Open menu | Switch to menu | Close popup and open menu |
| **PLAY** | Pause / resume live TV | Pause / resume recording playback | — |
| **STOP** | Return to live TV | Stop playback, return to live TV | — |
| **INFO** | Open Info panel | — | — |
| **Blue** | — | Recordings/Scheduler: cycle Sort | — |
| **Yellow** | — | Recordings: cycle Group (no-op in Scheduler) | — |
| **Green** | — | Recordings/Scheduler: cycle View | — |
| **Red** | — | Recordings/Scheduler: cycle Filter | — |

Small black toasts appear in the lower-left corner for a couple of seconds to confirm
actions such as `Recording`, `Scheduled`, `Series Link Set`, `Recording cancelled` or
`No Tuner Available`. Confirmations are always small Yes/No prompts with **No** selected
first, so a stray OK press cannot delete a recording or a series link.

---

*This overview covers the on-box experience — the screens that appear on your TV and
the remote in your hand.*
