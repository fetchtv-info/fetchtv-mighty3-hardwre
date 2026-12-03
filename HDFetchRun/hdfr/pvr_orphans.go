package main

// Orphan handling: recorders and files left behind by a start that never
// resolved to a file, and zero-byte stubs the vendor index still holds.
//
// The rule that shapes all of this: recordings are never unlinked. Removal goes
// through the vendor index (Ag_playBack_deleteFile), which is the only thing
// that keeps the box's own index consistent.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// A start is remembered by id the moment the box reports one, because the file
// it creates is only discovered seconds later. A daemon that restarts inside
// that window would otherwise leave a recorder running that nothing knows the
// id of - the tuner stays taken until the box reboots.

func (h *hdhr) pendingPath() string { return filepath.Join(h.root, "state", "pending.json") }

func (h *hdhr) loadPending() {
	h.mu.Lock()
	h.pending = map[string]string{}
	h.mu.Unlock()
	raw, err := os.ReadFile(h.pendingPath())
	if err != nil {
		return
	}
	m := map[string]string{}
	if err := json.Unmarshal(raw, &m); err != nil {
		h.log.Printf("state: cannot parse %s: %v", h.pendingPath(), err)
		return
	}
	h.mu.Lock()
	h.pending = m
	h.mu.Unlock()
}

func (h *hdhr) savePending() {
	h.mu.Lock()
	buf, err := json.MarshalIndent(h.pending, "", "  ")
	h.mu.Unlock()
	if err != nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(h.pendingPath()), 0o755); err != nil {
		return
	}
	if err := writeFileSync(h.pendingPath(), append(buf, '\n'), 0o644); err != nil {
		h.log.Printf("state: cannot write pending starts: %v", err)
	}
}

// notePending records a start that has an id but not yet a file.
func (h *hdhr) notePending(id, lcn string) {
	if id == "" || id == "0" {
		return
	}
	h.mu.Lock()
	if h.pending == nil {
		h.pending = map[string]string{}
	}
	h.pending[id] = lcn + "|" + strconv.FormatInt(time.Now().Unix(), 10)
	h.mu.Unlock()
	h.savePending()
}

// clearPending drops a start once it resolved to a file (or was abandoned).
func (h *hdhr) clearPending(id string) {
	if id == "" {
		return
	}
	h.mu.Lock()
	_, had := h.pending[id]
	delete(h.pending, id)
	h.mu.Unlock()
	if had {
		h.savePending()
	}
}

func (h *hdhr) pendingList() map[string]string {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make(map[string]string, len(h.pending))
	for k, v := range h.pending {
		out[k] = v
	}
	return out
}

// reconcilePending stops and deletes recordings whose start never resolved to a
// file: the id is in the vendor index, so the recorder can be stopped by id and
// the entry removed through the API instead of holding a tuner forever.
func (h *hdhr) reconcilePending() {
	for id, val := range h.pendingList() {
		parts := strings.SplitN(val, "|", 2)
		lcn := parts[0]
		// Give a start in this run time to finish before judging it: only a
		// start older than the recording wait can be a leftover.
		if len(parts) == 2 {
			if at, err := strconv.ParseInt(parts[1], 10, 64); err == nil {
				if time.Since(time.Unix(at, 0)) < 90*time.Second {
					continue
				}
			}
		}
		c := h.cmds.add("pvrfindid", id)
		rep, ok := h.cmds.wait(c.ID, 10*time.Second)
		if !ok || !rep.OK {
			h.log.Printf("pvr: pending start id=%s (lcn=%s) is not in the vendor index; forgetting it", id, lcn)
			h.clearPending(id)
			continue
		}
		name := detailValue(rep.Detail, "name")
		h.log.Printf("pvr: pending start id=%s (lcn=%s) produced %s and never resolved; stopping it", id, lcn, name)
		c2 := h.cmds.add("stream_stopid", id)
		rep2, ok2 := h.cmds.wait(c2.ID, 15*time.Second)
		h.log.Printf("pvr:   stop id=%s -> %s", id, startDetail(rep2, ok2))
		c3 := h.cmds.add("pvrdeleteid", id)
		rep3, ok3 := h.cmds.wait(c3.ID, 15*time.Second)
		h.log.Printf("pvr:   delete id=%s -> %s", id, startDetail(rep3, ok3))
		h.clearPending(id)
	}
}

// sweepZeroByteStubs removes zero-byte recordings through the vendor index.
// A file with no bytes cannot be anyone's programme, and leaving it in place is
// not neutral: the box's allocator keeps handing the name out again, and each
// stub is one more entry the index has to carry.
func (h *hdhr) sweepZeroByteStubs(inUse map[string]bool) int {
	entries, err := os.ReadDir(pvrDir)
	if err != nil {
		return 0
	}
	removed := 0
	for _, e := range entries {
		name := e.Name()
		if !strings.HasSuffix(name, ".mpg") || !validRecName.MatchString(name) || inUse[name] {
			continue
		}
		info, err := e.Info()
		if err != nil || info.Size() != 0 {
			continue
		}
		// A start in flight creates the file empty and fills it seconds later.
		if time.Since(info.ModTime()) < 2*time.Minute {
			continue
		}
		c := h.cmds.add("pvrfind", name)
		rep, ok := h.cmds.wait(c.ID, 10*time.Second)
		if !ok || !rep.OK {
			h.log.Printf("pvr: zero-byte %s: the page could not read the index - left in place", name)
			continue
		}
		if strings.Contains(rep.Detail, "missing") {
			// Not in the index at all. The only reason never to unlink is the
			// stale entry an unlink leaves behind; with no entry there is
			// nothing to desynchronise, and the file is provably empty. Refuse
			// when the index looks unreadable (count=0), because then "missing"
			// may just mean the page has not loaded it yet.
			n := 0
			for _, f := range strings.Fields(rep.Detail) {
				if strings.HasPrefix(f, "count=") {
					n, _ = strconv.Atoi(strings.TrimPrefix(f, "count="))
				}
			}
			if n == 0 {
				h.log.Printf("pvr: zero-byte %s: index reports no entries - left in place", name)
				continue
			}
			if err := os.Remove(filepath.Join(pvrDir, name)); err != nil {
				h.log.Printf("pvr: zero-byte %s could not be removed: %v", name, err)
				continue
			}
			h.log.Printf("pvr: zero-byte stub %s removed (not in the vendor index, %d entries scanned)", name, n)
			removed++
			continue
		}
		id := detailValue(rep.Detail, "id")
		c2 := h.cmds.add("pvrdeleteid", id)
		rep2, ok2 := h.cmds.wait(c2.ID, 10*time.Second)
		h.log.Printf("pvr: zero-byte stub %s (id=%s) removed: %s", name, id, startDetail(rep2, ok2))
		removed++
	}
	return removed
}
