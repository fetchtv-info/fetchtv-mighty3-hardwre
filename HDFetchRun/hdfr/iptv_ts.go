package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Bounded ring-buffer timeshift for HLS IPTV streams (0.9.54).
//
// hls.js normally plays HLS through the stateless /api/iptv/f/<id> proxy. For
// hls.js playback we instead keep a rolling segment ring (10 minutes) fed by a
// background poller of the selected variant playlist. The page sees a live
// playlist whose sequence is controlled server-side:
//   - while playing live, the published end follows the newest segment;
//   - pausing freezes the published end while the poller keeps filling the
//     ring with new segments;
//   - resuming advances the published end at 1x from the paused point through
//     the buffered backlog, keeping a constant delay behind upstream;
//   - if the paused point is evicted by the bounded ring, playback jumps to
//     the live edge instead.
const (
	// Single 10-minute sliding window; there is no separate pause-buffer limit
	// from the page's point of view (0.9.69). Legacy server-side pause fields
	// keep tsPauseBufferMax for old API/tests only.
	tsPauseBufferMax  = 10 * time.Minute
	// The ring itself is the only buffer: a flat 10-minute window, with no
	// extra publish/lead margin (0.9.69). Pausing holds the playhead until it
	// reaches the oldest retained segment, then the page reloads at live.
	tsMaxBufferDur    = 10 * time.Minute
	tsMaxBufferB      = 512 << 20
	tsIdleTimeout     = 90 * time.Second
	tsPausedIdle      = 15 * time.Minute
	tsPollMin         = 4 * time.Second
	tsPollMax         = 10 * time.Second
	tsPollBackoffMax  = 60 * time.Second
	tsRetryAfterMax   = 120 * time.Second
	tsRebuildAfter    = 90 * time.Second
	tsRebuildCooldown = 60 * time.Second
	tsRebuildHintDur  = 15 * time.Second
	tsStallAfter      = 30 * time.Second
)

type tsVariant struct {
	URL       string
	Bandwidth int
	Height    int
	Width     int
}

type tsKeyRef struct {
	URL    string
	Method string
	IV     string
}

type tsSegInfo struct {
	UpstreamSeq   int64
	URL           string
	Duration      float64
	Discontinuity bool
	Key           tsKeyRef
}

type tsPlaylistInfo struct {
	Master      bool
	Variants    []tsVariant
	Segments    []tsSegInfo
	TargetDur   float64
	Unsupported string
}

type tsKeySpec struct {
	ID       string
	URL      string
	Method   string
	IV       string
	mu       sync.Mutex
	data     []byte
	err      error
	fetching chan struct{}
}

type tsSegment struct {
	Seq           uint64
	Duration      float64
	Discontinuity bool
	UpstreamURL   string
	KeyID         string
	File          string
	Size          int64
	Ready         bool
	dlErr         error
	downloading   chan struct{}
	PublishAt     time.Time
}

type tsSession struct {
	id         string
	ch         *iptvChannel
	store      *iptvStore
	masterURL  string
	variantURL string
	dir        string
	ctx        context.Context
	cancel     context.CancelFunc
	wg         sync.WaitGroup

	mu               sync.Mutex
	stopped          bool
	paused           bool
	pausedAt         time.Time
	pausedEndSeq     uint64
	pausedOverflow   bool
	autoResumed      bool
	catchup          bool
	publishAt        time.Time
	publishedEndSeq  uint64
	segs             []*tsSegment
	nextSeq          uint64
	targetDur        float64
	lastUpstreamSeq  int64
	haveUpstream     bool
	discSeq          int
	keys             map[string]*tsKeySpec
	lastAccess       time.Time
	pollInterval     time.Duration
	lastSegAt        time.Time
	upstreamState    string
	upstreamHTTP     int
	upstreamSince    time.Time
	upstreamRetryAt  time.Time
	upstreamBackoff  int
	upstreamRebuilds int
	lastRebuildAt    time.Time
}

func tsKeyID(k tsKeyRef) string {
	h := sha256.Sum256([]byte(k.Method + "|" + k.IV + "|" + k.URL))
	return hex.EncodeToString(h[:8])
}

