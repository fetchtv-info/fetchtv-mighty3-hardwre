package main

// Internet TV (IPTV) support: an optional on-box channel page that plays HLS
// streams from one or more M3U playlists. The daemon fetches each playlist,
// parses #EXTINF metadata and per-entry #EXTVLCOPT headers (user-agent,
// referrer, origin), and proxies playlists/segments/keys through itself so the
// webview gets same-origin URLs and every upstream request uses the entry's
// headers. HLS is handled in the page by a bundled hls.js 1.2.0 (the Takin
// Chromium has no native HLS).
//
// Playlists are maintained from the LAN admin page: pre-seeded with the two
// iptv-org Australian feeds, either removable, others addable. An explicit
// empty list stays empty across restarts.

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	defaultIPTVUA     = "Mozilla/5.0 (Linux; FetchTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"
	maxIPTVPlaylistMb = 8
)

type iptvChannel struct {
	ID         string `json:"id"`
	Key        string `json:"key,omitempty"`
	Name       string `json:"name"`
	Group      string `json:"group,omitempty"`
	TvgID      string `json:"tvg_id,omitempty"`
	Logo       string `json:"logo,omitempty"`
	LogoCache  string `json:"logo_cache,omitempty"`
	Quality    string `json:"quality,omitempty"`
	Measured   string `json:"measured,omitempty"`
	Source     string `json:"source,omitempty"`
	GeoBlocked bool   `json:"geo_blocked,omitempty"`
	Not247     bool   `json:"not_247,omitempty"`
	URL        string `json:"-"`
	UserAgent  string `json:"user_agent,omitempty"`
	Referer    string `json:"referer,omitempty"`
	Origin     string `json:"origin,omitempty"`
	HLS        bool   `json:"hls"`
	HLSProbe   bool   `json:"hls_probe,omitempty"`
}

type iptvPlaylistState struct {
	cfg      IPTVPlaylist
	loading  bool
	err      string
	guideURL string // #EXTM3U url-tvg / x-tvg-url, if the playlist advertises one
	channels []*iptvChannel
	updated  time.Time
}

type iptvPlaylistSummary struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	URL      string `json:"url"`
	Loading  bool   `json:"loading"`
	Error    string `json:"error"`
	Count    int    `json:"count"`
	Updated  int64  `json:"updated,omitempty"`
	GuideURL string `json:"guide_url,omitempty"`
}

type iptvStore struct {
	h     *hdhr
	log   *Logger
	root  string
	trans *http.Transport
	sig   []byte

	mu        sync.Mutex
	playlists []*iptvPlaylistState
	byID      map[string]*iptvChannel
	gen       int

	logoDir  string
	logoMu   sync.Mutex
	logoJobs map[string]*logoJob

	tsDir string
	tsMu  sync.Mutex
	ts    map[string]*tsSession

	epg *iptvEPG
}

func newIPTVStore(h *hdhr, root string, log *Logger) *iptvStore {
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	tr := &http.Transport{
		DisableCompression:    true,
		ResponseHeaderTimeout: 20 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
	}
	tlsCfg := &tls.Config{}
	if h.guide != nil {
		if pool := loadCABundle(h.guide.caBundlePath()); pool != nil {
			tlsCfg.RootCAs = pool
		} else if clockIsBogus() {
			tlsCfg.InsecureSkipVerify = true
		}
	}
	tr.TLSClientConfig = tlsCfg
	logoDir := filepath.Join(root, "iptv-logos")
	_ = os.MkdirAll(logoDir, 0o755)
	tsDir := "/mnt/usb1/HDFR/iptv-timeshift"
	if err := os.MkdirAll(tsDir, 0o755); err != nil {
		tsDir = filepath.Join(root, "iptv-timeshift")
		_ = os.MkdirAll(tsDir, 0o755)
	}
	_ = os.RemoveAll(tsDir)
	_ = os.MkdirAll(tsDir, 0o755)
	s := &iptvStore{h: h, log: log, root: root, trans: tr, sig: key, byID: map[string]*iptvChannel{},
		logoDir: logoDir, logoJobs: map[string]*logoJob{}, tsDir: tsDir, ts: map[string]*tsSession{}}
	s.epg = newIPTVEPG(h, root, log)
	s.setPlaylists(effectiveIPTVPlaylists(h.cfg(), configHasIPTVPlaylistsKey(h.cfgPath)))
	return s
}

