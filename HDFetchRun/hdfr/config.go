package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"
)

// IPTVPlaylist is one entry in the on-box Internet TV playlist list. URL is
// normally the raw .m3u address (a github.com/.../blob/... link is converted
// to its raw.githubusercontent.com equivalent on fetch); an absolute local
// path is also accepted so a playlist file on the box can be used.
type IPTVPlaylist struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	URL  string `json:"url"`
}

// Config is the whole operator-visible surface of HDFR. Anything not here is a
// constant in the code, on purpose: a small config is easier to audit.
type Config struct {
	HTTPPort int `json:"http_port"`
	// UIPort serves the admin page (status + LCN editor) on its own listener.
	// 8080 is the tuner's port and its root is a video stream, so the page
	// cannot live there; 80 belongs to the vendor's web server.
	UIPort       int    `json:"ui_port"`
	FriendlyName string `json:"friendly_name"`
	DeviceID     string `json:"device_id"`
	LogMaxBytes  int64  `json:"log_max_bytes"`
	LogKeep      int    `json:"log_keep"`
	Debug        bool   `json:"debug"`
	// CEC enables the on-box HDMI-CEC bridge: the page initialises the
	// archimage CEC stack, advertises HDFR as the OSD name and Active Source,
	// then maps incoming TV-remote User Control frames to HDFR keys. Off by
	// default because CEC initialisation lives in the vendor HAL and has
	// previously needed a reboot to clear after a wedged state.
	CEC bool `json:"cec"`
	// GuideOffset is added to the LCN to form the GuideNumber in /lineup.json.
	// 0 (the default) advertises the LCN as the number clients see. It exists
	// because media servers key channels by number: if another tuner already uses
	// the LCNs (an IPTV lineup numbered 1-83, say), the numbers collide and ours
	// are the ones that disappear. Playback URLs are unaffected - the offset only
	// changes the number clients see, so changing it renumbers every channel in
	// every media server that already scanned this tuner.
	GuideOffset int `json:"guide_offset"`
	// GuideURL is the XMLTV feed HDFR downloads for the EPG, and
	// GuideRefreshHours is how stale it may get before a refresh. An empty URL
	// disables downloading; a seeded or manually placed guide.xml is still
	// served.
	GuideURL          string `json:"guide_url"`
	GuideRefreshHours int    `json:"guide_refresh_hours"`
	// GuideCity picks a feed from the built-in Australian city table (see
	// cities.go); it takes precedence over GuideURL when the name is known, so
	// the menu only has to write a city name. Set it empty and use guide_url
	// for a custom feed.
	GuideCity string `json:"guide_city"`
	// WeatherLocation selects the BOM public forecast XML used for the mini
	// menu weather summary: an Australian capital city name, "off"/empty for
	// none, or a BOM XML product ID such as IDV10753 (optionally /Area).
	// Only the public BOM XML feeds are fetched; no BOM data is redistributed.
	WeatherLocation string `json:"weather_location"`
	// GuideSource selects the guide: "xml" (download XMLTV from xmltv.net, the
	// default) or "eit" (scan the broadcasters' own EIT tables off each
	// multiplex with an idle network tuner and build an XMLTV cache from them).
	// Exclusive by design: the two guides disagree about episode numbers and
	// one multiplex has been seen sending a shifted clock.
	GuideSource string `json:"guide_source"`
	// EitScanHours is how often the EIT scan walks every multiplex (0 disables
	// the automatic scan). A pass reads each mux for ~22 s through hdpump and
	// reuses a session already serving a viewer on that frequency.
	EitScanHours int `json:"eit_scan_hours"`
	// WarmSeconds keeps a tuner for this long after the last viewer leaves, so
	// a repeat request for the same channel is instant instead of waiting ~5s
	// for the box to start a recorder. Scanners give up after five seconds, so
	// this is what makes a rescan succeed; it costs a tuner while warm. The
	// recorder engine keeps the recording; the recpump engine keeps the
	// multiplex tuned and hands the flag to hdpump. 0 disables it.
	WarmSeconds int `json:"warm_seconds"`
	// MinFreeGB releases a warm recorder when the PVR volume has less free
	// space than this, instead of holding it. A warm recorder writes a live
	// transport stream continuously (measured 4 MB/s, about 14 GB/h), so an
	// unguarded warm window can fill the volume during an idle evening and
	// take the vendor's own PVR index down with it. 0 disables the check.
	MinFreeGB int `json:"min_free_gb"`
	// PrunePMT advertises only video/audio/subtitle streams and stops
	// forwarding the rest (DSM-CC data carousels and SL streams that no player
	// needs). Off by default: it rewrites what every client sees.
	PrunePMT bool `json:"prune_pmt"`
	// StreamSource picks where live TS comes from: "recorder" (default) tails
	// the vendor's recording file, "recpump" streams straight off the tuner
	// through hdpump. The recpump path costs no recording tuner and starts in
	// about a second instead of waiting for the box to open a file.
	StreamSource string `json:"stream_source"`
	// HdpumpURL is the loopback address of the tuner sidecar used when
	// StreamSource is "recpump".
	HdpumpURL string `json:"hdpump_url"`
	// IPTVPlaylists are the Internet TV playlists offered by the on-box page
	// and maintained on the LAN admin page. Pre-seeded with the two iptv-org
	// Australian feeds; either can be removed and others added. An explicit
	// empty list is honoured (it does not re-seed on restart).
	IPTVPlaylists []IPTVPlaylist `json:"iptv_playlists"`
	// IPTVSort / IPTVFilter / IPTVView are the channel list preferences:
	// iptv_sort: default|alpha, iptv_filter: all|720p|1080p|favourites|hidden,
	// iptv_view: list|grid.
	IPTVSort   string `json:"iptv_sort"`
	IPTVFilter string `json:"iptv_filter"`
	IPTVView   string `json:"iptv_view"`
	// IPTVFavourites / IPTVHidden hold stable channel keys (see iptvChannelKey).
	// Hidden channels appear only under the Hidden filter. IPTVResolutions maps
	// a channel key to the last observed frame size WxH from playback; 720p /
	// 1080p observations become the channel's effective quality tag.
	IPTVFavourites  []string          `json:"iptv_favourites,omitempty"`
	IPTVHidden      []string          `json:"iptv_hidden,omitempty"`
	IPTVResolutions map[string]string `json:"iptv_resolutions,omitempty"`
	// IPTVPlaylist is the single-playlist field from 0.9.42, kept so an older
	// config still works. When no iptv_playlists list was saved yet it becomes
	// an extra "Custom playlist" entry alongside the pre-seeded feeds.
	IPTVPlaylist string `json:"iptv_playlist,omitempty"`
	// DVBandwidth is the channel width in MHz passed to hdpump. Australian
	// DVB-T is 7 MHz everywhere the box is sold.
	DVBandwidth int `json:"dv_bandwidth"`
	// SignalSweepMinutes is how often the reception canary samples every
	// multiplex on the last tuner slot (0 disables it). A sweep takes about a
	// second per mux and is skipped while a viewer holds that slot, so the cost
	// is one tuner that is idle anyway.
	SignalSweepMinutes int `json:"signal_sweep_minutes"`
	// MaxStreamHours ends a stream that has been open this long, so a viewer
	// left on (or a client that never disconnects) cannot fill the PVR over a
	// weekend: one stream writes ~14 GB/h. 0 disables the limit.
	MaxStreamHours int `json:"max_stream_hours"`
	// FastStop stops holding the recorder lock while the box acknowledges a
	// stop. The stop is still sent, acknowledged in the background, checked
	// against file growth and deleted through the vendor index - only the
	// blocking wait moves off the path a following start has to queue behind.
	// Measured 2026-12-01: neutral for time-to-first-byte (2.5 s vs 2.6 s
	// median over 10 switches) and no increase in stop retries, so it is off.
	FastStop bool `json:"fast_stop"`
	// RadioNames are channel-name words that mark a service as audio-only
	// before it is ever tried (see radio.go). Absent: the built-in Australian
	// list. [] relies on learning alone.
	RadioNames []string `json:"radio_names"`
	// NTPServer is queried once at start-up to bring the clock forward. The box
	// otherwise believes it is 1970, which breaks TLS, guide freshness and
	// recording timestamps. Empty disables it.
	NTPServer string `json:"ntp_server"`
	// TSBufferMin is the live pause buffer length in minutes (30, 60, 90 or
	// 120). The box's time-shift ring is fixed-size and reused in place, so a
	// bigger buffer costs no more space once full; it only gives a pause more
	// room before the paused point falls off the tail.
	TSBufferMin int `json:"ts_buffer_min"`
	// RecPrePadMin / RecPostPadMin add this many minutes before the scheduled
	// start and after the scheduled stop of a recording (0-30, default 2/5).
	// Instant recordings start immediately but still use the post pad.
	RecPrePadMin  int `json:"rec_pre_pad_min"`
	RecPostPadMin int `json:"rec_post_pad_min"`

	// Recordings page preferences (remembered across reloads/reboots).
	// rec_sort: latest|oldest|alpha|duration, rec_group: none|show,
	// rec_view: list|grid, rec_filter: all|unwatched.
	RecSort   string `json:"rec_sort"`
	RecGroup  string `json:"rec_group"`
	RecView   string `json:"rec_view"`
	RecFilter string `json:"rec_filter"`

	// Scheduler page preferences: sched_sort next|alpha, sched_view list|grid,
	// sched_filter all|unscheduled.
	SchedSort   string `json:"sched_sort"`
	SchedView   string `json:"sched_view"`
	SchedFilter string `json:"sched_filter"`
	// WeakSignalThreshold is the live-TV signal strength guard (0-1000; 0
	// disables it). After a tune the box reads the tuner's live strength: if
	// it is below this value, the decoder is stopped, the live buffer is not
	// started and the page shows a weak-signal message instead of leaving a
	// black screen on a low-signal multiplex. Default 500; 44 Adelaide sits
	// around 260-480 while healthy muxes are 860-1000.
	WeakSignalThreshold int `json:"weak_signal_threshold"`

	// RecMinFreeGB is the free-space floor for recordings: when the SATA
	// volume drops below this, HDFR deletes watched recordings (oldest first,
	// then newest) and then oldest unwatched until space is back above it.
	// 0 disables auto-delete.
	RecMinFreeGB int `json:"rec_min_free_gb"`

	// TMDBAPIKey is optional: when set, artwork lookup falls back to TMDB
	// (movies and TV) after TVmaze has no exact match. Accepts a v3 API key
	// (32-char query key) or a v4 API Read Access Token (Bearer JWT). Entered
	// through the LAN admin page, stored in config.json.
	TMDBAPIKey string `json:"tmdb_api_key,omitempty"`

	// JellyfinURL / JellyfinAPIKey configure the optional Jellyfin library
	// source. Both are entered on the LAN admin page and stored in config.json;
	// the API key is never exposed to the on-box page (hdfrd proxies requests).
	JellyfinURL    string `json:"jellyfin_url,omitempty"`
	JellyfinAPIKey string `json:"jellyfin_api_key,omitempty"`

	// JellyfinPrefs remembers the per-library Jellyfin options column
	// (sort / filter / series / view), keyed by Jellyfin library parent id.
	JellyfinPrefs map[string]JellyfinPref `json:"jellyfin_prefs,omitempty"`
}