// parseTSPlaylist parses an HLS master or media playlist. Unsupported HLS
// features for the ring buffer (fMP4 init maps, byte ranges, VOD, non-AES-128
// encryption) set Unsupported so the caller can fall back to the plain proxy.
func parseTSPlaylist(text string, base *url.URL) (*tsPlaylistInfo, error) {
	text = strings.TrimPrefix(text, "\uFEFF")
	text = strings.ReplaceAll(text, "\r\n", "\n")
	lines := strings.Split(text, "\n")
	info := &tsPlaylistInfo{}
	if len(lines) == 0 || !strings.HasPrefix(strings.TrimSpace(lines[0]), "#EXTM3U") {
		return nil, errors.New("not an HLS playlist")
	}
	master := false
	for _, l := range lines {
		if strings.HasPrefix(strings.TrimSpace(l), "#EXT-X-STREAM-INF:") {
			master = true
			break
		}
	}
	if master {
		info.Master = true
		var pending *tsVariant
		for _, raw := range lines {
			line := strings.TrimSpace(raw)
			if line == "" {
				continue
			}
			if strings.HasPrefix(line, "#EXT-X-STREAM-INF:") {
				attrs := parseTSAttrs(strings.TrimPrefix(line, "#EXT-X-STREAM-INF:"))
				v := &tsVariant{}
				v.Bandwidth = parseIntAttr(attrs["BANDWIDTH"])
				if res := attrs["RESOLUTION"]; res != "" {
					parts := strings.SplitN(strings.ToLower(res), "x", 2)
					if len(parts) == 2 {
						v.Width, _ = strconv.Atoi(parts[0])
						v.Height, _ = strconv.Atoi(parts[1])
					}
				}
				pending = v
				continue
			}
			if strings.HasPrefix(line, "#") || pending == nil {
				continue
			}
			abs, err := resolveIPTVURL(base, line)
			if err == nil {
				pending.URL = abs
				info.Variants = append(info.Variants, *pending)
			}
			pending = nil
		}
		if len(info.Variants) == 0 {
			return nil, errors.New("master playlist has no variants")
		}
		return info, nil
	}

	var mediaSeq int64
	var pendingDur float64
	haveDur := false
	var pendingDisc bool
	var curKey tsKeyRef
	var segIndex int64
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		switch {
		case strings.HasPrefix(line, "#EXT-X-TARGETDURATION:"):
			if v, err := strconv.ParseFloat(strings.TrimSpace(strings.TrimPrefix(line, "#EXT-X-TARGETDURATION:")), 64); err == nil && v > 0 {
				info.TargetDur = v
			}
		case strings.HasPrefix(line, "#EXT-X-MEDIA-SEQUENCE:"):
			if v, err := strconv.ParseInt(strings.TrimSpace(strings.TrimPrefix(line, "#EXT-X-MEDIA-SEQUENCE:")), 10, 64); err == nil {
				mediaSeq = v
			}
		case strings.HasPrefix(line, "#EXT-X-DISCONTINUITY-SEQUENCE:"):
			// Our own synthetic discontinuity sequence starts at zero.
		case strings.HasPrefix(line, "#EXT-X-DISCONTINUITY"):
			pendingDisc = true
		case strings.HasPrefix(line, "#EXT-X-ENDLIST"):
			info.Unsupported = "vod playlist"
		case strings.HasPrefix(line, "#EXT-X-MAP:"):
			info.Unsupported = "EXT-X-MAP"
		case strings.HasPrefix(line, "#EXT-X-BYTERANGE:"):
			info.Unsupported = "EXT-X-BYTERANGE"
		case strings.HasPrefix(line, "#EXT-X-I-FRAMES-ONLY"):
			info.Unsupported = "EXT-X-I-FRAMES-ONLY"
		case strings.HasPrefix(line, "#EXT-X-KEY:"):
			attrs := parseTSAttrs(strings.TrimPrefix(line, "#EXT-X-KEY:"))
			method := strings.ToUpper(strings.TrimSpace(attrs["METHOD"]))
			if method == "NONE" || method == "" {
				curKey = tsKeyRef{}
				continue
			}
			if method != "AES-128" {
				info.Unsupported = "key method " + method
				continue
			}
			uri := attrs["URI"]
			if uri == "" {
				info.Unsupported = "AES-128 key without URI"
				continue
			}
			abs, err := resolveIPTVURL(base, uri)
			if err != nil {
				info.Unsupported = "bad key URI"
				continue
			}
			curKey = tsKeyRef{URL: abs, Method: method, IV: attrs["IV"]}
		case strings.HasPrefix(line, "#EXTINF:"):
			v := strings.TrimPrefix(line, "#EXTINF:")
			if i := strings.IndexByte(v, ','); i >= 0 {
				v = v[:i]
			}
			if d, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil && d > 0 {
				pendingDur = d
				haveDur = true
			}
		case strings.HasPrefix(line, "#"):
			// Ignore other tags (#EXT-X-PROGRAM-DATE-TIME, #EXT-X-VERSION, ...).
		default:
			if !haveDur {
				continue
			}
			abs, err := resolveIPTVURL(base, line)
			if err != nil {
				segIndex++
				pendingDur = 0
				haveDur = false
				pendingDisc = false
				continue
			}
			info.Segments = append(info.Segments, tsSegInfo{
				UpstreamSeq:   mediaSeq + segIndex,
				URL:           abs,
				Duration:      pendingDur,
				Discontinuity: pendingDisc,
				Key:           curKey,
			})
			segIndex++
			pendingDur = 0
			haveDur = false
			pendingDisc = false
		}
	}
	if info.TargetDur <= 0 && len(info.Segments) > 0 {
		maxDur := 0.0
		for _, sg := range info.Segments {
			if sg.Duration > maxDur {
				maxDur = sg.Duration
			}
		}
		info.TargetDur = maxDur
	}
	if info.Unsupported == "" && len(info.Segments) == 0 {
		info.Unsupported = "no segments"
	}
	return info, nil
}

// parseTSAttrs parses an HLS attribute list (key=value pairs, values may be
// quoted and contain commas).
func parseTSAttrs(s string) map[string]string {
	out := map[string]string{}
	for len(s) > 0 {
		s = strings.TrimLeft(s, " \t,")
		if s == "" {
			break
		}
		eq := strings.IndexByte(s, '=')
		if eq < 0 {
			break
		}
		key := strings.ToUpper(strings.TrimSpace(s[:eq]))
		s = s[eq+1:]
		var val string
		if len(s) > 0 && s[0] == '"' {
			s = s[1:]
			if q := strings.IndexByte(s, '"'); q >= 0 {
				val = s[:q]
				s = s[q+1:]
			} else {
				val = s
				s = ""
			}
			if c := strings.IndexByte(s, ','); c >= 0 {
				s = s[c+1:]
			} else {
				s = ""
			}
		} else {
			if c := strings.IndexByte(s, ','); c >= 0 {
				val = strings.TrimSpace(s[:c])
				s = s[c+1:]
			} else {
				val = strings.TrimSpace(s)
				s = ""
			}
		}
		if key != "" {
			out[key] = val
		}
	}
	return out
}

func parseIntAttr(s string) int {
	v, _ := strconv.Atoi(strings.TrimSpace(s))
	return v
}

func chooseTSVariant(vars []tsVariant) tsVariant {
	var best *tsVariant
	for i := range vars {
		v := &vars[i]
		if v.URL == "" || v.Height > 1080 {
			continue
		}
		if best == nil || v.Height > best.Height || (v.Height == best.Height && v.Bandwidth > best.Bandwidth) {
			best = v
		}
	}
	if best == nil {
		for i := range vars {
			v := &vars[i]
			if v.URL == "" {
				continue
			}
			if best == nil || (v.Height > 0 && (best.Height == 0 || v.Height < best.Height)) ||
				(v.Height == best.Height && v.Bandwidth < best.Bandwidth) {
				best = v
			}
		}
	}
	if best == nil {
		return tsVariant{}
	}
	return *best
}

func (s *iptvStore) getTSSession(id string) *tsSession {
	s.tsMu.Lock()
	defer s.tsMu.Unlock()
	if s.ts == nil {
		return nil
	}
	return s.ts[id]
}

func (s *iptvStore) addTSSession(sess *tsSession) {
	s.tsMu.Lock()
	if s.ts == nil {
		s.ts = map[string]*tsSession{}
	}
	s.ts[sess.id] = sess
	s.tsMu.Unlock()
}

func (s *iptvStore) removeTSSession(id string, sess *tsSession) {
	s.tsMu.Lock()
	if s.ts != nil && s.ts[id] == sess {
		delete(s.ts, id)
	}
	s.tsMu.Unlock()
}

// cleanupTS stops idle sessions. Paused sessions get tsPausedIdle so a long
// pause is not mistaken for an abandoned stream.
func (s *iptvStore) cleanupTS() {
	now := time.Now()
	var dead []*tsSession
	s.tsMu.Lock()
	for id, sess := range s.ts {
		sess.mu.Lock()
		paused := sess.paused
		last := sess.lastAccess
		sess.mu.Unlock()
		limit := tsIdleTimeout
		if paused {
			limit = tsPausedIdle
		}
		if now.Sub(last) > limit {
			delete(s.ts, id)
			dead = append(dead, sess)
		}
	}
	s.tsMu.Unlock()
	for _, sess := range dead {
		sess.stop()
	}
}

