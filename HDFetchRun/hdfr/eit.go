package main

// EIT (Event Information Table) guide.
//
// The multiplex already carries the broadcasters' own 7-8 day schedule in PID
// 0x12. hdpump opens that PID in every session and /mux streams the whole
// multiplex, so the guide can be collected with no extra hardware: tune each
// multiplex in turn through the pump (one of the three session tuners, sharing
// a session with any viewer already on that frequency), read for ~22 s, parse
// SDT (0x11) for service names/LCNs and EIT (0x12) for events, keep a small
// database and emit an XMLTV file for the rest of HDFR to serve.
//
// Why not the native EIT API: Ag_dvb_getPresentEvent only exposes the
// now/next of the channel the *live* tuner is showing. The full schedule only
// exists as raw tables on the multiplex, which is what this file parses.
//
// Times: EN 300 468 EIT times are UTC. One broadcaster has been seen to send a
// mux shifted by a round offset; detectEitOffset checks the running events of
// a mux against the box clock and corrects a consistent round shift, recording
// it in the scan status so it is visible rather than silent.

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	eitDirName      = "eit"
	eitDBName       = "events.json"
	eitStatusName   = "status.json"
	eitGuideName    = "guide.xml" // under root/eit/, not root/guide/
	eitScanSeconds  = 22
	eitScanTimeout  = eitScanSeconds + 25 // HTTP wait headroom (lock + PSI walk)
	eitCheckEvery   = 5 * time.Minute
	eitPartialRetry = 20 * time.Minute
	eitKeepPast     = 2 * time.Hour
	eitHorizon      = 10 * 24 * time.Hour
)

// eitEvent is one programme in the EIT database.
type eitEvent struct {
	ID    uint16 `json:"id"`
	Start int64  `json:"start"` // unix seconds, UTC
	Dur   int    `json:"dur"`   // seconds
	Title string `json:"t"`
	Desc  string `json:"d,omitempty"`
}

// eitSvcRecord is one DVB service (service_id == program number) on one mux.
type eitSvcRecord struct {
	Freq   int        `json:"freq"`
	Sid    int        `json:"sid"`
	Name   string     `json:"name,omitempty"`
	LCNs   []int      `json:"lcns,omitempty"`
	Events []eitEvent `json:"events"`
}

type eitDB struct {
	Updated  int64                    `json:"updated"`
	Services map[string]*eitSvcRecord `json:"services"`
}

type eitMuxStatus struct {
	Freq        int     `json:"freq"`
	Name        string  `json:"name,omitempty"`
	OK          bool    `json:"ok"`
	Err         string  `json:"err,omitempty"`
	Seconds     int     `json:"seconds,omitempty"`
	MB          float64 `json:"mb,omitempty"`
	EitSections int     `json:"eit_sections,omitempty"`
	SdtSections int     `json:"sdt_sections,omitempty"`
	Services    int     `json:"services,omitempty"`
	Events      int     `json:"events,omitempty"`
	PfEvents    int     `json:"pf_events,omitempty"`
	OffsetMin   int     `json:"offset_min,omitempty"`
}

// EITStatus is what /api/guide and /api/eit report.
type EITStatus struct {
	Scanning   bool           `json:"scanning"`
	Trigger    string         `json:"trigger,omitempty"`
	LastScan   time.Time      `json:"last_scan,omitempty"`
	LastOK     time.Time      `json:"last_ok,omitempty"`
	LastError  string         `json:"last_error,omitempty"`
	Partial    bool           `json:"partial,omitempty"`
	Programmes int            `json:"programmes"`
	Channels   int            `json:"channels"`
	Services   int            `json:"services"`
	Events     int            `json:"events"`
	Muxes      []eitMuxStatus `json:"muxes,omitempty"`
	GuideBytes int64          `json:"guide_bytes,omitempty"`
}

type eitStore struct {
	hd  *hdhr
	log *Logger
	dir string

	mu        sync.Mutex
	db        *eitDB
	status    EITStatus
	attempted time.Time // monotonic: box clock may be unset
	scanning  atomic.Bool
}

func newEITStore(hd *hdhr, log *Logger, root string) *eitStore {
	dir := filepath.Join(root, eitDirName)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		log.Printf("eit: mkdir %s: %v", dir, err)
	}
	e := &eitStore{hd: hd, log: log, dir: dir,
		db: &eitDB{Services: map[string]*eitSvcRecord{}}}
	if raw, err := os.ReadFile(filepath.Join(dir, eitDBName)); err == nil {
		var db eitDB
		if json.Unmarshal(raw, &db) == nil && db.Services != nil {
			e.db = &db
		}
	}
	if raw, err := os.ReadFile(filepath.Join(dir, eitStatusName)); err == nil {
		var st EITStatus
		if json.Unmarshal(raw, &st) == nil {
			e.status = st
		}
	}
	if info, err := os.Stat(e.guidePath()); err == nil {
		e.status.GuideBytes = info.Size()
	}
	e.refreshCountsLocked()
	return e
}

func (e *eitStore) guidePath() string { return filepath.Join(e.dir, eitGuideName) }

func (e *eitStore) refreshCountsLocked() {
	events := 0
	for _, svc := range e.db.Services {
		events += len(svc.Events)
	}
	e.status.Services = len(e.db.Services)
	e.status.Events = events
}

func (e *eitStore) saveStatus() {
	e.mu.Lock()
	st := e.status
	e.mu.Unlock()
	b, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return
	}
	tmp := filepath.Join(e.dir, eitStatusName+".tmp")
	if writeFileSync(tmp, append(b, '\n'), 0o644) == nil {
		_ = os.Rename(tmp, filepath.Join(e.dir, eitStatusName))
	}
}

