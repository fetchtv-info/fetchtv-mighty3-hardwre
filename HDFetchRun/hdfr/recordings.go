package main

// HDFR's own recordings, captured straight from hdpump.
//
// The vendor PVR index/file renamer is never touched: each recording is a
// plain MPEG-TS written under /mnt/usb1/HDFR/recordings (the box's internal
// SATA disk; /mnt/usb1 is just the mount point name). hdpump does the tuning
// and service filtering, the daemon keeps the HTTP response body flowing into
// the file, and metadata lives in <root>/state/recordings.json.
//
// Instant recording starts now and stops at the end of the programme that is
// on air (plus the configured post pad). The same recorder will later be driven
// by guide timers (scheduled start = programme start - pre pad).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const recDir = "/mnt/usb1/HDFR/recordings"

var errNoTuner = errors.New("no tuner available")
var errRecActive = errors.New("recording in progress")

// Recording is one row of state/recordings.json and of /api/recordings.
type Recording struct {
	ID        string `json:"id"`
	LCN       int    `json:"lcn"`
	Channel   string `json:"channel,omitempty"`
	Title     string `json:"title,omitempty"`
	Show      string `json:"show,omitempty"` // show/group name (usually Title)
	Desc      string `json:"desc,omitempty"`
	SubTitle  string `json:"subtitle,omitempty"`
	Episode   string `json:"episode,omitempty"`
	Rating    string `json:"rating,omitempty"`
	Image     string `json:"image,omitempty"` // guide artwork URL if any
	File      string `json:"file,omitempty"`  // basename inside recDir
	Start     int64  `json:"start"`
	End       int64  `json:"end"`
	StartedAt int64  `json:"started_at,omitempty"`
	StoppedAt int64  `json:"stopped_at,omitempty"`
	Status    string `json:"status"` // recording | done | stopped | failed | interrupted
	Error     string `json:"error,omitempty"`

	// Playback / watched tracking. Watched is set when 90% has been played or
	// <3 minutes remain (see watchedByProgress); it can also be set manually.
	Duration  int   `json:"duration,omitempty"` // seconds
	Position  int   `json:"position,omitempty"` // last reported playback position (s)
	Watched   bool  `json:"watched,omitempty"`
	WatchedAt int64 `json:"watched_at,omitempty"`
}

type recDS struct {
	Recording
	Size    int64  `json:"size"`
	Artwork string `json:"artwork,omitempty"` // cached TVmaze image URL if any
}

type recManager struct {
	h         *hdhr
	mu        sync.Mutex
	pruneMu   sync.Mutex
	recs      []Recording
	active    map[string]context.CancelFunc
	statePath string
	dir       string
}

func newRecManager(h *hdhr) *recManager {
	m := &recManager{
		h:         h,
		active:    map[string]context.CancelFunc{},
		statePath: filepath.Join(h.root, "state", "recordings.json"),
		dir:       recDir,
	}
	m.load()
	go m.loop()
	return m
}

func (m *recManager) load() {
	raw, err := os.ReadFile(m.statePath)
	if err != nil {
		return
	}
	var list []Recording
	if err := json.Unmarshal(raw, &list); err != nil {
		m.h.log.Printf("recordings: state unreadable: %v", err)
		return
	}
	changed := false
	for i := range list {
		r := &list[i]
		if r.Status == "recording" {
			// The HTTP stream died with the previous daemon process.
			r.Status = "interrupted"
			if r.StoppedAt == 0 {
				r.StoppedAt = time.Now().Unix()
			}
			changed = true
		}
		if r.Show == "" && r.Title != "" {
			r.Show = r.Title
			changed = true
		}
		if r.Duration == 0 {
			if d := derivedDuration(*r); d > 0 {
				r.Duration = d
				changed = true
			}
		}
		// Backfill guide metadata for recordings made before metadata capture.
		if r.Desc == "" && r.Rating == "" && r.Episode == "" && r.SubTitle == "" {
			if p := m.h.guideLookupForLCN(r.LCN, r.Start, r.Title); p != nil {
				r.Desc = trimDesc(p.Desc)
				r.SubTitle = p.SubTitle
				r.Episode = p.Episode
				r.Rating = p.Rating
				changed = true
			}
		}
	}
	m.recs = list
	if changed {
		m.saveLocked()
	}
}

