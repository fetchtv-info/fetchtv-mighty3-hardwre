package main

// The admin page: a status summary and an LCN editor, on its own listener.
//
// It cannot live on 8080 - the tuner's root answers with a video stream, and
// every other path there is a tuner contract - and port 80 belongs to the
// vendor's web server. So it gets a port of its own (config ui_port, default
// 8081) and talks to the daemon in-process: no proxying, no second process.

import (
	_ "embed"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"
)

//go:embed assets/ui.html
var uiIndex []byte

// startUI serves the LAN admin page on its own port. sig is the reception
// sampler: the page reads it over this listener rather than the tuner's, because
// a cross-port fetch from a page served here needs CORS headers the tuner port
// does not send.
func startUI(hd *hdhr, log *Logger, started time.Time, sig *signalStore) {
	hd.pruneShots()
	port := hd.cfg().UIPort
	if port == 0 {
		port = 8081
	}
	if port == hd.cfg().HTTPPort {
		log.Printf("ui: ui_port %d collides with http_port; not starting the admin page", port)
		return
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(uiIndex)
	})
	mux.HandleFunc("/api/ui/state", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, hd.uiState(started))
	})
	mux.HandleFunc("/api/ui/signal", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("sweep") != "" {
			go sig.SweepNow()
			writeJSON(w, map[string]any{"started": true})
			return
		}
		writeJSON(w, sig.Snapshot())
	})
	mux.HandleFunc("/api/ui/lcn", func(w http.ResponseWriter, r *http.Request) {
		hd.handleUILCN(w, r)
	})
	mux.HandleFunc("/api/ui/artwork", func(w http.ResponseWriter, r *http.Request) {
		hd.handleUIArtwork(w, r)
	})
	mux.HandleFunc("/api/ui/jellyfin", func(w http.ResponseWriter, r *http.Request) {
		hd.handleUIJellyfin(w, r)
	})
	mux.HandleFunc("/api/ui/weather", func(w http.ResponseWriter, r *http.Request) {
		hd.handleUIWeather(w, r)
	})
	mux.HandleFunc("/api/ui/iptv/playlists", hd.handleUIIPTVPlaylists)
	mux.HandleFunc("/api/ui/iptv/reload", hd.handleUIIPTVReload)
	mux.HandleFunc("/api/ui/radio-off", func(w http.ResponseWriter, r *http.Request) {
		hd.handleUIRadioOff(w, r)
	})
	mux.HandleFunc("/api/ui/screenshot", hd.handleUIScreenshotTake)
	mux.HandleFunc("/api/ui/screenshots", hd.handleUIScreenshotList)
	mux.HandleFunc("/api/ui/screenshots/", hd.handleUIScreenshotFile)
	mux.HandleFunc("/api/ui/learn", func(w http.ResponseWriter, r *http.Request) {
		hd.handleUILearn(w, r)
	})
	// Software updates. The POSTs carry the device id (see needDevice) and never
	// reboot the box themselves: the operator decides when.
	mux.HandleFunc("/api/ui/update", hd.handleUpdateState)
	mux.HandleFunc("/api/ui/update/upload", hd.handleUpdateUpload)
	mux.HandleFunc("/api/ui/update/install", hd.handleUpdateInstall)
	mux.HandleFunc("/api/ui/update/rollback", hd.handleUpdateRollback)
	srv := &http.Server{
		Addr:              net.JoinHostPort("0.0.0.0", strconv.Itoa(port)),
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() {
		log.Printf("ui: admin page on http://0.0.0.0:%d/", port)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Printf("ui: %v", err)
		}
	}()
}