// configHasIPTVPlaylistsKey reports whether config.json carries an
// iptv_playlists key. Go cannot tell "key absent" from a seeded default after
// unmarshalling into defaultConfig, and an explicit empty list must stay empty
// (the operator removed the pre-seeded playlists) rather than re-seed or add a
// legacy local file on every restart.
func configHasIPTVPlaylistsKey(path string) bool {
	if path == "" {
		return false
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	var keys map[string]json.RawMessage
	if json.Unmarshal(raw, &keys) != nil {
		return false
	}
	_, ok := keys["iptv_playlists"]
	return ok
}

// effectiveIPTVPlaylists is the configured list plus a legacy 0.9.42
// iptv_playlist entry on the first run after upgrading (when config.json has
// no iptv_playlists key yet), so an older custom feed is not silently lost.
// The pre-seeded iptv-org feeds already cover a local au.m3u copy, so that
// file is not added automatically. Once the admin page saves the list,
// removals are final.
func effectiveIPTVPlaylists(cfg Config, explicit bool) []IPTVPlaylist {
	list := append([]IPTVPlaylist(nil), cfg.IPTVPlaylists...)
	if explicit {
		return list
	}
	used := map[string]bool{}
	for _, p := range list {
		used[p.ID] = true
	}
	if src := strings.TrimSpace(cfg.IPTVPlaylist); src != "" {
		dup := false
		for _, p := range list {
			if strings.TrimSpace(p.URL) == src {
				dup = true
				break
			}
		}
		if !dup {
			id := "custom"
			for used[id] {
				id += "x"
			}
			list = append(list, IPTVPlaylist{ID: id, Name: "Custom playlist", URL: src})
			used[id] = true
		}
	}
	return list
}

func (s *iptvStore) setPlaylists(list []IPTVPlaylist) {
	states := make([]*iptvPlaylistState, 0, len(list))
	for _, p := range list {
		p.ID = strings.TrimSpace(p.ID)
		p.Name = strings.TrimSpace(p.Name)
		p.URL = strings.TrimSpace(p.URL)
		states = append(states, &iptvPlaylistState{cfg: p, loading: true})
	}
	s.mu.Lock()
	s.gen++
	gen := s.gen
	s.playlists = states
	s.byID = map[string]*iptvChannel{}
	s.mu.Unlock()
	for _, ps := range states {
		go s.loadPlaylist(ps, gen)
	}
}

// Configs returns the current playlist list in display order (including a
// legacy local playlist on a first run). The admin page saves this back.
func (s *iptvStore) Configs() []IPTVPlaylist {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]IPTVPlaylist, 0, len(s.playlists))
	for _, ps := range s.playlists {
		out = append(out, ps.cfg)
	}
	return out
}

func (s *iptvStore) Reload() {
	cfgs := s.Configs()
	s.setPlaylists(cfgs)
}

func (s *iptvStore) Summaries() []iptvPlaylistSummary {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]iptvPlaylistSummary, 0, len(s.playlists))
	for _, ps := range s.playlists {
		sum := iptvPlaylistSummary{
			ID: ps.cfg.ID, Name: ps.cfg.Name, URL: ps.cfg.URL,
			Loading: ps.loading, Error: ps.err, Count: len(ps.channels),
			GuideURL: ps.guideURL,
		}
		if !ps.updated.IsZero() {
			sum.Updated = ps.updated.Unix()
		}
		out = append(out, sum)
	}
	return out
}

func isHTTPURL(s string) bool {
	return strings.HasPrefix(s, "http://") || strings.HasPrefix(s, "https://")
}

var githubBlobRe = regexp.MustCompile(`^https?://github\.com/([^/]+)/([^/]+)/blob/(.+)$`)

// normalizeIPTVPlaylistURL turns a github.com/<owner>/<repo>/blob/<path> page
// link (what the operator copies from the browser) into the raw file URL the
// daemon can actually fetch. Anything else is returned unchanged.
func normalizeIPTVPlaylistURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if m := githubBlobRe.FindStringSubmatch(raw); m != nil {
		return "https://raw.githubusercontent.com/" + m[1] + "/" + m[2] + "/" + m[3]
	}
	return raw
}

func (s *iptvStore) applyHeaders(req *http.Request, ch *iptvChannel) {
	ua := defaultIPTVUA
	referer, origin := "", ""
	if ch != nil {
		if ch.UserAgent != "" {
			ua = ch.UserAgent
		}
		referer = ch.Referer
		origin = ch.Origin
	}
	req.Header.Set("User-Agent", ua)
	req.Header.Set("Accept", "*/*")
	if referer != "" {
		req.Header.Set("Referer", referer)
	} else {
		req.Header.Del("Referer")
	}
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
}

func (s *iptvStore) fetchTarget(ctx context.Context, ch *iptvChannel, target, rng string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	s.applyHeaders(req, ch)
	if rng != "" {
		req.Header.Set("Range", rng)
	}
	cl := &http.Client{Transport: s.trans}
	cl.CheckRedirect = func(nr *http.Request, via []*http.Request) error {
		if len(via) > 10 {
			return errors.New("too many redirects")
		}
		s.applyHeaders(nr, ch)
		if rng != "" {
			nr.Header.Set("Range", rng)
		}
		return nil
	}
	return cl.Do(req)
}

