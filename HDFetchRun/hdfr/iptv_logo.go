package main

// Internet TV channel thumbnails: playlists often carry tvg-logo images
// (Australia Plex supplies 1500x1000 PNGs). Decoding those for a 272x128 grid
// tile is slow on the box, so hdfrd fetches each thumbnail once, downscales it
// to fit 272x128 with the same pure-Go area filter used for recordings
// artwork, and caches the small PNG under <root>/iptv-logos/. The page uses
// /api/iptv/logo/<id>; a cold request builds the tile on demand, and a slow
// background warm fills the rest of the playlist after it loads.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	"image/png"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	logoMaxW          = 272
	logoMaxH          = 128
	maxIPTVLogoBytes  = 4 << 20
	maxIPTVLogoDim    = 4096
	maxIPTVLogoPixels = 25_000_000
	logoWarmWorkers   = 2
)

type logoJob struct {
	done chan struct{}
	err  error
}

func logoHash(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:4])
}

// iptvLogoURL returns the same-origin cached thumbnail URL for a channel, or
// "" when the playlist supplied no http(s) thumbnail (the page then falls
// back to generated artwork).
func iptvLogoURL(ch *iptvChannel) string {
	if ch == nil || ch.Logo == "" || !isHTTPURL(ch.Logo) {
		return ""
	}
	return "/api/iptv/logo/" + url.PathEscape(ch.ID) + "?v=" + logoHash(ch.Logo)
}

func sanitizeLogoID(id string) string {
	var b strings.Builder
	for _, r := range id {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "ch"
	}
	return b.String()
}

func (s *iptvStore) logoPath(ch *iptvChannel) string {
	return filepath.Join(s.logoDir, sanitizeLogoID(ch.ID)+"-"+logoHash(ch.Logo)+".png")
}

// logoFitSize fits sw x sh inside logoMaxW x logoMaxH preserving aspect
// ratio; images already inside the box keep their native size.
func logoFitSize(sw, sh int) (int, int) {
	if sw <= 0 || sh <= 0 {
		return 1, 1
	}
	dw, dh := sw, sh
	if sw > logoMaxW || sh > logoMaxH {
		if sw*logoMaxH > sh*logoMaxW {
			dw = logoMaxW
			dh = sh * logoMaxW / sw
		} else {
			dh = logoMaxH
			dw = sw * logoMaxH / sh
		}
		if dw < 1 {
			dw = 1
		}
		if dh < 1 {
			dh = 1
		}
	}
	return dw, dh
}

// renderLogoPNG decodes an upstream thumbnail and returns a PNG scaled to fit
// the grid tile, preserving transparency and aspect ratio.
func renderLogoPNG(raw []byte) (out []byte, w, h int, err error) {
	cfg, _, err := image.DecodeConfig(bytes.NewReader(raw))
	if err != nil {
		return nil, 0, 0, err
	}
	if cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width > maxIPTVLogoDim || cfg.Height > maxIPTVLogoDim ||
		int64(cfg.Width)*int64(cfg.Height) > maxIPTVLogoPixels {
		return nil, 0, 0, fmt.Errorf("logo dimensions %dx%d too large", cfg.Width, cfg.Height)
	}
	img, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, 0, 0, err
	}
	src := artToRGBA(img)
	sw, sh := src.Bounds().Dx(), src.Bounds().Dy()
	dw, dh := logoFitSize(sw, sh)
	dst := src
	if dw != sw || dh != sh {
		dst = areaScale(src, src.Bounds(), dw, dh)
	}
	var buf bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.DefaultCompression}
	if err := enc.Encode(&buf, dst); err != nil {
		return nil, 0, 0, err
	}
	return buf.Bytes(), dw, dh, nil
}

func (s *iptvStore) fetchLogoPNG(ch *iptvChannel) ([]byte, int, int, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	resp, err := s.fetchTarget(ctx, ch, ch.Logo, "")
	if err != nil {
		return nil, 0, 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, 0, 0, fmt.Errorf("logo HTTP %s", resp.Status)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxIPTVLogoBytes+1))
	if err != nil {
		return nil, 0, 0, err
	}
	if len(raw) > maxIPTVLogoBytes {
		return nil, 0, 0, errors.New("logo too large")
	}
	return renderLogoPNG(raw)
}

