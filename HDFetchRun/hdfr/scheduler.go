package main

// Guide schedules: one-off recordings ("Record") and series links
// ("Record Series"), plus the daemon-side ticker that starts them through the
// same hdpump recorder as instant recording.
//
// A schedule entry is one airing (LCN + guide metadata + start/stop + pads).
// A series rule matches a show title on the channel's group and is expanded
// into entries from whatever guide is loaded. Rules with no future entries are
// reported as unscheduled so the Scheduler page can show dormant links.
//
// State lives in <root>/state/schedules.json. The vendor PVR index is not used:
// recordings created here appear on the Recordings page like any other HDFR
// recording.

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type SchedRule struct {
	ID        string `json:"id"`
	Show      string `json:"show"`
	ShowNorm  string `json:"show_norm"`
	LCN       int    `json:"lcn"`
	Channel   string `json:"channel,omitempty"`
	CreatedAt int64  `json:"created_at"`
}

type SchedEntry struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"` // once | series
	RuleID    string `json:"rule_id,omitempty"`
	LCN       int    `json:"lcn"`
	Channel   string `json:"channel,omitempty"`
	Title     string `json:"title"`
	Show      string `json:"show,omitempty"`
	Desc      string `json:"desc,omitempty"`
	SubTitle  string `json:"subtitle,omitempty"`
	Episode   string `json:"episode,omitempty"`
	Rating    string `json:"rating,omitempty"`
	Image     string `json:"image,omitempty"`
	Start     int64  `json:"start"`
	Stop      int64  `json:"stop"`
	Status    string `json:"status"` // scheduled | recording | cancelled | failed | missed
	RecID     string `json:"rec_id,omitempty"`
	CreatedAt int64  `json:"created_at"`
	StartedAt int64  `json:"started_at,omitempty"`
	Error     string `json:"error,omitempty"`
}

type schedFile struct {
	Rules   []SchedRule  `json:"rules"`
	Entries []SchedEntry `json:"entries"`
}

type schedManager struct {
	h          *hdhr
	mu         sync.Mutex
	rules      []SchedRule
	entries    []SchedEntry
	statePath  string
	lastTick   int64
	lastExpand int64
}

func newSchedManager(h *hdhr, root string) *schedManager {
	s := &schedManager{
		h:         h,
		statePath: filepath.Join(root, "state", "schedules.json"),
	}
	s.load()
	go s.loop()
	return s
}

func (s *schedManager) load() {
	raw, err := os.ReadFile(s.statePath)
	if err != nil {
		return
	}
	var f schedFile
	if err := json.Unmarshal(raw, &f); err != nil {
		s.h.log.Printf("sched: state unreadable: %v", err)
		return
	}
	changed := false
	for i := range f.Entries {
		e := &f.Entries[i]
		if e.Show == "" && e.Title != "" {
			e.Show = e.Title
			changed = true
		}
		if e.Status == "recording" {
			// The daemon's HTTP stream died with the previous process. Resume
			// as scheduled if the airing is still in progress; the ticker will
			// start the remainder or mark it missed once stop has passed.
			e.Status = "scheduled"
			e.RecID = ""
			e.StartedAt = 0
			changed = true
		}
	}
	s.rules = f.Rules
	s.entries = f.Entries
	if changed {
		s.mu.Lock()
		s.saveLocked()
		s.mu.Unlock()
	}
}

func (s *schedManager) saveLocked() {
	_ = os.MkdirAll(filepath.Dir(s.statePath), 0o755)
	f := schedFile{Rules: s.rules, Entries: s.entries}
	if f.Rules == nil {
		f.Rules = []SchedRule{}
	}
	if f.Entries == nil {
		f.Entries = []SchedEntry{}
	}
	raw, err := json.MarshalIndent(f, "", "  ")
	if err != nil {
		return
	}
	tmp := s.statePath + ".tmp"
	if os.WriteFile(tmp, append(raw, '\n'), 0o644) == nil {
		_ = os.Rename(tmp, s.statePath)
	}
}