// fetchTargetRetry fetches target, retrying transient upstream throttling
// (HTTP 429, or 503) a couple of times with a short backoff. Playlist refreshes
// during live IPTV playback hit this path, and a short retry absorbs brief
// rate-limit bursts before the client sees an error.
func (s *iptvStore) fetchTargetRetry(ctx context.Context, ch *iptvChannel, target, rng string) (*http.Response, error) {
	const maxAttempts = 3
	for attempt := 1; ; attempt++ {
		resp, err := s.fetchTarget(ctx, ch, target, rng)
		if err != nil {
			return nil, err
		}
		if (resp.StatusCode != http.StatusTooManyRequests && resp.StatusCode != http.StatusServiceUnavailable) || attempt >= maxAttempts {
			return resp, nil
		}
		delay := retryAfterDelay(resp, attempt)
		if s.log != nil {
			s.log.Printf("iptv: upstream %s for %q; retry %d/%d in %s", resp.Status, ch.Name, attempt, maxAttempts-1, delay)
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		resp.Body.Close()
		if err := sleepContext(ctx, delay); err != nil {
			return nil, err
		}
	}
}

func retryAfterDelay(resp *http.Response, attempt int) time.Duration {
	d := 500 * time.Millisecond * time.Duration(1<<(attempt-1))
	if ra := strings.TrimSpace(resp.Header.Get("Retry-After")); ra != "" {
		if n, err := strconv.Atoi(ra); err == nil {
			if n <= 0 {
				d = 100 * time.Millisecond
			} else {
				d = time.Duration(n) * time.Second
			}
		} else if t, err := http.ParseTime(ra); err == nil {
			if wait := time.Until(t); wait > 0 {
				d = wait
			}
		}
	}
	if d > 5*time.Second {
		d = 5 * time.Second
	}
	if d < 100*time.Millisecond {
		d = 100 * time.Millisecond
	}
	return d
}

func sleepContext(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

func (s *iptvStore) fetchPlaylistData(cfg IPTVPlaylist) (data []byte, base *url.URL, label string, err error) {
	src := normalizeIPTVPlaylistURL(cfg.URL)
	if isHTTPURL(src) {
		label = cfg.URL
		base, _ = url.Parse(src)
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		resp, e := s.fetchTarget(ctx, nil, src, "")
		if e != nil {
			return nil, nil, label, e
		}
		raw, rerr := io.ReadAll(io.LimitReader(resp.Body, maxIPTVPlaylistMb<<20))
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return nil, nil, label, fmt.Errorf("playlist HTTP %s", resp.Status)
		}
		if rerr != nil {
			return nil, nil, label, rerr
		}
		if resp.Request != nil && resp.Request.URL != nil {
			base = resp.Request.URL
		}
		return raw, base, label, nil
	}
	label = "file " + src
	data, err = os.ReadFile(src)
	if f, ferr := url.Parse("file://" + src); ferr == nil {
		base = f
	}
	return data, base, label, err
}

func (s *iptvStore) loadPlaylist(ps *iptvPlaylistState, gen int) {
	cfg := ps.cfg
	src := normalizeIPTVPlaylistURL(cfg.URL)
	var data []byte
	var base *url.URL
	var label string
	var err error
	needNet := isHTTPURL(src) && !isLoopbackURL(src)
	if needNet {
		if !waitForInternet("iptv: playlist "+cfg.Name, s.log, netWaitTimeoutDefault) {
			err = errors.New("network not available")
		} else {
			for attempt := 1; attempt <= 3; attempt++ {
				data, base, label, err = s.fetchPlaylistData(cfg)
				if err == nil {
					break
				}
				s.mu.Lock()
				stale := gen != s.gen
				s.mu.Unlock()
				if stale || attempt == 3 {
					break
				}
				// A fetch can still lose a DNS race right after the network
				// comes up; retry a couple of times before reporting failure.
				time.Sleep(time.Duration(attempt) * 5 * time.Second)
				if !waitForInternet("iptv: playlist "+cfg.Name, s.log, netWaitTimeoutDefault) {
					err = errors.New("network not available")
					break
				}
			}
		}
	} else {
		data, base, label, err = s.fetchPlaylistData(cfg)
	}
	var chans []*iptvChannel
	var guideURL string
	if err == nil {
		chans, guideURL, err = parseIPTVPlaylist(string(data), base)
	}
	if err == nil {
		prefix := cfg.ID + "-c"
		remap := map[string]string{}
		for i, ch := range chans {
			ch.ID = prefix + strconv.Itoa(i)
			oldKey := iptvLegacyChannelKey(cfg.ID, ch)
			ch.Key = iptvChannelKey(cfg.ID, ch)
			if oldKey != ch.Key {
				remap[oldKey] = ch.Key
			}
			ch.LogoCache = iptvLogoURL(ch)
		}
		if s.h != nil {
			s.migrateIPTVKeys(remap)
			resMap := s.h.cfg().IPTVResolutions
			for _, ch := range chans {
				if res, ok := resMap[ch.Key]; ok {
					iptvApplyResolution(ch, res)
				}
			}
		}
	}

	s.mu.Lock()
	if gen != s.gen {
		s.mu.Unlock()
		return
	}
	ps.loading = false
	if err != nil {
		ps.err = err.Error()
		ps.channels = nil
		ps.guideURL = ""
		s.mu.Unlock()
		s.log.Printf("iptv: playlist %q load failed (%s): %v", cfg.Name, cfg.URL, err)
		return
	}
	ps.channels = chans
	ps.guideURL = guideURL
	ps.err = ""
	ps.updated = time.Now()
	byID := map[string]*iptvChannel{}
	for _, st := range s.playlists {
		for _, ch := range st.channels {
			byID[ch.ID] = ch
		}
	}
	s.byID = byID
	s.mu.Unlock()
	s.log.Printf("iptv: playlist %q loaded %d channel(s) from %s", cfg.Name, len(chans), label)
	if guideURL != "" {
		s.log.Printf("iptv: playlist %q advertises guide %s", cfg.Name, guideURL)
	}
	if s.epg != nil {
		s.epg.ensure(cfg.ID, guideURL)
	}
	go s.warmLogos(chans, gen, cfg.Name)
}

var (
	extinfAttrRe        = regexp.MustCompile(`([A-Za-z0-9_-]+)="([^"]*)"`)
	iptvFlagSuffixRe    = regexp.MustCompile(`(?i)\s*\[(geo-blocked|not 24/7)\]\s*$`)
	iptvQualitySuffixRe = regexp.MustCompile(`(?i)\s*\((\d{3,4}[pi])\)\s*$`)
)

func splitEXTINF(rest string) (attrs, name string) {
	inQ := false
	for i := 0; i < len(rest); i++ {
		switch rest[i] {
		case '"':
			inQ = !inQ
		case ',':
			if !inQ {
				return rest[:i], strings.TrimSpace(rest[i+1:])
			}
		}
	}
	return rest, ""
}

// cleanIPTVName strips the trailing "[Geo-blocked]" / "[Not 24/7]" flags and
// "(1080p)" quality marker from a channel name, returning them as fields so
// the page can show badges and offer a filter.
func cleanIPTVName(raw string) (name, quality string, geoBlocked, not247 bool) {
	s := strings.TrimSpace(raw)
	for {
		changed := false
		if m := iptvFlagSuffixRe.FindStringSubmatchIndex(s); m != nil {
			switch strings.ToLower(s[m[2]:m[3]]) {
			case "geo-blocked":
				geoBlocked = true
			case "not 24/7":
				not247 = true
			}
			s = strings.TrimSpace(s[:m[0]])
			changed = true
		} else if m := iptvQualitySuffixRe.FindStringSubmatchIndex(s); m != nil {
			if quality == "" {
				quality = strings.ToLower(s[m[2]:m[3]])
			}
			s = strings.TrimSpace(s[:m[0]])
			changed = true
		}
		if !changed {
			break
		}
	}
	if s == "" {
		s = strings.TrimSpace(raw)
	}
	return s, quality, geoBlocked, not247
}

var iptvChannelKeyRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// iptvChannelKey is a stable per-playlist identity (hash of playlist id, stream
// URL and clean name) so favourites, hidden marks and learned resolutions
// survive playlist reordering, unlike the positional channel ID.
func iptvLegacyChannelKey(playlistID string, ch *iptvChannel) string {
	sum := sha256.Sum256([]byte(playlistID + "\n" + ch.URL + "\n" + ch.Name))
	return hex.EncodeToString(sum[:8])
}

func iptvChannelKey(playlistID string, ch *iptvChannel) string {
	// Strip the query/fragment so rotating stream tokens (Plex's X-Plex-Token
	// changes every time the upstream playlist is regenerated) don't change
	// the channel key and orphan favourites/hidden marks/resolution tags.
	u := ch.URL
	if pu, err := url.Parse(u); err == nil && pu.Host != "" {
		pu.RawQuery = ""
		pu.Fragment = ""
		u = pu.String()
	}
	sum := sha256.Sum256([]byte(playlistID + "\n" + u + "\n" + ch.Name))
	return hex.EncodeToString(sum[:8])
}

// migrateIPTVKeys rewrites stored favourite/hidden keys and resolution tags
// from the old full-URL hash to the query-stripped hash. Called as each
// playlist loads; entries whose token already rotated can't be mapped and are
// left untouched (harmless).
func (s *iptvStore) migrateIPTVKeys(remap map[string]string) {
	if s.h == nil || len(remap) == 0 {
		return
	}
	cfg, err := loadConfig(s.h.cfgPath)
	if err != nil {
		return
	}
	changed := false
	remapList := func(list []string) []string {
		out := make([]string, 0, len(list))
		seen := map[string]bool{}
		for _, k := range list {
			if nk, ok := remap[k]; ok {
				k = nk
				changed = true
			}
			if !seen[k] {
				seen[k] = true
				out = append(out, k)
			}
		}
		return out
	}
	cfg.IPTVFavourites = remapList(cfg.IPTVFavourites)
	cfg.IPTVHidden = remapList(cfg.IPTVHidden)
	for oldKey, newKey := range remap {
		if v, ok := cfg.IPTVResolutions[oldKey]; ok {
			delete(cfg.IPTVResolutions, oldKey)
			if _, exists := cfg.IPTVResolutions[newKey]; !exists {
				cfg.IPTVResolutions[newKey] = v
			}
			changed = true
		}
	}
	if !changed {
		return
	}
	if err := saveConfig(s.h.cfgPath, cfg); err != nil {
		s.log.Printf("iptv: key migration save failed: %v", err)
		return
	}
	s.log.Printf("iptv: migrated %d channel key(s)", len(remap))
}

func parseIPTVResolution(s string) (w, h int, ok bool) {
	i := strings.IndexAny(strings.ToLower(s), "x")
	if i <= 0 || i == len(s)-1 {
		return 0, 0, false
	}
	w, err1 := strconv.Atoi(s[:i])
	h, err2 := strconv.Atoi(s[i+1:])
	if err1 != nil || err2 != nil || w <= 0 || h <= 0 || w > 16384 || h > 16384 {
		return 0, 0, false
	}
	return w, h, true
}

// iptvQualityFromHeight turns an observed frame height into the channel
// quality tag: 720p or 1080p only. Anything below 720p is left untagged.
func iptvQualityFromHeight(h int) string {
	if h >= 1000 {
		return "1080p"
	}
	if h >= 700 {
		return "720p"
	}
	return ""
}

func iptvApplyResolution(ch *iptvChannel, res string) {
	w, h, ok := parseIPTVResolution(res)
	if !ok {
		return
	}
	ch.Measured = strconv.Itoa(w) + "x" + strconv.Itoa(h)
	ch.Quality = iptvQualityFromHeight(h)
}

func nonNilStrings(list []string) []string {
	if list == nil {
		return []string{}
	}
	return list
}

func toggleIPTVKey(list []string, key string, on bool) []string {
	out := make([]string, 0, len(list)+1)
	seen := false
	for _, k := range list {
		if k == key {
			if on && !seen {
				out = append(out, k)
				seen = true
			}
			continue
		}
		out = append(out, k)
	}
	if on && !seen {
		out = append(out, key)
	}
	return out
}

func (s *iptvStore) hasKey(key string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, ps := range s.playlists {
		for _, ch := range ps.channels {
			if ch.Key == key {
				return true
			}
		}
	}
	return false
}

func (s *iptvStore) applyStoredResolution(key, res string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, ps := range s.playlists {
		for _, ch := range ps.channels {
			if ch.Key == key {
				iptvApplyResolution(ch, res)
			}
		}
	}
}

// iptvSourceLabel returns scheme://host/path for the Info panel: enough to
// identify the upstream without exposing any query token in the stream URL.
func iptvSourceLabel(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return ""
	}
	return u.Scheme + "://" + u.Host + u.Path
}

