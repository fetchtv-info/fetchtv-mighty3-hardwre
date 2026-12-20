package main

// Hybrid guide fallback: when the active guide is XMLTV, channels that have no
// current/future XMLTV programmes fall back to the EIT guide (root/eit/guide.xml)
// when EIT has data for them. LCN 97 "Extra" is the motivating case: xmltv.net
// listed only one day of past programmes for it, while the broadcast EIT carries
// continuing blocks. Channels with any future XMLTV data stay XMLTV-only.
//
// EIT programmes are rewritten onto the XMLTV channel id for that exact LCN and
// tagged Source="eit" so the guide UI and picker can show "(EIT)". An LCN with
// no XMLTV channel entry is never overridden here (xmltv.net numbers some
// services under sibling LCNs such as 7 -> 70); callers already resolve those
// through channel groups. buildHybridGuide is pure so it can be tested without
// the box.

import (
	"path/filepath"
	"sort"
)

type hybridGuide struct {
	progs   []tvhProgramme
	ids     map[int]string // LCN -> channel id (XMLTV id, or eit.N for EIT-only channels)
	eitLCNs map[int]bool   // LCNs whose programmes came from EIT fallback
}

func buildHybridGuide(xmlProgs, eitProgs []tvhProgramme, xmlIDs, eitIDs map[int]string, now int64) hybridGuide {
	ids := make(map[int]string, len(xmlIDs)+len(eitIDs))
	for l, id := range xmlIDs {
		ids[l] = id
	}
	if len(eitProgs) == 0 || len(eitIDs) == 0 {
		return hybridGuide{progs: xmlProgs, ids: ids, eitLCNs: map[int]bool{}}
	}

	// EIT programmes grouped by LCN, and whether each LCN has anything current
	// or upcoming there.
	eitByLCN := map[int][]tvhProgramme{}
	eitFuture := map[int]bool{}
	for lcn, eid := range eitIDs {
		for _, p := range eitProgs {
			if p.ChannelID != eid {
				continue
			}
			eitByLCN[lcn] = append(eitByLCN[lcn], p)
			if p.Stop > now {
				eitFuture[lcn] = true
			}
		}
	}
	// Whether XMLTV has any current/future programmes per channel id.
	xmlFuture := map[string]bool{}
	for _, p := range xmlProgs {
		if p.Stop > now {
			xmlFuture[p.ChannelID] = true
		}
	}

	fallback := map[int]bool{}
	targetIDs := map[int]string{}
	fallbackIDs := map[string]bool{}
	for lcn := range eitIDs {
		if !eitFuture[lcn] || len(eitByLCN[lcn]) == 0 {
			continue
		}
		xmlID := xmlIDs[lcn]
		if xmlID == "" {
			// xmltv.net numbers many services differently from the box (e.g.
			// 7 Adelaide under 70/71). With no XMLTV channel at this LCN we
			// must not override it: the caller already resolves its sibling
			// LCN's XMLTV data. Only fall back where XMLTV has a channel entry
			// for this exact LCN and none of its programmes are current/future.
			continue
		}
		if xmlFuture[xmlID] {
			continue // XMLTV still has current/future data: keep it authoritative
		}
		fallback[lcn] = true
		targetIDs[lcn] = xmlID
		ids[lcn] = xmlID
		fallbackIDs[xmlID] = true
	}
	if len(fallback) == 0 {
		return hybridGuide{progs: xmlProgs, ids: ids, eitLCNs: map[int]bool{}}
	}

	out := make([]tvhProgramme, 0, len(xmlProgs)+64)
	for _, p := range xmlProgs {
		if fallbackIDs[p.ChannelID] {
			continue // replace this channel's expired XMLTV data with EIT
		}
		out = append(out, p)
	}
	for lcn := range fallback {
		target := targetIDs[lcn]
		for _, p := range eitByLCN[lcn] {
			cp := p
			cp.ChannelID = target
			cp.Source = "eit"
			out = append(out, cp)
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Start != out[j].Start {
			return out[i].Start < out[j].Start
		}
		return out[i].ChannelID < out[j].ChannelID
	})
	eitLCNs := map[int]bool{}
	for l := range fallback {
		eitLCNs[l] = true
	}
	return hybridGuide{progs: out, ids: ids, eitLCNs: eitLCNs}
}

// eitGuideFilePath returns root/eit/guide.xml next to the XMLTV guide dir.
func eitGuideFilePath(activeGuidePath string) string {
	return filepath.Join(filepath.Dir(filepath.Dir(activeGuidePath)), eitDirName, eitGuideName)
}

// hybridStale is true once the per-call hybrid rebuild interval has passed, so a
// channel whose XMLTV data runs out mid-cache falls back promptly.
func hybridStale(builtAt, now int64) bool { return builtAt == 0 || now-builtAt >= 30 }