func (e *eitStore) saveDB() {
	e.mu.Lock()
	b, err := json.Marshal(e.db)
	e.mu.Unlock()
	if err != nil {
		return
	}
	tmp := filepath.Join(e.dir, eitDBName+".tmp")
	if writeFileSync(tmp, b, 0o644) == nil {
		_ = os.Rename(tmp, filepath.Join(e.dir, eitDBName))
	}
}

// Status is a snapshot for the API.
func (e *eitStore) Status() EITStatus {
	e.mu.Lock()
	st := e.status
	e.mu.Unlock()
	st.Scanning = e.scanning.Load()
	return st
}

// Loop scans on the configured interval in both guide modes: when the guide
// source is EIT it is the guide itself; when XMLTV is active the EIT capture is
// kept fresh as fallback data for channels whose XMLTV feed has no current or
// upcoming programmes (e.g. LCN 97 Extra).
func (e *eitStore) Loop() {
	for {
		time.Sleep(20 * time.Second)
		cur := e.hd.cfg()
		if cur.EitScanHours <= 0 {
			continue
		}
		if e.scanning.Load() {
			continue
		}
		e.mu.Lock()
		lastOK, lastScan, partial := e.status.LastOK, e.status.LastScan, e.status.Partial
		e.mu.Unlock()
		hours := time.Duration(cur.EitScanHours) * time.Hour
		// Decide from the persisted wall-clock status, not from in-memory
		// timers: a daemon restart must not force a scan when the last one is
		// still fresh.
		now := time.Now()
		var due bool
		switch {
		case lastOK.IsZero() && lastScan.IsZero():
			due = true // never scanned
		case lastOK.After(now.Add(time.Minute)):
			// The persisted status is in the future: the box RTC reset to 2012
			// on boot. Scan now so the TDT parser can set the clock.
			due = true
		case partial:
			due = lastScan.IsZero() || time.Since(lastScan) >= eitPartialRetry
		case lastOK.IsZero():
			due = lastScan.IsZero() || time.Since(lastScan) >= 30*time.Minute
		default:
			due = time.Since(lastOK) >= hours
		}
		if due {
			e.ScanAsync("auto")
		}
	}
}

// ScanAsync starts a scan unless one is already running.
func (e *eitStore) ScanAsync(trigger string) bool {
	if !e.scanning.CompareAndSwap(false, true) {
		return false
	}
	e.mu.Lock()
	e.status.Scanning = true
	e.status.Trigger = trigger
	e.mu.Unlock()
	go func() {
		defer func() {
			e.scanning.Store(false)
			e.mu.Lock()
			e.status.Scanning = false
			e.mu.Unlock()
			e.saveStatus()
		}()
		e.scan(trigger)
	}()
	return true
}

type eitMux struct {
	Freq int
	Name string
}

func (e *eitStore) muxes() []eitMux {
	byFreq := map[int]*eitMux{}
	for _, c := range e.hd.channelList() {
		if c.Freq <= 0 {
			continue
		}
		m := byFreq[c.Freq]
		if m == nil {
			byFreq[c.Freq] = &eitMux{Freq: c.Freq, Name: c.Name}
			continue
		}
		// Prefer the lowest LCN's name as the mux label.
	}
	out := make([]eitMux, 0, len(byFreq))
	for _, m := range byFreq {
		out = append(out, *m)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Freq < out[j].Freq })
	return out
}

