package main

// Live TS straight off the tuner.
//
// The recorder path exists because the box never exposes a live stream: it
// writes a file and we tail it. That costs a recording tuner for the whole
// session and about five seconds of start-up. hdpump tunes the same frontend
// in-process and serves the pump's output, so this path costs no recording
// tuner and starts as soon as the mux is locked and its PSI read.
//
// Channels are addressed by (frequency, bandwidth, program) rather than LCN:
// hdpump shares one tuner per frequency, so the LCN is resolved here into the
// program number learned for that channel (see service.go) and the frequency
// the vendor reports for its multiplex.

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

func (h *hdhr) recpumpURL(lcn string) (string, error) {
	cfg := h.cfg()
	freq := h.freqOf(lcn)
	if freq == 0 {
		return "", fmt.Errorf("no multiplex frequency known for lcn %s", lcn)
	}
	prog := 0
	if h.progs != nil {
		prog = h.progFor(lcn)
	}
	if prog == 0 {
		return "", fmt.Errorf("service not identified for lcn %s (no program number learned)", lcn)
	}
	base := cfg.HdpumpURL
	if base == "" {
		base = "http://127.0.0.1:9990"
	}
	bw := cfg.DVBandwidth
	if bw == 0 {
		bw = 7
	}
	return fmt.Sprintf("%s/stream/%d/%d/%d", base, freq, bw, prog), nil
}

// serveRecpump proxies the sidecar's service stream. Errors are returned to the
// client as 503 with a short reason: a tuner fault must look like a tuner
// fault, not like an empty recording.
func (h *hdhr) serveRecpump(w http.ResponseWriter, r *http.Request, lcn string) {
	url, err := h.recpumpURL(lcn)
	if err != nil {
		h.log.Printf("stream lcn=%s: recpump: %v", lcn, err)
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
		return
	}

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		http.Error(w, "bad recpump request", http.StatusInternalServerError)
		return
	}
	client := &http.Client{
		Transport: &http.Transport{DisableCompression: true, DialContext: (&net.Dialer{Timeout: 2 * time.Second}).DialContext},
	}
	h.ensureHdpump()
	started := time.Now()
	resp, err := client.Do(req)
	if err != nil {
		h.log.Printf("stream lcn=%s: recpump %s: %v", lcn, url, err)
		http.Error(w, "tuner unavailable", http.StatusServiceUnavailable)
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		h.log.Printf("stream lcn=%s: recpump %s: status %d", lcn, url, resp.StatusCode)
		http.Error(w, "tuner error", http.StatusServiceUnavailable)
		return
	}

	w.Header().Set("Content-Type", "video/mp2t")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Connection", "close")
	w.WriteHeader(http.StatusOK)
	flusher, _ := w.(http.Flusher)
	rc := http.NewResponseController(w)

	h.log.Printf("stream lcn=%s: recpump serving %s", lcn, url)
	// The copy must not depend on the upstream producing bytes: a stalled pump
	// hands us nothing to write, so a client that walked away is never noticed
	// and the tuner stays locked. Watch the request context and close the
	// upstream body to unblock the reader.
	type result struct {
		sent int64
		err  error
	}
	done := make(chan result, 1)
	go func() {
		buf := make([]byte, 64*1024)
		var sent int64
		for {
			n, rerr := resp.Body.Read(buf)
			if n > 0 {
				_ = rc.SetWriteDeadline(time.Now().Add(writeTimeout))
				if _, werr := w.Write(buf[:n]); werr != nil {
					done <- result{sent, fmt.Errorf("client gone: %w", werr)}
					return
				}
				sent += int64(n)
				if flusher != nil {
					flusher.Flush()
				}
			}
			if rerr != nil {
				done <- result{sent, rerr}
				return
			}
		}
	}()

	var sent int64
	select {
	case res := <-done:
		sent = res.sent
		if res.err != nil && res.err != io.EOF {
			h.log.Printf("stream lcn=%s: recpump read: %v after %d bytes", lcn, res.err, sent)
		}
	case <-ctx.Done():
		// Client disconnected. Closing the body makes the blocked Read return.
		resp.Body.Close()
		res := <-done
		sent = res.sent
		h.log.Printf("stream lcn=%s: recpump client gone after %d bytes", lcn, sent)
	}
	h.log.Printf("stream lcn=%s: recpump closed after %d bytes in %s", lcn, sent, time.Since(started).Round(time.Millisecond))
}

// ensureHdpump starts the tuner sidecar if it is not answering yet. It is
// started on demand rather than at boot so that the vendor's own tuner stack
// has finished initialising before a second process opens the frontend hardware.
//
// One spawn at a time, and a cooldown, so a sidecar that dies immediately (bind
// failure) cannot be restarted in a tight loop.
var (
	hdpumpMu      sync.Mutex
	hdpumpSpawned time.Time
)

const hdpumpCooldown = 15 * time.Second