func isHLSURL(raw string) bool {
	l := strings.ToLower(raw)
	if i := strings.IndexByte(l, '?'); i >= 0 {
		l = l[:i]
	}
	return strings.Contains(l, ".m3u8") || strings.Contains(l, ".m3u")
}

// hasDirectMediaExt reports whether the URL path clearly names a direct media
// file (rather than an extensionless endpoint that may redirect to an HLS
// playlist). Used only to decide whether a non-.m3u8 channel should be tried
// with hls.js first and fall back to a direct <video> if it is not a playlist.
func hasDirectMediaExt(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	base := strings.ToLower(path.Base(u.Path))
	for _, ext := range []string{
		".mp4", ".m4v", ".webm", ".mkv", ".avi", ".mov", ".ts", ".mpeg", ".mpg",
		".flv", ".mp3", ".aac", ".ogg", ".oga", ".wav", ".m4a",
	} {
		if strings.HasSuffix(base, ext) {
			return true
		}
	}
	return false
}

func resolveIPTVURL(base *url.URL, ref string) (string, error) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return "", errors.New("empty url")
	}
	u, err := url.Parse(ref)
	if err != nil {
		return "", err
	}
	if base != nil {
		u = base.ResolveReference(u)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", fmt.Errorf("unsupported scheme %q", u.Scheme)
	}
	return u.String(), nil
}

