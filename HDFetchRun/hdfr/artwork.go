package main

// TVmaze artwork lookup for recorded shows.
//
// Show names are looked up against https://api.tvmaze.com/search/shows?q=...
// and only accepted when the normalised name matches a result exactly, so a
// fuzzy hit cannot put the wrong poster on a recording. Images are cached on
// the SATA disk under <root>/artwork with an index.json; the recordings page
// gets an /api/artwork?show=... URL when found and falls back to the guide
// image / channel logo / initials otherwise. Lookups run in the background and
// negative results are cached for 6 hours so a missing show is not re-queried
// on every poll.

import (
	"crypto/sha1"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"
)

const tvmazeSearch = "https://api.tvmaze.com/search/shows?q="

type artEntry struct {
	Key       string `json:"key"`
	Name      string `json:"name"`
	Found     bool   `json:"found"`
	TVMazeID  int    `json:"tvmaze_id,omitempty"`
	File      string `json:"file,omitempty"`
	CheckedAt int64  `json:"checked_at"`
}

type artStore struct {
	h       *hdhr
	dir     string
	idxPath string
	client  *http.Client

	mu       sync.Mutex
	entries  map[string]*artEntry
	inflight map[string]bool
}

func newArtStore(h *hdhr, root string) *artStore {
	dir := filepath.Join(root, "artwork")
	_ = os.MkdirAll(dir, 0o755)
	tr := &http.Transport{}
	tlsCfg := &tls.Config{}
	if h.guide != nil {
		if pool := loadCABundle(h.guide.caBundlePath()); pool != nil {
			tlsCfg.RootCAs = pool
		} else if clockIsBogus() {
			tlsCfg.InsecureSkipVerify = true
		}
	}
	tr.TLSClientConfig = tlsCfg
	a := &artStore{
		h:        h,
		dir:      dir,
		idxPath:  filepath.Join(dir, "index.json"),
		client:   &http.Client{Timeout: 9 * time.Second, Transport: tr},
		entries:  map[string]*artEntry{},
		inflight: map[string]bool{},
	}
	if raw, err := os.ReadFile(a.idxPath); err == nil {
		var list []*artEntry
		if json.Unmarshal(raw, &list) == nil {
			for _, e := range list {
				if e != nil && e.Key != "" {
					a.entries[e.Key] = e
				}
			}
		}
	}
	return a
}

// normShow folds case/punctuation/whitespace for stable keys and exact matches.
func normShow(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	var b strings.Builder
	lastSpace := false
	for _, r := range s {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			b.WriteRune(r)
			lastSpace = false
		} else if !lastSpace && b.Len() > 0 {
			b.WriteByte(' ')
			lastSpace = true
		}
	}
	return strings.TrimSpace(b.String())
}

func artKey(name string) string { return normShow(name) }

func (a *artStore) saveLocked() {
	_ = os.MkdirAll(a.dir, 0o755)
	list := make([]*artEntry, 0, len(a.entries))
	for _, e := range a.entries {
		list = append(list, e)
	}
	raw, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return
	}
	tmp := a.idxPath + ".tmp"
	if os.WriteFile(tmp, append(raw, '\n'), 0o644) == nil {
		_ = os.Rename(tmp, a.idxPath)
	}
}

// urlFor returns a local /api/artwork URL when the show's image is cached,
// otherwise kicks off a background lookup and returns "".
func (a *artStore) urlFor(name string) string {
	key := artKey(name)
	if key == "" {
		return ""
	}
	a.mu.Lock()
	e := a.entries[key]
	found := e != nil && e.Found && e.File != ""
	var ver string
	if found {
		// Version the URL by the cached file name so a refreshed image (e.g.
		// switching original -> medium) is not hidden by browser cache.
		ver = strings.TrimSuffix(e.File, filepath.Ext(e.File))
		if len(ver) > 10 {
			ver = ver[:10]
		}
	}
	a.mu.Unlock()
	if found {
		return "/api/artwork?show=" + url.QueryEscape(name) + "&v=" + ver
	}
	a.ensure(name)
	return ""
}

func (a *artStore) ensure(name string) {
	key := artKey(name)
	if key == "" {
		return
	}
	now := time.Now().Unix()
	a.mu.Lock()
	if e := a.entries[key]; e != nil {
		if e.Found {
			a.mu.Unlock()
			return
		}
		if now-e.CheckedAt < 6*3600 {
			a.mu.Unlock()
			return
		}
	}
	if a.inflight[key] {
		a.mu.Unlock()
		return
	}
	a.inflight[key] = true
	a.mu.Unlock()
	go func() {
		defer func() {
			a.mu.Lock()
			delete(a.inflight, key)
			a.mu.Unlock()
		}()
		a.fetch(name, key)
	}()
}

type tvmazeShow struct {
	ID    int    `json:"id"`
	Name  string `json:"name"`
	Image *struct {
		Medium   string `json:"medium"`
		Original string `json:"original"`
	} `json:"image"`
}