func (h *hdhr) uiState(started time.Time) map[string]any {
	cur := h.cfg()
	ip := firstIPv4()
	if ip == "" {
		ip = "no address yet"
	}
	_, last := h.cmds.snapshot()
	groups := h.channelGroups()
	enabled := 0
	for _, g := range groups {
		if g.Keep != 0 && !g.Audio {
			enabled++
		}
	}
	unrecordable := []string{}
	if h.audio != nil {
		unrecordable = h.audio.list()
	}
	tmdbKey := strings.TrimSpace(cur.TMDBAPIKey)
	tmdbHint := ""
	if tmdbKey != "" {
		tmdbHint = "configured"
		if len(tmdbKey) > 4 {
			tmdbHint = "ends " + tmdbKey[len(tmdbKey)-4:]
		}
	}
	return map[string]any{
		"version":          version,
		"ip":               ip,
		"http_port":        cur.HTTPPort,
		"ui_port":          cur.UIPort,
		"friendly_name":    cur.FriendlyName,
		"device_id":        cur.DeviceID,
		"uptime_s":         int(time.Since(started).Seconds()),
		"last_report":      last,
		"streams":          h.activeStreams(),
		"slots":            h.slotsInfo(),
		"tuner_warning":    h.tunerWarningText(),
		"viewing_lcn":      h.viewingInfo(),
		"pvr_free_gb":      pvrFreeGB(),
		"pvr_low":          pvrLow(cur.MinFreeGB),
		"unrecordable":     unrecordable,
		"config_error":     h.cfgError(),
		"guide_offset":     cur.GuideOffset,
		"engine":           engineName(cur.StreamSource),
		"groups":           groups,
		"enabled":          enabled,
		"learn":            h.learnSnapshot(),
		"recorder_streams": h.recorderStreams(),
		"tmdb_key_set":     tmdbKey != "",
		"tmdb_key_hint":    tmdbHint,
		"jellyfin_url":     strings.TrimSpace(cur.JellyfinURL),
		"jellyfin_key_set": strings.TrimSpace(cur.JellyfinAPIKey) != "",
		"weather_location": cur.WeatherLocation,
	}
}

// engineName is what the status page calls the live path; anything unrecognised
// is the recorder, which is the default.
func engineName(src string) string {
	if src == "recpump" {
		return "recpump"
	}
	return "recorder"
}

// handleUILearn starts the learn pass from the admin page: the same pass the box
// runs by itself after its first boot.
func (h *hdhr) handleUILearn(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	started := h.startLearn("admin page")
	writeJSON(w, map[string]any{"ok": true, "started": started, "learn": h.learnSnapshot()})
}

type lcnChange struct {
	Key  string `json:"key"`
	Keep int    `json:"keep"`
}

func (h *hdhr) handleUILCN(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		Changes []lcnChange `json:"changes"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "bad json: "+err.Error(), http.StatusBadRequest)
		return
	}
	valid := map[string]map[int]bool{}
	for _, g := range h.channelGroups() {
		valid[g.Key] = map[int]bool{-1: true, 0: true}
		for _, l := range g.LCNs {
			valid[g.Key][l] = true
		}
	}
	next := h.overrides.all()
	for _, c := range req.Changes {
		allowed, ok := valid[c.Key]
		if !ok {
			http.Error(w, "unknown service "+c.Key, http.StatusBadRequest)
			return
		}
		if !allowed[c.Keep] {
			http.Error(w, "keep "+strconv.Itoa(c.Keep)+" is not an LCN of "+c.Key, http.StatusBadRequest)
			return
		}
		next[c.Key] = LCNOverride{Keep: c.Keep}
	}
	if err := h.overrides.replace(next); err != nil {
		http.Error(w, "cannot save: "+err.Error(), http.StatusInternalServerError)
		return
	}
	h.log.Printf("ui: %d lcn change(s) saved to state/%s", len(req.Changes), lcnOverridesName)
	writeJSON(w, map[string]any{"ok": true, "enabled": h.enabledCount()})
}

func (h *hdhr) handleUIWeather(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		cur := h.cfg()
		writeJSON(w, map[string]any{"ok": true, "location": cur.WeatherLocation})
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		Location *string `json:"location"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<10)).Decode(&req); err != nil {
		http.Error(w, "bad json: "+err.Error(), http.StatusBadRequest)
		return
	}
	if req.Location == nil {
		http.Error(w, "location required (empty string disables)", http.StatusBadRequest)
		return
	}
	canon, err := canonicalWeatherLocation(*req.Location)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	cur := h.cfg()
	cur.WeatherLocation = canon
	if err := saveConfig(h.cfgPath, cur); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	h.log.Printf("ui: weather location set to %q", canon)
	writeJSON(w, map[string]any{"ok": true, "location": canon})
}