func parseIPTVPlaylist(text string, base *url.URL) ([]*iptvChannel, string, error) {
	text = strings.TrimPrefix(text, "\uFEFF")
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	var out []*iptvChannel
	var guideURL string
	var name, group, logo, ua, referer, origin, tvgID string
	reset := func() {
		name, group, logo, ua, referer, origin, tvgID = "", "", "", "", "", "", ""
	}
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		low := strings.ToLower(line)
		switch {
		case strings.HasPrefix(low, "#extm3u"):
			attrs := line[len("#extm3u"):]
			for _, m := range extinfAttrRe.FindAllStringSubmatch(attrs, -1) {
				k := strings.ToLower(m[1])
				if (k == "url-tvg" || k == "x-tvg-url" || k == "tvg-url") && strings.TrimSpace(m[2]) != "" && guideURL == "" {
					guideURL = strings.TrimSpace(m[2])
				}
			}
		case strings.HasPrefix(low, "#extinf:"):
			rest := line[len("#extinf:"):]
			attrs, nm := splitEXTINF(rest)
			name = nm
			for _, m := range extinfAttrRe.FindAllStringSubmatch(attrs, -1) {
				switch strings.ToLower(m[1]) {
				case "tvg-logo":
					logo = m[2]
				case "group-title":
					group = m[2]
				case "tvg-id":
					tvgID = strings.TrimSpace(m[2])
				}
			}
		case strings.HasPrefix(low, "#extvlcopt:"):
			kv := strings.TrimSpace(line[len("#extvlcopt:"):])
			eq := strings.IndexByte(kv, '=')
			if eq <= 0 {
				continue
			}
			k := strings.ToLower(strings.TrimSpace(kv[:eq]))
			v := strings.Trim(strings.TrimSpace(kv[eq+1:]), `"`)
			switch k {
			case "http-user-agent":
				ua = v
			case "http-referrer", "http-referer":
				referer = v
			case "http-origin":
				origin = v
			}
		case strings.HasPrefix(low, "#extgrp:"):
			group = strings.TrimSpace(line[len("#extgrp:"):])
		case strings.HasPrefix(low, "#"):
			// Other tags (#EXTM3U, #EXTVLCOPT for unsupported options, ...).
		default:
			abs, err := resolveIPTVURL(base, line)
			if err != nil {
				reset()
				continue
			}
			nm := name
			if nm == "" {
				if u, uerr := url.Parse(abs); uerr == nil {
					nm = path.Base(u.Path)
					if nm == "" || nm == "." || nm == "/" {
						nm = u.Host
					}
				} else {
					nm = abs
				}
			}
			cleanName, quality, geoBlocked, not247 := cleanIPTVName(nm)
			hls := isHLSURL(abs)
			out = append(out, &iptvChannel{
				Name:       cleanName,
				Group:      group,
				TvgID:      tvgID,
				Logo:       logo,
				Quality:    quality,
				Source:     iptvSourceLabel(abs),
				GeoBlocked: geoBlocked,
				Not247:     not247,
				URL:        abs,
				UserAgent:  ua,
				Referer:    referer,
				Origin:     origin,
				HLS:        hls,
				HLSProbe:   !hls && !hasDirectMediaExt(abs),
			})
			reset()
		}
	}
	if guideURL != "" {
		if abs, err := resolveIPTVURL(base, guideURL); err == nil {
			guideURL = abs
		} else {
			guideURL = ""
		}
	}
	return out, guideURL, nil
}

