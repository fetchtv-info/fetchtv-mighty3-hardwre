package main

// Simulcast aliases.
//
// One multiplex can carry a service that the vendor's channel list offers under
// two numbers: measured on the Adelaide ABC mux, lcn 25 "ABC ADELAIDE" resolves
// to the same program as lcn 2 "ABC TV". learn() refuses to give one program
// number to two LCNs, and that refusal is the detection signal - so instead of
// inventing a second number the alias is recorded here.
//
// An aliased LCN is then served through its owner's program number on the
// recpump path. That is what lets a simulcast play at all: without it,
// recpumpURL() has no number for the LCN and answers 503.
//
// The map is deliberately keyed by LCN strings (not frequencies) and is only
// ever written from an observed PMT, because program numbers are unique per
// multiplex only; recording "25 -> 2" is safe because both were observed on the
// same frequency in the same observation.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"sync"
)

const aliasStateName = "aliases.json"

type aliasMap struct {
	mu   sync.Mutex
	path string
	m    map[string]string // lcn -> the LCN that owns its program number
}

func loadAliases(root string) *aliasMap {
	am := &aliasMap{path: filepath.Join(root, "state", aliasStateName), m: map[string]string{}}
	if b, err := os.ReadFile(am.path); err == nil {
		var raw map[string]string
		if json.Unmarshal(b, &raw) == nil && raw != nil {
			am.m = raw
		}
	}
	return am
}

// get returns the LCN that serves this channel's program number, or "" when the
// channel is not an alias.
func (am *aliasMap) get(lcn string) string {
	am.mu.Lock()
	defer am.mu.Unlock()
	return am.m[lcn]
}

// set records an alias and reports whether it was new. A channel that aliases
// itself, or an empty owner, is ignored: both mean the observation was unusable.
func (am *aliasMap) set(lcn, owner string) bool {
	if lcn == "" || owner == "" || lcn == owner {
		return false
	}
	am.mu.Lock()
	old, had := am.m[lcn]
	if had && old == owner {
		am.mu.Unlock()
		return false
	}
	am.m[lcn] = owner
	am.mu.Unlock()
	am.save()
	return true
}

// list returns a copy, sorted by LCN, for /api/state.
func (am *aliasMap) list() [][2]string {
	am.mu.Lock()
	defer am.mu.Unlock()
	keys := make([]string, 0, len(am.m))
	for k := range am.m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([][2]string, 0, len(keys))
	for _, k := range keys {
		out = append(out, [2]string{k, am.m[k]})
	}
	return out
}

func (am *aliasMap) save() {
	am.mu.Lock()
	b, err := json.MarshalIndent(am.m, "", " ")
	path := am.path
	am.mu.Unlock()
	if err != nil {
		return
	}
	tmp := path + ".tmp"
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		return
	}
	if err := os.WriteFile(tmp, append(b, '\n'), 0644); err != nil {
		return
	}
	_ = os.Rename(tmp, path)
}
