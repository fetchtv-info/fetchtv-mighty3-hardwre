package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Files the daemon will serve. A whitelist, not a directory walk: the box is on
// a LAN with no auth, so nothing else under the HDFR root is reachable.
var assets = map[string]string{
	"/app.js":           "application/javascript; charset=utf-8",
	"/ui.css":           "text/css; charset=utf-8",
	"/index.html":       "text/html; charset=utf-8",
	"/hls-1.2.0.min.js": "application/javascript; charset=utf-8",
}

// pvrFreeBytes reports free space on the volume the recorder writes to, in
// bytes. Used to bound warm recorders, which write a live stream continuously.
func pvrFreeBytes() (uint64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(pvrDir, &st); err != nil {
		return 0, err
	}
	return st.Bavail * uint64(st.Bsize), nil
}

// pvrFreeGB is the free space on the PVR volume in gigabytes, -1 when it
// cannot be read (a missing mount reports as an error, not as zero space).
func pvrFreeGB() float64 {
	free, err := pvrFreeBytes()
	if err != nil {
		return -1
	}
	return float64(free) / (1 << 30)
}

// pvrLow reports whether the volume is under the warm-recorder floor.
func pvrLow(minGB int) bool {
	if minGB <= 0 {
		return false
	}
	free, err := pvrFreeBytes()
	return err == nil && free < uint64(minGB)<<30
}

// pvrDir is where the vendor recorder writes: /mnt/usb1 is the internal SATA
// disk, and <name>.mpg / .mda / .nav are one recording.
const pvrDir = "/mnt/usb1/PVR"

// validRecName guards the delete endpoint: no paths, no traversal.
var validRecName = regexp.MustCompile(`^record[0-9]+\.mpg$`)

// The XMLTV carries the broadcast LCN in <lcn>N</lcn>; that is what a media
// server matches against the lineup's GuideNumber.
var guideLCN = regexp.MustCompile(`<lcn>([0-9]+)</lcn>`)

// shiftGuideLCNs rewrites <lcn> by offset so guide channels line up with the
// lineup numbers. Channel ids and programme references are left untouched.
func shiftGuideLCNs(xml []byte, offset int) []byte {
	if offset == 0 {
		return xml
	}
	return guideLCN.ReplaceAllFunc(xml, func(match []byte) []byte {
		sub := guideLCN.FindSubmatch(match)
		n, err := strconv.Atoi(string(sub[1]))
		if err != nil {
			return match
		}
		return []byte(fmt.Sprintf("<lcn>%d</lcn>", n+offset))
	})
}

// guideProgramme matches one <programme> element, and programmeIcon an <icon>
// inside it (self-closing or with a body), with the indentation before it.
var (
	guideProgramme = regexp.MustCompile(`(?s)<programme\b.*?</programme>`)
	programmeIcon  = regexp.MustCompile(`(?s)[ \t]*<icon\b[^>]*?(?:/>|>.*?</icon>)[ \t]*\r?\n?`)
)

// stripProgrammeIcons removes programme artwork from the guide, keeping channel
// logos. The feed's programme icons point at fetchtv.com.au image URLs that no
// longer answer, and Jellyfin waits ~100 s on each one. Fetching or hosting
// artwork is outside what HDFR is for, so the cleanest guide has none.
func stripProgrammeIcons(xml []byte) []byte {
	return guideProgramme.ReplaceAllFunc(xml, func(prog []byte) []byte {
		return programmeIcon.ReplaceAll(prog, nil)
	})
}

// dirBytes sums the sizes of the files directly inside dir, for /api/state. It
// lets an operator (or the acceptance script) see retention at a glance.
func dirBytes(dir string) int64 {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0
	}
	var total int64
	for _, e := range entries {
		if info, err := e.Info(); err == nil && !e.IsDir() {
			total += info.Size()
		}
	}
	return total
}