type tvmazeResult struct {
	Score float64    `json:"score"`
	Show  tvmazeShow `json:"show"`
}

func (a *artStore) fetch(name, key string) {
	now := time.Now().Unix()
	entry := &artEntry{Key: key, Name: name, CheckedAt: now}
	a.h.log.Printf("artwork: lookup %q", name)
	// Network/HTTP failures are retried after 10 minutes rather than being
	// treated as a 6-hour negative result.
	retryLater := func() {
		entry.CheckedAt = time.Now().Unix() - (6*3600 - 600)
		a.storeEntry(entry)
	}

	req, err := http.NewRequest(http.MethodGet, tvmazeSearch+url.QueryEscape(name), nil)
	if err != nil {
		retryLater()
		return
	}
	req.Header.Set("User-Agent", "HDFR/0.9 (FetchTV M616T)")
	req.Header.Set("Accept", "application/json")
	resp, err := a.client.Do(req)
	if err != nil {
		a.h.log.Printf("artwork: %q search failed: %v", name, err)
		retryLater()
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		a.h.log.Printf("artwork: %q search status %s", name, resp.Status)
		retryLater()
		return
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		retryLater()
		return
	}
	var results []tvmazeResult
	if err := json.Unmarshal(raw, &results); err != nil {
		a.h.log.Printf("artwork: %q bad json: %v", name, err)
		retryLater()
		return
	}
	target := normShow(name)
	var hit *tvmazeShow
	for i := range results {
		if normShow(results[i].Show.Name) == target {
			hit = &results[i].Show
			break
		}
	}
	if hit == nil || hit.Image == nil {
		a.h.log.Printf("artwork: %q no exact match (%d results)", name, len(results))
		a.storeEntry(entry)
		return
	}
	// Medium (TVmaze thumbnails) is plenty for our 272×224 / 164×94 / 82×44
	// boxes and decodes far faster on the box than the multi-megapixel
	// original, which made grid/list redraws feel sluggish.
	imgURL := hit.Image.Medium
	if imgURL == "" {
		imgURL = hit.Image.Original
	}
	if imgURL == "" {
		a.storeEntry(entry)
		return
	}
	img, err := http.NewRequest(http.MethodGet, imgURL, nil)
	if err != nil {
		retryLater()
		return
	}
	img.Header.Set("User-Agent", "HDFR/0.9 (FetchTV M616T)")
	iresp, err := a.client.Do(img)
	if err != nil {
		a.h.log.Printf("artwork: %q image failed: %v", name, err)
		retryLater()
		return
	}
	defer iresp.Body.Close()
	if iresp.StatusCode != http.StatusOK {
		retryLater()
		return
	}
	data, err := io.ReadAll(io.LimitReader(iresp.Body, 6<<20+1))
	if err != nil || len(data) == 0 || len(data) > 6<<20 {
		retryLater()
		return
	}
	ext := ".jpg"
	ct := strings.ToLower(iresp.Header.Get("Content-Type"))
	switch {
	case strings.Contains(ct, "png"):
		ext = ".png"
	case strings.Contains(ct, "webp"):
		ext = ".webp"
	}
	sum := sha1.Sum([]byte(key))
	fname := hex.EncodeToString(sum[:]) + ext
	full := filepath.Join(a.dir, fname)
	tmp := full + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		a.h.log.Printf("artwork: %q write failed: %v", name, err)
		retryLater()
		return
	}
	if err := os.Rename(tmp, full); err != nil {
		retryLater()
		return
	}
	entry.Found = true
	entry.TVMazeID = hit.ID
	entry.File = fname
	a.h.log.Printf("artwork: %q matched tvmaze id=%d file=%s (%d bytes)", name, hit.ID, fname, len(data))
	a.storeEntry(entry)
}

func (a *artStore) storeEntry(e *artEntry) {
	a.mu.Lock()
	a.entries[e.Key] = e
	a.saveLocked()
	a.mu.Unlock()
}

func (a *artStore) lookup(name string) *artEntry {
	key := artKey(name)
	if key == "" {
		return nil
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if e := a.entries[key]; e != nil {
		c := *e
		return &c
	}
	return nil
}

func (h *hdhr) registerArtwork(mux *http.ServeMux) {
	mux.HandleFunc("/api/artwork", func(w http.ResponseWriter, r *http.Request) {
		name := r.URL.Query().Get("show")
		if name == "" {
			http.NotFound(w, r)
			return
		}
		if h.art == nil {
			http.NotFound(w, r)
			return
		}
		e := h.art.lookup(name)
		if e == nil || !e.Found || e.File == "" {
			// Trigger a background lookup on an explicit request too.
			h.art.ensure(name)
			http.NotFound(w, r)
			return
		}
		full := filepath.Join(h.art.dir, filepath.Base(e.File))
		if _, err := os.Stat(full); err != nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Cache-Control", "public, max-age=86400")
		http.ServeFile(w, r, full)
	})
}