func (s *iptvStore) stopTSSession(id string) {
	sess := s.getTSSession(id)
	if sess == nil {
		return
	}
	s.removeTSSession(id, sess)
	sess.stop()
}

func (sess *tsSession) stop() {
	sess.mu.Lock()
	if sess.stopped {
		sess.mu.Unlock()
		return
	}
	sess.stopped = true
	sess.mu.Unlock()
	if sess.cancel != nil {
		sess.cancel()
	}
	sess.wg.Wait()
	_ = os.RemoveAll(sess.dir)
}

func (sess *tsSession) touch() {
	sess.mu.Lock()
	sess.lastAccess = time.Now()
	sess.mu.Unlock()
}

// startTSSession creates a timeshift session for ch from an already-fetched
// base playlist. For a master playlist it picks one <=1080p variant and fetches
// that media playlist; unsupported variants return ok=false and no session so
// the caller can fall back to the plain proxy rewrite.
func (s *iptvStore) startTSSession(ch *iptvChannel, baseURL *url.URL, body []byte) (*tsSession, bool) {
	if ch == nil || baseURL == nil || len(body) == 0 {
		return nil, false
	}
	if sess := s.getTSSession(ch.ID); sess != nil {
		return sess, true
	}
	info, err := parseTSPlaylist(string(body), baseURL)
	if err != nil {
		return nil, false
	}
	variantURL := baseURL.String()
	mediaInfo := info
	if info.Master {
		v := chooseTSVariant(info.Variants)
		if v.URL == "" {
			return nil, false
		}
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		resp, err := s.fetchTargetRetry(ctx, ch, v.URL, "")
		if err != nil {
			cancel()
			if s.log != nil {
				s.log.Printf("iptv-ts: variant fetch for %q failed: %v", ch.Name, err)
			}
			return nil, false
		}
		raw, rerr := io.ReadAll(io.LimitReader(resp.Body, maxIPTVPlaylistMb<<20))
		finalURL := resp.Request.URL
		status := resp.StatusCode
		resp.Body.Close()
		cancel()
		if rerr != nil || status != http.StatusOK {
			if s.log != nil {
				s.log.Printf("iptv-ts: variant HTTP %d for %q; falling back to plain proxy", status, ch.Name)
			}
			return nil, false
		}
		mediaInfo, err = parseTSPlaylist(string(raw), finalURL)
		if err != nil || mediaInfo.Master || mediaInfo.Unsupported != "" || len(mediaInfo.Segments) == 0 {
			if s.log != nil {
				feat := ""
				if mediaInfo != nil {
					feat = mediaInfo.Unsupported
				}
				s.log.Printf("iptv-ts: stream %q not supported by ring buffer (%s); falling back to plain proxy", ch.Name, feat)
			}
			return nil, false
		}
		variantURL = v.URL
	} else {
		if info.Unsupported != "" || len(info.Segments) == 0 {
			return nil, false
		}
	}

	// Base storage on the SATA disk when present (same mount as recordings),
	// otherwise under the HDFR root.
	baseDir := s.tsDir
	if baseDir == "" {
		baseDir = filepath.Join(s.root, "iptv-timeshift")
		if baseDir == "iptv-timeshift" {
			baseDir = filepath.Join(os.TempDir(), "hdfr-iptv-timeshift")
		}
	}
	_ = os.MkdirAll(baseDir, 0o755)
	sum := sha256.Sum256([]byte(ch.ID))
	idDir := hex.EncodeToString(sum[:8])
	dir := filepath.Join(baseDir, idDir)
	_ = os.RemoveAll(dir)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		if s.log != nil {
			s.log.Printf("iptv-ts: mkdir %s failed: %v", dir, err)
		}
		return nil, false
	}

	ctx, cancel := context.WithCancel(context.Background())
	sess := &tsSession{
		id:              ch.ID,
		ch:              ch,
		store:           s,
		masterURL:       baseURL.String(),
		variantURL:      variantURL,
		dir:             dir,
		ctx:             ctx,
		cancel:          cancel,
		keys:            map[string]*tsKeySpec{},
		targetDur:       mediaInfo.TargetDur,
		pollInterval:    tsPollInterval(mediaInfo.TargetDur),
		lastAccess:      time.Now(),
		lastUpstreamSeq: -1,
	}

	// Seed with the most recent part of the upstream window (large playlists
	// such as ABC SA can advertise hundreds of segments).
	take := selectRecentTSSegments(mediaInfo.Segments, 45)
	if len(take) == 0 {
		cancel()
		_ = os.RemoveAll(dir)
		return nil, false
	}
	now := time.Now()
	sess.mu.Lock()
	var initial []*tsSegment
	for i, sg := range take {
		seg := &tsSegment{
			Seq:           sess.nextSeq,
			Duration:      sg.Duration,
			Discontinuity: sg.Discontinuity && i > 0,
			UpstreamURL:   sg.URL,
			KeyID:         sess.keyIDLocked(sg.Key),
		}
		sess.nextSeq++
		sess.segs = append(sess.segs, seg)
		initial = append(initial, seg)
	}
	sess.haveUpstream = true
	sess.lastUpstreamSeq = take[len(take)-1].UpstreamSeq
	sess.publishedEndSeq = sess.segs[len(sess.segs)-1].Seq
	sess.pausedAt = now
	sess.lastSegAt = now
	sess.upstreamState = "ok"
	sess.mu.Unlock()

	s.addTSSession(sess)
	sess.wg.Add(1)
	go sess.loop()
	if s.log != nil {
		s.log.Printf("iptv-ts: session started for %q variant=%s segments=%d target=%.1fs", ch.Name, iptvSourceLabel(variantURL), len(initial), mediaInfo.TargetDur)
	}
	// Warm the newest segments first so hls.js can start immediately.
	sess.prefetch(initial, true)
	return sess, true
}

func tsPollInterval(target float64) time.Duration {
	// Poll at the playlist target duration rather than half of it: refreshes
	// cannot arrive faster than the upstream publishes, and halving the
	// interval doubled request pressure on rate-limited CDNs/Plex tokens.
	d := time.Duration(target * float64(time.Second))
	if d < tsPollMin {
		d = tsPollMin
	}
	if d > tsPollMax {
		d = tsPollMax
	}
	return d
}

func selectRecentTSSegments(segs []tsSegInfo, wantSec float64) []tsSegInfo {
	if len(segs) == 0 {
		return nil
	}
	start := len(segs) - 1
	sum := segs[start].Duration
	for start > 0 && (sum < wantSec || len(segs)-start < 3) && len(segs)-start < 30 {
		start--
		sum += segs[start].Duration
	}
	return segs[start:]
}

