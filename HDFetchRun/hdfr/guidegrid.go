package main

// On-box guide grid data.
//
// GET /api/guide/grid?start=<unix>&end=<unix> returns the advertised lineup
// channels (same 27 as the picker / lineup.json, LCN ascending) with only the
// programmes that intersect the requested window. The page renders a 3-hour
// strip at a time, so sending the whole 8-day guide would be pointless.
//
// Channel lookup uses the same group fallback as /api/now: xmltv.net numbers
// some services differently from the box (7 Adelaide under 70/71, 9HD under
// 90), so a channel's own LCN is tried first and then its sibling LCNs.

import (
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
)

const guideGridDescMax = 700

type gridProgramme struct {
	Title    string `json:"title"`
	Desc     string `json:"desc,omitempty"`
	SubTitle string `json:"subtitle,omitempty"`
	Episode  string `json:"episode,omitempty"`
	Rating   string `json:"rating,omitempty"`
	Image    string `json:"image,omitempty"`
	Start    int64  `json:"start"`
	Stop     int64  `json:"stop"`
}

type gridChannel struct {
	LCN        int             `json:"lcn"`
	Name       string          `json:"name"`
	LCNs       []int           `json:"lcns"`
	Kind       string          `json:"kind,omitempty"` // "dvb" or "iptv"
	Playlist   string          `json:"playlist,omitempty"`
	Key        string          `json:"key,omitempty"`
	ChannelID  string          `json:"channel_id,omitempty"`
	TvgID      string          `json:"tvg_id,omitempty"`
	Logo       string          `json:"logo,omitempty"`
	Source     string          `json:"source,omitempty"` // "eit" for EIT fallback
	Programmes []gridProgramme `json:"programmes,omitempty"`
}

func trimDesc(s string) string {
	s = strings.TrimSpace(s)
	r := []rune(s)
	if len(r) > guideGridDescMax {
		return string(r[:guideGridDescMax]) + "\u2026"
	}
	return s
}

// guideGrid returns the advertised channels with programmes intersecting
// [start, end), plus the guide's overall first start and last stop for scroll
// bounds.
func (h *hdhr) guideGrid(start, end int64) (out []gridChannel, minStart, maxStop int64) {
	progs := h.programmes()
	byID := map[string][]tvhProgramme{}
	for _, p := range progs {
		byID[p.ChannelID] = append(byID[p.ChannelID], p)
		if minStart == 0 || p.Start < minStart {
			minStart = p.Start
		}
		if p.Stop > maxStop {
			maxStop = p.Stop
		}
	}
	for id := range byID {
		list := byID[id]
		sort.Slice(list, func(i, j int) bool {
			if list[i].Start != list[j].Start {
				return list[i].Start < list[j].Start
			}
			return list[i].Stop < list[j].Stop
		})
		byID[id] = list
	}

	ids := h.guideChannelIDs()
	groupLCNs := map[string][]int{}
	for _, g := range h.channelGroups() {
		groupLCNs[g.Key] = g.LCNs
	}
	chans := h.streamableChannels()
	sort.Slice(chans, func(i, j int) bool { return chans[i].LCN < chans[j].LCN })

	out = make([]gridChannel, 0, len(chans))
	for _, c := range chans {
		lcns := append([]int(nil), groupLCNs[h.groupKeyOf(c)]...)
		if len(lcns) == 0 {
			lcns = []int{c.LCN}
		}
		order := make([]int, 0, len(lcns)+1)
		order = append(order, c.LCN)
		for _, l := range lcns {
			if l != c.LCN {
				order = append(order, l)
			}
		}
		gc := gridChannel{LCN: c.LCN, Name: c.Name, LCNs: lcns, Kind: "dvb"}
		var fallback []tvhProgramme
		for _, l := range order {
			id := ids[l]
			if id == "" {
				continue
			}
			list := byID[id]
			if len(list) == 0 {
				continue
			}
			if fallback == nil {
				fallback = list
			}
			var hit []gridProgramme
			isEIT := false
			for _, p := range list {
				if p.Stop <= start || p.Start >= end {
					continue
				}
				if p.Source == "eit" {
					isEIT = true
				}
				hit = append(hit, gridProgramme{
					Title:    p.Title,
					Desc:     trimDesc(p.Desc),
					SubTitle: p.SubTitle,
					Episode:  p.Episode,
					Rating:   p.Rating,
					Image:    p.Image,
					Start:    p.Start,
					Stop:     p.Stop,
				})
			}
			if len(hit) > 0 {
				gc.Programmes = hit
				if isEIT {
					gc.Source = "eit"
				}
				break
			}
		}
		_ = fallback
		out = append(out, gc)
	}
	return out, minStart, maxStop
}

func (h *hdhr) registerGuideGrid(mux *http.ServeMux) {
	mux.HandleFunc("/api/guide/grid", func(w http.ResponseWriter, r *http.Request) {
		now := time.Now().Unix()
		start, _ := strconv.ParseInt(r.URL.Query().Get("start"), 10, 64)
		end, _ := strconv.ParseInt(r.URL.Query().Get("end"), 10, 64)
		if start <= 0 {
			start = now - 1800
		}
		if end <= start {
			end = start + 3*3600
		}
		if end-start > 6*3600 {
			end = start + 6*3600
		}
		if r.URL.Query().Get("source") == "iptv" || r.URL.Query().Get("playlist") != "" {
			playlist := r.URL.Query().Get("playlist")
			if playlist == "" {
				http.Error(w, "playlist required", http.StatusBadRequest)
				return
			}
			var (
				chans    []gridChannel
				minS     int64
				maxS     int64
				loading  bool
				epgError string
			)
			if h.iptv != nil {
				chans, minS, maxS, loading, epgError = h.iptv.iptvGuideGrid(playlist, start, end)
			} else {
				epgError = "iptv unavailable"
			}
			writeJSON(w, map[string]any{
				"now": now, "start": start, "end": end,
				"min": minS, "max": maxS,
				"kind": "iptv", "playlist": playlist,
				"loading": loading, "guide_error": epgError,
				"channels": chans,
			})
			return
		}
		chans, minStart, maxStop := h.guideGrid(start, end)
		writeJSON(w, map[string]any{
			"now": now, "start": start, "end": end,
			"min": minStart, "max": maxStop,
			"kind":     "dvb",
			"channels": chans,
		})
	})
}