// derivedDuration estimates a recording's length in seconds from its timestamps.
func derivedDuration(r Recording) int {
	if r.Duration > 0 {
		return r.Duration
	}
	if r.StoppedAt > r.StartedAt && r.StartedAt > 0 {
		return int(r.StoppedAt - r.StartedAt)
	}
	if r.End > r.Start && r.Start > 0 {
		return int(r.End - r.Start)
	}
	return 0
}

// watchedByProgress applies the "watched" rule: 90% played, or fewer than
// 3 minutes left on a recording longer than 3 minutes (short clips use 90%).
func watchedByProgress(pos, total int) bool {
	if total <= 0 || pos <= 0 {
		return false
	}
	if pos >= total {
		return true
	}
	if pos*10 >= total*9 {
		return true
	}
	if total > 180 && total-pos <= 180 {
		return true
	}
	return false
}

func (m *recManager) saveLocked() {
	_ = os.MkdirAll(filepath.Dir(m.statePath), 0o755)
	raw, err := json.MarshalIndent(m.recs, "", "  ")
	if err != nil {
		return
	}
	tmp := m.statePath + ".tmp"
	if os.WriteFile(tmp, append(raw, '\n'), 0o644) == nil {
		_ = os.Rename(tmp, m.statePath)
	}
}