type JellyfinPref struct {
	Sort   string `json:"sort"`
	Filter string `json:"filter"`
	Series string `json:"series"`
	View   string `json:"view"`
}

var iptvPlaylistIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)

func defaultIPTVPlaylists() []IPTVPlaylist {
	return []IPTVPlaylist{
		{ID: "au", Name: "Australia IPTV", URL: "https://github.com/iptv-org/iptv/blob/master/streams/au.m3u"},
		{ID: "au-samsung", Name: "Australia Samsung TV", URL: "https://github.com/iptv-org/iptv/blob/master/streams/au_samsung.m3u"},
	}
}

var hex8 = regexp.MustCompile(`^[0-9A-Fa-f]{8}$`)

func defaultConfig() Config {
	return Config{
		HTTPPort:     8080,
		UIPort:       8081,
		GuideOffset:  0,
		FriendlyName: "HDFetchRun",
		DeviceID:     "1064B1A0",
		LogMaxBytes:  256 * 1024,
		LogKeep:      3,
		Debug:        true,
		// Adelaide by default: the feed carries every SA broadcaster and the
		// box is region-locked to its own mux anyway. The menu can change the
		// city; guide_url stays free for a custom feed.
		GuideCity:         "Adelaide",
		WeatherLocation:   "Adelaide",
		GuideRefreshHours: 24,
		GuideSource:       "xml",
		EitScanHours:      12,
		NTPServer:         "pool.ntp.org",
		WarmSeconds:       90,
		MinFreeGB:         5,
		MaxStreamHours:    0,
		PrunePMT:          true,
		// Recorder stays the default: the recpump path ships when its switch
		// test passes, not before.
		StreamSource: "recorder",
		HdpumpURL:    "http://127.0.0.1:9990",
		DVBandwidth:  7,
		// 15 minutes is the compromise between a useful "is it getting worse"
		// trace and a tuner that is busy when someone wants to watch.
		SignalSweepMinutes: 15,
		RadioNames:         append([]string(nil), defaultRadioNames...),
		// 30 minutes: the ring evicts while paused, so a long pause can lose
		// the very frame it is holding. A modest buffer is safer than 4 hours.
		TSBufferMin:         30,
		RecPrePadMin:        2,
		RecPostPadMin:       5,
		RecSort:             "latest",
		RecGroup:            "none",
		RecView:             "list",
		RecFilter:           "all",
		IPTVPlaylists:       defaultIPTVPlaylists(),
		IPTVSort:            "default",
		IPTVFilter:          "all",
		IPTVView:            "list",
		IPTVFavourites:      []string{},
		IPTVHidden:          []string{},
		SchedSort:           "next",
		SchedView:           "list",
		SchedFilter:         "all",
		RecMinFreeGB:        10,
		WeakSignalThreshold: 500,
	}
}

