package main

// Per-playlist EPG support. Some IPTV playlists advertise an XMLTV guide in
// their #EXTM3U header (url-tvg / x-tvg-url) and tag channels with tvg-id
// values matching that guide's <channel id>. This store fetches and caches
// those guides independently of the DVB guide, decompresses the .xml.gz feeds
// some providers serve, and keeps programmes keyed by tvg-id.

import (
	"bytes"
	"compress/gzip"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	iptvEPGMaxBytes = 64 << 20
	iptvEPGTTL      = 30 * time.Minute
	iptvEPGWait     = 60 * time.Second
)

type iptvEPGState struct {
	url     string
	path    string
	loading bool
	loaded  bool
	err     string
	progs   map[string][]tvhProgramme
	min     int64
	max     int64
	updated time.Time
}

type iptvEPG struct {
	h      *hdhr
	log    *Logger
	dir    string
	client *http.Client

	mu     sync.Mutex
	states map[string]*iptvEPGState
}

func newIPTVEPG(h *hdhr, root string, log *Logger) *iptvEPG {
	dir := filepath.Join(root, "guide")
	_ = os.MkdirAll(dir, 0o755)
	tr := &http.Transport{}
	tlsCfg := &tls.Config{}
	if h != nil && h.guide != nil {
		if pool := loadCABundle(h.guide.caBundlePath()); pool != nil {
			tlsCfg.RootCAs = pool
		} else if clockIsBogus() {
			tlsCfg.InsecureSkipVerify = true
		}
	}
	tr.TLSClientConfig = tlsCfg
	return &iptvEPG{
		h:      h,
		log:    log,
		dir:    dir,
		client: &http.Client{Timeout: iptvEPGWait, Transport: tr},
		states: map[string]*iptvEPGState{},
	}
}

func iptvSafeFilePart(s string) string {
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "playlist"
	}
	return b.String()
}

func indexIPTVEPG(progs []tvhProgramme) (map[string][]tvhProgramme, int64, int64) {
	byID := map[string][]tvhProgramme{}
	var minStart, maxStop int64
	for _, p := range progs {
		if p.ChannelID == "" || p.Start <= 0 {
			continue
		}
		byID[p.ChannelID] = append(byID[p.ChannelID], p)
		if minStart == 0 || p.Start < minStart {
			minStart = p.Start
		}
		if p.Stop > maxStop {
			maxStop = p.Stop
		}
	}
	return byID, minStart, maxStop
}

// ensure makes sure the cached guide for playlist id is loaded if present and
// triggers an asynchronous refresh when it is missing, stale, or changed URL.
func (e *iptvEPG) ensure(id, url string) {
	if e == nil || id == "" {
		return
	}
	e.mu.Lock()
	st := e.states[id]
	if st == nil {
		st = &iptvEPGState{}
		e.states[id] = st
	}
	if strings.TrimSpace(url) == "" {
		st.url = ""
		st.path = ""
		st.loaded = false
		st.loading = false
		st.err = ""
		st.progs = nil
		st.min, st.max = 0, 0
		st.updated = time.Time{}
		e.mu.Unlock()
		return
	}
	path := filepath.Join(e.dir, "iptv-"+iptvSafeFilePart(id)+".xml")
	changed := st.url != url
	if changed {
		st.url = url
		st.path = path
		st.progs = nil
		st.loaded = false
		st.err = ""
		st.updated = time.Time{}
	}
	st.path = path
	needLoad := !st.loaded && !st.loading
	cached := false
	var info os.FileInfo
	var statErr error
	if needLoad {
		info, statErr = os.Stat(path)
		if statErr == nil && info.Size() > 0 {
			cached = true
		}
	}
	needFetch := false
	if needLoad && !cached {
		if !st.loading {
			st.loading = true
			needFetch = true
		}
		e.mu.Unlock()
		if needFetch {
			go e.refresh(id, url)
		}
		return
	}
	if cached {
		// Parse the cache outside the lock.
		st.loading = true
		e.mu.Unlock()
		progs, err := parseXMLTV(path)
		e.mu.Lock()
		cur := e.states[id]
		if cur == st && cur.url == url {
			cur.loading = false
			if err != nil {
				cur.loaded = true
				cur.err = err.Error()
			} else {
				cur.progs, cur.min, cur.max = indexIPTVEPG(progs)
				cur.loaded = true
				cur.err = ""
				cur.updated = info.ModTime()
				if e.log != nil {
					e.log.Printf("iptv-epg: loaded cache for %s (%d programmes)", id, len(progs))
				}
				if time.Since(info.ModTime()) >= iptvEPGTTL && !cur.loading {
					cur.loading = true
					needFetch = true
				}
			}
		}
		e.mu.Unlock()
		if needFetch {
			go e.refresh(id, url)
		}
		return
	}
	// Already loaded in memory: refresh when stale.
	if !st.loading && time.Since(st.updated) >= iptvEPGTTL {
		st.loading = true
		needFetch = true
	}
	e.mu.Unlock()
	if needFetch {
		go e.refresh(id, url)
	}
}