func (e *eitStore) scan(trigger string) {
	started := time.Now()
	cur := e.hd.cfg()
	e.mu.Lock()
	e.attempted = time.Now()
	e.status.LastScan = started
	e.status.Trigger = trigger
	e.mu.Unlock()

	if cur.StreamSource != "recpump" {
		e.fail(fmt.Errorf("EIT scan needs the recpump stream engine (stream_source is %q)", cur.StreamSource))
		return
	}
	muxes := e.muxes()
	if len(muxes) == 0 {
		e.fail(errors.New("no tuned channels with a frequency yet"))
		return
	}
	e.hd.ensureHdpump()
	base := cur.HdpumpURL
	if base == "" {
		base = "http://127.0.0.1:9990"
	}
	e.log.Printf("eit: scan started (%s): %d multiplex(es), %ds each", trigger, len(muxes), eitScanSeconds)

	chans := e.hd.channelList()
	progLCNs := e.hd.progs.reverseLCNs()
	results := make([]eitMuxStatus, 0, len(muxes))
	okMuxes, partial := 0, false
	newData := map[string]*eitSvcRecord{}

	for _, m := range muxes {
		res := eitMuxStatus{Freq: m.Freq, Name: m.Name}
		data, err := e.readMux(base, cur.DVBandwidth, m.Freq)
		if err != nil {
			res.Err = err.Error()
			partial = true
			e.log.Printf("eit: mux %d (%s): %v", m.Freq, m.Name, err)
			results = append(results, res)
			continue
		}
		res.OK = true
		res.Seconds = data.seconds
		res.MB = float64(data.bytes) / 1048576
		res.EitSections = data.eitSections
		res.SdtSections = data.sdtSections
		res.PfEvents = data.pfEvents
		res.OffsetMin = data.offsetMin
		recs := e.buildServiceRecords(m.Freq, data, chans, progLCNs)
		e.learnProgramsFromSDT(m.Freq, data, recs, chans)
		evCount := 0
		for _, r := range recs {
			evCount += len(r.Events)
			newData[fmt.Sprintf("%d:%d", r.Freq, r.Sid)] = r
		}
		res.Services = len(recs)
		res.Events = evCount
		okMuxes++
		if data.offsetSec != 0 {
			e.log.Printf("eit: mux %d (%s): running events shifted by %+d min - corrected for this mux",
				m.Freq, m.Name, data.offsetMin)
		}
		e.log.Printf("eit: mux %d (%s): %d sections, %d services, %d events in %ds (%.1f MB, %d running p/f)",
			m.Freq, m.Name, data.eitSections, len(recs), evCount, data.seconds, res.MB, data.pfEvents)
		results = append(results, res)
	}

	if okMuxes == 0 {
		e.mu.Lock()
		e.status.Muxes = results
		e.status.LastError = "no multiplex could be read"
		e.mu.Unlock()
		e.log.Printf("eit: scan failed: no multiplex could be read")
		return
	}

	// Merge into the database. Events from a mux that failed this pass are
	// kept: stale beats blank.
	e.mu.Lock()
	now := time.Now().Unix()
	for key, rec := range newData {
		old := e.db.Services[key]
		if old == nil {
			old = &eitSvcRecord{Freq: rec.Freq, Sid: rec.Sid}
			e.db.Services[key] = old
		}
		if rec.Name != "" {
			old.Name = rec.Name
		}
		if len(rec.LCNs) > 0 {
			old.LCNs = rec.LCNs
		}
		byID := map[uint16]eitEvent{}
		for _, ev := range old.Events {
			if ev.Start+int64(ev.Dur) > now-int64(eitKeepPast/time.Second) {
				byID[ev.ID] = ev
			}
		}
		for _, ev := range rec.Events {
			if ev.Start+int64(ev.Dur) <= now-int64(eitKeepPast/time.Second) {
				continue
			}
			if ev.Start > now+int64(eitHorizon/time.Second) {
				continue
			}
			if prev, ok := byID[ev.ID]; ok {
				// A short_event-only copy must not wipe a description an
				// extended-event copy gave us earlier.
				if ev.Desc == "" {
					ev.Desc = prev.Desc
				}
				if ev.Title == "" {
					ev.Title = prev.Title
				}
				if prev == ev {
					continue
				}
			}
			byID[ev.ID] = ev
		}
		old.Events = old.Events[:0]
		for _, ev := range byID {
			old.Events = append(old.Events, ev)
		}
		sort.Slice(old.Events, func(i, j int) bool {
			if old.Events[i].Start != old.Events[j].Start {
				return old.Events[i].Start < old.Events[j].Start
			}
			return old.Events[i].ID < old.Events[j].ID
		})
	}
	// Drop services with nothing left.
	for key, svc := range e.db.Services {
		if len(svc.Events) == 0 && newData[key] == nil {
			delete(e.db.Services, key)
		}
	}
	e.db.Updated = now
	e.refreshCountsLocked()
	e.mu.Unlock()

	e.saveDB()

	nCh, nProg, err := e.writeGuide()
	if err != nil {
		e.fail(fmt.Errorf("write guide: %w", err))
		return
	}
	if info, err := os.Stat(e.guidePath()); err == nil {
		e.mu.Lock()
		e.status.GuideBytes = info.Size()
		e.mu.Unlock()
	}
	e.mu.Lock()
	e.status.Muxes = results
	e.status.Partial = partial
	e.status.LastError = ""
	e.status.LastOK = time.Now()
	e.status.Programmes = nProg
	e.status.Channels = nCh
	e.mu.Unlock()
	if partial {
		e.log.Printf("eit: scan partial: %d of %d muxes read; guide has %d programmes on %d channels",
			okMuxes, len(muxes), nProg, nCh)
	} else {
		e.log.Printf("eit: scan done: %d programmes on %d channels from %d muxes", nProg, nCh, okMuxes)
	}
}

func (e *eitStore) fail(err error) {
	e.mu.Lock()
	e.status.LastError = err.Error()
	e.status.LastScan = time.Now()
	e.mu.Unlock()
	e.log.Printf("eit: scan failed: %v", err)
}

// reverseLCNs maps program number -> sorted LCNs that were learned to carry it.
func (pm *programMap) reverseLCNs() map[int][]int {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	out := map[int][]int{}
	for lcnStr, p := range pm.byLCN {
		if p <= 0 {
			continue
		}
		lcn, err := strconv.Atoi(lcnStr)
		if err != nil {
			continue
		}
		out[p] = append(out[p], lcn)
	}
	for k := range out {
		sort.Ints(out[k])
	}
	return out
}

// ---------- multiplex capture ------------------------------------------------

type eitMuxData struct {
	seconds     int
	bytes       int
	packets     int
	eitSections int
	sdtSections int
	offsetSec   int
	offsetMin   int
	pfEvents    int
	events      map[int][]eitSectionEvent // service_id -> events
	sdt         map[int]sdtService
	nit         map[int][]int // service_id -> LCNs from NIT logical_channel_number_descriptor
}

type sdtService struct {
	Name string
	LCNs []int
}

// syncClockFromTDT sets the system clock from a DVB TDT (PID 0x14) section.
// The box's RTC boots at 2012 and NTP is often unreachable; broadcast time is
// always present on the tuned multiplex, so EIT scans can realign the clock
// before deciding which guide events are in the future.
var clockFromTDT atomic.Bool

func parseTDTSection(sec []byte) (time.Time, bool) {
	if len(sec) < 8 || sec[0] != 0x70 {
		return time.Time{}, false
	}
	bcd := func(b byte) int { return int(b>>4)*10 + int(b&0x0f) }
	mjd := int(sec[3])<<8 | int(sec[4])
	hh, mm, ss := bcd(sec[5]), bcd(sec[6]), bcd(sec[7])
	if hh > 23 || mm > 59 || ss > 59 {
		return time.Time{}, false
	}
	// MJD epoch is 1858-11-17.
	epoch := time.Date(1858, 11, 17, 0, 0, 0, 0, time.UTC)
	return epoch.Add(time.Duration(mjd)*24*time.Hour +
		time.Duration(hh)*time.Hour + time.Duration(mm)*time.Minute + time.Duration(ss)*time.Second), true
}