// serveHTTP is the daemon proper. Phase 2 serves the UI, its files, and the
// page's debug/status endpoints; the HDHomeRun endpoints arrive in phase 3.
func serveHTTP(root string) error {
	cfgPath := filepath.Join(root, "config.json")
	// Never refuse to boot over a corrupt config: the box has no other way to
	// serve TV, and the menu can leave a half-written file behind.
	cfg, cfgErr := loadConfigOrLastGood(cfgPath)
	log, err := newLogger(filepath.Join(root, "logs"), cfg.LogMaxBytes, cfg.LogKeep)
	if err != nil {
		return err
	}
	defer log.Close()
	if cfgErr != nil {
		log.Printf("config: %v", cfgErr)
	}

	started := time.Now()
	pidPath := filepath.Join(root, "logs", "hdfrd.pid")
	defer os.Remove(pidPath)

	mux := http.NewServeMux()
	cmds := newCmdQueue()

	// Set the clock before anything that depends on it (TLS, guide freshness,
	// recording timestamps). This never blocks start-up: without a DHCP lease yet
	// the attempt fails and the loop retries in the background.
	if cfg.NTPServer != "" {
		go syncClockLoop(cfg.NTPServer, log)
	}
	// The closure re-reads config.json on every call: the menu can change the
	// city, the offset or the refresh interval at runtime, and a snapshot taken
	// at start-up would silently keep using the old feed.
	guideCfg := func() Config {
		c, err := loadConfig(cfgPath)
		if err != nil {
			return cfg
		}
		return c
	}
	guide, err := newGuideStore(root, log, guideCfg)
	if err != nil {
		log.Printf("warning: guide store unavailable: %v", err)
		guide = &GuideStore{dir: root, log: log, cfg: guideCfg}
	}
	go guide.Loop()

	hd := registerHdhr(mux, cmds, log, cfgPath, root, cfg.HTTPPort, guide)
	go hd.eit.Loop()
	// The reception canary samples through the pump, which hd already knows how
	// to reach, so it is built here rather than inside the tuner.
	sig := newSignalStore(hd, log, root)
	go sig.Loop()
	mux.HandleFunc("/api/signal", func(w http.ResponseWriter, r *http.Request) {
		// Read-only apart from ?sweep=1, which is the menu's "Sample now" and
		// only asks for a sweep the sampler would have run anyway.
		if r.URL.Query().Get("sweep") != "" {
			go sig.SweepNow()
			writeJSON(w, map[string]any{"started": true})
			return
		}
		writeJSON(w, sig.Snapshot())
	})
	// Network discovery (udp/65001 + SSDP) was removed 2026-12-03: TVH 4.3
	// crashes on a discovery-only emulator because it calls libhdhomerun's
	// getset /sys/model over TCP 65001 and dereferences the resulting NULL,
	// Jellyfin ignores the reply, and the tuner is added by address anyway.
	// See the hdhomerun-emulation skill for the protocol if it is revisited.

	iptv := newIPTVStore(hd, root, log)
	hd.iptv = iptv
	startUI(hd, log, started, sig)
	mux.HandleFunc("/api/screenshot", hd.handleScreenshotUpload)
	mux.HandleFunc("/api/iptv", iptv.handleList)
	mux.HandleFunc("/api/iptv/p/", iptv.handlePlaylist)
	mux.HandleFunc("/api/iptv/f/", iptv.handleFetch)
	mux.HandleFunc("/api/iptv/ts/", iptv.handleTS)
	mux.HandleFunc("/api/iptv/logo/", iptv.handleLogo)
	mux.HandleFunc("/api/iptv/now", iptv.handleNow)
	mux.HandleFunc("/api/jellyfin/libraries", hd.handleJellyfinLibraries)
	mux.HandleFunc("/api/jellyfin/items", hd.handleJellyfinItems)
	mux.HandleFunc("/api/jellyfin/item", hd.handleJellyfinItem)
	mux.HandleFunc("/api/jellyfin/nextup", hd.handleJellyfinNextUp)
	mux.HandleFunc("/api/jellyfin/played", hd.handleJellyfinPlayed)
	mux.HandleFunc("/api/jellyfin/favorite", hd.handleJellyfinFavorite)
	mux.HandleFunc("/api/jellyfin/progress", hd.handleJellyfinProgress)
	mux.HandleFunc("/api/jellyfin/season/played", hd.handleJellyfinSeasonPlayed)
	mux.HandleFunc("/api/jellyfin/image", hd.handleJellyfinImage)
	mux.HandleFunc("/api/jellyfin/stream", hd.handleJellyfinStream)
	mux.HandleFunc("/api/jellyfin/prefs", hd.handleJellyfinPrefs)
	mux.HandleFunc("/api/jellyfin/plan", hd.handleJellyfinPlan)
	mux.HandleFunc("/api/jellyfin/hls/", hd.handleJellyfinHLS)
	mux.HandleFunc("/api/iptv/mark", hd.handleIPTVMark)
	mux.HandleFunc("/api/iptv/resolution", hd.handleIPTVResolution)

	mux.HandleFunc("/ui/", func(w http.ResponseWriter, r *http.Request) {
		serveFile(root, "index.html", "text/html; charset=utf-8", w)
	})

	for path, ctype := range assets {
		p, ct := path, ctype
		mux.HandleFunc(p, func(w http.ResponseWriter, r *http.Request) {
			serveFile(root, strings.TrimPrefix(p, "/"), ct, w)
		})
	}

	// /api/health.json is the same probe with detail: what every diagnosis in
	// this project has needed - tuners free, PVR headroom, the last failure,
	// and each stream's file and age.
	mux.HandleFunc("/api/health.json", func(w http.ResponseWriter, r *http.Request) {
		cur := hd.cfg()
		free, ferr := pvrFreeBytes()
		freeGB := -1.0
		if ferr == nil {
			freeGB = float64(free) / (1 << 30)
		}
		ok := true
		var problems []string
		if ferr != nil {
			ok = false
			problems = append(problems, "pvr volume unreadable: "+ferr.Error())
		} else if cur.MinFreeGB > 0 && freeGB < float64(cur.MinFreeGB) {
			problems = append(problems, "pvr free space below min_free_gb")
		}
		if hd.cfgError() != "" {
			problems = append(problems, "config: "+hd.cfgError())
		}
		if !hd.lockResponsive(2 * time.Second) {
			ok = false
			problems = append(problems, "stream state lock is stuck")
		}
		writeJSON(w, map[string]any{
			"ok":           ok,
			"problems":     problems,
			"uptime_s":     int(time.Since(started).Seconds()),
			"version":      version,
			"device_id":    cur.DeviceID,
			"tuners_total": tunerCount,
			"tuners_free":  hd.freeTuners(),
			"streams":      hd.streamHealth(),
			"pvr_free_gb":  freeGB,
			"min_free_gb":  cur.MinFreeGB,
			"max_stream_h": cur.MaxStreamHours,
			"config_error": hd.cfgError(),
			"last_error":   hd.lastError(),
			"boot_count":   bootCount(),
			"guide":        hd.guideStatus(),
		})
	})

	mux.HandleFunc("/api/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		// "Process answers" is not health: a daemon wedged on its stream lock
		// still serves this page but no stream. Check the lock can be taken.
		if !hd.lockResponsive(2 * time.Second) {
			http.Error(w, "stream state lock is stuck", http.StatusServiceUnavailable)
			return
		}
		fmt.Fprintln(w, "ok")
	})

	mux.HandleFunc("/api/state", func(w http.ResponseWriter, r *http.Request) {
		// Read the config per request: the menu can change "debug" at runtime,
		// and the address appears only after DHCP. hd.cfg keeps the last good
		// values while the file is mid-rewrite and records why, so this page
		// reports the failure instead of silently showing defaults.
		cur := hd.cfg()
		ip := firstIPv4()
		if ip == "" {
			ip = "no address yet"
		}
		pending, last := cmds.snapshot()
		state := map[string]any{
			"version":               version,
			"platform":              platformName,
			"target":                targetID,
			"phase":                 6,
			"ip":                    ip,
			"http_port":             cur.HTTPPort,
			"friendly_name":         cur.FriendlyName,
			"device_id":             cur.DeviceID,
			"debug":                 cur.Debug,
			"cec":                   cur.CEC,
			"uptime_s":              int(time.Since(started).Seconds()),
			"cmds_pending":          pending,
			"last_report":           last,
			"boot_count":            bootCount(),
			"streams":               hd.activeStreams(),
			"slots":                 hd.slotsInfo(),
			"tuner_warning":         hd.tunerWarningText(),
			"viewing_lcn":           hd.viewingInfo(),
			"log_bytes":             dirBytes(filepath.Join(root, "logs")),
			"max_stream_h":          cur.MaxStreamHours,
			"ts_buffer_min":         cur.TSBufferMin,
			"rec_pre_pad_min":       cur.RecPrePadMin,
			"rec_post_pad_min":      cur.RecPostPadMin,
			"rec_sort":              cur.RecSort,
			"rec_group":             cur.RecGroup,
			"rec_view":              cur.RecView,
			"rec_filter":            cur.RecFilter,
			"sched_sort":            cur.SchedSort,
			"sched_view":            cur.SchedView,
			"sched_filter":          cur.SchedFilter,
			"iptv_sort":             cur.IPTVSort,
			"iptv_filter":           cur.IPTVFilter,
			"iptv_view":             cur.IPTVView,
			"iptv_favourites":       nonNilStrings(cur.IPTVFavourites),
			"iptv_hidden":           nonNilStrings(cur.IPTVHidden),
			"weather_location":      cur.WeatherLocation,
			"rec_min_free_gb":       cur.RecMinFreeGB,
			"weak_signal_threshold": cur.WeakSignalThreshold,
			"pvr_free_gb":           pvrFreeGB(),
			"pvr_low":               pvrLow(cur.MinFreeGB),
			"config_error":          hd.cfgError(),
			"aliases":               hd.aliasInfo(),
			"unrecordable":          hd.audio.list(),
			"engine":                engineName(cur.StreamSource),
			"tuner_count":           tunerCount,
			"channels_total":        len(hd.channelList()),
			"channels_enabled":      len(hd.streamableChannels()),
			"network":               networkState("eth0"),
			"pump":                  hd.pumpInfo(),
			"learn":                 hd.learnSnapshot(),
			"guide":                 hd.guideStatus(),
			"recorder_streams":      hd.recorderStreams(),
		}
		writeJSON(w, state)
	})

	// The page reports what it does here; it is what makes the box debuggable
	// without a serial console.
	mux.HandleFunc("/api/log", func(w http.ResponseWriter, r *http.Request) {
		msg := r.URL.Query().Get("msg")
		if msg == "" && r.Method == http.MethodPost {
			buf := make([]byte, 4096)
			n, _ := r.Body.Read(buf)
			msg = string(buf[:n])
		}
		if len(msg) > 2000 {
			msg = msg[:2000] + "...(truncated)"
		}
		log.Printf("page: %s", msg)
		w.Header().Set("Content-Type", "text/plain")
		fmt.Fprintln(w, "ok")
	})

	// PVR inventory. The recorder names its own files; this is how we find them
	// (the box clock is often 1970, so names and sizes are more reliable than
	// timestamps).
	mux.HandleFunc("/api/pvr", func(w http.ResponseWriter, r *http.Request) {
		entries, err := os.ReadDir(pvrDir)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		type file struct {
			Name string `json:"name"`
			Size int64  `json:"size"`
			Mod  int64  `json:"mod"`
		}
		var files []file
		var total int64
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".mpg") {
				continue
			}
			info, err := e.Info()
			if err != nil {
				continue
			}
			files = append(files, file{Name: e.Name(), Size: info.Size(),
				Mod: info.ModTime().Unix()})
			total += info.Size()
		}
		writeJSON(w, map[string]any{
			"dir":   pvrDir,
			"count": len(files),
			"total": total,
			"files": files,
		})
	})

	// Control bus. The daemon cannot tune, so it queues work for the page (which
	// polls /api/next) and the page reports the result back to /api/report.
	controlGuard := func(h http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			cur, err := loadConfig(cfgPath)
			if err != nil || (!isLoopback(r) && !cur.Debug) {
				http.Error(w, "control disabled", http.StatusForbidden)
				return
			}
			h(w, r)
		}
	}
	mux.HandleFunc("/api/cmd", controlGuard(func(w http.ResponseWriter, r *http.Request) {
		name := r.URL.Query().Get("cmd")
		if name == "" {
			http.Error(w, "cmd= required", http.StatusBadRequest)
			return
		}
		c := cmds.add(name, r.URL.Query().Get("arg"))
		log.Printf("cmd queued: id=%d %s %s", c.ID, c.Cmd, c.Arg)
		writeJSON(w, c)
	}))
	mux.HandleFunc("/api/next", func(w http.ResponseWriter, r *http.Request) {
		c, ok := cmds.pop()
		if !ok {
			writeJSON(w, map[string]any{"id": 0})
			return
		}
		writeJSON(w, c)
	})
	mux.HandleFunc("/api/report", func(w http.ResponseWriter, r *http.Request) {
		var rep Report
		if err := json.NewDecoder(r.Body).Decode(&rep); err != nil {
			http.Error(w, "bad report", http.StatusBadRequest)
			return
		}
		cmds.report(rep)
		log.Printf("report: id=%d %s ok=%v %s", rep.ID, rep.Cmd, rep.OK, rep.Detail)
		w.Header().Set("Content-Type", "text/plain")
		fmt.Fprintln(w, "ok")
	})

	// Cleanup. The recorder names files record<N>.mpg (plus .mda/.nav metadata);
	// deleting all three is what makes streaming leaks recoverable.
	// Recordings are deleted through the vendor PVR index, never by unlinking.
	// Unlinking leaves a stale index entry, after which the box reuses the name
	// for the next recording and truncates whatever occupies it - which destroyed
	// an owner recording on 2026-11-25. Kept as an explicit refusal rather than
	// removed, so an old client gets a clear answer instead of a 404.
	mux.HandleFunc("/api/pvr_delete", controlGuard(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "unlinking recordings is disabled: delete by index instead", http.StatusGone)
	}))

	// Debug-harness toggle. Reachable from the box itself always (the menu uses
	// it); from the LAN only while the harness is enabled.
	// /api/config writes one setting at a time and validates the whole file, so
	// the on-box menu cannot leave a config the daemon would refuse to load.
	mux.HandleFunc("/api/network", controlGuard(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			writeJSON(w, networkState("eth0"))
			return
		}
		hd.handleNetworkSave(w, r)
	}))

	mux.HandleFunc("/api/config", controlGuard(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "POST only", http.StatusMethodNotAllowed)
			return
		}
		cur := hd.cfg()
		if v := r.URL.Query().Get("max_stream_hours"); v != "" {
			n, err := strconv.Atoi(v)
			if err != nil {
				http.Error(w, "max_stream_hours: not a number", http.StatusBadRequest)
				return
			}
			cur.MaxStreamHours = n
		}
		if v := r.URL.Query().Get("ts_buffer_min"); v != "" {
			n, err := strconv.Atoi(v)
			if err != nil {
				http.Error(w, "ts_buffer_min: not a number", http.StatusBadRequest)
				return
			}
			cur.TSBufferMin = n
		}
		if v := r.URL.Query().Get("rec_pre_pad_min"); v != "" {
			n, err := strconv.Atoi(v)
			if err != nil {
				http.Error(w, "rec_pre_pad_min: not a number", http.StatusBadRequest)
				return
			}
			cur.RecPrePadMin = n
		}
		if v := r.URL.Query().Get("rec_post_pad_min"); v != "" {
			n, err := strconv.Atoi(v)
			if err != nil {
				http.Error(w, "rec_post_pad_min: not a number", http.StatusBadRequest)
				return
			}
			cur.RecPostPadMin = n
		}
		if v := r.URL.Query().Get("rec_sort"); v != "" {
			cur.RecSort = v
		}
		if v := r.URL.Query().Get("rec_group"); v != "" {
			cur.RecGroup = v
		}
		if v := r.URL.Query().Get("rec_view"); v != "" {
			cur.RecView = v
		}
		if v := r.URL.Query().Get("rec_filter"); v != "" {
			cur.RecFilter = v
		}
		if v := r.URL.Query().Get("sched_sort"); v != "" {
			cur.SchedSort = v
		}
		if v := r.URL.Query().Get("sched_view"); v != "" {
			cur.SchedView = v
		}
		if v := r.URL.Query().Get("sched_filter"); v != "" {
			cur.SchedFilter = v
		}
		if v := r.URL.Query().Get("iptv_sort"); v != "" {
			cur.IPTVSort = v
		}
		if v := r.URL.Query().Get("iptv_filter"); v != "" {
			cur.IPTVFilter = v
		}
		if v := r.URL.Query().Get("iptv_view"); v != "" {
			cur.IPTVView = v
		}
		if v := r.URL.Query().Get("weak_signal_threshold"); v != "" {
			n, err := strconv.Atoi(v)
			if err != nil {
				http.Error(w, "weak_signal_threshold: not a number", http.StatusBadRequest)
				return
			}
			cur.WeakSignalThreshold = n
		}
		if v := r.URL.Query().Get("rec_min_free_gb"); v != "" {
			n, err := strconv.Atoi(v)
			if err != nil {
				http.Error(w, "rec_min_free_gb: not a number", http.StatusBadRequest)
				return
			}
			cur.RecMinFreeGB = n
		}
		if v, ok := r.URL.Query()["weather_location"]; ok && len(v) > 0 {
			canon, err := canonicalWeatherLocation(v[0])
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			cur.WeatherLocation = canon
		}
		if err := saveConfig(cfgPath, cur); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		next := hd.cfg()
		writeJSON(w, map[string]any{"ok": true, "max_stream_h": next.MaxStreamHours, "ts_buffer_min": next.TSBufferMin,
			"rec_pre_pad_min": next.RecPrePadMin, "rec_post_pad_min": next.RecPostPadMin,
			"rec_sort": next.RecSort, "rec_group": next.RecGroup, "rec_view": next.RecView,
			"rec_filter": next.RecFilter, "sched_sort": next.SchedSort,
			"sched_view": next.SchedView, "sched_filter": next.SchedFilter,
			"iptv_sort": next.IPTVSort, "iptv_filter": next.IPTVFilter,
			"iptv_view":             next.IPTVView,
			"rec_min_free_gb":       next.RecMinFreeGB,
			"weak_signal_threshold": next.WeakSignalThreshold,
			"weather_location":      next.WeatherLocation})
	}))

	mux.HandleFunc("/api/debug", func(w http.ResponseWriter, r *http.Request) {
		cur, err := loadConfig(cfgPath)
		if err != nil {
			http.Error(w, "config unreadable", http.StatusInternalServerError)
			return
		}
		if !isLoopback(r) && !cur.Debug {
			http.Error(w, "debug harness is off", http.StatusForbidden)
			return
		}
		set, err := strconv.ParseBool(r.URL.Query().Get("enabled"))
		if err != nil {
			writeJSON(w, map[string]any{"debug": cur.Debug, "error": "enabled=0|1 required"})
			return
		}
		cur.Debug = set
		if err := saveConfig(cfgPath, cur); err != nil {
			http.Error(w, "cannot save config", http.StatusInternalServerError)
			return
		}
		log.Printf("debug harness set to %v by %s", set, r.RemoteAddr)
		writeJSON(w, map[string]any{"debug": cur.Debug})
	})

	mux.HandleFunc("/api/cec", controlGuard(func(w http.ResponseWriter, r *http.Request) {
		cur, err := loadConfig(cfgPath)
		if err != nil {
			http.Error(w, "config unreadable", http.StatusInternalServerError)
			return
		}
		set, err := strconv.ParseBool(r.URL.Query().Get("enabled"))
		if err != nil {
			writeJSON(w, map[string]any{"cec": cur.CEC, "error": "enabled=0|1 required"})
			return
		}
		cur.CEC = set
		if err := saveConfig(cfgPath, cur); err != nil {
			http.Error(w, "cannot save config", http.StatusInternalServerError)
			return
		}
		log.Printf("cec bridge set to %v by %s", set, r.RemoteAddr)
		writeJSON(w, map[string]any{"cec": cur.CEC})
	}))

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sw := &statusWriter{ResponseWriter: w, code: 200}
		mux.ServeHTTP(sw, r)
		// The page polls /api/next twice a second; logging that would bury
		// everything else in the file.
		if r.URL.Path == "/api/next" && sw.code == 200 {
			return
		}
		log.Printf("%s %s %d %s", r.Method, r.URL.RequestURI(), sw.code, r.RemoteAddr)
	})

	srv := &http.Server{
		Addr:              fmt.Sprintf(":%d", cfg.HTTPPort),
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
	}

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		<-stop
		log.Printf("shutting down")
		// Stop recorders first: a warm one has no handler to notice we are
		// leaving, and an orphaned recorder keeps writing until the box reboots.
		hd.stopAll()
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		srv.Shutdown(ctx)
	}()

	log.Printf("hdfrd %s listening on :%d (debug=%v)", version, cfg.HTTPPort, cfg.Debug)
	// Bind before the pidfile is written: a failed bind (another daemon still
	// holding the port, typically an old binary after a deploy) must not delete
	// the running daemon's pidfile and leave it unmanageable.
	ln, err := net.Listen("tcp", fmt.Sprintf(":%d", cfg.HTTPPort))
	if err != nil {
		log.Printf("listen failed: %v", err)
		return err
	}
	if err := os.WriteFile(pidPath, []byte(fmt.Sprintf("%d\n", os.Getpid())), 0o644); err != nil {
		log.Printf("warning: cannot write pid file: %v", err)
	}
	defer os.Remove(pidPath)
	if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
		log.Printf("serve failed: %v", err)
		return err
	}
	return nil
}

func serveFile(root, name, ctype string, w http.ResponseWriter) {
	body, err := os.ReadFile(filepath.Join(root, name))
	if err != nil {
		http.Error(w, name+" missing", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", ctype)
	w.Header().Set("Cache-Control", "no-store")
	w.Write(body)
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	json.NewEncoder(w).Encode(v)
}

func isLoopback(r *http.Request) bool {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

type statusWriter struct {
	http.ResponseWriter
	code int
}

func (s *statusWriter) WriteHeader(code int) {
	s.code = code
	s.ResponseWriter.WriteHeader(code)
}

// Unwrap lets http.ResponseController walk through this wrapper to the real
// response - without it, SetWriteDeadline reports "feature not supported".
func (s *statusWriter) Unwrap() http.ResponseWriter { return s.ResponseWriter }

// Hijack passes the connection through for the streaming handler, which writes
// raw TS. Embedding the interface does not promote these methods, so each has to
// be forwarded explicitly.
func (s *statusWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	if h, ok := s.ResponseWriter.(http.Hijacker); ok {
		return h.Hijack()
	}
	return nil, nil, fmt.Errorf("hijacking not supported by %T", s.ResponseWriter)
}

func (s *statusWriter) Flush() {
	if f, ok := s.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}
