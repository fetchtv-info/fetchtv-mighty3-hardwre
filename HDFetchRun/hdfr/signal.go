package main

// Signal sweep.
//
// Answers "is my reception getting worse" from the tuner's own registers:
// per-multiplex lock, strength and quality, sampled through the pump and kept
// as a small time series.
//
// The sample has to happen *inside* the pump process. A second process that
// calls DTV_frontend_init while hdpump --serve is up blocks indefinitely (the
// vendor frontend stack initialises once per process; measured 2026-12-13), so
// this package never tunes anything itself: it asks the sidecar's /probe
// endpoint, which uses a session tuner module and refuses while a stream holds
// it. Scale is 0-1000, not percent, and quality saturates at 1000 whenever a
// mux is comfortably locked - strength is the series that moves.

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

// keepDays bounds the stored history the dashboard can offer without reading
// every file; one day is ~600 lines.
const keepDays = 7

type muxSample struct {
	At       int64 `json:"t"`
	Freq     int   `json:"freq"`
	Lock     int   `json:"lock"`
	Quality  int   `json:"q"`
	Strength int   `json:"s"`
}

type muxInfo struct {
	Freq  int
	Name  string
	Low   int // lowest LCN on the mux, which names it
	LCNs  []int
	Count int
}

type signalStore struct {
	hd  *hdhr
	log *Logger
	dir string

	mu       sync.Mutex
	series   []muxSample // oldest first
	last     time.Time
	err      string
	sweeping atomic.Bool
}

func newSignalStore(hd *hdhr, log *Logger, root string) *signalStore {
	s := &signalStore{hd: hd, log: log, dir: filepath.Join(root, "canary")}
	s.load()
	return s
}

// muxes lists the multiplexes carried by the stored channel list, one entry per
// frequency, named after the first service on it.
func (s *signalStore) muxes() []muxInfo {
	byFreq := map[int]*muxInfo{}
	for _, g := range s.hd.channelGroups() {
		if g.Freq <= 0 || len(g.LCNs) == 0 || len(g.Names) == 0 {
			continue
		}
		m := byFreq[g.Freq]
		if m == nil {
			m = &muxInfo{Freq: g.Freq, Name: g.Names[0], Low: g.LCNs[0]}
			byFreq[g.Freq] = m
		} else if g.LCNs[0] < m.Low {
			// The label is the mux's lowest-numbered service, not whichever
			// name sorted first: a multiplex is known by its main channel.
			m.Name = g.Names[0]
			m.Low = g.LCNs[0]
		}
		m.Count += len(g.LCNs)
		m.LCNs = append(m.LCNs, g.LCNs...)
	}
	out := make([]muxInfo, 0, len(byFreq))
	for _, m := range byFreq {
		sort.Ints(m.LCNs)
		out = append(out, *m)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Freq < out[j].Freq })
	return out
}

// Loop samples on an interval. A sweep that cannot run (a viewer in the last
// tuner slot, pump restarting) is skipped, not queued: the menu says when it
// last ran, and a gap in the series is honest.
func (s *signalStore) Loop() {
	for {
		time.Sleep(20 * time.Second)
		cur := s.hd.cfg()
		if cur.SignalSweepMinutes <= 0 || cur.StreamSource != "recpump" {
			continue
		}
		if time.Since(s.last) < time.Duration(cur.SignalSweepMinutes) * time.Minute {
			continue
		}
		s.sweep(cur.HdpumpURL, cur.DVBandwidth)
	}
}

// SweepNow runs one sweep on demand - the menu's "Sample now". Refused while
// another sweep is in flight so two sweeps cannot tune the same module.
func (s *signalStore) SweepNow() {
	cur := s.hd.cfg()
	if cur.SignalSweepMinutes <= 0 || cur.StreamSource != "recpump" {
		return
	}
	if s.sweeping.CompareAndSwap(false, true) {
		defer s.sweeping.Store(false)
		s.sweep(cur.HdpumpURL, cur.DVBandwidth)
	}
}