func (e *eitStore) maybeSetClockFromTDT(sec []byte) {
	if clockFromTDT.Load() {
		return
	}
	tm, ok := parseTDTSection(sec)
	if !ok {
		return
	}
	now := time.Now()
	if diff := tm.Sub(now); diff > time.Minute || diff < -time.Minute {
		tv := syscall.NsecToTimeval(tm.UnixNano())
		if err := syscall.Settimeofday(&tv); err != nil {
			e.log.Printf("eit: TDT clock sync failed: %v (broadcast %s)", err, tm.UTC().Format(time.RFC3339))
			return
		}
		e.log.Printf("eit: clock set from TDT: %s (was %s)", tm.UTC().Format(time.RFC3339), now.UTC().Format(time.RFC3339))
	}
	clockFromTDT.Store(true)
}

func (e *eitStore) readMux(base string, bw, freq int) (*eitMuxData, error) {
	url := fmt.Sprintf("%s/mux/%d/%d", base, freq, bw)
	ctx, cancel := context.WithTimeout(context.Background(), eitScanTimeout*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	client := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 128))
		return nil, fmt.Errorf("pump %s: %s", resp.Status, strings.TrimSpace(string(body)))
	}

	data := &eitMuxData{events: map[int][]eitSectionEvent{}, sdt: map[int]sdtService{}, nit: map[int][]int{}}
	deadline := time.Now().Add(eitScanSeconds * time.Second)
	eitA := &tsSectionAssembler{pid: 0x12}
	sdtA := &tsSectionAssembler{pid: 0x11}
	tdtA := &tsSectionAssembler{pid: 0x14}
	nitA := &tsSectionAssembler{pid: 0x10}

	rd := bufio.NewReaderSize(resp.Body, 128*1024)
	pkt := make([]byte, 188)
	for {
		if time.Now().After(deadline) {
			break
		}
		if _, err := io.ReadFull(rd, pkt); err != nil {
			if ctx.Err() == context.DeadlineExceeded {
				break
			}
			if err == io.EOF || err == io.ErrUnexpectedEOF {
				break
			}
			break
		}
		if pkt[0] != 0x47 {
			continue
		}
		data.bytes += 188
		data.packets++
		pid := int(pkt[1]&0x1f)<<8 | int(pkt[2])
		switch pid {
		case 0x12:
			eitA.packet(pkt, func(sec []byte) {
				data.eitSections++
				evs := parseEITSection(sec)
				if len(evs) == 0 {
					return
				}
				sid := evs[0].ServiceID
				data.events[sid] = append(data.events[sid], evs...)
			})
		case 0x11:
			sdtA.packet(pkt, func(sec []byte) {
				data.sdtSections++
				parseSDTSection(sec, data.sdt)
			})
		case 0x14:
			tdtA.packet(pkt, func(sec []byte) {
				e.maybeSetClockFromTDT(sec)
			})
		case 0x10:
			nitA.packet(pkt, func(sec []byte) {
				parseNITSection(sec, data.nit)
			})
		}
	}
	data.seconds = int(time.Since(deadline.Add(-eitScanSeconds * time.Second)).Seconds())
	if data.seconds <= 0 {
		data.seconds = eitScanSeconds
	}
	if data.bytes == 0 {
		return nil, errors.New("stream ended with no data")
	}
	// Offset detection uses the present/following running events of the mux.
	var pf []eitSectionEvent
	for _, evs := range data.events {
		for _, ev := range evs {
			if ev.TableID == 0x4e && ev.Running == 4 && ev.Start > 0 && ev.Dur > 0 {
				pf = append(pf, ev)
			}
		}
	}
	data.offsetSec = detectEitOffset(pf, time.Now().Unix())
	data.offsetMin = data.offsetSec / 60
	data.pfEvents = len(pf)
	return data, nil
}

// learnProgramsFromSDT seeds the LCN -> program number map from the NIT's
// logical_channel_number_descriptor. The recorder-learn pass cannot run on
// every target (gen2's recorder path wedges), but the NIT already carries
// exactly the service_id recpump needs for every LCN, so an EIT scan can fill
// the map without recording anything.
func (e *eitStore) learnProgramsFromSDT(freq int, data *eitMuxData, recs []*eitSvcRecord, chans []Channel) {
	if e.hd == nil || e.hd.progs == nil || data == nil {
		return
	}
	byLCN := map[int]bool{}
	for _, c := range chans {
		if c.Freq == freq {
			byLCN[c.LCN] = true
		}
	}
	// NIT logical channel descriptors are authoritative; SDT logcal descriptors
	// and EIT-derived LCNs are only fallbacks for a service the NIT did not list.
	// Name matching is unsafe: e.g. LCN 7 and 70 are both called "7 Adelaide".
	bySid := map[int][]int{}
	for sid, lcns := range data.nit {
		bySid[sid] = append(bySid[sid], lcns...)
	}
	for sid, s := range data.sdt {
		if len(bySid[sid]) == 0 {
			bySid[sid] = append(bySid[sid], s.LCNs...)
		}
	}
	for _, r := range recs {
		if r.Sid != 0 && len(bySid[r.Sid]) == 0 {
			bySid[r.Sid] = append(bySid[r.Sid], r.LCNs...)
		}
	}
	learned, aliased, conflicts := 0, 0, 0
	for sid, ls := range bySid {
		seen := map[int]bool{}
		for _, l := range ls {
			if !byLCN[l] || seen[l] {
				continue
			}
			seen[l] = true
			lcn := strconv.Itoa(l)
			if e.hd.progs.get(lcn) == sid {
				continue
			}
			if other := e.hd.progs.learn(lcn, sid); other != "" {
				if e.hd.freqOf(other) == freq {
					e.hd.noteAlias(lcn, other, sid)
					aliased++
				} else {
					conflicts++
					e.log.Printf("eit: program %d for lcn %s belongs to lcn %s on another mux - left unlearned", sid, lcn, other)
				}
				continue
			}
			learned++
		}
	}
	if learned+aliased+conflicts > 0 {
		e.log.Printf("eit: programs: learned %d, alias %d, conflicts %d", learned, aliased, conflicts)
	}
}

