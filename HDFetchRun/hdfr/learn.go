package main

// Filling the program map on a box that has never played anything.
//
// state/programs-pmt.json is written only by the recorder path: a channel is
// learned when a recording the daemon started is identified from its PMT. On a
// fresh install the map is empty, so the recpump engine has no program number to
// ask the sidecar for and every first play falls back to the recorder. That works,
// but it makes the box look broken until each channel has been visited once.
//
// This is the same learning, driven by a queue instead of by a viewer: pick every
// advertised channel that has no program number, start the recorder for it, wait
// for the PMT to be read (acquire does the learning), stop it again. One tuner,
// serialised, a few seconds per channel, and it runs once after the first boot.

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"sync"
	"time"
)

const learnStateName = "learn.json"

// learnBootAttempts bounds the automatic pass: a box that cannot learn (a stuck
// recorder, a tuner that never frees) must not retry forever on every boot.
const learnBootAttempts = 3

type learnState struct {
	mu sync.Mutex

	running bool
	trigger string
	total   int
	done    int
	learned int
	failed  []string
	current string
	started time.Time

	// persisted, so the automatic pass knows whether it has already run
	attempts   int
	lastRun    string
	lastFailed []string
}

type learnFile struct {
	Attempts int      `json:"attempts"`
	At       string   `json:"at"`
	Learned  int      `json:"learned"`
	Failed   []string `json:"failed"`
}

func loadLearnState(root string) *learnState {
	l := &learnState{}
	if b, err := os.ReadFile(filepath.Join(root, "state", learnStateName)); err == nil {
		var f learnFile
		if json.Unmarshal(b, &f) == nil {
			l.attempts = f.Attempts
			l.lastRun = f.At
			l.lastFailed = f.Failed
		}
	}
	return l
}

func (h *hdhr) learnPath() string {
	return filepath.Join(h.root, "state", learnStateName)
}

func (h *hdhr) saveLearn(attempts int, at string, learned int, failed []string) {
	if failed == nil {
		failed = []string{}
	}
	b, err := json.MarshalIndent(learnFile{Attempts: attempts, At: at, Learned: learned, Failed: failed}, "", " ")
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(h.learnPath()), 0o755)
	tmp := h.learnPath() + ".tmp"
	if os.WriteFile(tmp, append(b, '\n'), 0o644) == nil {
		_ = os.Rename(tmp, h.learnPath())
	}
}

// learnSnapshot is what /api/state and the admin page show.
func (h *hdhr) learnSnapshot() map[string]any {
	l := h.learn
	l.mu.Lock()
	defer l.mu.Unlock()
	failed := make([]string, len(l.failed))
	copy(failed, l.failed)
	out := map[string]any{
		"running":  l.running,
		"trigger":  l.trigger,
		"total":    l.total,
		"done":     l.done,
		"learned":  l.learned,
		"failed":   failed,
		"current":  l.current,
		"attempts": l.attempts,
		"last_run": l.lastRun,
	}
	if len(h.channelList()) > 0 {
		out["unmapped"] = len(h.learnCandidates())
	}
	return out
}

// learnCandidates is every channel a client could be offered that has no program
// number yet: advertised (so an LCN switched off in the editor is skipped) and not
// audio-only, which can never be recorded.
func (h *hdhr) learnCandidates() []string {
	keep := h.advertisedSet()
	var out []string
	for _, c := range h.channelList() {
		lcn := strconv.Itoa(c.LCN)
		if h.progs.known(lcn) {
			continue
		}
		if keep != nil && !keep[c.LCN] {
			continue
		}
		if h.unstreamable(lcn, c.Name) {
			continue
		}
		out = append(out, lcn)
	}
	sort.Slice(out, func(i, j int) bool {
		a, _ := strconv.Atoi(out[i])
		b, _ := strconv.Atoi(out[j])
		return a < b
	})
	return out
}

// startLearn begins a pass in the background; it reports false when one is
// already running.
func (h *hdhr) startLearn(trigger string) bool {
	l := h.learn
	l.mu.Lock()
	if l.running {
		l.mu.Unlock()
		return false
	}
	cands := h.learnCandidates()
	if len(cands) == 0 {
		l.mu.Unlock()
		return false
	}
	l.running = true
	l.trigger = trigger
	l.total = len(cands)
	l.done, l.learned = 0, 0
	l.failed = nil
	l.current = ""
	l.started = time.Now()
	l.mu.Unlock()

	h.log.Printf("learn: %d channel(s) without a program number, pass started (%s)", len(cands), trigger)
	go h.learnLoop(cands)
	return true
}

// passVerdict lists the channels that wrote nothing while channels later in the
// same pass did record. They are the service's problem, not the tuner's; a channel
// that fails after every success cannot be told apart from a stuck tuner and is
// left alone.
func passVerdict(cands, failed []string, learnedAt map[string]int) []string {
	var out []string
	for _, lcn := range failed {
		pos := -1
		for i, c := range cands {
			if c == lcn {
				pos = i
				break
			}
		}
		if pos < 0 {
			continue
		}
		for _, at := range learnedAt {
			if at > pos {
				out = append(out, lcn)
				break
			}
		}
	}
	return out
}