// guideProgsForRule returns matching guide programmes on the rule's channel
// (own LCN first, then sibling LCNs, stopping at the first LCN with matches).
func (h *hdhr) guideProgsForRule(rule SchedRule) []tvhProgramme {
	if h.guide == nil || rule.ShowNorm == "" {
		return nil
	}
	order := []int{rule.LCN}
	chans := h.streamableChannels()
	var target *Channel
	for i := range chans {
		if chans[i].LCN == rule.LCN {
			c := chans[i]
			target = &c
			break
		}
	}
	if target != nil {
		groupLCNs := map[string][]int{}
		for _, g := range h.channelGroups() {
			groupLCNs[g.Key] = g.LCNs
		}
		for _, l := range groupLCNs[h.groupKeyOf(*target)] {
			if l != rule.LCN {
				order = append(order, l)
			}
		}
	}
	ids := h.guideChannelIDs()
	progs := h.programmes()
	for _, l := range order {
		id := ids[l]
		if id == "" {
			continue
		}
		var hits []tvhProgramme
		for _, p := range progs {
			if p.ChannelID != id || normShow(p.Title) != rule.ShowNorm {
				continue
			}
			hits = append(hits, p)
		}
		if len(hits) > 0 {
			return hits
		}
	}
	return nil
}

func (s *schedManager) ruleUpcomingLocked(ruleID string, now int64) int {
	n := 0
	for _, e := range s.entries {
		if e.RuleID == ruleID && (e.Status == "scheduled" || e.Status == "recording") && e.Stop > now {
			n++
		}
	}
	return n
}

// schedEpRe recognises SxxEyy (any digit width, e.g. S7E3, S07E16 or the
// date-coded S2026E1219 used by daily shows).
var schedEpRe = regexp.MustCompile(`^[Ss](\d+)[ ._-]*[Ee](\d+)`)

// episodeKey returns a stable identity for an episode so repeat airings of the
// same episode collapse to one schedule entry. When no episode code is present
// a non-empty subtitle is used; shows with neither are never deduped (daily
// shows without episode metadata may legitimately air many times).
func episodeKey(title, episode, subtitle string) string {
	if ep := strings.TrimSpace(episode); ep != "" {
		if m := schedEpRe.FindStringSubmatch(ep); m != nil {
			sn, err1 := strconv.Atoi(m[1])
			en, err2 := strconv.Atoi(m[2])
			if err1 == nil && err2 == nil {
				return fmt.Sprintf("S%02dE%02d", sn, en)
			}
		}
		return "EP:" + strings.ToUpper(strings.Join(strings.Fields(ep), ""))
	}
	if sub := strings.TrimSpace(subtitle); sub != "" {
		return "SUB:" + normShow(sub)
	}
	return ""
}

// dedupeEntriesLocked drops repeat scheduled airings of an episode within a
// series rule, keeping the earliest one (or an already-recording entry). The
// first occurrence is the one that gets recorded.
func (s *schedManager) dedupeEntriesLocked() bool {
	type epKey struct{ rule, ep string }
	groups := map[epKey][]int{}
	for i := range s.entries {
		e := &s.entries[i]
		if e.RuleID == "" {
			continue
		}
		ek := episodeKey(e.Title, e.Episode, e.SubTitle)
		if ek == "" {
			continue
		}
		k := epKey{e.RuleID, ek}
		groups[k] = append(groups[k], i)
	}
	drop := map[int]bool{}
	for _, idxs := range groups {
		if len(idxs) < 2 {
			continue
		}
		keep := idxs[0]
		for _, idx := range idxs[1:] {
			if s.entries[idx].Status == "recording" {
				keep = idx
				break
			}
			if s.entries[keep].Status != "recording" && s.entries[idx].Start < s.entries[keep].Start {
				keep = idx
			}
		}
		for _, idx := range idxs {
			if idx == keep {
				continue
			}
			drop[idx] = true
			e := s.entries[idx]
			s.h.log.Printf("sched: dedupe rule=%s title=%q episode=%q dropped start=%d (kept start=%d)",
				e.RuleID, e.Title, e.Episode, e.Start, s.entries[keep].Start)
		}
	}
	if len(drop) == 0 {
		return false
	}
	out := s.entries[:0]
	for i, e := range s.entries {
		if !drop[i] {
			out = append(out, e)
		}
	}
	s.entries = out
	return true
}