func (e *eitStore) buildServiceRecords(freq int, data *eitMuxData, chans []Channel, progLCNs map[int][]int) []*eitSvcRecord {
	// Channels advertised on this mux, by LCN.
	byLCN := map[int]Channel{}
	nameToLCN := map[string]int{}
	for _, c := range chans {
		if c.Freq != freq {
			continue
		}
		byLCN[c.LCN] = c
		nameToLCN[strings.ToLower(strings.TrimSpace(c.Name))] = c.LCN
	}
	var out []*eitSvcRecord
	for sid, rawEvents := range data.events {
		// Keep only meaningful schedule/present events; skip other-TS tables.
		var evs []eitSectionEvent
		for _, ev := range rawEvents {
			if ev.TableID < 0x4e || ev.TableID > 0x6f {
				continue
			}
			if ev.Start <= 0 || ev.Dur <= 0 || ev.Start > 0x7fffffffffff {
				continue
			}
			evs = append(evs, ev)
		}
		if len(evs) == 0 {
			continue
		}
		var lcns []int
		// 1. Learned program map: the service_id is the program number.
		for _, l := range progLCNs[sid] {
			if _, ok := byLCN[l]; ok {
				lcns = append(lcns, l)
			}
		}
		// 2. SDT logical channel descriptor.
		if len(lcns) == 0 {
			if s, ok := data.sdt[sid]; ok {
				for _, l := range s.LCNs {
					if _, ok := byLCN[l]; ok {
						lcns = append(lcns, l)
					}
				}
				// 3. SDT service name against the stored channel names.
				if len(lcns) == 0 && s.Name != "" {
					if l, ok := nameToLCN[strings.ToLower(strings.TrimSpace(s.Name))]; ok {
						lcns = append(lcns, l)
					}
				}
			}
		}
		sort.Ints(lcns)
		name := ""
		if len(lcns) > 0 {
			if c, ok := byLCN[lcns[0]]; ok {
				name = c.Name
			}
		}
		if name == "" {
			name = data.sdt[sid].Name
		}
		rec := &eitSvcRecord{Freq: freq, Sid: sid, Name: name, LCNs: lcns}
		// Deduplicate by event id, applying the mux offset to timestamps.
		byID := map[uint16]eitEvent{}
		for _, ev := range evs {
			start := ev.Start + int64(data.offsetSec)
			prev, ok := byID[ev.EventID]
			if ok {
				// Prefer the richer copy (short_event + extended text).
				if len(ev.Title) == 0 {
					ev.Title = prev.Title
				}
				if len(ev.Desc) == 0 {
					ev.Desc = prev.Desc
				}
			}
			byID[ev.EventID] = eitEvent{ID: ev.EventID, Start: start, Dur: ev.Dur, Title: ev.Title, Desc: ev.Desc}
		}
		for _, ev := range byID {
			if ev.Title == "" {
				continue
			}
			rec.Events = append(rec.Events, ev)
		}
		sort.Slice(rec.Events, func(i, j int) bool {
			if rec.Events[i].Start != rec.Events[j].Start {
				return rec.Events[i].Start < rec.Events[j].Start
			}
			return rec.Events[i].ID < rec.Events[j].ID
		})
		if len(rec.Events) > 0 {
			out = append(out, rec)
		}
	}
	return out
}

// ---------- XMLTV output -----------------------------------------------------