func (s *signalStore) sweep(base string, bw int) {
	s.last = time.Now()
	if base == "" {
		base = "http://127.0.0.1:9990"
	}
	// Nothing starts the sidecar until something asks to stream, so the first
	// sweep after a boot or an install would find nothing listening. Ask for it
	// the same way a viewer does; ensureHdpump waits for /status before it
	// returns, or reports why it could not start.
	s.hd.ensureHdpump()
	client := &http.Client{Timeout: 8 * time.Second}
	n, busy := 0, 0
	for _, m := range s.muxes() {
		url := fmt.Sprintf("%s/probe/%d/%d/%d", base, m.Freq, bw, signalTuner)
		resp, err := client.Get(url)
		if err != nil {
			s.err = err.Error()
			continue
		}
		defer resp.Body.Close()
		if resp.StatusCode == http.StatusConflict {
			busy++
			continue
		}
		if resp.StatusCode == http.StatusNotFound {
			// An older sidecar serves streams and answers /status but has no
			// /probe; the two binaries have to be installed together.
			s.err = "the installed pump has no /probe endpoint - install both binaries"
			continue
		}
		if resp.StatusCode != http.StatusOK {
			s.err = fmt.Sprintf("probe %d: status %d", m.Freq, resp.StatusCode)
			continue
		}
		var doc struct {
			Freq     int `json:"freq"`
			Lock     int `json:"lock"`
			Quality  int `json:"quality"`
			Strength int `json:"strength"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&doc); err != nil {
			s.err = fmt.Sprintf("probe %d: %v", m.Freq, err)
			continue
		}
		s.append(muxSample{At: time.Now().Unix(), Freq: m.Freq,
			Lock: doc.Lock, Quality: doc.Quality, Strength: doc.Strength})
		n++
	}
	if n == 0 && busy > 0 {
		s.err = "all muxes skipped: the sweep tuner was in use"
	}
	if n > 0 {
		s.err = ""
	}
	s.rotate()
}

func (s *signalStore) append(v muxSample) {
	s.mu.Lock()
	s.series = append(s.series, v)
	if len(s.series) > 8000 {
		s.series = s.series[len(s.series)-8000:]
	}
	s.mu.Unlock()
	if err := s.writeLine(v); err != nil {
		s.log.Printf("signal: append %v", err)
	}
}

func (s *signalStore) dayPath(t time.Time) string {
	return filepath.Join(s.dir, t.UTC().Format("2006-01-02")+".jsonl")
}

func (s *signalStore) writeLine(v muxSample) error {
	if err := os.MkdirAll(s.dir, 0o755); err != nil {
		return err
	}
	f, err := os.OpenFile(s.dayPath(time.Unix(v.At, 0)), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()
	b, _ := json.Marshal(v)
	_, err = f.Write(append(b, '\n'))
	return err
}

// load reads the retained files so a daemon restart keeps its history; the
// series is rebuilt oldest-first from the day files.
func (s *signalStore) load() {
	ents, err := os.ReadDir(s.dir)
	if err != nil {
		return
	}
	names := []string{}
	for _, e := range ents {
		if !e.IsDir() && filepath.Ext(e.Name()) == ".jsonl" {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	if len(names) > keepDays {
		names = names[len(names)-keepDays:]
	}
	s.mu.Lock()
	for _, n := range names {
		f, err := os.Open(filepath.Join(s.dir, n))
		if err != nil {
			continue
		}
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			var v muxSample
			if json.Unmarshal(sc.Bytes(), &v) == nil && v.Freq > 0 {
				s.series = append(s.series, v)
			}
		}
		f.Close()
	}
	if len(s.series) > 8000 {
		s.series = s.series[len(s.series)-8000:]
	}
	s.mu.Unlock()
}

// rotate drops day files past keepDays. The in-memory series is bounded
// separately, so a long-running daemon does not need a restart to shed it.
func (s *signalStore) rotate() {
	ents, err := os.ReadDir(s.dir)
	if err != nil {
		return
	}
	names := []string{}
	for _, e := range ents {
		if !e.IsDir() && filepath.Ext(e.Name()) == ".jsonl" {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	cut := time.Now().UTC().AddDate(0, 0, -keepDays).Format("2006-01-02")
	for _, n := range names {
		if n[:len("2006-01-02")] < cut {
			os.Remove(filepath.Join(s.dir, n))
		}
	}
}

// Snapshot is the document both UIs read: the latest value per mux (which also
// carries the sweep time and the reason the last sweep could not run) plus the
// series the chart draws.
func (s *signalStore) Snapshot() map[string]any {
	cur := s.hd.cfg()
	latest := map[int]muxSample{}
	s.mu.Lock()
	// Newest first, so the first sighting of a frequency is its latest sample.
	for i := len(s.series)-1; i >= 0; i-- {
		v := s.series[i]
		if _, ok := latest[v.Freq]; !ok {
			latest[v.Freq] = v
		}
	}
	cut := time.Now().Add(-24*time.Hour).Unix()
	hist := []muxSample{}
	for _, v := range s.series {
		if v.At >= cut {
			hist = append(hist, v)
		}
	}
	s.mu.Unlock()

	muxes := []map[string]any{}
	for _, m := range s.muxes() {
		row := map[string]any{"freq": m.Freq, "name": m.Name, "lcns": m.LCNs}
		if v, ok := latest[m.Freq]; ok {
			row["at"] = v.At
			row["lock"] = v.Lock
			row["quality"] = v.Quality
			row["strength"] = v.Strength
		}
		muxes = append(muxes, row)
	}
	return map[string]any{
		"enabled":  cur.SignalSweepMinutes > 0 && cur.StreamSource == "recpump",
		"interval": cur.SignalSweepMinutes,
		"tuner":    signalTuner,
		"error":    s.err,
		"muxes":    muxes,
		"history":  hist,
	}
}