func (h *hdhr) handleUIArtwork(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		TMDBAPIKey *string `json:"tmdb_api_key"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 8<<10)).Decode(&req); err != nil {
		http.Error(w, "bad json: "+err.Error(), http.StatusBadRequest)
		return
	}
	if req.TMDBAPIKey == nil {
		http.Error(w, "tmdb_api_key required (empty string clears)", http.StatusBadRequest)
		return
	}
	nextKey := strings.TrimSpace(*req.TMDBAPIKey)
	cur := h.cfg()
	oldKey := strings.TrimSpace(cur.TMDBAPIKey)
	if nextKey == oldKey {
		tmdbHint := ""
		if nextKey != "" {
			tmdbHint = "configured"
			if len(nextKey) > 4 {
				tmdbHint = "ends " + nextKey[len(nextKey)-4:]
			}
		}
		writeJSON(w, map[string]any{"ok": true, "tmdb_key_set": nextKey != "", "tmdb_key_hint": tmdbHint, "retried": 0})
		return
	}
	cur.TMDBAPIKey = nextKey
	if err := saveConfig(h.cfgPath, cur); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	retried := 0
	if h.art != nil && nextKey != "" {
		retried = h.art.invalidateMisses()
	}
	state := "cleared"
	if nextKey != "" {
		state = "saved"
	}
	h.log.Printf("ui: TMDB API key %s; %d cached miss(es) will be looked up again", state, retried)
	tmdbHint := ""
	if nextKey != "" {
		tmdbHint = "configured"
		if len(nextKey) > 4 {
			tmdbHint = "ends " + nextKey[len(nextKey)-4:]
		}
	}
	writeJSON(w, map[string]any{"ok": true, "tmdb_key_set": nextKey != "", "tmdb_key_hint": tmdbHint, "retried": retried})
}

// handleUIJellyfin stores the optional Jellyfin server URL and API key. An
// empty url+key clears the integration; a key without a URL is refused.
func (h *hdhr) handleUIJellyfin(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		URL    *string `json:"url"`
		APIKey *string `json:"api_key"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 8<<10)).Decode(&req); err != nil {
		http.Error(w, "bad json: "+err.Error(), http.StatusBadRequest)
		return
	}
	cur := h.cfg()
	nextURL := strings.TrimRight(strings.TrimSpace(cur.JellyfinURL), "/")
	nextKey := strings.TrimSpace(cur.JellyfinAPIKey)
	if req.URL != nil {
		nextURL = strings.TrimRight(strings.TrimSpace(*req.URL), "/")
	}
	if req.APIKey != nil {
		nextKey = strings.TrimSpace(*req.APIKey)
	}
	if nextKey != "" && nextURL == "" {
		http.Error(w, "enter the Jellyfin server URL as well as the API key", http.StatusBadRequest)
		return
	}
	cur.JellyfinURL = nextURL
	cur.JellyfinAPIKey = nextKey
	if err := checkJellyfinConfig(cur); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if err := saveConfig(h.cfgPath, cur); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	state := "cleared"
	if nextURL != "" && nextKey != "" {
		state = "saved"
	}
	h.log.Printf("ui: Jellyfin settings %s (%s)", state, nextURL)
	writeJSON(w, map[string]any{
		"ok":               true,
		"jellyfin_url":     nextURL,
		"jellyfin_key_set": nextKey != "",
	})
}

func (h *hdhr) handleUIRadioOff(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	next := h.overrides.all()
	n := 0
	for _, g := range h.channelGroups() {
		if !g.Audio || g.Keep == 0 {
			continue
		}
		next[g.Key] = LCNOverride{Keep: 0}
		n++
	}
	if err := h.overrides.replace(next); err != nil {
		http.Error(w, "cannot save: "+err.Error(), http.StatusInternalServerError)
		return
	}
	h.log.Printf("ui: disabled %d radio service(s)", n)
	writeJSON(w, map[string]any{"ok": true, "disabled": n, "enabled": h.enabledCount()})
}

func (h *hdhr) enabledCount() int {
	n := 0
	for _, g := range h.channelGroups() {
		if g.Keep != 0 && !g.Audio {
			n++
		}
	}
	return n
}
