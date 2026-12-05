package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"
)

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
	// WarmSeconds keeps a tuner recording for this long after the last viewer
	// leaves, so a repeat request for the same channel is instant instead of
	// waiting ~5s for the box to start a recorder. Scanners give up after five
	// seconds, so this is what makes a rescan succeed; it costs a tuner while
	// warm. 0 disables it.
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
	// DVBandwidth is the channel width in MHz passed to hdpump. Australian
	// DVB-T is 7 MHz everywhere the box is sold.
	DVBandwidth int `json:"dv_bandwidth"`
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
}

var hex8 = regexp.MustCompile(`^[0-9A-Fa-f]{8}$`)

func defaultConfig() Config {
	return Config{
		HTTPPort:     8080,
		UIPort:       8081,
		GuideOffset:  0,
		FriendlyName: "FetchTV M616T",
		DeviceID:     "1064B1A0",
		LogMaxBytes:  256 * 1024,
		LogKeep:      3,
		Debug:        true,
		// Adelaide by default: the feed carries every SA broadcaster and the
		// box is region-locked to its own mux anyway. The menu can change the
		// city; guide_url stays free for a custom feed.
		GuideCity:         "Adelaide",
		GuideRefreshHours: 24,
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
		RadioNames:        append([]string(nil), defaultRadioNames...),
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
	if c.GuideOffset < 0 || c.GuideOffset > 10000 {
		return fmt.Errorf("guide_offset %d out of range 0..10000", c.GuideOffset)
	}
	if c.GuideURL != "" && !strings.HasPrefix(c.GuideURL, "http://") && !strings.HasPrefix(c.GuideURL, "https://") {
		return fmt.Errorf("guide_url %q must start with http:// or https://", c.GuideURL)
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
	return nil
}

// saveConfig writes the config back atomically and re-validates first: the menu
// is the only runtime writer, and it must never be able to corrupt the file.
func saveConfig(path string, cfg Config) error {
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