// expandLocked turns every series rule into scheduled entries for upcoming
// guide programmes not already represented by an entry. Programmes that have
// already started are left alone: an episode picked explicitly in the guide is
// added by Add itself, and re-adding a mid-airing repeat after a recording was
// stopped or deleted caused a partial duplicate of S07E16 while it was still
// on air. Repeat airings of the same episode are collapsed to the earliest
// upcoming occurrence so a series link records each episode once.
func (s *schedManager) expandLocked(now int64) bool {
	changed := s.dedupeEntriesLocked()
	for i := range s.rules {
		rule := s.rules[i]
		hits := s.h.guideProgsForRule(rule)
		sort.SliceStable(hits, func(a, b int) bool {
			if hits[a].Start != hits[b].Start {
				return hits[a].Start < hits[b].Start
			}
			return hits[a].Stop < hits[b].Stop
		})
		seenEp := map[string]bool{}
		for _, p := range hits {
			if p.Start <= now || p.Stop <= now || strings.TrimSpace(p.Title) == "" {
				continue
			}
			epk := episodeKey(p.Title, p.Episode, p.SubTitle)
			if epk != "" {
				if seenEp[epk] {
					continue
				}
				seenEp[epk] = true
				// Already recorded (or recording now): skip this repeat airing.
				if s.h.recs != nil && s.h.recs.hasEpisode(rule.ShowNorm, p.Episode, p.SubTitle) {
					continue
				}
			}
			exists := false
			for j := range s.entries {
				e := &s.entries[j]
				if e.LCN == rule.LCN && e.Start == p.Start && e.Stop == p.Stop &&
					normShow(e.Title) == rule.ShowNorm {
					exists = true
					break
				}
				if e.RuleID == rule.ID && e.Start == p.Start && e.Stop == p.Stop {
					exists = true
					break
				}
				if epk != "" && e.RuleID == rule.ID &&
					episodeKey(e.Title, e.Episode, e.SubTitle) == epk {
					exists = true
					break
				}
			}
			if exists {
				continue
			}
			e := SchedEntry{
				ID:        fmt.Sprintf("se-%d", time.Now().UnixNano()),
				Kind:      "series",
				RuleID:    rule.ID,
				LCN:       rule.LCN,
				Channel:   rule.Channel,
				Title:     p.Title,
				Show:      rule.Show,
				Desc:      trimDesc(p.Desc),
				SubTitle:  p.SubTitle,
				Episode:   p.Episode,
				Rating:    p.Rating,
				Image:     p.Image,
				Start:     p.Start,
				Stop:      p.Stop,
				Status:    "scheduled",
				CreatedAt: now,
			}
			s.entries = append(s.entries, e)
			changed = true
			s.h.log.Printf("sched: series entry id=%s rule=%s lcn=%d title=%q start=%d stop=%d",
				e.ID, rule.ID, rule.LCN, e.Title, e.Start, e.Stop)
		}
	}
	return changed
}

type schedReq struct {
	Kind     string `json:"kind"`
	LCN      int    `json:"lcn"`
	Channel  string `json:"channel"`
	Start    int64  `json:"start"`
	Stop     int64  `json:"stop"`
	Title    string `json:"title"`
	Desc     string `json:"desc"`
	Subtitle string `json:"subtitle"`
	Episode  string `json:"episode"`
	Rating   string `json:"rating"`
	Image    string `json:"image"`
	// SkipCurrent is set by the live "press REC twice" shortcut: the current
	// airing is already being recorded by the instant recorder, so the series
	// rule schedules future episodes only (and leaves a cancelled tombstone for
	// the airing on air now).
	SkipCurrent bool `json:"skip_current,omitempty"`
}

var errBadSchedule = errors.New("invalid schedule request")