// guideFeed returns the XMLTV URL in force. A named city wins over a raw URL so
// the menu only has to store the city.
func (c Config) guideFeed() string {
	if c.GuideCity != "" {
		if c, ok := cityByName(c.GuideCity); ok {
			return c.URL
		}
	}
	return c.GuideURL
}

func loadConfig(path string) (Config, error) {
	cfg := defaultConfig()
	raw, err := os.ReadFile(path)
	if err != nil {
		return cfg, fmt.Errorf("read %s: %w", path, err)
	}
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return cfg, fmt.Errorf("parse %s: %w", path, err)
	}
	// Normalise older Internet TV preference values (0.9.43 had sort=group and
	// filters unblocked/geoblocked) so an existing config always loads.
	switch cfg.IPTVSort {
	case "", "group":
		cfg.IPTVSort = "default"
	}
	switch cfg.IPTVFilter {
	case "", "unblocked", "geoblocked":
		cfg.IPTVFilter = "all"
	}
	if cfg.IPTVView == "" {
		cfg.IPTVView = "list"
	}
	if cfg.IPTVFavourites == nil {
		cfg.IPTVFavourites = []string{}
	}
	if cfg.IPTVHidden == nil {
		cfg.IPTVHidden = []string{}
	}
	if canon, err := canonicalWeatherLocation(cfg.WeatherLocation); err == nil {
		cfg.WeatherLocation = canon
	} else {
		return cfg, fmt.Errorf("%s: %w", path, err)
	}
	if err := cfg.validate(); err != nil {
		return cfg, fmt.Errorf("%s: %w", path, err)
	}
	return cfg, nil
}