// hasEpisode reports whether a usable recording of this show/episode already
// exists (done, recording, stopped or interrupted). Series expansion uses it to
// skip repeat airings of an episode that is already in the library — e.g. the
// guide lists Outback Opal Hunters S07E16 four times across the weekend.
// Failed attempts and recordings the user deleted do not count.
func (m *recManager) hasEpisode(showNorm, episode, subtitle string) bool {
	epk := episodeKey("", episode, subtitle)
	if epk == "" || showNorm == "" {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for i := range m.recs {
		r := &m.recs[i]
		if r.Status == "failed" {
			continue
		}
		show := r.Show
		if strings.TrimSpace(show) == "" {
			show = r.Title
		}
		if normShow(show) != showNorm {
			continue
		}
		if episodeKey(show, r.Episode, r.SubTitle) == epk {
			return true
		}
	}
	return false
}

func (m *recManager) recForProbe(id string) (Recording, string, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r := m.byIDLocked(id)
	if r == nil || r.File == "" {
		return Recording{}, "", false
	}
	return *r, filepath.Join(m.dir, r.File), true
}

func (m *recManager) byIDLocked(id string) *Recording {
	for i := range m.recs {
		if m.recs[i].ID == id {
			return &m.recs[i]
		}
	}
	return nil
}

// snapshot returns the recordings sorted newest first with file sizes filled in.
func (m *recManager) snapshot() map[string]any {
	m.mu.Lock()
	list := make([]recDS, 0, len(m.recs))
	for _, r := range m.recs {
		d := recDS{Recording: r}
		if d.Duration == 0 {
			d.Duration = derivedDuration(r)
		}
		if d.Show == "" {
			d.Show = r.Title
		}
		if m.h.art != nil && d.Show != "" {
			d.Artwork = m.h.art.urlFor(d.Show)
		}
		if r.File != "" {
			if st, err := os.Stat(filepath.Join(m.dir, r.File)); err == nil {
				d.Size = st.Size()
			}
		}
		list = append(list, d)
	}
	m.mu.Unlock()
	sort.Slice(list, func(i, j int) bool {
		ai, aj := list[i].StartedAt, list[j].StartedAt
		if ai == 0 {
			ai = list[i].Start
		}
		if aj == 0 {
			aj = list[j].Start
		}
		if ai != aj {
			return ai > aj
		}
		return list[i].ID > list[j].ID
	})
	cfg := m.h.cfg()
	return map[string]any{
		"now":          time.Now().Unix(),
		"dir":          m.dir,
		"disk_free_gb": pvrFreeGB(),
		"pre_pad_min":  cfg.RecPrePadMin,
		"post_pad_min": cfg.RecPostPadMin,
		"min_free_gb":  cfg.RecMinFreeGB,
		"recordings":   list,
	}
}

// guideLookupForLCN finds the guide programme covering unix time at for lcn,
// using the same sibling-LCN fallback as /api/now. If title is given, an exact
// title match is preferred; otherwise the first programme covering at is used.
func (h *hdhr) guideLookupForLCN(lcn int, at int64, title string) *tvhProgramme {
	if h.guide == nil {
		return nil
	}
	chans := h.streamableChannels()
	var target *Channel
	for i := range chans {
		if chans[i].LCN == lcn {
			c := chans[i]
			target = &c
			break
		}
	}
	order := []int{lcn}
	if target != nil {
		groupLCNs := map[string][]int{}
		for _, g := range h.channelGroups() {
			groupLCNs[g.Key] = g.LCNs
		}
		for _, l := range groupLCNs[h.groupKeyOf(*target)] {
			if l != lcn {
				order = append(order, l)
			}
		}
	}
	ids := h.guideChannelIDs()
	progs := h.programmes()
	var best *tvhProgramme
	for _, l := range order {
		id := ids[l]
		if id == "" {
			continue
		}
		for i := range progs {
			p := &progs[i]
			if p.ChannelID != id || at < p.Start || at >= p.Stop {
				continue
			}
			if title != "" && p.Title == title {
				cp := *p
				return &cp
			}
			if best == nil {
				cp := *p
				best = &cp
			}
		}
	}
	return best
}

// currentProgrammeForLCN finds the programme on air now for lcn from the active
// guide (works through the same sibling-LCN mapping as /api/now).
func (h *hdhr) currentProgrammeForLCN(lcn int) (title string, stop int64) {
	now := time.Now().Unix()
	for _, it := range h.nowGuide() {
		match := it.LCN == lcn
		if !match {
			for _, l := range it.LCNs {
				if l == lcn {
					match = true
					break
				}
			}
		}
		if match && it.Title != "" && it.Stop > now {
			return it.Title, it.Stop
		}
	}
	return "", 0
}

func recSlug(s string, max int) string {
	var b strings.Builder
	lastDash := false
	for _, r := range s {
		ok := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9')
		if ok {
			b.WriteRune(r)
			lastDash = false
		} else if !lastDash && b.Len() > 0 {
			b.WriteByte('-')
			lastDash = true
		}
		if b.Len() >= max {
			break
		}
	}
	out := strings.Trim(b.String(), "-")
	if out == "" {
		out = "recording"
	}
	return out
}

func (m *recManager) uniquePath(lcn int, channel, title string, now time.Time) (string, string) {
	_ = os.MkdirAll(m.dir, 0o755)
	base := now.UTC().Format("20060102-150405") + fmt.Sprintf("-%d-", lcn) + recSlug(title, 48)
	if title == "" {
		base = now.UTC().Format("20060102-150405") + fmt.Sprintf("-%d-", lcn) + recSlug(channel, 32)
	}
	for i := 0; ; i++ {
		name := base + ".ts"
		if i > 0 {
			name = fmt.Sprintf("%s-%d.ts", base, i)
		}
		full := filepath.Join(m.dir, name)
		if _, err := os.Stat(full); os.IsNotExist(err) {
			return full, name
		}
	}
}

type recStartOpts struct {
	LCN      int
	Channel  string
	Title    string
	Show     string
	Desc     string
	SubTitle string
	Episode  string
	Rating   string
	Image    string
	End      int64
	Why      string // "instant" or "sched"
	SchedID  string
}

// startStream opens one hdpump subscription and starts writing it to a new
// recording. It is the shared tail of instant and scheduled recordings.
func (m *recManager) startStream(nowT time.Time, opts recStartOpts) (Recording, error) {
	now := nowT.Unix()
	h := m.h
	lcn := opts.LCN

	// Idempotent while the same channel is already recording: a second start
	// should not open a duplicate tuner.
	m.mu.Lock()
	for _, r := range m.recs {
		if r.Status == "recording" && r.LCN == lcn {
			m.mu.Unlock()
			return r, nil
		}
	}
	m.mu.Unlock()

	// Make room first if the volume is under the auto-delete floor.
	m.pruneIfNeeded()

	url, err := h.recpumpURL(strconv.Itoa(lcn))
	if err != nil {
		h.log.Printf("record: lcn=%d: %v", lcn, err)
		return Recording{}, fmt.Errorf("%w: %v", errNoTuner, err)
	}
	h.ensureHdpump()

	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		cancel()
		return Recording{}, err
	}
	client := &http.Client{
		Transport: &http.Transport{
			DisableCompression: true,
			DialContext:        (&net.Dialer{Timeout: 3 * time.Second}).DialContext,
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		cancel()
		h.log.Printf("record: lcn=%d: %v", lcn, err)
		return Recording{}, fmt.Errorf("%w: %v", errNoTuner, err)
	}
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 200))
		resp.Body.Close()
		cancel()
		h.log.Printf("record: lcn=%d: hdpump %s: %s", lcn, resp.Status, strings.TrimSpace(string(body)))
		if resp.StatusCode == http.StatusServiceUnavailable || resp.StatusCode == http.StatusConflict {
			return Recording{}, errNoTuner
		}
		return Recording{}, fmt.Errorf("hdpump returned %s", resp.Status)
	}

	channel := opts.Channel
	if channel == "" {
		channel = h.channelName(strconv.Itoa(lcn))
	}
	title := opts.Title
	if title == "" {
		title = channel
	}
	show := opts.Show
	if show == "" {
		show = title
	}
	cfg := h.cfg()
	end := opts.End
	if end < now+60 {
		end = now + 60
	}

	fullPath, base := m.uniquePath(lcn, channel, title, nowT)
	f, err := os.OpenFile(fullPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
	if err != nil {
		resp.Body.Close()
		cancel()
		return Recording{}, fmt.Errorf("create recording: %w", err)
	}

	id := fmt.Sprintf("rec-%d", nowT.UnixNano())
	rec := Recording{
		ID:        id,
		LCN:       lcn,
		Channel:   channel,
		Title:     title,
		Show:      show,
		Desc:      trimDesc(opts.Desc),
		SubTitle:  opts.SubTitle,
		Episode:   opts.Episode,
		Rating:    opts.Rating,
		Image:     opts.Image,
		File:      base,
		Start:     now,
		End:       end,
		StartedAt: now,
		Status:    "recording",
	}
	m.mu.Lock()
	m.recs = append(m.recs, rec)
	m.active[id] = cancel
	m.saveLocked()
	m.mu.Unlock()

	extra := ""
	if opts.Why == "sched" && opts.SchedID != "" {
		extra = " sched=" + opts.SchedID
	}
	h.log.Printf("record: start id=%s lcn=%d title=%q file=%s until=%d (post %d min)%s",
		id, lcn, title, base, end, cfg.RecPostPadMin, extra)
	if h.art != nil && show != "" {
		h.art.ensure(show)
	}
	go m.copyLoop(id, f, resp.Body, cancel)
	return rec, nil
}