// normalizeReq validates and fills missing guide metadata from the active
// guide for the selected channel and airing.
func (s *schedManager) normalizeReq(req *schedReq) error {
	if req.Kind != "once" && req.Kind != "series" {
		req.Kind = "once"
	}
	req.Title = strings.TrimSpace(req.Title)
	if req.LCN <= 0 || req.Start <= 0 || req.Stop <= req.Start || req.Title == "" {
		return fmt.Errorf("%w: lcn, title, start and stop are required", errBadSchedule)
	}
	if req.Stop <= time.Now().Unix() {
		return fmt.Errorf("%w: programme has already ended", errBadSchedule)
	}
	if req.Channel == "" {
		req.Channel = s.h.channelName(strconv.Itoa(req.LCN))
	}
	if req.Desc == "" || req.Image == "" || req.Subtitle == "" || req.Episode == "" || req.Rating == "" {
		if meta := s.h.guideLookupForLCN(req.LCN, req.Start, req.Title); meta != nil {
			if req.Desc == "" {
				req.Desc = meta.Desc
			}
			if req.Subtitle == "" {
				req.Subtitle = meta.SubTitle
			}
			if req.Episode == "" {
				req.Episode = meta.Episode
			}
			if req.Rating == "" {
				req.Rating = meta.Rating
			}
			if req.Image == "" {
				req.Image = meta.Image
			}
		}
	}
	req.Desc = trimDesc(req.Desc)
	return nil
}

func (s *schedManager) entryFromReq(req schedReq, now int64) SchedEntry {
	show := req.Title
	return SchedEntry{
		Kind:      req.Kind,
		LCN:       req.LCN,
		Channel:   req.Channel,
		Title:     req.Title,
		Show:      show,
		Desc:      req.Desc,
		SubTitle:  req.Subtitle,
		Episode:   req.Episode,
		Rating:    req.Rating,
		Image:     req.Image,
		Start:     req.Start,
		Stop:      req.Stop,
		Status:    "scheduled",
		CreatedAt: now,
	}
}