func (sess *tsSession) keyIDLocked(ref tsKeyRef) string {
	if ref.URL == "" {
		return ""
	}
	id := tsKeyID(ref)
	if _, ok := sess.keys[id]; !ok {
		sess.keys[id] = &tsKeySpec{ID: id, URL: ref.URL, Method: ref.Method, IV: ref.IV}
	}
	return id
}

func (sess *tsSession) loop() {
	defer sess.wg.Done()
	sess.mu.Lock()
	iv := sess.pollInterval
	sess.mu.Unlock()
	timer := time.NewTimer(iv)
	defer timer.Stop()
	for {
		select {
		case <-sess.ctx.Done():
			return
		case <-timer.C:
		}
		sess.pollOnce()
		sess.mu.Lock()
		iv = sess.pollInterval
		sess.mu.Unlock()
		timer.Reset(iv)
	}
}

func parseRetryAfterHeader(resp *http.Response) time.Duration {
	if resp == nil {
		return 0
	}
	raw := strings.TrimSpace(resp.Header.Get("Retry-After"))
	if raw == "" {
		return 0
	}
	var d time.Duration
	if n, err := strconv.Atoi(raw); err == nil {
		if n > 0 {
			d = time.Duration(n) * time.Second
		}
	} else if t, err := http.ParseTime(raw); err == nil {
		if wait := time.Until(t); wait > 0 {
			d = wait
		}
	}
	if d <= 0 {
		return 0
	}
	if d < time.Second {
		d = time.Second
	}
	if d > tsRetryAfterMax {
		d = tsRetryAfterMax
	}
	return d
}

func (sess *tsSession) pollOnce() {
	if sess.ctx.Err() != nil {
		return
	}
	now := time.Now()
	if sess.maybeRebuildUpstream(now) {
		return
	}
	ctx, cancel := context.WithTimeout(sess.ctx, 20*time.Second)
	defer cancel()
	// Poll with a single request (no inner retry): on 429/5xx the poller
	// backs off and honours Retry-After instead of hammering the upstream.
	resp, err := sess.store.fetchTarget(ctx, sess.ch, sess.variantURL, "")
	if err != nil {
		if sess.ctx.Err() == nil {
			sess.recordUpstreamProblem(now, 0, err.Error(), 0)
		}
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		sess.recordUpstreamProblem(now, resp.StatusCode, resp.Status, parseRetryAfterHeader(resp))
		return
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxIPTVPlaylistMb<<20))
	if err != nil {
		sess.recordUpstreamProblem(now, resp.StatusCode, err.Error(), 0)
		return
	}
	info, err := parseTSPlaylist(string(body), resp.Request.URL)
	if err != nil || info.Master || info.Unsupported != "" {
		detail := "unplayable playlist"
		if err != nil {
			detail = err.Error()
		} else if info.Unsupported != "" {
			detail = info.Unsupported
		}
		sess.recordUpstreamProblem(now, resp.StatusCode, detail, 0)
		return
	}
	sess.markUpstreamOK(now)
	sess.ingest(info, time.Now())
}

func (sess *tsSession) recordUpstreamProblem(now time.Time, status int, detail string, retryAfter time.Duration) {
	sess.mu.Lock()
	if sess.stopped {
		sess.mu.Unlock()
		return
	}
	if sess.upstreamSince.IsZero() {
		sess.upstreamSince = now
	}
	prev := sess.upstreamState
	if prev == "" {
		prev = "ok"
	}
	state := "error"
	if status == http.StatusTooManyRequests {
		state = "rate_limited"
	}
	sess.upstreamState = state
	sess.upstreamHTTP = status
	sess.upstreamBackoff++
	exp := sess.upstreamBackoff - 1
	if exp > 4 {
		exp = 4
	}
	delay := tsPollInterval(sess.targetDur) * time.Duration(1<<exp)
	if delay > tsPollBackoffMax {
		delay = tsPollBackoffMax
	}
	if retryAfter > 0 {
		delay = retryAfter
	}
	sess.upstreamRetryAt = now.Add(delay)
	sess.pollInterval = delay
	name := sess.ch.Name
	var logger *Logger
	if sess.store != nil {
		logger = sess.store.log
	}
	sess.mu.Unlock()
	if prev != state && logger != nil {
		reason := "upstream error"
		if state == "rate_limited" {
			reason = "upstream rate limited"
		}
		if status > 0 {
			logger.Printf("iptv-ts: %q %s (HTTP %d); backing off to %s", name, reason, status, delay)
		} else {
			logger.Printf("iptv-ts: %q %s; backing off to %s", name, reason, delay)
		}
	}
}

func (sess *tsSession) markUpstreamOK(now time.Time) {
	sess.mu.Lock()
	if sess.stopped {
		sess.mu.Unlock()
		return
	}
	prev := sess.upstreamState
	sess.upstreamState = "ok"
	sess.upstreamHTTP = 0
	sess.upstreamSince = time.Time{}
	sess.upstreamRetryAt = time.Time{}
	sess.upstreamBackoff = 0
	sess.lastRebuildAt = time.Time{}
	sess.pollInterval = tsPollInterval(sess.targetDur)
	name := sess.ch.Name
	var logger *Logger
	if sess.store != nil {
		logger = sess.store.log
	}
	sess.mu.Unlock()
	if prev != "" && prev != "ok" && logger != nil {
		logger.Printf("iptv-ts: %q upstream recovered", name)
	}
}