// hdpumpReady reports whether the sidecar answers /status.
func hdpumpReady(base string) bool {
	c := &http.Client{Timeout: 700 * time.Millisecond}
	resp, err := c.Get(base + "/status")
	if err != nil {
		return false
	}
	resp.Body.Close()
	return true
}

// portBound reports whether something holds the TCP port. A sidecar that is
// still initialising holds the port but does not answer /status yet, so this is
// the difference between "wait" and "start another one".
func portBound(port string) bool {
	c, err := net.DialTimeout("tcp", "127.0.0.1:"+port, 400*time.Millisecond)
	if err != nil {
		return false
	}
	c.Close()
	return true
}

// listenerPID returns the process holding a TCP LISTEN socket on 127.0.0.1:port,
// or 0. A hung sidecar keeps the port bound while answering nothing - it cannot
// be replaced until it is killed, and the process that owns the socket is not
// necessarily one this daemon started (it can survive a restart).
func listenerPID(port int) int {
	b, err := os.ReadFile("/proc/net/tcp")
	if err != nil {
		return 0
	}
	want := fmt.Sprintf("0100007F:%04X", port)
	inode := ""
	for _, line := range strings.Split(string(b), "\n") {
		f := strings.Fields(line)
		if len(f) < 10 || f[1] != want || f[3] != "0A" {
			continue
		}
		inode = f[9]
		break
	}
	if inode == "" {
		return 0
	}
	target := "socket:[" + inode + "]"
	ents, err := os.ReadDir("/proc")
	if err != nil {
		return 0
	}
	for _, e := range ents {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		fds, err := os.ReadDir("/proc/" + e.Name() + "/fd")
		if err != nil {
			continue
		}
		for _, fd := range fds {
			if l, err := os.Readlink("/proc/" + e.Name() + "/fd/" + fd.Name()); err == nil && l == target {
				return pid
			}
		}
	}
	return 0
}