// Add creates a one-off entry or a series rule (+ the selected episode).
func (s *schedManager) Add(req schedReq) (map[string]any, error) {
	if err := s.normalizeReq(&req); err != nil {
		return nil, err
	}
	now := time.Now().Unix()
	s.mu.Lock()
	defer s.mu.Unlock()

	if req.Kind == "once" {
		for i := range s.entries {
			e := &s.entries[i]
			if e.Status == "cancelled" || e.Status == "missed" {
				continue
			}
			if e.LCN != req.LCN || e.Start != req.Start || e.Stop != req.Stop {
				continue
			}
			if normShow(e.Title) == normShow(req.Title) {
				s.h.log.Printf("sched: once already scheduled id=%s lcn=%d title=%q", e.ID, e.LCN, e.Title)
				return map[string]any{"ok": true, "kind": "once", "existing": true, "entry": e}, nil
			}
		}
		e := s.entryFromReq(req, now)
		e.ID = fmt.Sprintf("so-%d", time.Now().UnixNano())
		s.entries = append(s.entries, e)
		s.saveLocked()
		s.h.log.Printf("sched: once id=%s lcn=%d title=%q start=%d stop=%d", e.ID, e.LCN, e.Title, e.Start, e.Stop)
		return map[string]any{"ok": true, "kind": "once", "existing": false, "entry": e}, nil
	}

	// Series: reuse an existing rule for the same show on the same channel.
	showNorm := normShow(req.Title)
	var rule *SchedRule
	existingRule := false
	for i := range s.rules {
		if s.rules[i].LCN == req.LCN && s.rules[i].ShowNorm == showNorm {
			r := s.rules[i]
			rule = &r
			existingRule = true
			break
		}
	}
	if rule == nil {
		r := SchedRule{
			ID:        fmt.Sprintf("sr-%d", time.Now().UnixNano()),
			Show:      req.Title,
			ShowNorm:  showNorm,
			LCN:       req.LCN,
			Channel:   req.Channel,
			CreatedAt: now,
		}
		s.rules = append(s.rules, r)
		rule = &s.rules[len(s.rules)-1]
		s.h.log.Printf("sched: series rule id=%s lcn=%d show=%q", r.ID, r.LCN, r.Show)
	}

	changed := s.expandLocked(now)

	if req.SkipCurrent {
		// Live REC twice: the instant recording already covers the airing now.
		// Keep it as a cancelled tombstone so the 10 s expansion does not add
		// it as a second scheduled recording.
		tomb := false
		for i := range s.entries {
			e := &s.entries[i]
			if e.RuleID != rule.ID || e.Start > now || e.Stop <= now {
				continue
			}
			tomb = true
			if e.Status == "scheduled" {
				e.Status = "cancelled"
				e.RecID = ""
				changed = true
				s.h.log.Printf("sched: skip current id=%s rule=%s title=%q (live REC already recording)", e.ID, rule.ID, e.Title)
			}
		}
		if !tomb && req.Start <= now && req.Stop > now {
			e := s.entryFromReq(req, now)
			e.Kind = "series"
			e.RuleID = rule.ID
			e.Show = rule.Show
			e.ID = fmt.Sprintf("se-%d", time.Now().UnixNano())
			e.Status = "cancelled"
			s.entries = append(s.entries, e)
			changed = true
			s.h.log.Printf("sched: skip current tombstone id=%s rule=%s title=%q", e.ID, rule.ID, e.Title)
		}
	} else {
		// Make sure the episode the user picked is scheduled even if the guide
		// lookup above missed it (e.g. currently airing, title differences).
		found := false
		for i := range s.entries {
			e := &s.entries[i]
			if e.RuleID == rule.ID && e.Start == req.Start && e.Stop == req.Stop {
				found = true
				break
			}
			if e.LCN == rule.LCN && e.Start == req.Start && e.Stop == req.Stop &&
				normShow(e.Title) == showNorm && e.Status != "cancelled" {
				found = true
				break
			}
		}
		if !found && req.Stop > now {
			e := s.entryFromReq(req, now)
			e.Kind = "series"
			e.RuleID = rule.ID
			e.Show = rule.Show
			e.ID = fmt.Sprintf("se-%d", time.Now().UnixNano())
			s.entries = append(s.entries, e)
			changed = true
			s.h.log.Printf("sched: series entry id=%s rule=%s lcn=%d title=%q start=%d stop=%d (selected)",
				e.ID, rule.ID, e.LCN, e.Title, e.Start, e.Stop)
		}
	}
	if changed {
		s.saveLocked()
	}
	n := s.ruleUpcomingLocked(rule.ID, now)
	s.h.log.Printf("sched: series rule=%s show=%q upcoming=%d existing=%v", rule.ID, rule.Show, n, existingRule)
	return map[string]any{"ok": true, "kind": "series", "existing": existingRule, "scheduled": n, "rule": rule}, nil
}

func (s *schedManager) CancelEntry(id string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.entries {
		e := &s.entries[i]
		if e.ID != id {
			continue
		}
		wasRec := e.Status == "recording"
		recID := e.RecID
		kind := e.Kind
		if kind == "series" && e.Stop > time.Now().Unix() {
			// Keep a cancelled tombstone so series expansion does not recreate
			// this exact airing.
			e.Status = "cancelled"
			e.RecID = ""
		} else {
			s.entries = append(s.entries[:i], s.entries[i+1:]...)
		}
		s.saveLocked()
		if wasRec && recID != "" {
			s.h.recs.Stop(recID)
		}
		s.h.log.Printf("sched: cancel entry id=%s kind=%s wasRecording=%v", id, kind, wasRec)
		return true, nil
	}
	return false, nil
}