func (e *iptvEPG) refresh(id, url string) {
	err := e.fetchToCache(id, url)
	e.mu.Lock()
	st := e.states[id]
	if st != nil && st.url == url {
		st.loading = false
		if err != nil {
			st.loaded = true
			st.err = err.Error()
		}
	}
	path := ""
	var logURL string
	if st != nil && st.url == url {
		path = st.path
		logURL = st.url
	}
	e.mu.Unlock()
	if err != nil {
		if e.log != nil {
			e.log.Printf("iptv-epg: %s refresh failed: %v", id, err)
		}
		return
	}
	progs, perr := parseXMLTV(path)
	e.mu.Lock()
	st = e.states[id]
	if st != nil && st.url == url {
		if perr != nil {
			st.loaded = true
			st.err = perr.Error()
		} else {
			st.progs, st.min, st.max = indexIPTVEPG(progs)
			st.loaded = true
			st.err = ""
			st.updated = time.Now()
		}
	}
	e.mu.Unlock()
	if perr != nil {
		if e.log != nil {
			e.log.Printf("iptv-epg: %s parse failed: %v", logURL, perr)
		}
		return
	}
	if e.log != nil {
		e.log.Printf("iptv-epg: %s refreshed (%d programmes from %s)", id, len(progs), logURL)
	}
}

func decodeEPGBody(body []byte) ([]byte, error) {
	if len(body) >= 2 && body[0] == 0x1f && body[1] == 0x8b {
		zr, err := gzip.NewReader(bytes.NewReader(body))
		if err != nil {
			return nil, fmt.Errorf("gzip: %w", err)
		}
		defer zr.Close()
		raw, err := io.ReadAll(io.LimitReader(zr, iptvEPGMaxBytes+1))
		if err != nil {
			return nil, fmt.Errorf("gunzip: %w", err)
		}
		if len(raw) > iptvEPGMaxBytes {
			return nil, errors.New("guide too large after decompression")
		}
		return raw, nil
	}
	return body, nil
}

func (e *iptvEPG) fetchToCache(id, url string) error {
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "HDFetchRun/"+version)
	req.Header.Set("Accept", "*/*")
	resp, err := e.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, iptvEPGMaxBytes+1))
	if err != nil {
		return err
	}
	if len(body) > iptvEPGMaxBytes {
		return errors.New("guide too large")
	}
	xmlBody, err := decodeEPGBody(body)
	if err != nil {
		return err
	}
	if err := validateGuide(xmlBody); err != nil {
		return err
	}
	e.mu.Lock()
	st := e.states[id]
	path := ""
	if st != nil {
		path = st.path
	}
	e.mu.Unlock()
	if path == "" {
		return errors.New("no cache path")
	}
	tmp := path + ".tmp"
	if err := writeFileSync(tmp, xmlBody, 0o644); err != nil {
		return fmt.Errorf("write cache: %w", err)
	}
	if err := os.Rename(tmp, path); err != nil {
		os.Remove(tmp)
		return fmt.Errorf("install cache: %w", err)
	}
	return nil
}