func (h *hdhr) ensureHdpump() {
	cfg := h.cfg()
	base := cfg.HdpumpURL
	if base == "" {
		base = "http://127.0.0.1:9990"
	}
	port := "9990"
	if u, err := url.Parse(base); err == nil && u.Port() != "" {
		port = u.Port()
	}
	hdpumpMu.Lock()
	defer hdpumpMu.Unlock()
	if hdpumpReady(base) {
		return
	}
	// Starting a second copy while the first is still coming up is what used to
	// produce "bind: Address already in use" and a spawn storm: the probe timed
	// out before the sidecar had registered its tuners, so every request started
	// another one. Wait for the one that holds the port instead.
	if portBound(port) {
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			if hdpumpReady(base) {
				return
			}
			time.Sleep(200 * time.Millisecond)
		}
		// Bound but never answering: a hung sidecar holding the port. Nothing can
		// replace it until it is gone, so kill it and start a fresh one below.
		n, _ := strconv.Atoi(port)
		if pid := listenerPID(n); pid > 0 {
			h.log.Printf("hdpump: port %s is bound by pid %d but /status never answered - killing it", port, pid)
			if p, err := os.FindProcess(pid); err == nil {
				_ = p.Kill()
			}
			time.Sleep(300 * time.Millisecond)
		} else {
			h.log.Printf("hdpump: port %s is bound but /status did not answer within 10s and no owner was found - leaving it alone", port)
			return
		}
	}
	if since := time.Since(hdpumpSpawned); !hdpumpSpawned.IsZero() && since < hdpumpCooldown {
		h.log.Printf("hdpump: not running; last start was %s ago, waiting before retrying", since.Round(time.Second))
		return
	}
	bin := filepath.Join(h.root, "hdpump")
	if _, err := os.Stat(bin); err != nil {
		h.log.Printf("hdpump: %v", err)
		return
	}
	cmd := exec.Command("/lib/ld-linux-armhf.so.3",
		"--library-path", "/lib:/usr/local/lib:/home/hybroad/lib", bin,
		"--serve", port, "--warm", strconv.Itoa(h.cfg().WarmSeconds))
	if logf, err := os.OpenFile(filepath.Join(h.root, "logs", "hdpump.log"),
		os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644); err == nil {
		cmd.Stdout, cmd.Stderr = logf, logf
	}
	if err := cmd.Start(); err != nil {
		h.log.Printf("hdpump: start failed: %v", err)
		return
	}
	hdpumpSpawned = time.Now()
	pid := cmd.Process.Pid
	go func() {
		if err := cmd.Wait(); err != nil {
			h.log.Printf("hdpump: pid %d exited: %v", pid, err)
		} else {
			h.log.Printf("hdpump: pid %d exited", pid)
		}
	}()
	// Wait for it to bind and join rather than returning while it is still
	// initialising: the caller's request would fail and the next one would try
	// to start a second copy.
	for i := 0; i < 60; i++ {
		if hdpumpReady(base) {
			h.log.Printf("hdpump: started pid %d on port %s", pid, port)
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
	h.log.Printf("hdpump: started pid %d on port %s but /status did not answer within 12s", pid, port)
}

// recpumpSession mirrors the sidecar's /status document.
type recpumpSession struct {
	Freq  int    `json:"freq"`
	Bw    int    `json:"bw"`
	Tuner int    `json:"tuner"`
	Refs  int    `json:"refs"`
	State string `json:"state"`
	// Live signal sample from the pump's own session thread (0-1000), refreshed
	// about once a second. Reported as -1 when the session is not locked.
	Lock     int `json:"lock"`
	Quality  int `json:"quality"`
	Strength int `json:"strength"`
	// Warm is set while the sidecar holds this multiplex for nobody: the
	// tuner is kept for warm_seconds after the last viewer so a reconnect
	// does not pay another tune.
	Warm   int   `json:"warm"`
	IdleMS int64 `json:"idle_ms"`
	Subs  []struct {
		Sid   int   `json:"sid"`
		Bytes int64 `json:"bytes"`
		Drops int64 `json:"drops"`
	} `json:"subs"`
}

func (h *hdhr) recpumpSessions() []recpumpSession {
	base := h.cfg().HdpumpURL
	if base == "" {
		base = "http://127.0.0.1:9990"
	}
	client := &http.Client{Timeout: 800 * time.Millisecond}
	resp, err := client.Get(base + "/status")
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	var doc struct {
		Sessions []recpumpSession `json:"sessions"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&doc); err != nil {
		return nil
	}
	return doc.Sessions
}

// recpumpActive lists the channels being watched through the sidecar, in the
// same LCN terms the menu and /api/state already use.
func (h *hdhr) recpumpActive() []string {
	var out []string
	for _, s := range h.recpumpSessions() {
		for _, sub := range s.Subs {
			if lcn := h.progs.lcnFor(sub.Sid); lcn != "" {
				out = append(out, lcn)
			} else {
				out = append(out, fmt.Sprintf("sid %d", sub.Sid))
			}
		}
	}
	sort.Strings(out)
	return out
}

// pumpInfo is the same live-pump state as slotsInfo, but structured: one entry
// per tuned multiplex with the services being pulled from it. The status page
// renders blocks from this instead of parsing the sentence in slots - a mux can
// carry six services, and the formatted string becomes unreadable that long.
func (h *hdhr) pumpInfo() []map[string]any {
	if h.cfg().StreamSource != "recpump" {
		return nil
	}
	var out []map[string]any
	for _, s := range h.recpumpSessions() {
		chans := []map[string]any{}
		for _, sub := range s.Subs {
			if sub.Sid == 0 {
				// A whole-multiplex subscriber: the EIT scanner (or any /mux
				// client). It is not a channel, so do not dress it up as one.
				chans = append(chans, map[string]any{"sid": 0, "lcn": 0, "name": "whole mux"})
				continue
			}
			lcn := h.progs.lcnFor(sub.Sid)
			entry := map[string]any{"sid": sub.Sid}
			if lcn != "" {
				entry["name"] = h.channelName(lcn)
				if n, err := strconv.Atoi(lcn); err == nil {
					entry["lcn"] = n
				} else {
					entry["lcn"] = 0
				}
			} else {
				entry["lcn"] = 0
				entry["name"] = fmt.Sprintf("sid %d", sub.Sid)
			}
			chans = append(chans, entry)
		}
		out = append(out, map[string]any{
			"tuner":    s.Tuner,
			"freq":     s.Freq,
			"viewers":  len(s.Subs),
			"channels": chans,
			"lock":     s.Lock,
			"quality":  s.Quality,
			"strength": s.Strength,
			"warm":     len(s.Subs) == 0,
		})
	}
	return out
}

// recpumpSlots describes tuners in the slots format, so the menu shows what is
// tuned even though this path uses no recording slot.
func (h *hdhr) recpumpSlots() []string {
	var out []string
	for _, s := range h.recpumpSessions() {
		var who []string
		for _, sub := range s.Subs {
			if sub.Sid == 0 {
				who = append(who, "whole mux")
				continue
			}
			name := h.progs.lcnFor(sub.Sid)
			if name != "" {
				if n := h.channelName(name); n != "" {
					who = append(who, fmt.Sprintf("lcn %s %s", name, n))
				} else {
					who = append(who, "lcn "+name)
				}
			} else {
				who = append(who, fmt.Sprintf("sid %d", sub.Sid))
			}
		}
		out = append(out, fmt.Sprintf("tuner%d: %d.%03d MHz, %s (%d viewer%s)",
			s.Tuner, s.Freq/1000, s.Freq%1000, strings.Join(who, ", "), len(s.Subs), plural(len(s.Subs))))
		if len(s.Subs) == 0 {
			out[len(out)-1] = fmt.Sprintf("tuner%d: %d.%03d MHz, warm (idle %ds)",
				s.Tuner, s.Freq/1000, s.Freq%1000, s.IdleMS/1000)
		}
	}
	return out
}

func plural(n int) string {
	if n == 1 {
		return ""
	}
	return "s"
}