func (m *recManager) StartInstant(lcn int) (Recording, error) {
	nowT := time.Now()
	now := nowT.Unix()
	h := m.h
	title, stop := h.currentProgrammeForLCN(lcn)
	meta := h.guideLookupForLCN(lcn, now, title)
	if meta != nil {
		if title == "" {
			title = meta.Title
		}
		if stop == 0 {
			stop = meta.Stop
		}
	}
	cfg := h.cfg()
	end := stop + int64(cfg.RecPostPadMin)*60
	if stop == 0 || end <= now+30 {
		end = now + 3600 // no guide entry: fall back to an hour
	}
	if end < now+60 {
		end = now + 60
	}
	opts := recStartOpts{
		LCN:   lcn,
		Title: title,
		Show:  title,
		End:   end,
		Why:   "instant",
	}
	if meta != nil {
		opts.Desc = meta.Desc
		opts.SubTitle = meta.SubTitle
		opts.Episode = meta.Episode
		opts.Rating = meta.Rating
		opts.Image = meta.Image
	}
	return m.startStream(nowT, opts)
}

// StartScheduled starts a guide-timer recording using the schedule entry's own
// metadata and planned stop time (programme stop + post pad).
func (m *recManager) StartScheduled(e SchedEntry) (Recording, error) {
	nowT := time.Now()
	cfg := m.h.cfg()
	end := e.Stop + int64(cfg.RecPostPadMin)*60
	if end < nowT.Unix()+60 {
		end = nowT.Unix() + 60
	}
	return m.startStream(nowT, recStartOpts{
		LCN:      e.LCN,
		Channel:  e.Channel,
		Title:    e.Title,
		Show:     e.Show,
		Desc:     e.Desc,
		SubTitle: e.SubTitle,
		Episode:  e.Episode,
		Rating:   e.Rating,
		Image:    e.Image,
		End:      end,
		Why:      "sched",
		SchedID:  e.ID,
	})
}

