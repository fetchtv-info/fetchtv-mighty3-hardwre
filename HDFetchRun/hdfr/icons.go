package main

// Channel logos for the menu's "Viewing live" card.
//
// The XMLTV guide carries <channel><icon src="..."/></channel> logos. The box's
// old browser cannot be relied on to fetch xmltv.net directly (old CA store,
// remote latency), so icons are fetched by the daemon through the same CA
// bundle the guide download uses and cached under <root>/icons.

import (
	"crypto/sha1"
	"crypto/tls"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

type guideIconCache struct {
	mu     sync.Mutex
	path   string
	size   int64
	mod    time.Time
	icons  map[int]string
	missAt map[string]time.Time // url -> last failed fetch (negative cache)
}

var guideIcons guideIconCache

// lcnIcons returns the guide's LCN -> icon URL map, re-parsing only when the
// guide file changes.
func (c *guideIconCache) lcnIcons(path string) map[int]string {
	c.mu.Lock()
	defer c.mu.Unlock()
	info, err := os.Stat(path)
	if err != nil {
		return c.icons
	}
	if c.icons != nil && c.path == path && c.size == info.Size() && c.mod.Equal(info.ModTime()) {
		return c.icons
	}
	icons, err := parseGuideChannelIcons(path)
	if err != nil {
		return c.icons
	}
	c.path, c.size, c.mod, c.icons = path, info.Size(), info.ModTime(), icons
	return icons
}

func parseGuideChannelIcons(path string) (map[int]string, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	dec := xml.NewDecoder(f)
	icons := make(map[int]string)
	var (
		inChannel bool
		lcn       int
		icon      string
	)
	for {
		tok, err := dec.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, err
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "channel":
				inChannel, lcn, icon = true, 0, ""
			case "lcn":
				if inChannel {
					var s string
					if err := dec.DecodeElement(&s, &t); err == nil {
						lcn, _ = strconv.Atoi(strings.TrimSpace(s))
					}
				}
			case "icon":
				if inChannel {
					for _, a := range t.Attr {
						if a.Name.Local == "src" {
							icon = strings.TrimSpace(a.Value)
						}
					}
				}
			case "programme":
				return icons, nil
			}
		case xml.EndElement:
			if t.Name.Local == "channel" && inChannel {
				if lcn > 0 && icon != "" {
					icons[lcn] = icon
				}
				inChannel = false
			}
		}
	}
	return icons, nil
}

// iconURLFor returns the guide icon for lcn, falling back to the other LCNs of
// the same service group (the guide often numbers a service differently from
// the LCN the box is showing, e.g. 7 vs 70).
func (h *hdhr) iconURLFor(lcn int) string {
	icons := guideIcons.lcnIcons(h.guide.Path())
	if u := icons[lcn]; u != "" {
		return u
	}
	for _, g := range h.channelGroups() {
		hit := false
		for _, l := range g.LCNs {
			if l == lcn {
				hit = true
				break
			}
		}
		if !hit {
			continue
		}
		for _, l := range g.LCNs {
			if u := icons[l]; u != "" {
				return u
			}
		}
	}
	return ""
}

func (c *guideIconCache) recentlyFailed(url string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.missAt == nil {
		return false
	}
	t, ok := c.missAt[url]
	return ok && time.Since(t) < 10*time.Minute
}

func (c *guideIconCache) noteFailure(url string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.missAt == nil {
		c.missAt = map[string]time.Time{}
	}
	c.missAt[url] = time.Now()
}

func (h *hdhr) registerIcon(mux *http.ServeMux) {
	mux.HandleFunc("/api/channel-icon", func(w http.ResponseWriter, r *http.Request) {
		lcn, _ := strconv.Atoi(r.URL.Query().Get("lcn"))
		if lcn <= 0 {
			http.Error(w, "lcn= required", http.StatusBadRequest)
			return
		}
		url := h.iconURLFor(lcn)
		if url == "" || guideIcons.recentlyFailed(url) {
			http.NotFound(w, r)
			return
		}
		key := sha1.Sum([]byte(url))
		dir := filepath.Join(h.root, "icons")
		path := filepath.Join(dir, hex.EncodeToString(key[:8]))
		if body, err := os.ReadFile(path); err == nil && len(body) > 0 {
			w.Header().Set("Content-Type", http.DetectContentType(body))
			w.Header().Set("Cache-Control", "max-age=3600")
			_, _ = w.Write(body)
			return
		}
		body, ctype, err := h.fetchIcon(url)
		if err != nil {
			guideIcons.noteFailure(url)
			h.log.Printf("icon: %s: %v", url, err)
			http.NotFound(w, r)
			return
		}
		if err := os.MkdirAll(dir, 0o755); err == nil {
			tmp := path + ".tmp"
			if os.WriteFile(tmp, body, 0o644) == nil {
				_ = os.Rename(tmp, path)
			}
		}
		w.Header().Set("Content-Type", ctype)
		w.Header().Set("Cache-Control", "max-age=3600")
		_, _ = w.Write(body)
	})
}

func (h *hdhr) fetchIcon(url string) ([]byte, string, error) {
	tr := &http.Transport{}
	tlsCfg := &tls.Config{}
	if pool := loadCABundle(h.guide.caBundlePath()); pool != nil {
		tlsCfg.RootCAs = pool
	} else if clockIsBogus() {
		tlsCfg.InsecureSkipVerify = true
	}
	tr.TLSClientConfig = tlsCfg
	client := &http.Client{Timeout: 8 * time.Second, Transport: tr}
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return nil, "", err
	}
	req.Header.Set("User-Agent", "HDFetchRun/"+version)
	resp, err := client.Do(req)
	if err != nil {
		return nil, "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, "", fmt.Errorf("status %s", resp.Status)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 512<<10))
	if err != nil {
		return nil, "", err
	}
	if len(body) == 0 {
		return nil, "", errors.New("empty image")
	}
	ctype := http.DetectContentType(body)
	if !strings.HasPrefix(ctype, "image/") {
		return nil, "", fmt.Errorf("not an image (%s)", ctype)
	}
	return body, ctype, nil
}