// maybeRebuildUpstream refreshes the master playlist after a sustained
// rate-limit/error period, which may hand back a fresh variant URL/token.
// It returns true when it made a request so pollOnce skips the variant poll.
func (sess *tsSession) maybeRebuildUpstream(now time.Time) bool {
	sess.mu.Lock()
	if sess.stopped {
		sess.mu.Unlock()
		return false
	}
	state := sess.upstreamState
	since := sess.upstreamSince
	master := sess.masterURL
	last := sess.lastRebuildAt
	need := (state == "rate_limited" || state == "error") && master != "" &&
		!since.IsZero() && now.Sub(since) >= tsRebuildAfter &&
		(last.IsZero() || now.Sub(last) >= tsRebuildCooldown)
	if !need {
		sess.mu.Unlock()
		return false
	}
	sess.lastRebuildAt = now
	name := sess.ch.Name
	var logger *Logger
	if sess.store != nil {
		logger = sess.store.log
	}
	sess.mu.Unlock()
	if logger != nil {
		logger.Printf("iptv-ts: rebuilding %q upstream after %s of errors", name, now.Sub(since).Round(time.Second))
	}
	ctx, cancel := context.WithTimeout(sess.ctx, 15*time.Second)
	defer cancel()
	resp, err := sess.store.fetchTarget(ctx, sess.ch, master, "")
	if err != nil {
		if logger != nil && sess.ctx.Err() == nil {
			logger.Printf("iptv-ts: rebuild %q failed: network error", name)
		}
		sess.recordUpstreamProblem(now, 0, "", 0)
		return true
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		retryAfter := parseRetryAfterHeader(resp)
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		if logger != nil {
			logger.Printf("iptv-ts: rebuild %q HTTP %d", name, resp.StatusCode)
		}
		sess.recordUpstreamProblem(now, resp.StatusCode, resp.Status, retryAfter)
		return true
	}
	raw, rerr := io.ReadAll(io.LimitReader(resp.Body, maxIPTVPlaylistMb<<20))
	if rerr != nil {
		sess.recordUpstreamProblem(now, 0, "rebuild read failed", 0)
		return true
	}
	finalURL := resp.Request.URL
	info, perr := parseTSPlaylist(string(raw), finalURL)
	if perr != nil {
		if logger != nil {
			logger.Printf("iptv-ts: rebuild %q parse failed: %v", name, perr)
		}
		sess.recordUpstreamProblem(now, 0, "rebuild parse failed", 0)
		return true
	}
	newVariant := ""
	if info.Master {
		v := chooseTSVariant(info.Variants)
		newVariant = v.URL
	} else if len(info.Segments) > 0 && info.Unsupported == "" {
		newVariant = finalURL.String()
	}
	if newVariant == "" {
		if logger != nil {
			logger.Printf("iptv-ts: rebuild %q produced no usable variant", name)
		}
		sess.recordUpstreamProblem(now, 0, "rebuild no variant", 0)
		return true
	}
	sess.mu.Lock()
	if sess.stopped {
		sess.mu.Unlock()
		return true
	}
	old := sess.variantURL
	sess.variantURL = newVariant
	sess.upstreamRebuilds++
	sess.pollInterval = tsPollInterval(sess.targetDur)
	sess.mu.Unlock()
	if logger != nil {
		logger.Printf("iptv-ts: rebuilt %q upstream (variant changed=%t)", name, old != newVariant)
	}
	return true
}

func (sess *tsSession) ingest(info *tsPlaylistInfo, now time.Time) {
	sess.mu.Lock()
	if sess.stopped {
		sess.mu.Unlock()
		return
	}
	if info.TargetDur > 0 {
		sess.targetDur = info.TargetDur
		sess.pollInterval = tsPollInterval(info.TargetDur)
	}
	if len(info.Segments) == 0 {
		sess.mu.Unlock()
		return
	}
	if !sess.haveUpstream {
		sess.lastUpstreamSeq = info.Segments[0].UpstreamSeq - 1
		sess.haveUpstream = true
	}
	maxSeq := info.Segments[len(info.Segments)-1].UpstreamSeq
	if maxSeq < sess.lastUpstreamSeq {
		// Upstream media sequence reset (stream restart): start over from its
		// newest window rather than waiting for the old high-water mark.
		sess.lastUpstreamSeq = info.Segments[0].UpstreamSeq - 1
	}
	var added []*tsSegment
	for _, sg := range info.Segments {
		if sg.UpstreamSeq <= sess.lastUpstreamSeq {
			continue
		}
		seg := &tsSegment{
			Seq:           sess.nextSeq,
			Duration:      sg.Duration,
			Discontinuity: sg.Discontinuity,
			UpstreamURL:   sg.URL,
			KeyID:         sess.keyIDLocked(sg.Key),
		}
		sess.nextSeq++
		if sess.catchup && !sess.paused {
			if sess.publishAt.IsZero() {
				sess.publishAt = now
			}
			sess.publishAt = sess.publishAt.Add(time.Duration(seg.Duration * float64(time.Second)))
			seg.PublishAt = sess.publishAt
		}
		sess.segs = append(sess.segs, seg)
		added = append(added, seg)
		sess.lastUpstreamSeq = sg.UpstreamSeq
	}
	if len(added) > 0 {
		sess.lastSegAt = now
	}
	if !sess.paused && !sess.catchup && len(sess.segs) > 0 {
		sess.publishedEndSeq = sess.segs[len(sess.segs)-1].Seq
	}
	sess.maybeAutoResumeLocked(now)
	sess.evictLocked()
	sess.mu.Unlock()
	if len(added) > 0 {
		sess.prefetch(added, false)
	}
}

func (sess *tsSession) prefetch(segs []*tsSegment, reverse bool) {
	if len(segs) == 0 {
		return
	}
	list := append([]*tsSegment(nil), segs...)
	if reverse {
		for i, j := 0, len(list)-1; i < j; i, j = i+1, j-1 {
			list[i], list[j] = list[j], list[i]
		}
	}
	sess.wg.Add(1)
	go func() {
		defer sess.wg.Done()
		for _, seg := range list {
			if sess.ctx.Err() != nil {
				return
			}
			_ = sess.ensureSegment(seg)
		}
	}()
}

func (sess *tsSession) evictLocked() {
	var totalDur float64
	var totalBytes int64
	for _, seg := range sess.segs {
		totalDur += seg.Duration
		totalBytes += seg.Size
	}
	removed := false
	for len(sess.segs) > 1 && (totalDur > tsMaxBufferDur.Seconds() || totalBytes > tsMaxBufferB) {
		seg := sess.segs[0]
		sess.segs = sess.segs[1:]
		totalDur -= seg.Duration
		totalBytes -= seg.Size
		if seg.Discontinuity {
			sess.discSeq++
		}
		if seg.File != "" {
			_ = os.Remove(seg.File)
		}
		removed = true
	}
	if !removed || len(sess.segs) == 0 {
		return
	}
	first := sess.segs[0].Seq
	latest := sess.segs[len(sess.segs)-1].Seq
	if sess.paused {
		if sess.pausedEndSeq < first {
			sess.pausedOverflow = true
			sess.pausedEndSeq = latest
			sess.publishedEndSeq = latest
			sess.catchup = false
			if sess.store != nil && sess.store.log != nil {
				sess.store.log.Printf("iptv-ts: pause exceeded %s ring for %q; resuming at live edge", tsMaxBufferDur, sess.ch.Name)
			}
		}
	} else if sess.publishedEndSeq < first {
		sess.publishedEndSeq = latest
		sess.catchup = false
		if sess.store != nil && sess.store.log != nil {
			sess.store.log.Printf("iptv-ts: delayed point left %s ring for %q; jumping to live edge", tsMaxBufferDur, sess.ch.Name)
		}
	}
}

func (sess *tsSession) findSegmentLocked(seq uint64) *tsSegment {
	for _, seg := range sess.segs {
		if seg.Seq == seq {
			return seg
		}
	}
	return nil
}