func (s *schedManager) CancelSeries(ruleID string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	found := false
	outRules := s.rules[:0]
	for _, r := range s.rules {
		if r.ID == ruleID {
			found = true
			continue
		}
		outRules = append(outRules, r)
	}
	if !found {
		return false, nil
	}
	s.rules = outRules
	var stopIDs []string
	outEntries := s.entries[:0]
	for _, e := range s.entries {
		if e.RuleID == ruleID {
			if e.Status == "recording" && e.RecID != "" {
				stopIDs = append(stopIDs, e.RecID)
			}
			continue
		}
		outEntries = append(outEntries, e)
	}
	s.entries = outEntries
	s.saveLocked()
	for _, id := range stopIDs {
		s.h.recs.Stop(id)
	}
	s.h.log.Printf("sched: cancel series rule=%s stopped=%d", ruleID, len(stopIDs))
	return true, nil
}

// tick reconciles finished recordings, expands rules, and starts due entries.
func (s *schedManager) tick(now int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	changed := false

	// Reconcile/drop completed, cancelled or missed entries. A failed
	// scheduled recording leaves a tombstone for the rest of that airing: the
	// series expansion must not re-add the still-running programme and retry
	// over and over (one attempt per airing, no tuner retry — hdpump selects
	// the tuner and a failed tune/no-data is not fixed by another tuner).
	out := s.entries[:0]
	for _, e := range s.entries {
		switch e.Status {
		case "recording":
			st, ok := s.h.recs.statusByID(e.RecID)
			if !ok || st != "recording" {
				changed = true
				if st == "failed" {
					if e.Stop > 0 && now >= e.Stop {
						s.h.log.Printf("sched: failed end id=%s rec=%s title=%q", e.ID, e.RecID, e.Title)
						continue
					}
					e.Status = "failed"
					e.Error = "recording failed"
					s.h.log.Printf("sched: failed id=%s rec=%s title=%q (no retry)", e.ID, e.RecID, e.Title)
					out = append(out, e)
					continue
				}
				s.h.log.Printf("sched: done id=%s rec=%s title=%q status=%s", e.ID, e.RecID, e.Title, st)
				continue
			}
			out = append(out, e)
		case "scheduled":
			if e.Stop > 0 && now >= e.Stop {
				s.h.log.Printf("sched: missed id=%s lcn=%d title=%q start=%d", e.ID, e.LCN, e.Title, e.Start)
				changed = true
				continue
			}
			out = append(out, e)
		case "cancelled", "failed":
			if e.Stop > 0 && now >= e.Stop {
				changed = true
				continue
			}
			out = append(out, e)
		default:
			// missed/unknown statuses are not retained
			changed = true
		}
	}
	s.entries = out

	if len(s.rules) > 0 && now-s.lastExpand >= 10 {
		if s.expandLocked(now) {
			changed = true
		}
		s.lastExpand = now
	}

	cfg := s.h.cfg()
	pre := int64(cfg.RecPrePadMin) * 60
	for i := range s.entries {
		e := &s.entries[i]
		if e.Status != "scheduled" {
			continue
		}
		if now < e.Start-pre || now >= e.Stop {
			continue
		}
		// A restart can leave a series entry marked scheduled just after its
		// episode was recorded by another run; never start a duplicate if a
		// usable recording of the same episode already exists.
		if e.RuleID != "" && s.h.recs != nil {
			show := e.Show
			if strings.TrimSpace(show) == "" {
				show = e.Title
			}
			if epk := episodeKey(e.Title, e.Episode, e.SubTitle); epk != "" &&
				s.h.recs.hasEpisode(normShow(show), e.Episode, e.SubTitle) {
				e.Status = "cancelled"
				e.Error = "already recorded"
				changed = true
				s.h.log.Printf("sched: skip already recorded id=%s lcn=%d title=%q episode=%q", e.ID, e.LCN, e.Title, e.Episode)
				continue
			}
		}
		rec, err := s.h.recs.StartScheduled(*e)
		if err != nil {
			e.Status = "failed"
			e.Error = err.Error()
			changed = true
			s.h.log.Printf("sched: start failed id=%s lcn=%d title=%q err=%v (no retry)", e.ID, e.LCN, e.Title, err)
			continue
		}
		e.Status = "recording"
		e.RecID = rec.ID
		e.StartedAt = rec.StartedAt
		e.Error = ""
		changed = true
		s.h.log.Printf("sched: started id=%s rec=%s lcn=%d title=%q until=%d", e.ID, rec.ID, e.LCN, e.Title, rec.End)
	}
	if changed {
		s.saveLocked()
	}
}