// writeGuide renders the current database as XMLTV at root/eit/guide.xml.
func (e *eitStore) writeGuide() (int, int, error) {
	e.mu.Lock()
	type svcSnap struct {
		Name   string
		LCNs   []int
		Events []eitEvent
	}
	snaps := make([]svcSnap, 0, len(e.db.Services))
	for _, s := range e.db.Services {
		evs := make([]eitEvent, len(s.Events))
		copy(evs, s.Events)
		lcns := append([]int(nil), s.LCNs...)
		snaps = append(snaps, svcSnap{Name: s.Name, LCNs: lcns, Events: evs})
	}
	e.mu.Unlock()

	chans := e.hd.channelList()
	nameByLCN := map[int]string{}
	for _, c := range chans {
		nameByLCN[c.LCN] = c.Name
	}
	now := time.Now().Unix()
	from := now - int64(eitKeepPast/time.Second)
	to := now + int64(eitHorizon/time.Second)

	chNames := map[int]string{}
	progsByLCN := map[int][]eitEvent{}
	seen := map[string]bool{}
	for _, s := range snaps {
		for _, l := range s.LCNs {
			if _, ok := chNames[l]; !ok {
				n := nameByLCN[l]
				if n == "" {
					n = s.Name
				}
				chNames[l] = n
			}
			for _, ev := range s.Events {
				stop := ev.Start + int64(ev.Dur)
				if stop <= from || ev.Start > to || ev.Title == "" {
					continue
				}
				key := fmt.Sprintf("%d|%d|%d|%s", l, ev.Start, ev.Dur, ev.Title)
				if seen[key] {
					continue
				}
				seen[key] = true
				progsByLCN[l] = append(progsByLCN[l], ev)
			}
		}
	}
	if len(chNames) == 0 {
		return 0, 0, errors.New("no EIT events with a mapped channel yet")
	}
	lcns := make([]int, 0, len(chNames))
	for l := range chNames {
		lcns = append(lcns, l)
	}
	sort.Ints(lcns)

	var b bytes.Buffer
	b.Grow(1 << 20)
	b.WriteString("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n")
	b.WriteString("<tv generator-info-name=\"HDFetchRun (EIT)\">\n")
	for _, l := range lcns {
		fmt.Fprintf(&b, "  <channel id=\"eit.%d\">\n", l)
		fmt.Fprintf(&b, "    <display-name>%s</display-name>\n", xmlEsc(chNames[l]))
		fmt.Fprintf(&b, "    <lcn>%d</lcn>\n", l)
		b.WriteString("  </channel>\n")
	}
	nProg := 0
	for _, l := range lcns {
		evs := progsByLCN[l]
		sort.Slice(evs, func(i, j int) bool {
			if evs[i].Start != evs[j].Start {
				return evs[i].Start < evs[j].Start
			}
			return evs[i].ID < evs[j].ID
		})
		for _, ev := range evs {
			start := time.Unix(ev.Start, 0).UTC().Format("20060102150405") + " +0000"
			stop := time.Unix(ev.Start+int64(ev.Dur), 0).UTC().Format("20060102150405") + " +0000"
			fmt.Fprintf(&b, "  <programme start=\"%s\" stop=\"%s\" channel=\"eit.%d\">\n", start, stop, l)
			fmt.Fprintf(&b, "    <title lang=\"en\">%s</title>\n", xmlEsc(ev.Title))
			if ev.Desc != "" {
				fmt.Fprintf(&b, "    <desc lang=\"en\">%s</desc>\n", xmlEsc(ev.Desc))
			}
			b.WriteString("  </programme>\n")
			nProg++
		}
	}
	b.WriteString("</tv>\n")

	tmp := e.guidePath() + ".tmp"
	if err := writeFileSync(tmp, b.Bytes(), 0o644); err != nil {
		return 0, 0, err
	}
	if err := os.Rename(tmp, e.guidePath()); err != nil {
		os.Remove(tmp)
		return 0, 0, err
	}
	return len(lcns), nProg, nil
}

func xmlEsc(s string) string {
	var b bytes.Buffer
	_ = xml.EscapeText(&b, []byte(cleanDVBText(s)))
	return b.String()
}

// ---------- TS section assembly ----------------------------------------------

type tsSectionAssembler struct {
	pid      int
	buf      []byte
	lastCC   int
	haveCC   bool
	sections int
}

func (a *tsSectionAssembler) flush(emit func([]byte)) {
	if len(a.buf) >= 3 {
		total := 3 + int((uint16(a.buf[1]&0x0f)<<8)|uint16(a.buf[2]))
		if len(a.buf) >= total {
			emit(a.buf[:total])
			a.sections++
		}
	}
	a.buf = a.buf[:0]
}

func (a *tsSectionAssembler) packet(pkt []byte, emit func([]byte)) {
	if len(pkt) != 188 || pkt[0] != 0x47 {
		return
	}
	if int(pkt[1]&0x1f)<<8|int(pkt[2]) != a.pid {
		return
	}
	if pkt[1]&0x80 != 0 { // transport error
		return
	}
	pusi := pkt[1]&0x40 != 0
	afc := (pkt[3] >> 4) & 3
	if afc == 0 || afc == 2 {
		return
	}
	off := 4
	if afc == 3 {
		off = 5 + int(pkt[4])
	}
	if off >= 188 {
		return
	}
	cc := int(pkt[3] & 0x0f)
	if a.haveCC && cc != (a.lastCC+1)&0x0f {
		a.buf = a.buf[:0]
	}
	a.lastCC, a.haveCC = cc, true
	payload := pkt[off:]

	if pusi {
		if len(payload) == 0 {
			return
		}
		ptr := int(payload[0])
		payload = payload[1:]
		if ptr > len(payload) {
			ptr = len(payload)
		}
		if ptr > 0 && len(a.buf) > 0 {
			a.buf = append(a.buf, payload[:ptr]...)
			a.flush(emit)
		}
		a.buf = a.buf[:0]
		payload = payload[ptr:]
		for len(payload) > 0 {
			if payload[0] == 0xff {
				return
			}
			if len(payload) < 3 {
				a.buf = append(a.buf[:0], payload...)
				return
			}
			total := 3 + int((uint16(payload[1]&0x0f)<<8)|uint16(payload[2]))
			if total < 4 || total > 4096+3 {
				a.buf = a.buf[:0]
				return
			}
			if len(payload) >= total {
				emit(payload[:total])
				a.sections++
				payload = payload[total:]
			} else {
				a.buf = append(a.buf[:0], payload...)
				return
			}
		}
		return
	}

	// Continuation of a section that started in an earlier packet.
	if len(a.buf) == 0 {
		return
	}
	if len(a.buf) < 3 {
		need := 3 - len(a.buf)
		if need > len(payload) {
			need = len(payload)
		}
		a.buf = append(a.buf, payload[:need]...)
		payload = payload[need:]
		if len(a.buf) < 3 {
			return
		}
	}
	total := 3 + int((uint16(a.buf[1]&0x0f)<<8)|uint16(a.buf[2]))
	if total < 4 || total > 4096+3 {
		a.buf = a.buf[:0]
		return
	}
	need := total - len(a.buf)
	if need > len(payload) {
		need = len(payload)
	}
	a.buf = append(a.buf, payload[:need]...)
	if len(a.buf) >= total {
		emit(a.buf[:total])
		a.sections++
		a.buf = a.buf[:0]
	}
}