func (sess *tsSession) ensureSegment(seg *tsSegment) error {
	if seg == nil {
		return errors.New("nil segment")
	}
	sess.mu.Lock()
	if sess.stopped {
		sess.mu.Unlock()
		return errors.New("session stopped")
	}
	if seg.Ready {
		sess.mu.Unlock()
		return nil
	}
	if seg.downloading != nil {
		ch := seg.downloading
		sess.mu.Unlock()
		<-ch
		sess.mu.Lock()
		err := seg.dlErr
		sess.mu.Unlock()
		return err
	}
	if seg.File == "" {
		seg.File = filepath.Join(sess.dir, fmt.Sprintf("%d.ts", seg.Seq))
	}
	ch := make(chan struct{})
	seg.downloading = ch
	file := seg.File
	sess.mu.Unlock()

	err := sess.downloadSegment(seg, file)

	sess.mu.Lock()
	if err == nil {
		if fi, serr := os.Stat(file); serr == nil {
			seg.Size = fi.Size()
		}
		seg.Ready = true
		seg.dlErr = nil
	} else {
		seg.dlErr = err
	}
	seg.downloading = nil
	close(ch)
	sess.mu.Unlock()
	return err
}

func (sess *tsSession) downloadSegment(seg *tsSegment, file string) error {
	ctx, cancel := context.WithTimeout(sess.ctx, 30*time.Second)
	defer cancel()
	resp, err := sess.store.fetchTargetRetry(ctx, sess.ch, seg.UpstreamURL, "")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		return fmt.Errorf("segment HTTP %d", resp.StatusCode)
	}
	tmp := file + ".tmp"
	f, err := os.Create(tmp)
	if err != nil {
		return err
	}
	_, cerr := io.Copy(f, io.LimitReader(resp.Body, 128<<20))
	if serr := f.Sync(); cerr == nil {
		cerr = serr
	}
	if clErr := f.Close(); cerr == nil {
		cerr = clErr
	}
	if cerr != nil {
		_ = os.Remove(tmp)
		return cerr
	}
	// Skip committing if the session/segment was evicted meanwhile.
	sess.mu.Lock()
	alive := !sess.stopped && sess.findSegmentLocked(seg.Seq) != nil
	sess.mu.Unlock()
	if !alive {
		_ = os.Remove(tmp)
		return errors.New("segment evicted")
	}
	if err := os.Rename(tmp, file); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func (sess *tsSession) ensureKey(keyID string) ([]byte, error) {
	sess.mu.Lock()
	k := sess.keys[keyID]
	sess.mu.Unlock()
	if k == nil {
		return nil, errors.New("unknown key")
	}
	k.mu.Lock()
	if k.data != nil {
		data := k.data
		k.mu.Unlock()
		return data, nil
	}
	if k.fetching != nil {
		ch := k.fetching
		k.mu.Unlock()
		<-ch
		k.mu.Lock()
		defer k.mu.Unlock()
		if k.data != nil {
			return k.data, nil
		}
		if k.err == nil {
			k.err = errors.New("key fetch failed")
		}
		return nil, k.err
	}
	ch := make(chan struct{})
	k.fetching = ch
	k.mu.Unlock()

	ctx, cancel := context.WithTimeout(sess.ctx, 15*time.Second)
	defer cancel()
	resp, err := sess.store.fetchTargetRetry(ctx, sess.ch, k.URL, "")
	var data []byte
	var fetchErr error
	if err != nil {
		fetchErr = err
	} else {
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			fetchErr = fmt.Errorf("key HTTP %d", resp.StatusCode)
		} else {
			data, fetchErr = io.ReadAll(io.LimitReader(resp.Body, 1<<20))
			if fetchErr == nil && len(data) == 0 {
				fetchErr = errors.New("empty key")
			}
		}
	}

	k.mu.Lock()
	if fetchErr == nil {
		k.data = data
		k.err = nil
	} else {
		k.err = fetchErr
	}
	k.fetching = nil
	close(ch)
	k.mu.Unlock()
	if fetchErr != nil {
		return nil, fetchErr
	}
	return data, nil
}

// hls.js 1.2.0 reports failed live playlist refresh as non-fatal, and its
// level loader does not retry 4xx; the page restarts with backoff instead.

func (sess *tsSession) setPausedAt(paused bool, now time.Time) {
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.stopped || paused == sess.paused {
		sess.lastAccess = now
		return
	}
	sess.lastAccess = now
	if paused {
		sess.updatePublishedLocked(now)
		sess.paused = true
		sess.pausedAt = now
		sess.pausedOverflow = false
		sess.autoResumed = false
		sess.pausedEndSeq = sess.publishedEndSeq
		sess.catchup = false
		if sess.store != nil && sess.store.log != nil {
			sess.store.log.Printf("iptv-ts: paused %q at seq=%d buffered=%.1fs", sess.ch.Name, sess.pausedEndSeq, sess.hiddenLagLocked())
		}
		return
	}
	sess.paused = false
	if sess.pausedOverflow {
		sess.pausedOverflow = false
		if len(sess.segs) > 0 {
			sess.publishedEndSeq = sess.segs[len(sess.segs)-1].Seq
		}
		sess.catchup = false
	} else {
		base := sess.pausedEndSeq
		found := sess.findSegmentLocked(base) != nil
		if !found {
			if len(sess.segs) > 0 {
				sess.publishedEndSeq = sess.segs[len(sess.segs)-1].Seq
			}
			sess.catchup = false
		} else if len(sess.segs) > 0 && sess.segs[len(sess.segs)-1].Seq > base {
			sess.startCatchupLocked(base, now)
		} else {
			sess.publishedEndSeq = base
			sess.catchup = false
		}
	}
	if sess.store != nil && sess.store.log != nil {
		sess.store.log.Printf("iptv-ts: resumed %q at seq=%d delay=%.1fs", sess.ch.Name, sess.publishedEndSeq, sess.hiddenLagLocked())
	}
}

func (sess *tsSession) startCatchupLocked(base uint64, now time.Time) {
	sess.catchup = true
	sess.publishedEndSeq = base
	t := now
	for _, seg := range sess.segs {
		if seg.Seq <= base {
			continue
		}
		t = t.Add(time.Duration(seg.Duration * float64(time.Second)))
		seg.PublishAt = t
	}
	sess.publishAt = t
	sess.updatePublishedLocked(now)
}