func (m *recManager) statusByID(id string) (string, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r := m.byIDLocked(id)
	if r == nil {
		return "", false
	}
	return r.Status, true
}

func (m *recManager) copyLoop(id string, f *os.File, body io.ReadCloser, cancel context.CancelFunc) {
	defer cancel()
	buf := make([]byte, 64*1024)
	var total int64
	var readErr error
	for {
		n, err := body.Read(buf)
		if n > 0 {
			if _, werr := f.Write(buf[:n]); werr != nil {
				readErr = werr
				break
			}
			total += int64(n)
		}
		if err != nil {
			readErr = err
			break
		}
	}
	_ = body.Close()
	err := f.Close()

	now := time.Now().Unix()
	m.mu.Lock()
	r := m.byIDLocked(id)
	if r != nil {
		if r.Status == "recording" {
			switch {
			case total == 0:
				r.Status = "failed"
				r.Error = "no data received"
			case readErr != nil && readErr != io.EOF:
				r.Status = "stopped"
				r.Error = readErr.Error()
			default:
				r.Status = "done"
			}
		}
		if r.StoppedAt == 0 {
			r.StoppedAt = now
		}
		if r.Status == "failed" && r.Error == "" && err != nil {
			r.Error = err.Error()
		}
	}
	delete(m.active, id)
	m.saveLocked()
	m.mu.Unlock()

	m.h.log.Printf("record: end id=%s bytes=%d status=%v err=%v", id, total, func() string {
		m.mu.Lock()
		defer m.mu.Unlock()
		if r := m.byIDLocked(id); r != nil {
			return r.Status
		}
		return "?"
	}(), readErr)
}

func (m *recManager) Stop(id string) bool {
	m.mu.Lock()
	r := m.byIDLocked(id)
	if r == nil || r.Status != "recording" {
		m.mu.Unlock()
		return false
	}
	r.Status = "stopped"
	r.StoppedAt = time.Now().Unix()
	cancel := m.active[id]
	m.saveLocked()
	m.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	m.h.log.Printf("record: stop requested id=%s", id)
	return true
}

// Delete removes one finished recording (file and state entry). Active
// recordings are refused. Returns (false, nil) when the id is unknown.
func (m *recManager) Delete(id string) (bool, error) {
	m.mu.Lock()
	r := m.byIDLocked(id)
	if r == nil {
		m.mu.Unlock()
		return false, nil
	}
	if r.Status == "recording" {
		m.mu.Unlock()
		return false, errRecActive
	}
	rec := *r
	m.mu.Unlock()
	if rec.File != "" && filepath.Base(rec.File) == rec.File {
		if err := os.Remove(filepath.Join(m.dir, rec.File)); err != nil && !os.IsNotExist(err) {
			return false, err
		}
	}
	m.mu.Lock()
	out := m.recs[:0]
	found := false
	for _, x := range m.recs {
		if x.ID == id {
			found = true
			continue
		}
		out = append(out, x)
	}
	m.recs = out
	m.saveLocked()
	m.mu.Unlock()
	m.h.log.Printf("record: deleted id=%s title=%q file=%s", rec.ID, rec.Title, rec.File)
	return found, nil
}

// pruneIfNeeded deletes recordings until free space is back above the
// configured floor (default 10 GB). Deletion order: watched recordings oldest
// recorded first (oldest watched -> newest watched), then unwatched recordings
// oldest first. Active recordings and files outside m.dir are never touched.
// Returns the number of recordings deleted.
func (m *recManager) pruneIfNeeded() int {
	cfg := m.h.cfg()
	minGB := cfg.RecMinFreeGB
	if minGB <= 0 {
		return 0
	}
	if !pvrLow(minGB) {
		return 0
	}
	m.pruneMu.Lock()
	defer m.pruneMu.Unlock()
	// Re-check under pruneMu: another caller may just have freed enough.
	if !pvrLow(minGB) {
		return 0
	}
	return m.pruneRecordings(minGB, pvrFreeBytes)
}

