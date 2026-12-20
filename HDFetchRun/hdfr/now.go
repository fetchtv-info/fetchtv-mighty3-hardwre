package main

// "What is on now" for the channel picker.
//
// The picker walks the advertised (lineup) channels in guide order, so this
// endpoint returns exactly that list - sorted by LCN - with the programme
// covering the current time and the one that follows it, from whichever guide
// source is active.
//
// The guide's channel numbers do not always equal the LCN the box shows:
// xmltv.net lists Seven Adelaide under 70/71 while the box's stored list has
// 7, 70 and 71 for the same service. Lookup therefore tries the channel's own
// LCN first and then the other LCNs of the same service group.

import (
	"sort"
	"time"
)

type nowItem struct {
	LCN       int    `json:"lcn"`
	Name      string `json:"name"`
	LCNs      []int  `json:"lcns"`
	Source    string `json:"source,omitempty"` // "eit" when from EIT fallback
	Title     string `json:"title,omitempty"`
	Start     int64  `json:"start,omitempty"`
	Stop      int64  `json:"stop,omitempty"`
	Next      string `json:"next,omitempty"`
	NextStart int64  `json:"next_start,omitempty"`
}

// nowAndNext returns the programme covering now and the earliest one that
// starts after it (or after now if nothing is on at the moment).
func nowAndNext(list []tvhProgramme, now int64) (cur, next *tvhProgramme) {
	for i := range list {
		p := &list[i]
		if p.Start <= now && now < p.Stop {
			if cur == nil || p.Start > cur.Start {
				cur = p
			}
		}
	}
	from := now
	if cur != nil && cur.Stop > from {
		from = cur.Stop
	}
	for i := range list {
		p := &list[i]
		if p.Start >= from && p.Start > now {
			if next == nil || p.Start < next.Start || (p.Start == next.Start && p.Stop > next.Stop) {
				next = p
			}
		}
	}
	return cur, next
}

func (h *hdhr) nowGuide() []nowItem {
	chans := h.streamableChannels()
	sort.Slice(chans, func(i, j int) bool { return chans[i].LCN < chans[j].LCN })

	ids := h.guideChannelIDs()
	now := time.Now().Unix()
	byID := map[string][]tvhProgramme{}
	for _, p := range h.programmes() {
		if p.Stop > now {
			byID[p.ChannelID] = append(byID[p.ChannelID], p)
		}
	}

	groupLCNs := map[string][]int{}
	for _, g := range h.channelGroups() {
		groupLCNs[g.Key] = g.LCNs
	}

	out := make([]nowItem, 0, len(chans))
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
		item := nowItem{LCN: c.LCN, Name: c.Name, LCNs: lcns}
		var next *tvhProgramme
		for _, l := range order {
			if id := ids[l]; id != "" {
				cur, nx := nowAndNext(byID[id], now)
				if cur != nil {
					item.Title, item.Start, item.Stop = cur.Title, cur.Start, cur.Stop
					item.Source = cur.Source
					next = nx
					break
				}
				if next == nil {
					next = nx
				}
			}
		}
		if next != nil {
			item.Next, item.NextStart = next.Title, next.Start
			if item.Source == "" {
				item.Source = next.Source
			}
		}
		out = append(out, item)
	}
	return out
}
