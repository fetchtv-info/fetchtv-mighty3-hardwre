# Add HDFR to Jellyfin

Some background:

When added as an HDHomeRun tuner, Jellyfin will request and discover the available channels. It is expected that a single
Jellyfin server could ask for several simultaneous streams (multiple users, recording while watching, etc), so HDFR will
try to automatically allocate tuners from the pool in the most efficient way.

## LiveTV Tuner

- Browse to the Dashboard -> Live TV -> Add Tuner Device

Add the device as a HDHomeRun tuner. HDFR is not a full emulation, it is just enough to support Jellyfin.

Do not enable Hardware Transcoding.

![Jellyfin Live TV](https://github.com/fetchtv-info/fetchtv-mighty3-hardwre/blob/main/HDFetchRun/images/Jellyfin_Tuner.png)

## XML Guide (Optional)

- Dashboard -> Live TV -> Add Provider -> XMLTV

Once the Guide Data has refreshed, use the "menu dots" and select "Map Channels". Align the XML guide with the appropriate channel.

![Jellyfin XMLTV](https://github.com/fetchtv-info/fetchtv-mighty3-hardwre/blob/main/HDFetchRun/images/Jellyfin_XMLTV.png)

![Jellyfin_Map](https://github.com/fetchtv-info/fetchtv-mighty3-hardwre/blob/main/HDFetchRun/images/Jellyfin_MapChannels.png)

## Post Processing (Optional, recommended)

If you use Jellyfin to record LiveTV, it will simply record the complete .ts, subtitles, all streams, everything. Often this makes
the stream difficult to navigate and may cause playback issues and delays in the default Jellyfin player.

One option is to transcode or remux, and regenerate new timestamps. The [Jellyfin Scripts](HDFetchRun/hdfr/jellyfin_scripts/) contains
a post processing script that can do this.

- Transfer the jellyfin_postproces.sh script to your Jellyfin server. Nominally, /var/lib/jellyfin/scripts/jellyfin_postprocess.sh
- Review the script for the options

| Script mode | Description |
|---|---|
| copy | remux only, regenerates timecodes |
| x264 | Software H.264 transcode |
| qsv | Intel Quick Sync transcode, needs Intel GPU and driver available |
| nvenc | nVidia transcode, needs nVidia GPU and driver |
| vaapi | AMD or Intel on Linux transcode |

In Jellyfin:

- Dashboard -> DVR

Configure the Recording Post Processing option, or edit the script.

![Jellyfin DVR](https://github.com/fetchtv-info/fetchtv-mighty3-hardwre/blob/main/HDFetchRun/images/Jellyfin_DVR.png)
