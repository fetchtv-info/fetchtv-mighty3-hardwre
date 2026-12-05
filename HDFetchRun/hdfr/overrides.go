package main

// Channel overrides: which LCN each service answers on.
//
// The box's own channel list reports one service under several LCNs (measured:
// 7 Adelaide under 7, 70 and 71; ABC TV under 2 and 21), and it lists audio-only
// services that this hardware can never record. Grouping by LCN would therefore
// treat a single service three times and call each duplicate a channel.
//
// A service is identified by (frequency, name) - measured on this box, every
// duplicated name on a multiplex carries the same elementary PIDs under several
// program numbers (7/70/71 are one service with programs 1360/1364/1361 on PIDs
// 1345/1347/1348; 10/15 likewise), so the program number is not the identity.
// The frequency stays in the key because the same name on another multiplex is a
// different transmitter, not a duplicate.
//
// Overrides are stored per service, not per LCN, so renumbering a channel or
// rescanning does not move an edit onto a different service.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
)

const lcnOverridesName = "lcn-overrides.json"

// Keep values: 0 disables the service, -1 advertises every LCN it reports,
// any other value is the single LCN to advertise.
type LCNOverride struct {
	Keep int    `json:"keep"`
	Name string `json:"name,omitempty"`
}

type overrideStore struct {
	mu   sync.Mutex
	path string
	m    map[string]LCNOverride
}

func loadOverrides(root string) *overrideStore {
	o := &overrideStore{path: filepath.Join(root, "state", lcnOverridesName), m: map[string]LCNOverride{}}
	if b, err := os.ReadFile(o.path); err == nil {
		var raw map[string]LCNOverride
		if json.Unmarshal(b, &raw) == nil && raw != nil {
			o.m = raw
		}
	}
	return o
}

func (o *overrideStore) get(key string) (LCNOverride, bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	v, ok := o.m[key]
	return v, ok
}

func (o *overrideStore) all() map[string]LCNOverride {
	o.mu.Lock()
	defer o.mu.Unlock()
	out := make(map[string]LCNOverride, len(o.m))
	for k, v := range o.m {
		out[k] = v
	}
	return out
}

func (o *overrideStore) replace(m map[string]LCNOverride) error {
	o.mu.Lock()
	o.m = m
	b, err := json.MarshalIndent(m, "", " ")
	o.mu.Unlock()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(o.path), 0o755); err != nil {
		return err
	}
	tmp := o.path + ".tmp"
	if err := os.WriteFile(tmp, append(b, '\n'), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, o.path)
}

// ChannelGroup is one service: every LCN the box reports for it, plus the
// frequency and program number that identify it.
type ChannelGroup struct {
	Key      string   `json:"key"`
	Freq     int      `json:"freq"`
	Program  int      `json:"program"`
	Names    []string `json:"names"`
	LCNs     []int    `json:"lcns"`
	Programs []int    `json:"programs"`
	// Audio marks services the box cannot record (audio-only, or learned
	// unrecordable) so the editor can offer to disable them in bulk.
	Audio    bool `json:"audio"`
	Disabled bool `json:"disabled"`
	Keep     int  `json:"keep"`
	// KeepLCN is the LCN actually advertised: 0 when the service is off.
	KeepLCN int `json:"keep_lcn"`
}

// serviceName is the grouping name: case and spacing are not identity, and the
// vendor pads some names with a trailing " Adelaide".
func serviceName(name string) string {
	return strings.Join(strings.Fields(strings.ToLower(name)), " ")
}

func (h *hdhr) groupKeyOf(c Channel) string {
	return strconv.Itoa(c.Freq) + ":" + serviceName(c.Name)
}

// channelGroups returns one entry per service, sorted by name.
func (h *hdhr) channelGroups() []ChannelGroup {
	byKey := map[string]*ChannelGroup{}
	idx := map[string]bool{}
	for _, c := range h.channelList() {
		k := h.groupKeyOf(c)
		g := byKey[k]
		if g == nil {
			g = &ChannelGroup{Key: k, Freq: c.Freq}
			byKey[k] = g
		}
		if p := h.progs.get(strconv.Itoa(c.LCN)); p != 0 {
			dup := false
			for _, q := range g.Programs {
				if q == p {
					dup = true
					break
				}
			}
			if !dup {
				g.Programs = append(g.Programs, p)
			}
			if g.Program == 0 {
				g.Program = p // representative: the first program seen
			}
		}
		if !idx[k+"/"+c.Name] {
			g.Names = append(g.Names, c.Name)
			idx[k+"/"+c.Name] = true
		}
		g.LCNs = append(g.LCNs, c.LCN)
		if h.unstreamable(strconv.Itoa(c.LCN), c.Name) {
			g.Audio = true
		}
	}
	out := make([]ChannelGroup, 0, len(byKey))
	for k, g := range byKey {
		sort.Ints(g.LCNs)
		sort.Ints(g.Programs)
		sort.Strings(g.Names)
		keep, ok := LCNOverride{}, false
		if h.overrides != nil {
			keep, ok = h.overrides.get(k)
		}
		switch {
		case ok:
			g.Keep = keep.Keep
		default:
			g.Keep = g.LCNs[0] // default: the lowest LCN this service reports
		}
		g.Disabled = g.Keep == 0
		if g.Keep > 0 {
			g.KeepLCN = g.Keep
		} else if g.Keep < 0 && len(g.LCNs) > 0 {
			g.KeepLCN = g.LCNs[0]
		}
		out = append(out, *g)
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.Names[0] != b.Names[0] {
			return a.Names[0] < b.Names[0]
		}
		return a.LCNs[0] < b.LCNs[0]
	})
	return out
}

// advertisedSet is the set of LCNs that should appear in the lineup and
// playlist: the kept LCN of every service, or all of them when a service is set
// to -1. A channel that belongs to no group is always advertised.
func (h *hdhr) advertisedSet() map[int]bool {
	groups := h.channelGroups()
	set := make(map[int]bool, len(groups))
	known := make(map[int]bool, len(groups))
	for _, g := range groups {
		for _, l := range g.LCNs {
			known[l] = true
		}
		switch {
		case g.Keep == 0:
			// disabled
		case g.Keep < 0:
			for _, l := range g.LCNs {
				set[l] = true
			}
		default:
			set[g.Keep] = true
		}
	}
	for _, c := range h.channelList() {
		if !known[c.LCN] {
			set[c.LCN] = true
		}
	}
	return set
}