func (s *iptvStore) signToken(raw string) string {
	b := base64.RawURLEncoding.EncodeToString([]byte(raw))
	m := hmac.New(sha256.New, s.sig)
	m.Write([]byte(raw))
	sig := base64.RawURLEncoding.EncodeToString(m.Sum(nil)[:16])
	return b + "." + sig
}

func (s *iptvStore) verifyToken(tok string) (string, error) {
	i := strings.LastIndexByte(tok, '.')
	if i <= 0 || i == len(tok)-1 {
		return "", errors.New("malformed token")
	}
	raw, err := base64.RawURLEncoding.DecodeString(tok[:i])
	if err != nil || len(raw) == 0 || len(raw) > 8192 {
		return "", errors.New("bad token payload")
	}
	got, err := base64.RawURLEncoding.DecodeString(tok[i+1:])
	if err != nil {
		return "", errors.New("bad token signature")
	}
	m := hmac.New(sha256.New, s.sig)
	m.Write(raw)
	want := m.Sum(nil)[:16]
	if subtle.ConstantTimeCompare(got, want) != 1 {
		return "", errors.New("bad token signature")
	}
	u, err := url.Parse(string(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return "", errors.New("bad token url")
	}
	return string(raw), nil
}

func (s *iptvStore) rewritePlaylist(body []byte, base *url.URL, chID string) []byte {
	text := strings.ReplaceAll(string(body), "\r\n", "\n")
	lines := strings.Split(text, "\n")
	out := make([]string, 0, len(lines))
	uriRe := regexp.MustCompile(`URI="([^"]*)"`)
	prefix := "/api/iptv/f/" + url.PathEscape(chID) + "?u="
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			out = append(out, line)
			continue
		}
		if strings.HasPrefix(trimmed, "#") {
			if strings.Contains(line, `URI="`) {
				line = uriRe.ReplaceAllStringFunc(line, func(m string) string {
					sm := uriRe.FindStringSubmatch(m)
					if len(sm) < 2 {
						return m
					}
					u := sm[1]
					if u == "" || strings.HasPrefix(u, "data:") || strings.HasPrefix(u, "skd:") {
						return m
					}
					abs, err := resolveIPTVURL(base, u)
					if err != nil {
						return m
					}
					return `URI="` + prefix + url.QueryEscape(s.signToken(abs)) + `"`
				})
			}
			out = append(out, line)
			continue
		}
		abs, err := resolveIPTVURL(base, trimmed)
		if err != nil {
			out = append(out, line)
			continue
		}
		out = append(out, prefix+url.QueryEscape(s.signToken(abs)))
	}
	return []byte(strings.Join(out, "\n"))
}

func (s *iptvStore) handleList(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, map[string]any{"ok": true, "playlists": s.Summaries()})
}