func (h *hdhr) learnLoop(cands []string) {
	l := h.learn
	learned := 0
	failed := []string{}
	learnedAt := map[string]int{}   // lcn -> position in the pass when it succeeded
	for i, lcn := range cands {
		l.mu.Lock()
		l.current = lcn
		l.mu.Unlock()

		if h.learnOne(lcn) {
			learned++
			learnedAt[lcn] = i
		} else {
			failed = append(failed, lcn)
		}

		l.mu.Lock()
		l.done++
		l.learned = learned
		l.failed = failed
		l.mu.Unlock()
	}

	/* A channel that wrote nothing, followed later in the same pass by one that
	   recorded, is not evidence of a stuck tuner: the box could record after that
	   point, so the service is what cannot be recorded. Mark it here rather than
	   waiting for a stream attempt to prove it twice - on a fresh install the
	   failure happens before anything has recorded, so the streaming path sees
	   "recorder never proven" and blames the tuner. */
	dropped := []string{}
	for _, lcn := range passVerdict(cands, failed, learnedAt) {
		if h.audio.learn(lcn, h.channelName(lcn)) {
			dropped = append(dropped, lcn)
			h.log.Printf("learn: lcn %s wrote nothing while later channels recorded - marking it unrecordable (state/%s)", lcn, audioOnlyStateName)
		}
	}

	at := time.Now().UTC().Format(time.RFC3339)
	l.mu.Lock()
	l.running = false
	l.current = ""
	l.attempts++
	attempts := l.attempts
	l.lastRun = at
	l.lastFailed = failed
	l.mu.Unlock()

	h.saveLearn(attempts, at, learned, failed)
	h.log.Printf("learn: pass finished - %d of %d learned, %d failed", learned, len(cands), len(failed))
	if len(dropped) > 0 {
		// The verdict came from this pass, so any "tuner appears stuck" warning that
		// named one of these channels was the wrong conclusion.
		h.mu.Lock()
		if w := h.tunerWarn; w != nil {
			for _, lcn := range dropped {
				if w.LCN == lcn {
					h.tunerWarn = nil
					h.log.Printf("tuners: clearing the stuck-tuner warning for lcn %s - it is unrecordable, not a tuner fault", lcn)
					break
				}
			}
		}
		h.mu.Unlock()
	}
	if len(failed) > 0 {
		h.log.Printf("learn: still unlearned: %v", failed)
	}
}

// learnOne records one channel and stops it again. acquire() is what learns: it
// reads the PMT of the recording this start created and writes the program number
// into the map. Building that a second time here would mean two code paths that
// must agree about which file belongs to which channel.
func (h *hdhr) learnOne(lcn string) bool {
	if _, err := h.acquire(lcn); err != nil {
		h.log.Printf("learn: lcn %s: %v", lcn, err)
		return false
	}
	defer h.releaseStream(lcn)

	// acquire learns synchronously when the PMT is already in the file and
	// otherwise leaves a goroutine that waits up to 15 s for it.
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		if h.progs.known(lcn) {
			return true
		}
		time.Sleep(250 * time.Millisecond)
	}
	return h.progs.known(lcn)
}

// recorderStreams lists what is being served by the recorder while the recpump
// engine is configured. Those streams are invisible to slotsInfo (which reports
// sidecar sessions only), and a first play on an empty map is exactly that case -
// so the status page looks idle while something is genuinely streaming.
func (h *hdhr) recorderStreams() []string {
	if h.cfg().StreamSource != "recpump" {
		return nil // the recorder engine already reports these as tuner slots
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	out := []string{}
	for lcn, ls := range h.streams {
		if ls.idle {
			continue
		}
		out = append(out, fmt.Sprintf("recorder: lcn %s (%d client(s))", lcn, ls.refs))
	}
	sort.Strings(out)
	return out
}

// learnAfterBoot runs the pass once, on a box that has channels and no learned
// map. It waits for the daemon to settle (guide fetch, page posting its channel
// list) before taking a tuner for a few minutes.
func (h *hdhr) learnAfterBoot() {
	time.Sleep(75 * time.Second)
	if len(h.channelList()) == 0 {
		h.log.Printf("learn: no channel list yet, first-boot pass skipped")
		return
	}
	cands := h.learnCandidates()
	if len(cands) == 0 {
		h.log.Printf("learn: every channel already has a program number, nothing to do")
		return
	}

	l := h.learn
	l.mu.Lock()
	attempts := l.attempts
	failedBefore := map[string]bool{}
	for _, c := range l.lastFailed {
		failedBefore[c] = true
	}
	l.mu.Unlock()

	if attempts >= learnBootAttempts {
		// A rescan can introduce channels that no earlier pass tried; those are
		// new work, not a retry of what already failed.
		fresh := false
		for _, c := range cands {
			if !failedBefore[c] {
				fresh = true
				break
			}
		}
		if !fresh {
			h.log.Printf("learn: first-boot pass skipped - already attempted %d time(s)", attempts)
			return
		}
		l.mu.Lock()
		l.attempts = 0
		l.mu.Unlock()
		h.log.Printf("learn: channels appeared that no earlier pass tried, allowing another pass")
	}

	h.startLearn("first-boot")
}
