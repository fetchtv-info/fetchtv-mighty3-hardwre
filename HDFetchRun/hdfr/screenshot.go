package main

// On-demand screenshots of the on-box HDFR UI.
//
// The TV page (Chromium at 127.0.0.1:8080) serialises its current DOM to an
// SVG foreignObject, rasterises it on a canvas and POSTs the PNG back to
// /api/screenshot. hdfrd keeps the last shots under <root>/screenshots so the
// LAN admin page can preview and download them. Only the browser's graphics
// layer is captured; the hardware video plane is separate and not included.

import (
	"bytes"
	"encoding/base64"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const (
	maxShotUpload = 16 << 20
	keepShots     = 5
)

func (h *hdhr) shotsDir() string { return filepath.Join(h.root, "screenshots") }

func (h *hdhr) pruneShots() {
	ents, err := os.ReadDir(h.shotsDir())
	if err != nil {
		return
	}
	var names []string
	for _, e := range ents {
		if !e.IsDir() && strings.HasPrefix(e.Name(), "shot-") && strings.HasSuffix(e.Name(), ".png") {
			names = append(names, e.Name())
		}
	}
	if len(names) <= keepShots {
		return
	}
	sort.Strings(names)
	for _, n := range names[:len(names)-keepShots] {
		_ = os.Remove(filepath.Join(h.shotsDir(), n))
	}
}

// handleScreenshotUpload receives the PNG produced by the TV page. It is only
// for the loopback browser on the box.
func (h *hdhr) handleScreenshotUpload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	if !isLoopback(r) {
		http.Error(w, "screenshots are uploaded by the box's own page", http.StatusForbidden)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxShotUpload+1))
	if err != nil || int64(len(body)) > maxShotUpload {
		http.Error(w, "screenshot too large", http.StatusRequestEntityTooLarge)
		return
	}
	s := strings.TrimSpace(string(body))
	var png []byte
	if strings.HasPrefix(s, "data:image/png;base64,") {
		png, err = base64.StdEncoding.DecodeString(s[len("data:image/png;base64,"):])
	} else {
		png = []byte(s)
	}
	if err != nil || len(png) < 8 || !bytes.HasPrefix(png, []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}) {
		http.Error(w, "not a PNG screenshot", http.StatusBadRequest)
		return
	}
	dir := h.shotsDir()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		http.Error(w, "cannot create screenshots dir: "+err.Error(), http.StatusInternalServerError)
		return
	}
	base := "shot-" + time.Now().Format("20060102-150405")
	name := base + ".png"
	for i := 2; ; i++ {
		if _, statErr := os.Stat(filepath.Join(dir, name)); statErr != nil {
			break
		}
		name = base + "-" + itoa(i) + ".png"
	}
	tmp := filepath.Join(dir, name+".tmp")
	if err := os.WriteFile(tmp, png, 0o644); err != nil {
		http.Error(w, "write failed: "+err.Error(), http.StatusInternalServerError)
		return
	}
	if err := os.Rename(tmp, filepath.Join(dir, name)); err != nil {
		_ = os.Remove(tmp)
		http.Error(w, "write failed: "+err.Error(), http.StatusInternalServerError)
		return
	}
	h.pruneShots()
	h.log.Printf("screenshot: saved %s (%d bytes)", name, len(png))
	writeJSON(w, map[string]any{"ok": true, "file": name, "size": len(png)})
}

// handleUIScreenshotTake queues a capture command for the TV page and waits for
// it to finish uploading.
func (h *hdhr) handleUIScreenshotTake(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	bg := r.URL.Query().Get("bg")
	if bg != "black" && bg != "transparent" && bg != "blob" {
		bg = "blob"
	}
	c := h.cmds.add("screenshot", bg)
	h.log.Printf("ui: screenshot requested (cmd id=%d)", c.ID)
	rep, ok := h.cmds.wait(c.ID, 30*time.Second)
	if !ok {
		http.Error(w, "the TV page did not answer (is the HDFR page running on 127.0.0.1:8080?)", http.StatusGatewayTimeout)
		return
	}
	if !rep.OK {
		http.Error(w, "screenshot failed: "+rep.Detail, http.StatusBadGateway)
		return
	}
	name := strings.TrimSpace(rep.Detail)
	writeJSON(w, map[string]any{"ok": true, "file": name, "url": "/api/ui/screenshots/" + url.PathEscape(name)})
}

func (h *hdhr) listShots() []map[string]any {
	dir := h.shotsDir()
	ents, err := os.ReadDir(dir)
	if err != nil {
		return []map[string]any{}
	}
	type item struct {
		name string
		mode int64
		size int64
	}
	var list []item
	for _, e := range ents {
		if e.IsDir() || !strings.HasPrefix(e.Name(), "shot-") || !strings.HasSuffix(e.Name(), ".png") {
			continue
		}
		if info, ierr := e.Info(); ierr == nil {
			list = append(list, item{e.Name(), info.ModTime().Unix(), info.Size()})
		}
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].mode != list[j].mode {
			return list[i].mode > list[j].mode
		}
		return list[i].name > list[j].name
	})
	out := make([]map[string]any, 0, len(list))
	for _, it := range list {
		out = append(out, map[string]any{
			"file":  it.name,
			"size":  it.size,
			"mtime": it.mode,
			"url":   "/api/ui/screenshots/" + url.PathEscape(it.name),
		})
	}
	return out
}

func (h *hdhr) handleUIScreenshotList(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, map[string]any{"ok": true, "items": h.listShots()})
}

func (h *hdhr) handleUIScreenshotFile(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimPrefix(r.URL.Path, "/api/ui/screenshots/")
	if name == "" || strings.ContainsAny(name, "/\\") || !strings.HasPrefix(name, "shot-") || !strings.HasSuffix(name, ".png") {
		http.NotFound(w, r)
		return
	}
	full := filepath.Join(h.shotsDir(), name)
	f, err := os.Open(full)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "no-store")
	if r.URL.Query().Get("dl") != "" {
		w.Header().Set("Content-Disposition", `attachment; filename="`+name+`"`)
	}
	http.ServeContent(w, r, name, info.ModTime(), f)
}

// itoa avoids importing strconv just for the duplicate-name suffix.
func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	return string(b[i:])
}