func (s *iptvStore) handlePlaylist(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimPrefix(r.URL.Path, "/api/iptv/p/")
	id = strings.Trim(id, "/")
	if id == "" || strings.Contains(id, "/") {
		http.NotFound(w, r)
		return
	}
	retry := r.URL.Query().Get("retry") != ""
	s.mu.Lock()
	var ps *iptvPlaylistState
	for _, st := range s.playlists {
		if st.cfg.ID == id {
			ps = st
			break
		}
	}
	if ps == nil {
		s.mu.Unlock()
		http.Error(w, "unknown playlist", http.StatusNotFound)
		return
	}
	startRetry := false
	gen := s.gen
	if retry && !ps.loading && (ps.err != "" || len(ps.channels) == 0) {
		ps.loading = true
		ps.err = ""
		startRetry = true
	}
	out := map[string]any{
		"ok":        true,
		"id":        ps.cfg.ID,
		"name":      ps.cfg.Name,
		"url":       ps.cfg.URL,
		"loading":   ps.loading,
		"error":     ps.err,
		"guide_url": ps.guideURL,
	}
	if !ps.updated.IsZero() {
		out["updated"] = ps.updated.Unix()
	}
	chans := make([]*iptvChannel, len(ps.channels))
	copy(chans, ps.channels)
	out["channels"] = chans
	s.mu.Unlock()
	if startRetry {
		go s.loadPlaylist(ps, gen)
	}
	writeJSON(w, out)
}

func (s *iptvStore) handleFetch(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "GET only", http.StatusMethodNotAllowed)
		return
	}
	id := strings.TrimPrefix(r.URL.Path, "/api/iptv/f/")
	id = strings.Trim(id, "/")
	if id == "" || strings.Contains(id, "/") {
		http.NotFound(w, r)
		return
	}
	s.mu.Lock()
	ch := s.byID[id]
	s.mu.Unlock()
	if ch == nil {
		http.Error(w, "unknown channel", http.StatusNotFound)
		return
	}
	target := ch.URL
	tok := r.URL.Query().Get("u")
	if tok != "" {
		raw, err := s.verifyToken(tok)
		if err != nil {
			http.Error(w, "bad stream token", http.StatusForbidden)
			return
		}
		target = raw
	} else if sess := s.getTSSession(ch.ID); sess != nil {
		// hls.js reloads the same base playlist URL for live refreshes; once a
		// timeshift session owns this channel, always answer from its ring.
		sess.servePlaylist(w, r)
		return
	}
	resp, err := s.fetchTargetRetry(r.Context(), ch, target, r.Header.Get("Range"))
	if err != nil {
		s.log.Printf("iptv: fetch %s (%s) failed: %v", ch.Name, id, err)
		http.Error(w, "upstream unavailable", http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	ct := strings.ToLower(resp.Header.Get("Content-Type"))
	finalURL := resp.Request.URL
	lowerPath := strings.ToLower(finalURL.Path)
	isPlaylist := strings.Contains(ct, "mpegurl") || strings.HasSuffix(lowerPath, ".m3u8") || strings.HasSuffix(lowerPath, ".m3u")

	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		for _, hdr := range []string{"Content-Type", "Retry-After"} {
			if v := resp.Header.Get(hdr); v != "" {
				w.Header().Set(hdr, v)
			}
		}
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(resp.StatusCode)
		if r.Method != http.MethodHead {
			_, _ = io.Copy(w, io.LimitReader(resp.Body, 64<<10))
		}
		return
	}
	if isPlaylist {
		body, err := io.ReadAll(io.LimitReader(resp.Body, maxIPTVPlaylistMb<<20))
		if err != nil {
			http.Error(w, "upstream read failed", http.StatusBadGateway)
			return
		}
		if tok == "" {
			s.cleanupTS()
			if sess, ok := s.startTSSession(ch, finalURL, body); ok && sess != nil {
				if r.Method == http.MethodHead {
					w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
					w.Header().Set("Cache-Control", "no-store")
					w.WriteHeader(http.StatusOK)
					return
				}
				sess.servePlaylist(w, r)
				return
			}
		}
		out := s.rewritePlaylist(body, finalURL, ch.ID)
		w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = w.Write(out)
		}
		return
	}
	for _, hdr := range []string{"Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"} {
		if v := resp.Header.Get(hdr); v != "" {
			w.Header().Set(hdr, v)
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(resp.StatusCode)
	if r.Method != http.MethodHead {
		_, _ = io.Copy(w, resp.Body)
	}
}

/* ---------- admin page playlist management -------------------------------- */

func (s *iptvStore) newPlaylistID(used map[string]bool) string {
	for i := 0; i < 100; i++ {
		b := make([]byte, 4)
		if _, err := rand.Read(b); err != nil {
			continue
		}
		id := "p" + hex.EncodeToString(b)
		if !used[id] {
			return id
		}
	}
	for n := 0; ; n++ {
		id := "p" + strconv.Itoa(n)
		if !used[id] {
			return id
		}
	}
}

func (h *hdhr) handleUIIPTVPlaylists(w http.ResponseWriter, r *http.Request) {
	if h.iptv == nil {
		http.Error(w, "iptv not ready", http.StatusServiceUnavailable)
		return
	}
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, map[string]any{"ok": true, "playlists": h.iptv.Summaries()})
	case http.MethodPost:
		var req struct {
			Playlists []struct {
				ID   string `json:"id"`
				Name string `json:"name"`
				URL  string `json:"url"`
			} `json:"playlists"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 128<<10)).Decode(&req); err != nil {
			http.Error(w, "bad json: "+err.Error(), http.StatusBadRequest)
			return
		}
		existing := map[string]IPTVPlaylist{}
		for _, p := range h.iptv.Configs() {
			existing[p.ID] = p
		}
		used := map[string]bool{}
		out := make([]IPTVPlaylist, 0, len(req.Playlists))
		for i, in := range req.Playlists {
			name := strings.TrimSpace(in.Name)
			src := strings.TrimSpace(in.URL)
			if name == "" {
				http.Error(w, fmt.Sprintf("playlist %d: name is required", i+1), http.StatusBadRequest)
				return
			}
			if src == "" {
				http.Error(w, fmt.Sprintf("playlist %d: URL is required", i+1), http.StatusBadRequest)
				return
			}
			id := strings.TrimSpace(in.ID)
			if _, ok := existing[id]; !ok || used[id] {
				id = h.iptv.newPlaylistID(used)
			}
			used[id] = true
			out = append(out, IPTVPlaylist{ID: id, Name: name, URL: src})
		}
		cur := h.cfg()
		cur.IPTVPlaylists = out
		if err := saveConfig(h.cfgPath, cur); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		h.iptv.setPlaylists(out)
		h.log.Printf("ui: %d Internet TV playlist(s) saved", len(out))
		writeJSON(w, map[string]any{"ok": true, "playlists": h.iptv.Summaries()})
	default:
		http.Error(w, "GET or POST only", http.StatusMethodNotAllowed)
	}
}

func (h *hdhr) handleUIIPTVReload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	if h.iptv == nil {
		http.Error(w, "iptv not ready", http.StatusServiceUnavailable)
		return
	}
	h.iptv.Reload()
	h.log.Printf("ui: Internet TV playlists reload requested")
	writeJSON(w, map[string]any{"ok": true, "playlists": h.iptv.Summaries()})
}

/* ---------- favourites, hidden marks and learned resolutions -------------- */

func (h *hdhr) handleIPTVMark(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	if h.iptv == nil {
		http.Error(w, "iptv not ready", http.StatusServiceUnavailable)
		return
	}
	var req struct {
		Key       string `json:"key"`
		Favourite *bool  `json:"favourite"`
		Hidden    *bool  `json:"hidden"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&req); err != nil {
		http.Error(w, "bad json: "+err.Error(), http.StatusBadRequest)
		return
	}
	key := strings.TrimSpace(req.Key)
	if !iptvChannelKeyRe.MatchString(key) {
		http.Error(w, "invalid channel key", http.StatusBadRequest)
		return
	}
	if req.Favourite == nil && req.Hidden == nil {
		http.Error(w, "favourite or hidden required", http.StatusBadRequest)
		return
	}
	if !h.iptv.hasKey(key) {
		http.Error(w, "unknown channel", http.StatusNotFound)
		return
	}
	cur := h.cfg()
	if req.Favourite != nil {
		cur.IPTVFavourites = toggleIPTVKey(cur.IPTVFavourites, key, *req.Favourite)
	}
	if req.Hidden != nil {
		cur.IPTVHidden = toggleIPTVKey(cur.IPTVHidden, key, *req.Hidden)
	}
	if err := saveConfig(h.cfgPath, cur); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	fav, hid := false, false
	for _, k := range cur.IPTVFavourites {
		if k == key {
			fav = true
		}
	}
	for _, k := range cur.IPTVHidden {
		if k == key {
			hid = true
		}
	}
	h.log.Printf("iptv: mark key=%s favourite=%t hidden=%t", key, fav, hid)
	writeJSON(w, map[string]any{
		"ok": true, "key": key,
		"favourites": nonNilStrings(cur.IPTVFavourites),
		"hidden":     nonNilStrings(cur.IPTVHidden),
	})
}