// pruneRecordings is the testable core of auto-delete: it uses freeBytes to
// read free space (pvrFreeBytes in production) and removes files under m.dir.
func (m *recManager) pruneRecordings(minGB int, freeBytes func() (uint64, error)) int {
	m.mu.Lock()
	var watched, unwatched []Recording
	for _, r := range m.recs {
		if r.Status == "recording" || r.File == "" {
			continue
		}
		if filepath.Base(r.File) != r.File {
			continue
		}
		if _, err := os.Stat(filepath.Join(m.dir, r.File)); err != nil {
			continue
		}
		if r.Watched {
			watched = append(watched, r)
		} else {
			unwatched = append(unwatched, r)
		}
	}
	m.mu.Unlock()
	startOf := func(r Recording) int64 {
		if r.StartedAt != 0 {
			return r.StartedAt
		}
		return r.Start
	}
	sort.Slice(watched, func(i, j int) bool {
		ai, aj := startOf(watched[i]), startOf(watched[j])
		if ai != aj {
			return ai < aj
		}
		return watched[i].WatchedAt < watched[j].WatchedAt
	})
	sort.Slice(unwatched, func(i, j int) bool {
		ai, aj := startOf(unwatched[i]), startOf(unwatched[j])
		if ai != aj {
			return ai < aj
		}
		return unwatched[i].ID < unwatched[j].ID
	})
	cands := append(watched, unwatched...)
	deleted := 0
	for _, r := range cands {
		free, err := freeBytes()
		if err != nil || free >= uint64(minGB)<<30 {
			break
		}
		full := filepath.Join(m.dir, r.File)
		if err := os.Remove(full); err != nil && !os.IsNotExist(err) {
			m.h.log.Printf("record: auto-delete failed id=%s file=%s: %v", r.ID, r.File, err)
			continue
		}
		m.mu.Lock()
		out := m.recs[:0]
		for _, x := range m.recs {
			if x.ID != r.ID {
				out = append(out, x)
			}
		}
		m.recs = out
		m.saveLocked()
		m.mu.Unlock()
		deleted++
		m.h.log.Printf("record: auto-delete id=%s title=%q watched=%v file=%s free=%dGB floor=%dGB",
			r.ID, r.Title, r.Watched, r.File, free>>30, minGB)
	}
	if deleted > 0 {
		m.h.log.Printf("record: auto-delete done removed=%d free=%.1fGB floor=%dGB", deleted, pvrFreeGB(), minGB)
	}
	return deleted
}

// UpdateProgress records the playback position/duration reported by the page
// and applies the watched rule. force is "", "watched" or "unwatched".
func (m *recManager) UpdateProgress(id string, pos, total int, force string) (Recording, bool) {
	m.mu.Lock()
	defer func() { m.mu.Unlock() }()
	r := m.byIDLocked(id)
	if r == nil {
		return Recording{}, false
	}
	if r.Status == "recording" && total > 0 {
		// ignore attempts to update a still-running file via progress
		return *r, true
	}
	if total > 0 {
		r.Duration = total
	}
	if pos >= 0 {
		r.Position = pos
	}
	switch force {
	case "watched":
		if !r.Watched {
			r.Watched = true
			r.WatchedAt = time.Now().Unix()
		}
	case "unwatched":
		r.Watched = false
		r.WatchedAt = 0
	default:
		if !r.Watched && watchedByProgress(pos, total) {
			r.Watched = true
			r.WatchedAt = time.Now().Unix()
			m.h.log.Printf("record: watched id=%s pos=%d total=%d", r.ID, pos, total)
		}
	}
	m.saveLocked()
	return *r, true
}