// maybeAutoResumeLocked resumes playback automatically when the 10-minute
// pause buffer is full, so the paused point is never lost to ring eviction.
func (sess *tsSession) maybeAutoResumeLocked(now time.Time) {
	if sess.stopped || !sess.paused {
		return
	}
	if sess.hiddenLagLocked() < tsPauseBufferMax.Seconds() {
		return
	}
	base := sess.pausedEndSeq
	sess.paused = false
	sess.pausedOverflow = false
	sess.autoResumed = true
	if sess.findSegmentLocked(base) == nil {
		if len(sess.segs) > 0 {
			sess.publishedEndSeq = sess.segs[len(sess.segs)-1].Seq
		}
		sess.catchup = false
	} else if len(sess.segs) > 0 && sess.segs[len(sess.segs)-1].Seq > base {
		sess.startCatchupLocked(base, now)
	} else {
		sess.publishedEndSeq = base
		sess.catchup = false
	}
	if sess.store != nil && sess.store.log != nil {
		sess.store.log.Printf("iptv-ts: pause buffer full for %q; auto-resuming at seq=%d delay=%.1fs", sess.ch.Name, sess.publishedEndSeq, sess.hiddenLagLocked())
	}
}

// seekBy shifts the published edge by delta seconds (negative = earlier)
// within the ring. While paused it moves the paused edge; while playing it
// creates/extends the delayed catchup position.
func (sess *tsSession) seekBy(delta float64, now time.Time) error {
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.stopped {
		return errors.New("session stopped")
	}
	sess.lastAccess = now
	if len(sess.segs) == 0 {
		return errors.New("empty buffer")
	}
	sess.updatePublishedLocked(now)
	idx := -1
	for i, seg := range sess.segs {
		if seg.Seq == sess.publishedEndSeq {
			idx = i
			break
		}
	}
	if idx < 0 {
		idx = len(sess.segs) - 1
	}
	if delta < 0 {
		rem := -delta
		for idx > 0 && rem > 0 {
			idx--
			rem -= sess.segs[idx].Duration
		}
	} else if delta > 0 {
		rem := delta
		for idx < len(sess.segs)-1 && rem > 0 {
			idx++
			rem -= sess.segs[idx].Duration
		}
	}
	target := sess.segs[idx].Seq
	latest := sess.segs[len(sess.segs)-1].Seq
	if sess.paused {
		sess.pausedEndSeq = target
		sess.publishedEndSeq = target
		sess.catchup = false
		sess.pausedOverflow = false
		sess.autoResumed = false
	} else if target < latest {
		sess.startCatchupLocked(target, now)
	} else {
		sess.publishedEndSeq = latest
		sess.catchup = false
	}
	if sess.store != nil && sess.store.log != nil {
		sess.store.log.Printf("iptv-ts: seek %+.0fs for %q -> seq=%d paused=%v", delta, sess.ch.Name, target, sess.paused)
	}
	return nil
}

func (sess *tsSession) updatePublishedLocked(now time.Time) {
	if sess.paused {
		return
	}
	if len(sess.segs) == 0 {
		return
	}
	if !sess.catchup {
		sess.publishedEndSeq = sess.segs[len(sess.segs)-1].Seq
		return
	}
	best := sess.publishedEndSeq
	for _, seg := range sess.segs {
		if seg.Seq <= sess.publishedEndSeq {
			continue
		}
		if !seg.PublishAt.IsZero() && !seg.PublishAt.After(now) {
			best = seg.Seq
		} else {
			break
		}
	}
	sess.publishedEndSeq = best
}

func (sess *tsSession) hiddenLagLocked() float64 {
	// Seconds of buffered content not yet published after the current edge.
	lag := 0.0
	seenEnd := false
	for _, seg := range sess.segs {
		if seg.Seq == sess.publishedEndSeq {
			seenEnd = true
			continue
		}
		if seenEnd || seg.Seq > sess.publishedEndSeq {
			lag += seg.Duration
		}
	}
	return lag
}

func (sess *tsSession) playlistAt(now time.Time) []byte {
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if len(sess.segs) == 0 {
		return []byte("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n")
	}
	// Serve the whole ring as a standard sliding live playlist (oldest
	// retained segment .. newest ingested segment). Playback position is
	// owned by the client: hls.js and <video> handle pause/resume/seek
	// within this window, while the poller keeps appending and evicting.
	// No fake published edge / catch-up schedule is involved (0.9.67).
	startIdx := 0
	endIdx := len(sess.segs) - 1
	segList := sess.segs[startIdx : endIdx+1]
	td := int(math.Ceil(sess.targetDur))
	if td < 1 {
		td = 1
	}
	discSeqAtStart := sess.discSeq
	for i := 0; i < startIdx; i++ {
		if sess.segs[i].Discontinuity {
			discSeqAtStart++
		}
	}
	var b strings.Builder
	fmt.Fprintf(&b, "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:%d\n#EXT-X-MEDIA-SEQUENCE:%d\n", td, segList[0].Seq)
	if discSeqAtStart > 0 {
		fmt.Fprintf(&b, "#EXT-X-DISCONTINUITY-SEQUENCE:%d\n", discSeqAtStart)
	}
	prevKey := ""
	for _, seg := range segList {
		if seg.KeyID != "" && seg.KeyID != prevKey {
			k := sess.keys[seg.KeyID]
			if k != nil {
				fmt.Fprintf(&b, "#EXT-X-KEY:METHOD=%s,URI=\"/api/iptv/ts/key/%s/%s\"", k.Method, url.PathEscape(sess.id), k.ID)
				if k.IV != "" {
					fmt.Fprintf(&b, ",IV=%s", k.IV)
				}
				b.WriteByte('\n')
				prevKey = seg.KeyID
			}
		} else if seg.KeyID == "" && prevKey != "" {
			b.WriteString("#EXT-X-KEY:METHOD=NONE\n")
			prevKey = ""
		}
		if seg.Discontinuity {
			b.WriteString("#EXT-X-DISCONTINUITY\n")
		}
		fmt.Fprintf(&b, "#EXTINF:%.3f,\n/api/iptv/ts/seg/%s/%d.ts\n", seg.Duration, url.PathEscape(sess.id), seg.Seq)
	}
	return []byte(b.String())
}