func (h *hdhr) handleIPTVResolution(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	if h.iptv == nil {
		http.Error(w, "iptv not ready", http.StatusServiceUnavailable)
		return
	}
	var req struct {
		Key    string `json:"key"`
		Width  int    `json:"width"`
		Height int    `json:"height"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&req); err != nil {
		http.Error(w, "bad json: "+err.Error(), http.StatusBadRequest)
		return
	}
	key := strings.TrimSpace(req.Key)
	if !iptvChannelKeyRe.MatchString(key) {
		http.Error(w, "invalid channel key", http.StatusBadRequest)
		return
	}
	if req.Width < 1 || req.Height < 1 || req.Width > 16384 || req.Height > 16384 {
		http.Error(w, "resolution out of range", http.StatusBadRequest)
		return
	}
	if !h.iptv.hasKey(key) {
		http.Error(w, "unknown channel", http.StatusNotFound)
		return
	}
	res := strconv.Itoa(req.Width) + "x" + strconv.Itoa(req.Height)
	cur := h.cfg()
	if cur.IPTVResolutions == nil {
		cur.IPTVResolutions = map[string]string{}
	}
	cur.IPTVResolutions[key] = res
	if err := saveConfig(h.cfgPath, cur); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	h.iptv.applyStoredResolution(key, res)
	qual := iptvQualityFromHeight(req.Height)
	h.log.Printf("iptv: resolution key=%s %s -> %s", key, res, qual)
	writeJSON(w, map[string]any{
		"ok": true, "key": key, "width": req.Width, "height": req.Height,
		"measured": res, "quality": qual,
	})
}