// loop ends recordings at their planned stop time (programme end + post pad).
func (m *recManager) loop() {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	ticks := 0
	for range t.C {
		now := time.Now().Unix()
		m.mu.Lock()
		changed := false
		for i := range m.recs {
			r := &m.recs[i]
			if r.Status == "recording" && r.End > 0 && now >= r.End {
				r.Status = "done"
				r.StoppedAt = now
				if cancel := m.active[r.ID]; cancel != nil {
					cancel()
				}
				changed = true
				m.h.log.Printf("record: end of programme reached id=%s lcn=%d", r.ID, r.LCN)
			}
		}
		if changed {
			m.saveLocked()
		}
		m.mu.Unlock()
		ticks++
		if ticks%15 == 0 {
			m.pruneIfNeeded()
		}
	}
}

func (h *hdhr) registerRecordings(mux *http.ServeMux) {
	mux.HandleFunc("/api/recordings", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "GET only", http.StatusMethodNotAllowed)
			return
		}
		writeJSON(w, h.recs.snapshot())
	})

	mux.HandleFunc("/api/record/instant", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "POST only", http.StatusMethodNotAllowed)
			return
		}
		lcn, err := strconv.Atoi(r.URL.Query().Get("lcn"))
		if err != nil || lcn <= 0 {
			http.Error(w, "lcn= required", http.StatusBadRequest)
			return
		}
		rec, err := h.recs.StartInstant(lcn)
		if err != nil {
			status := http.StatusInternalServerError
			msg := err.Error()
			if errors.Is(err, errNoTuner) {
				status = http.StatusServiceUnavailable
				msg = "no tuner available"
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": msg})
			return
		}
		writeJSON(w, map[string]any{"ok": true, "recording": rec})
	})

	mux.HandleFunc("/api/recording/info", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "GET only", http.StatusMethodNotAllowed)
			return
		}
		id := r.URL.Query().Get("id")
		if id == "" {
			http.Error(w, "id= required", http.StatusBadRequest)
			return
		}
		rec, path, ok := h.recs.recForProbe(id)
		if !ok {
			http.Error(w, "unknown recording", http.StatusNotFound)
			return
		}
		var size int64
		if st, err := os.Stat(path); err == nil {
			size = st.Size()
		}
		out := map[string]any{"id": rec.ID, "file": rec.File, "path": path, "size": size}
		streams, err := probeRecordingStreams(path)
		if err != nil {
			out["error"] = err.Error()
		} else {
			out["streams"] = streams
		}
		writeJSON(w, out)
	})

	mux.HandleFunc("/api/record/progress", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "POST only", http.StatusMethodNotAllowed)
			return
		}
		q := r.URL.Query()
		id := q.Get("id")
		if id == "" {
			http.Error(w, "id= required", http.StatusBadRequest)
			return
		}
		pos := -1
		total := 0
		if v := q.Get("pos"); v != "" {
			if n, err := strconv.Atoi(v); err == nil {
				pos = n
			}
		}
		if v := q.Get("total"); v != "" {
			if n, err := strconv.Atoi(v); err == nil {
				total = n
			}
		}
		force := q.Get("mark")
		if force != "watched" && force != "unwatched" {
			force = ""
		}
		rec, ok := h.recs.UpdateProgress(id, pos, total, force)
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			writeJSON(w, map[string]any{"ok": false, "error": "unknown recording"})
			return
		}
		writeJSON(w, map[string]any{"ok": true, "watched": rec.Watched, "recording": rec})
	})

	mux.HandleFunc("/api/record/delete", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "POST only", http.StatusMethodNotAllowed)
			return
		}
		id := r.URL.Query().Get("id")
		if id == "" {
			http.Error(w, "id= required", http.StatusBadRequest)
			return
		}
		ok, err := h.recs.Delete(id)
		if err != nil {
			status := http.StatusInternalServerError
			if errors.Is(err, errRecActive) {
				status = http.StatusConflict
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		if !ok {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "unknown recording"})
			return
		}
		writeJSON(w, map[string]any{"ok": true, "deleted": id})
	})

	mux.HandleFunc("/api/record/stop", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "POST only", http.StatusMethodNotAllowed)
			return
		}
		id := r.URL.Query().Get("id")
		if id == "" {
			http.Error(w, "id= required", http.StatusBadRequest)
			return
		}
		if !h.recs.Stop(id) {
			w.WriteHeader(http.StatusNotFound)
			writeJSON(w, map[string]any{"ok": false, "error": "not recording"})
			return
		}
		writeJSON(w, map[string]any{"ok": true})
	})
}