// ---------- SDT (service description table) ----------------------------------

// parseNITSection reads the logical_channel_number_descriptor (0x83) out of
// the NIT actual network table (PID 0x10, table_id 0x40). Australian muxes put
// their LCNs here rather than in the SDT, so SDT service names alone cannot
// tell two same-named services (7 / 70 both "7 Adelaide") apart.
func parseNITSection(sec []byte, out map[int][]int) {
	if len(sec) < 12 || sec[0] != 0x40 || sec[1]&0x80 == 0 {
		return
	}
	sectionLen := int((uint16(sec[1]&0x0f) << 8) | uint16(sec[2]))
	if 3+sectionLen > len(sec) || sectionLen < 10 {
		return
	}
	end := 3 + sectionLen - 4
	off := 8
	ndLen := int(be16(sec[off:off+2]) & 0x0fff)
	off += 2
	if off+ndLen > end {
		return
	}
	parseLCNDescriptorLoop(sec[off:off+ndLen], out)
	off += ndLen
	if off+2 > end {
		return
	}
	tsLoopLen := int(be16(sec[off:off+2]) & 0x0fff)
	off += 2
	if off+tsLoopLen > end {
		tsLoopLen = end - off
	}
	limit := off + tsLoopLen
	for off+6 <= limit {
		off += 4 // transport_stream_id, original_network_id
		tdLen := int(be16(sec[off:off+2]) & 0x0fff)
		off += 2
		if off+tdLen > limit {
			break
		}
		parseLCNDescriptorLoop(sec[off:off+tdLen], out)
		off += tdLen
	}
}

func parseLCNDescriptorLoop(d []byte, out map[int][]int) {
	for i := 0; i+2 <= len(d); {
		tag, l := d[i], int(d[i+1])
		i += 2
		if i+l > len(d) {
			return
		}
		p := d[i : i+l]
		i += l
		if tag != 0x83 {
			continue
		}
		for j := 0; j+4 <= len(p); j += 4 {
			sid := int(be16(p[j : j+2]))
			lcn := int(be16(p[j+2:j+4]) & 0x03ff)
			if sid == 0 || lcn == 0 {
				continue
			}
			dup := false
			for _, q := range out[sid] {
				if q == lcn {
					dup = true
					break
				}
			}
			if !dup {
				out[sid] = append(out[sid], lcn)
			}
		}
	}
}

func parseSDTSection(sec []byte, out map[int]sdtService) {
	if len(sec) < 15 || sec[0] != 0x42 || sec[1]&0x80 == 0 {
		return
	}
	sectionLen := int((uint16(sec[1]&0x0f) << 8) | uint16(sec[2]))
	if 3+sectionLen > len(sec) || sectionLen < 11 {
		return
	}
	// sec[3:5] tsid, [5] version, [6] section#, [7] last, [8:10] onid, [10] rsv, [11] rsv
	off := 11
	end := 3 + sectionLen - 4
	for off+5 <= end {
		sid := int(be16(sec[off : off+2]))
		descLen := int(be16(sec[off+3:off+5]) & 0x0fff)
		off += 5
		if off+descLen > end {
			break
		}
		s := out[sid]
		if s.Name == "" && s.LCNs == nil {
			s = sdtService{}
		}
		d := sec[off : off+descLen]
		for i := 0; i+2 <= len(d); {
			tag, l := d[i], int(d[i+1])
			i += 2
			if i+l > len(d) {
				break
			}
			p := d[i : i+l]
			i += l
			switch tag {
			case 0x48: // service_descriptor
				if len(p) >= 2 {
					pl := int(p[1])
					if 2+pl < len(p) {
						nl := int(p[2+pl])
						if 3+pl+nl <= len(p) {
							s.Name = cleanDVBText(string(p[3+pl : 3+pl+nl]))
						}
					}
				}
			case 0x83: // logical_channel_number_descriptor
				for j := 0; j+4 <= len(p); j += 4 {
					esid := int(be16(p[j : j+2]))
					lcn := int(be16(p[j+2:j+4]) & 0x03ff)
					if esid == sid && lcn > 0 {
						dup := false
						for _, q := range s.LCNs {
							if q == lcn {
								dup = true
								break
							}
						}
						if !dup {
							s.LCNs = append(s.LCNs, lcn)
						}
					}
				}
			}
		}
		out[sid] = s
		off += descLen
	}
}

// ---------- EIT section parsing -----------------------------------------------

type eitSectionEvent struct {
	ServiceID int
	EventID   uint16
	Start     int64
	Dur       int
	Running   int
	Title     string
	Desc      string
	TableID   byte
}