func (s *schedManager) loop() {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for range t.C {
		now := time.Now().Unix()
		if now == s.lastTick {
			continue
		}
		s.lastTick = now
		s.tick(now)
	}
}

type schedRuleDS struct {
	SchedRule
	Upcoming int    `json:"upcoming"`
	Artwork  string `json:"artwork,omitempty"`
}

type schedEntryDS struct {
	SchedEntry
	Series  bool   `json:"series"`
	Artwork string `json:"artwork,omitempty"`
}

func (s *schedManager) snapshot() map[string]any {
	now := time.Now().Unix()
	s.mu.Lock()
	entries := make([]schedEntryDS, 0, len(s.entries))
	for _, e := range s.entries {
		if e.Status != "scheduled" && e.Status != "recording" {
			continue
		}
		if e.Stop > 0 && e.Stop <= now {
			continue
		}
		d := schedEntryDS{SchedEntry: e, Series: e.Kind == "series"}
		show := e.Show
		if show == "" {
			show = e.Title
		}
		if s.h.art != nil && show != "" {
			d.Artwork = s.h.art.urlFor(show)
		}
		entries = append(entries, d)
	}
	rules := make([]schedRuleDS, 0, len(s.rules))
	for _, r := range s.rules {
		d := schedRuleDS{SchedRule: r, Upcoming: s.ruleUpcomingLocked(r.ID, now)}
		if s.h.art != nil && r.Show != "" {
			d.Artwork = s.h.art.urlFor(r.Show)
		}
		rules = append(rules, d)
	}
	s.mu.Unlock()
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].Start != entries[j].Start {
			return entries[i].Start < entries[j].Start
		}
		return entries[i].ID < entries[j].ID
	})
	return map[string]any{
		"now":     now,
		"entries": entries,
		"rules":   rules,
	}
}

func (h *hdhr) registerScheduler(mux *http.ServeMux) {
	mux.HandleFunc("/api/scheduler", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "GET only", http.StatusMethodNotAllowed)
			return
		}
		writeJSON(w, h.sched.snapshot())
	})

	mux.HandleFunc("/api/schedule", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "POST only", http.StatusMethodNotAllowed)
			return
		}
		var req schedReq
		dec := json.NewDecoder(io.LimitReader(r.Body, 1<<20))
		if err := dec.Decode(&req); err != nil {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "bad request body"})
			return
		}
		res, err := h.sched.Add(req)
		if err != nil {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSON(w, res)
	})

	mux.HandleFunc("/api/schedule/cancel", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "POST only", http.StatusMethodNotAllowed)
			return
		}
		id := r.URL.Query().Get("id")
		if id == "" {
			w.WriteHeader(http.StatusBadRequest)
			writeJSON(w, map[string]any{"ok": false, "error": "id= required"})
			return
		}
		ok, err := h.sched.CancelEntry(id)
		if err != nil {
			w.WriteHeader(http.StatusInternalServerError)
			writeJSON(w, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			writeJSON(w, map[string]any{"ok": false, "error": "unknown schedule entry"})
			return
		}
		writeJSON(w, map[string]any{"ok": true, "cancelled": id})
	})

	mux.HandleFunc("/api/schedule/cancel-series", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "POST only", http.StatusMethodNotAllowed)
			return
		}
		rule := r.URL.Query().Get("rule")
		if rule == "" {
			w.WriteHeader(http.StatusBadRequest)
			writeJSON(w, map[string]any{"ok": false, "error": "rule= required"})
			return
		}
		ok, err := h.sched.CancelSeries(rule)
		if err != nil {
			w.WriteHeader(http.StatusInternalServerError)
			writeJSON(w, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			writeJSON(w, map[string]any{"ok": false, "error": "unknown series rule"})
			return
		}
		writeJSON(w, map[string]any{"ok": true, "cancelled": rule})
	})
}
