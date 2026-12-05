# HDFR - Setup and Configuration

## Initial Run

If no channels are tuned, HDFR will trigger a full scan. During this process the screen will be black with progress text.

## First

Press **Menu** on the remote control to bring up the Setup overlay.

![UI Overlay](https://github.com/fetchtv-info/fetchtv-mighty3-hardwre/blob/main/HDFetchRun/images/Onbox_menu_Initial.jpg)

| Option | Result |
|---|---|
| Scan for channels | Forces a full channel scan |
| Refresh guide | Triggers a download of the external XML guide from xmltv.net |
| Guide city | The city to use for XML guide source |
| Stream Limit (h) | If operating in "recording" mode, max time to allow a stream. Unused by default. |
| Debug harness | Enable / Disable the remote control API and Telnet shell |

If you intend to use the XML guide facility, set your city then select Refresh Guide.

The XML guide is automatically refreshed every 24 hours, and will not refresh sooner unless you have changed the City.

HDFR maintains its own XML guide for convenience only, it's not a required feature.


## Information in the Setup overlay

| Item | Description |
|---|---|
| Jellyfin | This is the URL you may use in clients such as Jellyfin. Enter this URL as a "HDHomeRun" Tuner. |
| IPTV playlist | This URL is a playlist containing the playable TV streams. Use this for player like VLC |
| XMLTV guide | This URL is an XMLTV guide. Channel numbers will align to the channel numbers found during channel scan |
| Tuned channels | When streaming by IP, tuned channels are shown here |
| Viewing live | The currently tuned channel on the Live TV |
| Recording tuners | Status of the tuners, only applies in "recording" mode |
| Boot count | The current boot count - if the box is stuck in a boot loop, this will stop loading HDFR (telnet shell still available) |
| Version | Currently installed software version |

## Next

From your PC or phone, browse to the HDFR status page. Use the IP address of the box (you can see it in the Setup overlay), but port 8081.

**http://<IP>:8081**

![Web Status Page](https://github.com/fetchtv-info/fetchtv-mighty3-hardwre/blob/main/HDFetchRun/images/HDFetchRun_Status_Page.png)

This page contains a summary of what the box is doing, errors, etc. 

## Edit / Manage Channels

Use the **LCN Editor** to disable channels that you do not want to be advertised in the playlist.

By default HDFR will try and deduplicate - so if there are multiple presentations of one channel, only one will be shown. You may select which one (or all / none) are advertised.
This will suppress those channels from being advertised in the playlist, and remove them from the XML guide.

You should disable all radio services - HDFR is not optimised for radio.

![LCN Editor](https://github.com/fetchtv-info/fetchtv-mighty3-hardwre/blob/main/HDFetchRun/images/HDFetchRun_LCN_Editor.png)