func parseEITSection(sec []byte) []eitSectionEvent {
	if len(sec) < 18 || sec[1]&0x80 == 0 {
		return nil
	}
	tableID := sec[0]
	if tableID < 0x4e || tableID > 0x6f {
		return nil
	}
	sectionLen := int((uint16(sec[1]&0x0f) << 8) | uint16(sec[2]))
	if 3+sectionLen > len(sec) || sectionLen < 15 {
		return nil
	}
	if sec[5]&0x01 == 0 { // current_next_indicator
		return nil
	}
	sid := int(be16(sec[3:5]))
	end := 3 + sectionLen - 4
	off := 14
	var out []eitSectionEvent
	for off+12 <= end {
		ev := eitSectionEvent{ServiceID: sid, TableID: tableID}
		ev.EventID = be16(sec[off : off+2])
		ev.Start = dvbTime(sec[off+2 : off+7])
		ev.Dur = dvbDuration(sec[off+7 : off+10])
		ev.Running = int((sec[off+10] >> 5) & 0x07)
		descLen := int(be16(sec[off+10:off+12]) & 0x0fff)
		off += 12
		if off+descLen > end {
			break
		}
		d := sec[off : off+descLen]
		off += descLen

		// Extended text may be split over several descriptors; collect in
		// order before joining.
		extParts := map[int]string{}
		extLast := 0
		for i := 0; i+2 <= len(d); {
			tag, l := d[i], int(d[i+1])
			i += 2
			if i+l > len(d) {
				break
			}
			p := d[i : i+l]
			i += l
			switch tag {
			case 0x4d: // short_event_descriptor
				if len(p) >= 5 {
					nl := int(p[3])
					if 4+nl < len(p) {
						tl := int(p[4+nl])
						if 5+nl+tl <= len(p) {
							ev.Title = cleanDVBText(string(p[4 : 4+nl]))
							ev.Desc = cleanDVBText(string(p[5+nl : 5+nl+tl]))
						}
					}
				}
			case 0x4e: // extended_event_descriptor
				if len(p) >= 5 {
					num := int(p[0] >> 4)
					last := int(p[0] & 0x0f)
					if last > extLast {
						extLast = last
					}
					// Skip the item loop to reach the text.
					j := 5
					ok := true
					for j < len(p) {
						il := int(p[j])
						j++
						if j+il > len(p) {
							ok = false
							break
						}
						j += il
						if j >= len(p) {
							ok = false
							break
						}
						fl := int(p[j])
						j++
						if j+fl > len(p) {
							ok = false
							break
						}
						j += fl
					}
					if ok && j < len(p) {
						tl := int(p[j])
						j++
						if j+tl <= len(p) {
							extParts[num] = cleanDVBText(string(p[j : j+tl]))
						}
					}
				}
			}
		}
		if len(extParts) > 0 {
			var sb strings.Builder
			for k := 0; k <= extLast; k++ {
				if s, ok := extParts[k]; ok {
					sb.WriteString(s)
				}
			}
			if sb.Len() > 0 {
				ev.Desc = sb.String()
			}
		}
		if ev.Start > 0 && ev.Dur > 0 && ev.Title != "" {
			out = append(out, ev)
		}
	}
	return out
}

func be16(b []byte) uint16 { return uint16(b[0])<<8 | uint16(b[1]) }

func bcd(b byte) int { return int(b>>4)*10 + int(b&0x0f) }

// dvbTime converts a 5-byte DVB UTC time (16-bit MJD + BCD hh mm ss) to unix
// seconds. Returns 0 for an invalid encoding.
func dvbTime(b []byte) int64 {
	if len(b) < 5 {
		return 0
	}
	mjd := int(be16(b[0:2]))
	h, m, s := bcd(b[2]), bcd(b[3]), bcd(b[4])
	if h > 23 || m > 59 || s > 59 {
		return 0
	}
	if mjd < 40000 || mjd > 70000 { // ~1995..2050
		return 0
	}
	t := time.Date(1858, 11, 17, 0, 0, 0, 0, time.UTC).AddDate(0, 0, mjd)
	t = t.Add(time.Duration(h)*time.Hour + time.Duration(m)*time.Minute + time.Duration(s)*time.Second)
	return t.Unix()
}

// dvbDuration converts a 3-byte BCD duration (hh mm ss) to seconds.
func dvbDuration(b []byte) int {
	if len(b) < 3 {
		return 0
	}
	h, m, s := bcd(b[0]), bcd(b[1]), bcd(b[2])
	if h > 99 || m > 59 || s > 59 {
		return 0
	}
	return h*3600 + m*60 + s
}

// cleanDVBText decodes the common DVB-SI character subset into a plain string:
// Latin-1 to UTF-8, 0x8A as newline, other C1 control codes dropped.
func cleanDVBText(s string) string {
	if s == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c == 0x8a:
			b.WriteByte('\n')
		case c >= 0x80 && c <= 0x9f:
			// control codes (emphasis, etc.) - drop
		case c == '\r':
		case c == '\n' || c == '\t' || (c >= 0x20 && c < 0x7f):
			b.WriteByte(c)
		case c >= 0xa0:
			b.WriteRune(rune(c))
		}
	}
	return strings.TrimSpace(b.String())
}

// detectEitOffset finds a round shift that makes the mux's running events
// cover the box's current UTC time. Returns seconds to add to broadcast times.
func detectEitOffset(events []eitSectionEvent, now int64) int {
	if len(events) == 0 {
		return 0
	}
	covers := func(off int) int {
		n := 0
		for _, ev := range events {
			s := ev.Start + int64(off)
			if s <= now && now < s+int64(ev.Dur) {
				n++
			}
		}
		return n
	}
	base := covers(0)
	if base*2 >= len(events) {
		return 0
	}
	cands := []int{
		-1800, 1800, -3600, 3600, -5400, 5400,
		-7200, 7200, -10800, 10800,
		// Broadcasters sending local wall-clock instead of UTC: ACST/ACDT.
		-34200, -37800, -36000, 34200, 37800, 36000,
	}
	best, bestN := 0, base
	for _, c := range cands {
		if n := covers(c); n > bestN {
			best, bestN = c, n
		}
	}
	if bestN*2 >= len(events) && bestN > base {
		return best
	}
	return 0
}