func (c Config) validate() error {
	if c.HTTPPort < 1 || c.HTTPPort > 65535 {
		return fmt.Errorf("http_port %d out of range", c.HTTPPort)
	}
	if strings.TrimSpace(c.FriendlyName) == "" {
		return errors.New("friendly_name is empty")
	}
	if !hex8.MatchString(c.DeviceID) {
		return fmt.Errorf("device_id %q must be 8 hex characters", c.DeviceID)
	}
	if c.LogMaxBytes < 64*1024 {
		return fmt.Errorf("log_max_bytes %d is below 64KB", c.LogMaxBytes)
	}
	if c.LogKeep < 1 || c.LogKeep > 20 {
		return fmt.Errorf("log_keep %d out of range 1..20", c.LogKeep)
	}
	if c.SignalSweepMinutes < 0 || c.SignalSweepMinutes > 1440 {
		return fmt.Errorf("signal_sweep_minutes %d out of range 0..1440", c.SignalSweepMinutes)
	}
	if c.GuideOffset < 0 || c.GuideOffset > 10000 {
		return fmt.Errorf("guide_offset %d out of range 0..10000", c.GuideOffset)
	}
	if c.GuideURL != "" && !strings.HasPrefix(c.GuideURL, "http://") && !strings.HasPrefix(c.GuideURL, "https://") {
		return fmt.Errorf("guide_url %q must start with http:// or https://", c.GuideURL)
	}
	if err := validateWeatherLocation(c.WeatherLocation); err != nil {
		return err
	}
	switch c.StreamSource {
	case "", "recorder":
	case "recpump":
		if c.HdpumpURL == "" {
			return errors.New("hdpump_url is required when stream_source is recpump")
		}
		if !strings.HasPrefix(c.HdpumpURL, "http://") {
			return fmt.Errorf("hdpump_url %q must start with http://", c.HdpumpURL)
		}
		if c.DVBandwidth != 6 && c.DVBandwidth != 7 && c.DVBandwidth != 8 {
			return fmt.Errorf("dv_bandwidth %d must be 6, 7 or 8", c.DVBandwidth)
		}
	default:
		return fmt.Errorf("stream_source %q must be recorder or recpump", c.StreamSource)
	}
	if c.WarmSeconds < 0 || c.WarmSeconds > 3600 {
		return fmt.Errorf("warm_seconds %d out of range 0..3600", c.WarmSeconds)
	}
	if c.MaxStreamHours < 0 || c.MaxStreamHours > 168 {
		return fmt.Errorf("max_stream_hours %d out of range 0..168", c.MaxStreamHours)
	}
	if c.MinFreeGB < 0 || c.MinFreeGB > 1000 {
		return fmt.Errorf("min_free_gb %d out of range 0..1000", c.MinFreeGB)
	}
	if c.GuideRefreshHours < 0 || c.GuideRefreshHours > 168 {
		return fmt.Errorf("guide_refresh_hours %d out of range 0..168", c.GuideRefreshHours)
	}
	switch c.GuideSource {
	case "", "xml", "eit":
	default:
		return fmt.Errorf("guide_source %q must be xml or eit", c.GuideSource)
	}
	if c.EitScanHours < 0 || c.EitScanHours > 168 {
		return fmt.Errorf("eit_scan_hours %d out of range 0..168", c.EitScanHours)
	}
	switch c.TSBufferMin {
	case 30, 60, 90, 120:
	default:
		return fmt.Errorf("ts_buffer_min %d must be 30, 60, 90 or 120", c.TSBufferMin)
	}
	if c.RecPrePadMin < 0 || c.RecPrePadMin > 30 {
		return fmt.Errorf("rec_pre_pad_min %d out of range 0..30", c.RecPrePadMin)
	}
	if c.RecPostPadMin < 0 || c.RecPostPadMin > 30 {
		return fmt.Errorf("rec_post_pad_min %d out of range 0..30", c.RecPostPadMin)
	}
	switch c.RecSort {
	case "latest", "oldest", "alpha", "duration":
	default:
		return fmt.Errorf("rec_sort %q must be latest, oldest, alpha or duration", c.RecSort)
	}
	switch c.RecGroup {
	case "none", "show":
	default:
		return fmt.Errorf("rec_group %q must be none or show", c.RecGroup)
	}
	switch c.RecView {
	case "list", "grid":
	default:
		return fmt.Errorf("rec_view %q must be list or grid", c.RecView)
	}
	switch c.RecFilter {
	case "all", "unwatched":
	default:
		return fmt.Errorf("rec_filter %q must be all or unwatched", c.RecFilter)
	}
	switch c.SchedSort {
	case "next", "alpha":
	default:
		return fmt.Errorf("sched_sort %q must be next or alpha", c.SchedSort)
	}
	switch c.SchedView {
	case "list", "grid":
	default:
		return fmt.Errorf("sched_view %q must be list or grid", c.SchedView)
	}
	switch c.SchedFilter {
	case "all", "unscheduled":
	default:
		return fmt.Errorf("sched_filter %q must be all or unscheduled", c.SchedFilter)
	}
	if c.RecMinFreeGB < 0 || c.RecMinFreeGB > 100000 {
		return fmt.Errorf("rec_min_free_gb %d out of range", c.RecMinFreeGB)
	}
	if c.WeakSignalThreshold < 0 || c.WeakSignalThreshold > 1000 {
		return fmt.Errorf("weak_signal_threshold %d must be 0..1000", c.WeakSignalThreshold)
	}
	if c.TMDBAPIKey != "" {
		if len(c.TMDBAPIKey) > 512 {
			return errors.New("tmdb_api_key is too long")
		}
		for _, r := range c.TMDBAPIKey {
			if r <= 32 || r > 126 {
				return errors.New("tmdb_api_key contains invalid characters")
			}
		}
	}
	if err := checkJellyfinConfig(c); err != nil {
		return err
	}
	if len(c.IPTVPlaylists) > 32 {
		return fmt.Errorf("iptv_playlists has %d entries (max 32)", len(c.IPTVPlaylists))
	}
	seenIPTVID := map[string]bool{}
	seenIPTVName := map[string]bool{}
	for i, p := range c.IPTVPlaylists {
		if !iptvPlaylistIDRe.MatchString(p.ID) {
			return fmt.Errorf("iptv_playlists[%d] id %q is not valid", i, p.ID)
		}
		if seenIPTVID[p.ID] {
			return fmt.Errorf("iptv_playlists has duplicate id %q", p.ID)
		}
		seenIPTVID[p.ID] = true
		name := strings.TrimSpace(p.Name)
		if name == "" || len(name) > 80 {
			return fmt.Errorf("iptv_playlists[%d] name must be 1..80 characters", i)
		}
		for _, r := range name {
			if r < 32 {
				return fmt.Errorf("iptv_playlists[%d] name contains control characters", i)
			}
		}
		key := strings.ToLower(name)
		if seenIPTVName[key] {
			return fmt.Errorf("iptv_playlists has duplicate name %q", name)
		}
		seenIPTVName[key] = true
		u := strings.TrimSpace(p.URL)
		if u == "" || len(u) > 1024 {
			return fmt.Errorf("iptv_playlists[%d] url must be 1..1024 characters", i)
		}
		for _, r := range u {
			if r < 32 {
				return fmt.Errorf("iptv_playlists[%d] url contains control characters", i)
			}
		}
		if !strings.HasPrefix(u, "http://") && !strings.HasPrefix(u, "https://") && !strings.HasPrefix(u, "/") {
			return fmt.Errorf("iptv_playlists[%d] url %q must be http(s):// or an absolute file path", i, u)
		}
	}
	switch c.IPTVSort {
	case "default", "alpha":
	default:
		return fmt.Errorf("iptv_sort %q must be default or alpha", c.IPTVSort)
	}
	switch c.IPTVFilter {
	case "all", "720p", "1080p", "favourites", "hidden":
	default:
		return fmt.Errorf("iptv_filter %q must be all, 720p, 1080p, favourites or hidden", c.IPTVFilter)
	}
	switch c.IPTVView {
	case "list", "grid":
	default:
		return fmt.Errorf("iptv_view %q must be list or grid", c.IPTVView)
	}
	for _, item := range []struct {
		name string
		list []string
	}{
		{"iptv_favourites", c.IPTVFavourites},
		{"iptv_hidden", c.IPTVHidden},
	} {
		if len(item.list) > 4096 {
			return fmt.Errorf("%s has %d entries (max 4096)", item.name, len(item.list))
		}
		seen := map[string]bool{}
		for i, k := range item.list {
			if !iptvChannelKeyRe.MatchString(k) {
				return fmt.Errorf("%s[%d] key %q is not valid", item.name, i, k)
			}
			if seen[k] {
				return fmt.Errorf("%s has duplicate key %q", item.name, k)
			}
			seen[k] = true
		}
	}
	if len(c.IPTVResolutions) > 4096 {
		return fmt.Errorf("iptv_resolutions has %d entries (max 4096)", len(c.IPTVResolutions))
	}
	for k, v := range c.IPTVResolutions {
		if !iptvChannelKeyRe.MatchString(k) {
			return fmt.Errorf("iptv_resolutions key %q is not valid", k)
		}
		if w, hh, ok := parseIPTVResolution(v); !ok || w < 1 || hh < 1 || w > 16384 || hh > 16384 {
			return fmt.Errorf("iptv_resolutions[%q] value %q must be WxH", k, v)
		}
	}
	return nil
}