func (sess *tsSession) statusJSON(now time.Time) map[string]any {
	sess.mu.Lock()
	defer sess.mu.Unlock()
	sess.updatePublishedLocked(now)
	totalDur := 0.0
	var totalBytes int64
	for _, seg := range sess.segs {
		totalDur += seg.Duration
		totalBytes += seg.Size
	}
	upstream := sess.upstreamState
	if upstream == "" {
		upstream = "ok"
	}
	out := map[string]any{
		"ok":                   true,
		"id":                   sess.id,
		"channel":              sess.ch.Name,
		"paused":               sess.paused,
		"catchup":              sess.catchup,
		"auto_resumed":         sess.autoResumed,
		"buffer_sec":           totalDur,
		"buffer_bytes":         totalBytes,
		"ring_max_sec":         tsMaxBufferDur.Seconds(),
		"pause_max_sec":        tsPauseBufferMax.Seconds(),
		"segments":             len(sess.segs),
		"lag_sec":              sess.hiddenLagLocked(),
		"published_end":        sess.publishedEndSeq,
		"paused_end":           sess.pausedEndSeq,
		"paused_lost":          sess.pausedOverflow,
		"first_seq":            0,
		"last_seq":             0,
		"target_dur":           sess.targetDur,
		"upstream":             upstream,
		"upstream_http":        sess.upstreamHTTP,
		"upstream_problem_sec": 0,
		"upstream_retry_in":    0,
		"rebuilds":             sess.upstreamRebuilds,
		"rebuilding":           false,
		"stalled":              false,
	}
	if !sess.upstreamSince.IsZero() {
		out["upstream_problem_sec"] = int(now.Sub(sess.upstreamSince).Seconds())
	}
	if !sess.upstreamRetryAt.IsZero() {
		if rem := sess.upstreamRetryAt.Sub(now); rem > 0 {
			out["upstream_retry_in"] = int(math.Ceil(rem.Seconds()))
		}
	}
	if !sess.lastRebuildAt.IsZero() && now.Sub(sess.lastRebuildAt) < tsRebuildHintDur {
		out["rebuilding"] = true
	}
	if upstream == "ok" && !sess.lastSegAt.IsZero() {
		stallAfter := tsStallAfter
		if d := time.Duration(sess.targetDur * 4 * float64(time.Second)); d > stallAfter {
			stallAfter = d
		}
		if now.Sub(sess.lastSegAt) > stallAfter {
			out["stalled"] = true
		}
	}
	if len(sess.segs) > 0 {
		out["first_seq"] = sess.segs[0].Seq
		out["last_seq"] = sess.segs[len(sess.segs)-1].Seq
	}
	return out
}

func (sess *tsSession) findSegment(seq uint64) *tsSegment {
	sess.mu.Lock()
	defer sess.mu.Unlock()
	return sess.findSegmentLocked(seq)
}

func (sess *tsSession) servePlaylist(w http.ResponseWriter, r *http.Request) {
	sess.touch()
	body := sess.playlistAt(time.Now())
	w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(body)
	}
}

func writeJSONStatus(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (s *iptvStore) handleTS(w http.ResponseWriter, r *http.Request) {
	s.cleanupTS()
	p := strings.TrimPrefix(r.URL.Path, "/api/iptv/ts/")
	switch {
	case p == "pause":
		if r.Method != http.MethodPost {
			http.Error(w, "POST only", http.StatusMethodNotAllowed)
			return
		}
		var req struct {
			ID     string `json:"id"`
			Paused bool   `json:"paused"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		sess := s.getTSSession(strings.TrimSpace(req.ID))
		if sess == nil {
			writeJSONStatus(w, http.StatusNotFound, map[string]any{"ok": false, "error": "no timeshift session"})
			return
		}
		now := time.Now()
		sess.setPausedAt(req.Paused, now)
		st := sess.statusJSON(now)
		st["ok"] = true
		writeJSON(w, st)
		return
	case p == "stop":
		if r.Method != http.MethodPost {
			http.Error(w, "POST only", http.StatusMethodNotAllowed)
			return
		}
		var req struct {
			ID string `json:"id"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req); err != nil {
			writeJSONStatus(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "bad json"})
			return
		}
		s.stopTSSession(strings.TrimSpace(req.ID))
		writeJSON(w, map[string]any{"ok": true, "id": strings.TrimSpace(req.ID)})
		return
	case p == "seek":
		if r.Method != http.MethodPost {
			http.Error(w, "POST only", http.StatusMethodNotAllowed)
			return
		}
		var req struct {
			ID    string  `json:"id"`
			Delta float64 `json:"delta_sec"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req); err != nil {
			writeJSONStatus(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "bad json"})
			return
		}
		sess := s.getTSSession(strings.TrimSpace(req.ID))
		if sess == nil {
			writeJSONStatus(w, http.StatusNotFound, map[string]any{"ok": false, "error": "no timeshift session"})
			return
		}
		if req.Delta < -600 {
			req.Delta = -600
		}
		if req.Delta > 600 {
			req.Delta = 600
		}
		now := time.Now()
		if err := sess.seekBy(req.Delta, now); err != nil {
			writeJSONStatus(w, http.StatusNotFound, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSON(w, sess.statusJSON(now))
		return
	case p == "status":
		id := strings.TrimSpace(r.URL.Query().Get("id"))
		sess := s.getTSSession(id)
		if sess == nil {
			writeJSONStatus(w, http.StatusNotFound, map[string]any{"ok": false, "error": "no timeshift session"})
			return
		}
		sess.touch()
		writeJSON(w, sess.statusJSON(time.Now()))
		return
	case strings.HasPrefix(p, "seg/"):
		rest := strings.TrimPrefix(p, "seg/")
		parts := strings.SplitN(rest, "/", 2)
		if len(parts) != 2 {
			http.NotFound(w, r)
			return
		}
		id, _ := url.PathUnescape(parts[0])
		seqStr := strings.TrimSuffix(parts[1], ".ts")
		seq, err := strconv.ParseUint(seqStr, 10, 64)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		sess := s.getTSSession(id)
		if sess == nil {
			http.NotFound(w, r)
			return
		}
		sess.touch()
		seg := sess.findSegment(seq)
		if seg == nil {
			http.NotFound(w, r)
			return
		}
		if err := sess.ensureSegment(seg); err != nil {
			http.Error(w, "segment unavailable", http.StatusBadGateway)
			return
		}
		sess.mu.Lock()
		file := seg.File
		sess.mu.Unlock()
		f, err := os.Open(file)
		if err != nil {
			http.Error(w, "segment unavailable", http.StatusBadGateway)
			return
		}
		defer f.Close()
		if fi, err := f.Stat(); err == nil {
			w.Header().Set("Content-Length", strconv.FormatInt(fi.Size(), 10))
		}
		w.Header().Set("Content-Type", "video/mp2t")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = io.Copy(w, f)
		}
		return
	case strings.HasPrefix(p, "key/"):
		rest := strings.TrimPrefix(p, "key/")
		parts := strings.SplitN(rest, "/", 2)
		if len(parts) != 2 {
			http.NotFound(w, r)
			return
		}
		id, _ := url.PathUnescape(parts[0])
		keyID := parts[1]
		sess := s.getTSSession(id)
		if sess == nil {
			http.NotFound(w, r)
			return
		}
		sess.touch()
		data, err := sess.ensureKey(keyID)
		if err != nil {
			http.Error(w, "key unavailable", http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Length", strconv.Itoa(len(data)))
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = w.Write(data)
		}
		return
	default:
		http.NotFound(w, r)
	}
}