func (e *iptvEPG) Get(id string) (map[string][]tvhProgramme, int64, int64, bool, string) {
	if e == nil {
		return nil, 0, 0, false, ""
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	st := e.states[id]
	if st == nil {
		return nil, 0, 0, false, ""
	}
	if !st.loaded && !st.loading && st.url == "" {
		return nil, 0, 0, false, ""
	}
	return st.progs, st.min, st.max, st.loading, st.err
}

func (s *iptvStore) iptvGuideGrid(playlistID string, start, end int64) (out []gridChannel, minStart, maxStop int64, loading bool, epgErr string) {
	s.mu.Lock()
	var ps *iptvPlaylistState
	for _, st := range s.playlists {
		if st.cfg.ID == playlistID {
			ps = st
			break
		}
	}
	if ps == nil {
		s.mu.Unlock()
		return nil, 0, 0, false, "unknown playlist"
	}
	guideURL := ps.guideURL
	chans := append([]*iptvChannel(nil), ps.channels...)
	s.mu.Unlock()

	if s.epg != nil && guideURL != "" {
		s.epg.ensure(playlistID, guideURL)
	}
	var byTVG map[string][]tvhProgramme
	if s.epg != nil && guideURL != "" {
		byTVG, minStart, maxStop, loading, epgErr = s.epg.Get(playlistID)
	}
	hidden := map[string]bool{}
	if s.h != nil {
		for _, k := range s.h.cfg().IPTVHidden {
			hidden[k] = true
		}
	}
	out = make([]gridChannel, 0, len(chans))
	for _, ch := range chans {
		if ch == nil || hidden[ch.Key] {
			continue
		}
		gc := gridChannel{
			Kind:      "iptv",
			Playlist:  playlistID,
			Key:       ch.Key,
			ChannelID: ch.ID,
			TvgID:     ch.TvgID,
			Name:      ch.Name,
			Logo:      ch.LogoCache,
		}
		if ch.TvgID != "" && len(byTVG) > 0 {
			for _, p := range byTVG[ch.TvgID] {
				if p.Stop <= start || p.Start >= end {
					continue
				}
				gc.Programmes = append(gc.Programmes, gridProgramme{
					Title:    p.Title,
					Desc:     trimDesc(p.Desc),
					SubTitle: p.SubTitle,
					Episode:  p.Episode,
					Rating:   p.Rating,
					Image:    p.Image,
					Start:    p.Start,
					Stop:     p.Stop,
				})
			}
		}
		out = append(out, gc)
	}
	return out, minStart, maxStop, loading, epgErr
}

type iptvNowInfo struct {
	Title    string `json:"title"`
	SubTitle string `json:"subtitle,omitempty"`
	Episode  string `json:"episode,omitempty"`
	Desc     string `json:"desc,omitempty"`
	Start    int64  `json:"start"`
	Stop     int64  `json:"stop"`
}

// nowProgramme returns the playlist EPG programme airing right now and the
// next one for an IPTV channel; either may be nil when the playlist has no
// guide, the channel has no tvg-id, or the EPG has no matching entry.
func (s *iptvStore) nowProgramme(channelID string) (*iptvNowInfo, *iptvNowInfo) {
	if s == nil || channelID == "" {
		return nil, nil
	}
	s.mu.Lock()
	var pid, guideURL, tvgID string
	found := false
	for _, ps := range s.playlists {
		for _, ch := range ps.channels {
			if ch != nil && ch.ID == channelID {
				pid, guideURL, tvgID = ps.cfg.ID, ps.guideURL, ch.TvgID
				found = true
				break
			}
		}
		if found {
			break
		}
	}
	s.mu.Unlock()
	if !found || guideURL == "" || tvgID == "" || s.epg == nil {
		return nil, nil
	}
	s.epg.ensure(pid, guideURL)
	byTVG, _, _, _, _ := s.epg.Get(pid)
	if len(byTVG) == 0 {
		return nil, nil
	}
	now := time.Now().Unix()
	var cur, nxt *iptvNowInfo
	var nxtStart int64
	for _, p := range byTVG[tvgID] {
		if strings.TrimSpace(p.Title) == "" {
			continue
		}
		if p.Start <= now && now < p.Stop && cur == nil {
			cur = &iptvNowInfo{Title: p.Title, SubTitle: p.SubTitle, Episode: p.Episode, Desc: trimDesc(p.Desc), Start: p.Start, Stop: p.Stop}
		}
		if p.Start > now && (nxt == nil || p.Start < nxtStart) {
			nxt = &iptvNowInfo{Title: p.Title, SubTitle: p.SubTitle, Episode: p.Episode, Desc: trimDesc(p.Desc), Start: p.Start, Stop: p.Stop}
			nxtStart = p.Start
		}
	}
	return cur, nxt
}

func (s *iptvStore) handleNow(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "GET only", http.StatusMethodNotAllowed)
		return
	}
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		http.Error(w, "id required", http.StatusBadRequest)
		return
	}
	cur, nxt := s.nowProgramme(id)
	writeJSON(w, map[string]any{"ok": true, "programme": cur, "next": nxt})
}