// saveConfig writes the config back atomically and re-validates first: the menu
// is the only runtime writer, and it must never be able to corrupt the file.
func saveConfig(path string, cfg Config) error {
	if cfg.IPTVPlaylists == nil {
		cfg.IPTVPlaylists = []IPTVPlaylist{}
	}
	if err := cfg.validate(); err != nil {
		return err
	}
	buf, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	buf = append(buf, '\n')
	if err := writeFileSync(path, buf, 0o644); err != nil {
		return err
	}
	// Keep a copy of the last config that validated. The menu writes this file
	// on every change; if a later write is interrupted, start-up falls back to
	// this rather than refusing to run (a daemon that will not boot is a
	// house with no television).
	_ = writeFileSync(path+".good", buf, 0o644)
	return nil
}

// loadConfigOrLastGood reads the live config, then the saved good copy, then
// the defaults. It returns the config that was used plus the reason the live
// file could not be read ("" when it was fine), so the caller can log it.
func loadConfigOrLastGood(path string) (Config, error) {
	cfg, err := loadConfig(path)
	if err == nil {
		return cfg, nil
	}
	first := err
	if good, gerr := loadConfig(path + ".good"); gerr == nil {
		return good, fmt.Errorf("%v (using %s.good)", first, path)
	}
	return defaultConfig(), fmt.Errorf("%v (using built-in defaults)", first)
}