func (s *iptvStore) downloadLogo(ch *iptvChannel, path string) error {
	data, w, h, err := s.fetchLogoPNG(ch)
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	_ = w
	_ = h
	return nil
}

// ensureLogo returns the cached PNG path for a channel, fetching and scaling
// it once; concurrent requests for the same channel share one job.
func (s *iptvStore) ensureLogo(ch *iptvChannel) (string, error) {
	if ch == nil || ch.Logo == "" || !isHTTPURL(ch.Logo) {
		return "", errors.New("no thumbnail")
	}
	path := s.logoPath(ch)
	if fi, err := os.Stat(path); err == nil && fi.Size() > 0 {
		return path, nil
	}
	s.logoMu.Lock()
	if job, ok := s.logoJobs[path]; ok {
		s.logoMu.Unlock()
		<-job.done
		return path, job.err
	}
	job := &logoJob{done: make(chan struct{})}
	s.logoJobs[path] = job
	s.logoMu.Unlock()

	err := s.downloadLogo(ch, path)
	job.err = err
	s.logoMu.Lock()
	delete(s.logoJobs, path)
	s.logoMu.Unlock()
	close(job.done)
	return path, err
}

func (s *iptvStore) logoGenIs(gen int) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.gen == gen
}

// warmLogos downloads and scales a playlist's thumbnails in the background,
// two at a time, so later grid pages come from local cache.
func (s *iptvStore) warmLogos(chans []*iptvChannel, gen int, name string) {
	var pending []*iptvChannel
	for _, ch := range chans {
		if ch == nil || ch.Logo == "" || !isHTTPURL(ch.Logo) {
			continue
		}
		if fi, err := os.Stat(s.logoPath(ch)); err == nil && fi.Size() > 0 {
			continue
		}
		pending = append(pending, ch)
	}
	if len(pending) == 0 {
		return
	}
	s.log.Printf("iptv: warming %d thumbnail(s) for %q", len(pending), name)
	start := time.Now()
	sem := make(chan struct{}, logoWarmWorkers)
	var wg sync.WaitGroup
	var mu sync.Mutex
	cached, failed := 0, 0
	for _, ch := range pending {
		if !s.logoGenIs(gen) {
			break
		}
		ch := ch
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			if !s.logoGenIs(gen) {
				return
			}
			if _, err := s.ensureLogo(ch); err != nil {
				mu.Lock()
				failed++
				mu.Unlock()
				return
			}
			mu.Lock()
			cached++
			mu.Unlock()
		}()
	}
	wg.Wait()
	if s.logoGenIs(gen) {
		s.log.Printf("iptv: thumbnail cache %q: %d cached, %d failed (%s)", name, cached, failed, time.Since(start).Round(time.Millisecond))
	}
}

func (s *iptvStore) handleLogo(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "GET only", http.StatusMethodNotAllowed)
		return
	}
	id, uerr := url.PathUnescape(strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/iptv/logo/"), "/"))
	if uerr != nil || id == "" || strings.Contains(id, "/") {
		http.NotFound(w, r)
		return
	}
	s.mu.Lock()
	ch := s.byID[id]
	s.mu.Unlock()
	if ch == nil || ch.Logo == "" {
		http.NotFound(w, r)
		return
	}
	if !isHTTPURL(ch.Logo) {
		http.Redirect(w, r, ch.Logo, http.StatusFound)
		return
	}
	path := s.logoPath(ch)
	if _, err := os.Stat(path); err != nil {
		if _, e := s.ensureLogo(ch); e != nil {
			s.log.Printf("iptv: thumbnail %s (%s) failed: %v", ch.Name, id, e)
			http.Redirect(w, r, ch.Logo, http.StatusFound)
			return
		}
	}
	data, err := os.ReadFile(path)
	if err != nil {
		http.Redirect(w, r, ch.Logo, http.StatusFound)
		return
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "public, max-age=86400")
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(data)
	}
}
