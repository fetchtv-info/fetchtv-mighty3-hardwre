package main

import (
	"bytes"
	crand "crypto/rand"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Jellyfin integration. The on-box page only needs library browsing for now
// (library tiles + primary images); the Go side talks to the server and proxies
// the image bytes so the page never sees the API key.

const jellyfinWait = 15 * time.Second

var jellyfinIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

type jellyfinLibrary struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	CollectionType string `json:"collection_type,omitempty"`
	Image          string `json:"image,omitempty"`
}

type jellyfinItem struct {
	ID               string                `json:"id"`
	Name             string                `json:"name"`
	Type             string                `json:"type"`
	Image            string                `json:"image,omitempty"`
	SeriesName       string                `json:"series,omitempty"`
	Year             int                   `json:"year,omitempty"`
	RuntimeTicks     int64                 `json:"runtime_ticks,omitempty"`
	SeasonNumber     int                   `json:"season_number,omitempty"`
	EpisodeNumber    int                   `json:"episode_number,omitempty"`
	IndexNumber      int                   `json:"index_number,omitempty"`
	Played           bool                  `json:"played,omitempty"`
	Favorite         bool                  `json:"favorite,omitempty"`
	Added            int64                 `json:"added,omitempty"`
	PositionTicks    int64                 `json:"position_ticks,omitempty"`
	LastPlayed       int64                 `json:"last_played,omitempty"`
	PlayedPercentage float64               `json:"played_percentage,omitempty"`
	SeriesStatus     string                `json:"series_status,omitempty"`
	Overview         string                `json:"overview,omitempty"`
	Genres           []string              `json:"genres,omitempty"`
	CommunityRating  float64               `json:"community_rating,omitempty"`
	OfficialRating   string                `json:"official_rating,omitempty"`
	Media            []jellyfinMediaStream `json:"media,omitempty"`
	NeedsTranscode   bool                  `json:"needs_transcode,omitempty"`
	TranscodeTarget  string                `json:"transcode_target,omitempty"`
}

type jellyfinMediaStream struct {
	Type           string  `json:"type"`
	Codec          string  `json:"codec"`
	Profile        string  `json:"profile,omitempty"`
	Width          int     `json:"width,omitempty"`
	Height         int     `json:"height,omitempty"`
	BitDepth       int     `json:"bit_depth,omitempty"`
	VideoRange     string  `json:"video_range,omitempty"`
	FrameRate      float64 `json:"frame_rate,omitempty"`
	Channels       int     `json:"channels,omitempty"`
	ChannelLayout  string  `json:"channel_layout,omitempty"`
	Language       string  `json:"language,omitempty"`
	Title          string  `json:"title,omitempty"`
	Index          int     `json:"index,omitempty"`
	Default        bool    `json:"default,omitempty"`
	DirectPlayable bool    `json:"direct_playable,omitempty"`
}

type jellyfinVirtualFolder struct {
	Name           string `json:"Name"`
	ItemID         string `json:"ItemId"`
	PrimaryImageID string `json:"PrimaryImageItemId"`
	CollectionType string `json:"CollectionType"`
	RefreshStatus  string `json:"RefreshStatus"`
	LibraryOptions any    `json:"LibraryOptions"`
	Locations      any    `json:"Locations"`
}

func checkJellyfinConfig(c Config) error {
	raw := strings.TrimSpace(c.JellyfinURL)
	if raw != "" {
		u, err := url.Parse(raw)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return errors.New("jellyfin_url must be an http:// or https:// URL")
		}
		if len(raw) > 512 {
			return errors.New("jellyfin_url is too long")
		}
		for _, r := range raw {
			if r <= 32 || r > 126 {
				return errors.New("jellyfin_url contains invalid characters")
			}
		}
	}
	if c.JellyfinAPIKey != "" {
		if len(c.JellyfinAPIKey) > 512 {
			return errors.New("jellyfin_api_key is too long")
		}
		for _, r := range c.JellyfinAPIKey {
			if r <= 32 || r > 126 {
				return errors.New("jellyfin_api_key contains invalid characters")
			}
		}
	}
	return nil
}

func (h *hdhr) jellyfinHTTP() *http.Client {
	tlsCfg := &tls.Config{}
	if h.guide != nil {
		if pool := loadCABundle(h.guide.caBundlePath()); pool != nil {
			tlsCfg.RootCAs = pool
		} else if clockIsBogus() {
			tlsCfg.InsecureSkipVerify = true
		}
	} else if clockIsBogus() {
		tlsCfg.InsecureSkipVerify = true
	}
	tr := &http.Transport{
		TLSClientConfig:     tlsCfg,
		ForceAttemptHTTP2:   false,
		MaxIdleConnsPerHost: 2,
	}
	return &http.Client{Timeout: jellyfinWait, Transport: tr}
}

func (h *hdhr) jellyfinConfigured() (string, string) {
	cur := h.cfg()
	return strings.TrimRight(strings.TrimSpace(cur.JellyfinURL), "/"), strings.TrimSpace(cur.JellyfinAPIKey)
}

func (h *hdhr) jellyfinAuthHeader(cur Config) string {
	dev := strings.TrimSpace(cur.DeviceID)
	if dev == "" {
		dev = "hdfr"
	}
	return fmt.Sprintf(`MediaBrowser Client="HDFetchRun", Device="M616T", DeviceId="%s", Version="%s", Token="%s"`,
		dev, version, strings.TrimSpace(cur.JellyfinAPIKey))
}

func (h *hdhr) jellyfinGet(path string) ([]byte, int, error) {
	base, key := h.jellyfinConfigured()
	if base == "" || key == "" {
		return nil, 0, errors.New("Jellyfin is not configured")
	}
	cur := h.cfg()
	req, err := http.NewRequest(http.MethodGet, base+path, nil)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Authorization", h.jellyfinAuthHeader(cur))
	req.Header.Set("Accept", "application/json")
	resp, err := h.jellyfinHTTP().Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return nil, resp.StatusCode, err
	}
	if resp.StatusCode != http.StatusOK {
		return body, resp.StatusCode, fmt.Errorf("Jellyfin returned HTTP %d", resp.StatusCode)
	}
	return body, resp.StatusCode, nil
}

func (h *hdhr) jellyfinSend(method, path string) ([]byte, int, error) {
	base, key := h.jellyfinConfigured()
	if base == "" || key == "" {
		return nil, 0, errors.New("Jellyfin is not configured")
	}
	cur := h.cfg()
	req, err := http.NewRequest(method, base+path, nil)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Authorization", h.jellyfinAuthHeader(cur))
	req.Header.Set("Accept", "application/json")
	resp, err := h.jellyfinHTTP().Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, resp.StatusCode, err
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusNoContent {
		return body, resp.StatusCode, fmt.Errorf("Jellyfin returned HTTP %d", resp.StatusCode)
	}
	return body, resp.StatusCode, nil
}

func (h *hdhr) jellyfinSendJSON(method, path string, payload any) ([]byte, int, error) {
	base, key := h.jellyfinConfigured()
	if base == "" || key == "" {
		return nil, 0, errors.New("Jellyfin is not configured")
	}
	cur := h.cfg()
	body, err := json.Marshal(payload)
	if err != nil {
		return nil, 0, err
	}
	req, err := http.NewRequest(method, base+path, bytes.NewReader(body))
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Authorization", h.jellyfinAuthHeader(cur))
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Content-Type", "application/json")
	resp, err := h.jellyfinHTTP().Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	out, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, resp.StatusCode, err
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusNoContent {
		return out, resp.StatusCode, fmt.Errorf("Jellyfin returned HTTP %d", resp.StatusCode)
	}
	return out, resp.StatusCode, nil
}

// handleJellyfinProgress saves a partial playback position into the user's
// Jellyfin UserData so the Resume button (on any Jellyfin client) works.
func (h *hdhr) handleJellyfinProgress(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	var body struct {
		ID            string `json:"id"`
		PositionTicks int64  `json:"position_ticks"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&body); err != nil {
		http.Error(w, "bad JSON", http.StatusBadRequest)
		return
	}
	id := strings.TrimSpace(body.ID)
	if !jellyfinIDRe.MatchString(id) {
		http.Error(w, "bad id", http.StatusBadRequest)
		return
	}
	if body.PositionTicks < 0 {
		body.PositionTicks = 0
	}
	uid := h.jellyfinUserID()
	if uid == "" {
		http.Error(w, "Jellyfin user not found", http.StatusServiceUnavailable)
		return
	}
	path := "/UserItems/" + url.PathEscape(id) + "/UserData?userId=" + url.QueryEscape(uid)
	payload := map[string]any{
		"PlaybackPositionTicks": body.PositionTicks,
	}
	if body.PositionTicks > 0 {
		payload["Played"] = false
	}
	resp, status, err := h.jellyfinSendJSON(http.MethodPost, path, payload)
	if err != nil {
		if status == 0 {
			http.Error(w, err.Error(), http.StatusServiceUnavailable)
			return
		}
		h.log.Printf("jellyfin: progress %s failed: %v", id, err)
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	out := map[string]any{"ok": true, "position_ticks": body.PositionTicks}
	var ud struct {
		PlaybackPositionTicks int64   `json:"PlaybackPositionTicks"`
		Played                bool    `json:"Played"`
		PlayedPercentage      float64 `json:"PlayedPercentage"`
	}
	if json.Unmarshal(resp, &ud) == nil {
		out["position_ticks"] = ud.PlaybackPositionTicks
		out["played_percentage"] = ud.PlayedPercentage
	}
	writeJSON(w, out)
}

// handleJellyfinSeasonPlayed marks every unplayed episode in a season played.
func (h *hdhr) handleJellyfinSeasonPlayed(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if !jellyfinIDRe.MatchString(id) {
		http.Error(w, "bad id", http.StatusBadRequest)
		return
	}
	uid := h.jellyfinUserID()
	if uid == "" {
		http.Error(w, "Jellyfin user not found", http.StatusServiceUnavailable)
		return
	}
	vals := url.Values{}
	vals.Set("ParentId", id)
	vals.Set("IncludeItemTypes", "Episode")
	vals.Set("Recursive", "false")
	vals.Set("UserId", uid)
	vals.Set("Limit", "1000")
	body, status, err := h.jellyfinGet("/Items?" + vals.Encode())
	if err != nil {
		if status == 0 {
			http.Error(w, err.Error(), http.StatusServiceUnavailable)
			return
		}
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	var resp struct {
		Items []jellyfinRawItem `json:"Items"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		http.Error(w, "bad Jellyfin response", http.StatusBadGateway)
		return
	}
	marked, failed := 0, 0
	for _, ep := range resp.Items {
		if ep.UserData != nil && ep.UserData.Played {
			continue
		}
		path := "/Users/" + url.PathEscape(uid) + "/PlayedItems/" + url.PathEscape(ep.ID)
		if _, _, err := h.jellyfinSend(http.MethodPost, path); err != nil {
			failed++
			h.log.Printf("jellyfin: mark season %s episode %s failed: %v", id, ep.ID, err)
			continue
		}
		marked++
	}
	writeJSON(w, map[string]any{"ok": true, "marked": marked, "failed": failed, "total": len(resp.Items)})
}

// handleJellyfinPlayed marks/unmarks an item played.
func (h *hdhr) handleJellyfinPlayed(w http.ResponseWriter, r *http.Request) {
	h.handleJellyfinUserFlag(w, r, "played", "PlayedItems")
}

// handleJellyfinFavorite adds/removes an item from the user's favourites.
func (h *hdhr) handleJellyfinFavorite(w http.ResponseWriter, r *http.Request) {
	h.handleJellyfinUserFlag(w, r, "favorite", "FavoriteItems")
}

func (h *hdhr) handleJellyfinUserFlag(w http.ResponseWriter, r *http.Request, flag, endpoint string) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if !jellyfinIDRe.MatchString(id) {
		http.Error(w, "bad id", http.StatusBadRequest)
		return
	}
	on := r.URL.Query().Get("played") == "1" || r.URL.Query().Get("favorite") == "1" ||
		r.URL.Query().Get("on") == "1" || r.URL.Query().Get("value") == "1"
	uid := h.jellyfinUserID()
	if uid == "" {
		http.Error(w, "Jellyfin user not found", http.StatusServiceUnavailable)
		return
	}
	method := http.MethodDelete
	if on {
		method = http.MethodPost
	}
	path := "/Users/" + url.PathEscape(uid) + "/" + endpoint + "/" + url.PathEscape(id)
	_, status, err := h.jellyfinSend(method, path)
	if err != nil {
		if status == 0 {
			http.Error(w, err.Error(), http.StatusServiceUnavailable)
			return
		}
		h.log.Printf("jellyfin: %s %s failed: %v", method, path, err)
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	writeJSON(w, map[string]any{"ok": true, flag: on})
}

func (h *hdhr) handleJellyfinLibraries(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "GET only", http.StatusMethodNotAllowed)
		return
	}
	body, status, err := h.jellyfinGet("/Library/VirtualFolders")
	if err != nil {
		if status == 0 {
			http.Error(w, err.Error(), http.StatusServiceUnavailable)
			return
		}
		h.log.Printf("jellyfin: libraries failed: %v", err)
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	var folders []jellyfinVirtualFolder
	if err := json.Unmarshal(body, &folders); err != nil {
		http.Error(w, "bad Jellyfin response", http.StatusBadGateway)
		return
	}
	out := make([]jellyfinLibrary, 0, len(folders))
	for _, f := range folders {
		if strings.EqualFold(f.CollectionType, "livetv") {
			continue // the tuner side of Jellyfin is HDFR's own
		}
		id := f.PrimaryImageID
		if id == "" {
			id = f.ItemID
		}
		lib := jellyfinLibrary{
			ID:             f.ItemID,
			Name:           f.Name,
			CollectionType: f.CollectionType,
		}
		if id != "" && jellyfinIDRe.MatchString(id) {
			lib.Image = "/api/jellyfin/image?id=" + url.QueryEscape(id) + "&max=480"
		}
		out = append(out, lib)
	}
	writeJSON(w, map[string]any{"ok": true, "libraries": out})
}

// handleJellyfinItems returns the direct children of a Jellyfin parent
// (library, series or season) as a flat list for the on-box grid.
// jellyfinUserID resolves the first Jellyfin user so item listings carry the
// per-user UserData flags (played, favourite, resume position, played %).
func (h *hdhr) jellyfinUserID() string {
	body, _, err := h.jellyfinGet("/Users")
	if err != nil {
		return ""
	}
	var users []struct {
		ID string `json:"Id"`
	}
	if err := json.Unmarshal(body, &users); err != nil || len(users) == 0 {
		return ""
	}
	return users[0].ID
}

func parseJellyfinTime(s string) int64 {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0
	}
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t.Unix()
	}
	if t, err := time.Parse("2006-01-02T15:04:05.999999999Z07:00", s); err == nil {
		return t.Unix()
	}
	return 0
}

func (h *hdhr) handleJellyfinItems(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "GET only", http.StatusMethodNotAllowed)
		return
	}
	q := r.URL.Query()
	parent := strings.TrimSpace(q.Get("parent"))
	if !jellyfinIDRe.MatchString(parent) {
		http.Error(w, "bad parent id", http.StatusBadRequest)
		return
	}
	types := strings.TrimSpace(q.Get("types"))
	if types == "" {
		types = "Movie,Series,Video"
	}
	if len(types) > 160 || !jellyfinTypesRe.MatchString(types) {
		http.Error(w, "bad types", http.StatusBadRequest)
		return
	}
	allowed := map[string]bool{"Movie": true, "Series": true, "Season": true, "Episode": true, "Video": true, "MusicVideo": true}
	for _, t := range strings.Split(types, ",") {
		if !allowed[strings.TrimSpace(t)] {
			http.Error(w, "bad types", http.StatusBadRequest)
			return
		}
	}
	recursive := q.Get("recursive") == "1"
	sortBy := "SortName"
	if types == "Season" {
		sortBy = "IndexNumber,SortName"
	} else if types == "Episode" {
		sortBy = "ParentIndexNumber,IndexNumber"
	}
	vals := url.Values{}
	vals.Set("ParentId", parent)
	vals.Set("IncludeItemTypes", types)
	if recursive {
		vals.Set("Recursive", "true")
	}
	vals.Set("SortBy", sortBy)
	vals.Set("Fields", "ProductionYear,RunTimeTicks,SeriesName,DateCreated")
	vals.Set("EnableTotalRecordCount", "true")
	vals.Set("Limit", "1000")
	if uid := h.jellyfinUserID(); uid != "" {
		vals.Set("UserId", uid)
	}
	body, status, err := h.jellyfinGet("/Items?" + vals.Encode())
	if err != nil {
		if status == 0 {
			http.Error(w, err.Error(), http.StatusServiceUnavailable)
			return
		}
		h.log.Printf("jellyfin: items failed: %v", err)
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	var resp struct {
		Items            []jellyfinRawItem `json:"Items"`
		TotalRecordCount int               `json:"TotalRecordCount"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		http.Error(w, "bad Jellyfin response", http.StatusBadGateway)
		return
	}
	out := make([]jellyfinItem, 0, len(resp.Items))
	for _, it := range resp.Items {
		ji := jellyfinItem{
			ID:            it.ID,
			Name:          it.Name,
			Type:          it.Type,
			SeriesName:    it.SeriesName,
			Year:          it.ProductionYear,
			RuntimeTicks:  it.RunTimeTicks,
			SeasonNumber:  it.ParentIndexNumber,
			EpisodeNumber: it.IndexNumber,
			IndexNumber:   it.IndexNumber,
			Added:         parseJellyfinTime(it.DateCreated),
			SeriesStatus:  it.Status,
		}
		if it.UserData != nil {
			ji.Played = it.UserData.Played
			ji.Favorite = it.UserData.IsFavorite
			ji.PositionTicks = it.UserData.PlaybackPositionTicks
			ji.LastPlayed = parseJellyfinTime(it.UserData.LastPlayedDate)
			ji.PlayedPercentage = it.UserData.PlayedPercentage
		}
		imgType := ""
		if it.ImageTags["Primary"] != "" {
			imgType = "Primary"
		} else if it.ImageTags["Thumb"] != "" {
			imgType = "Thumb"
		}
		if it.ID != "" && jellyfinIDRe.MatchString(it.ID) && imgType != "" {
			ji.Image = "/api/jellyfin/image?id=" + url.QueryEscape(it.ID) + "&type=" + imgType + "&max=480"
		}
		out = append(out, ji)
	}
	total := resp.TotalRecordCount
	if total < len(out) {
		total = len(out)
	}
	writeJSON(w, map[string]any{"ok": true, "total": total, "items": out})
}

type jellyfinRawItem struct {
	ID                string            `json:"Id"`
	Name              string            `json:"Name"`
	Type              string            `json:"Type"`
	Overview          string            `json:"Overview"`
	Genres            []string          `json:"Genres"`
	CommunityRating   float64           `json:"CommunityRating"`
	OfficialRating    string            `json:"OfficialRating"`
	ImageTags         map[string]string `json:"ImageTags"`
	SeriesName        string            `json:"SeriesName"`
	ProductionYear    int               `json:"ProductionYear"`
	RunTimeTicks      int64             `json:"RunTimeTicks"`
	ParentIndexNumber int               `json:"ParentIndexNumber"`
	IndexNumber       int               `json:"IndexNumber"`
	DateCreated       string            `json:"DateCreated"`
	Status            string            `json:"Status"`
	MediaSources      []struct {
		DefaultAudioStreamIndex *int `json:"DefaultAudioStreamIndex"`
		MediaStreams            []struct {
			Type             string  `json:"Type"`
			Codec            string  `json:"Codec"`
			Profile          string  `json:"Profile"`
			Width            int     `json:"Width"`
			Height           int     `json:"Height"`
			BitDepth         int     `json:"BitDepth"`
			VideoRangeType   string  `json:"VideoRangeType"`
			RealFrameRate    float64 `json:"RealFrameRate"`
			AverageFrameRate float64 `json:"AverageFrameRate"`
			Channels         int     `json:"Channels"`
			ChannelLayout    string  `json:"ChannelLayout"`
			Language         string  `json:"Language"`
			Title            string  `json:"Title"`
			Index            int     `json:"Index"`
			Default          bool    `json:"Default"`
		} `json:"MediaStreams"`
	} `json:"MediaSources"`
	UserData *struct {
		Played                bool    `json:"Played"`
		IsFavorite            bool    `json:"IsFavorite"`
		PlaybackPositionTicks int64   `json:"PlaybackPositionTicks"`
		LastPlayedDate        string  `json:"LastPlayedDate"`
		PlayedPercentage      float64 `json:"PlayedPercentage"`
	} `json:"UserData"`
}

var jellyfinTypesRe = regexp.MustCompile(`^[A-Za-z,]+$`)

func (h *hdhr) handleJellyfinPrefs(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		prefs := h.cfg().JellyfinPrefs
		if prefs == nil {
			prefs = map[string]JellyfinPref{}
		}
		writeJSON(w, map[string]any{"ok": true, "prefs": prefs})
		return
	case http.MethodPost:
		var req struct {
			Parent string `json:"parent"`
			Sort   string `json:"sort"`
			Filter string `json:"filter"`
			Series string `json:"series"`
			View   string `json:"view"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		if !jellyfinIDRe.MatchString(req.Parent) {
			http.Error(w, "bad parent id", http.StatusBadRequest)
			return
		}
		if !validJellyfinSort(req.Sort) || !validJellyfinFilter(req.Filter) ||
			!validJellyfinSeries(req.Series) || !validJellyfinView(req.View) {
			http.Error(w, "bad Jellyfin option", http.StatusBadRequest)
			return
		}
		cur, err := loadConfig(h.cfgPath)
		if err != nil {
			http.Error(w, "config unreadable", http.StatusInternalServerError)
			return
		}
		if cur.JellyfinPrefs == nil {
			cur.JellyfinPrefs = map[string]JellyfinPref{}
		}
		cur.JellyfinPrefs[req.Parent] = JellyfinPref{Sort: req.Sort, Filter: req.Filter, Series: req.Series, View: req.View}
		if err := saveConfig(h.cfgPath, cur); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		writeJSON(w, map[string]any{"ok": true, "prefs": cur.JellyfinPrefs})
		return
	default:
		http.Error(w, "GET or POST only", http.StatusMethodNotAllowed)
	}
}

func validJellyfinSort(v string) bool {
	switch v {
	case "latest", "name", "random":
		return true
	}
	return false
}

func validJellyfinFilter(v string) bool {
	switch v {
	case "all", "played", "unplayed", "favourite", "continue":
		return true
	}
	return false
}

func validJellyfinSeries(v string) bool {
	switch v {
	case "any", "continuing", "ended":
		return true
	}
	return false
}

func validJellyfinView(v string) bool {
	switch v {
	case "grid", "poster", "list":
		return true
	}
	return false
}

// handleJellyfinNextUp returns the next-up (resume / next unplayed) episode for
// a series, used by the Show detail page.
func (h *hdhr) handleJellyfinNextUp(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "GET only", http.StatusMethodNotAllowed)
		return
	}
	series := strings.TrimSpace(r.URL.Query().Get("series"))
	if !jellyfinIDRe.MatchString(series) {
		http.Error(w, "bad series id", http.StatusBadRequest)
		return
	}
	uid := h.jellyfinUserID()
	if uid == "" {
		http.Error(w, "Jellyfin user not found", http.StatusServiceUnavailable)
		return
	}
	vals := url.Values{}
	vals.Set("UserId", uid)
	vals.Set("SeriesId", series)
	vals.Set("Limit", "1")
	vals.Set("Fields", "Overview,RunTimeTicks,SeriesName")
	body, status, err := h.jellyfinGet("/Shows/NextUp?" + vals.Encode())
	if err != nil {
		if status == 0 {
			http.Error(w, err.Error(), http.StatusServiceUnavailable)
			return
		}
		h.log.Printf("jellyfin: nextup %s failed: %v", series, err)
		writeJSON(w, map[string]any{"ok": true, "item": nil})
		return
	}
	var resp struct {
		Items []jellyfinRawItem `json:"Items"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		http.Error(w, "bad Jellyfin response", http.StatusBadGateway)
		return
	}
	if len(resp.Items) == 0 {
		writeJSON(w, map[string]any{"ok": true, "item": nil})
		return
	}
	it := resp.Items[0]
	ji := jellyfinItem{
		ID:            it.ID,
		Name:          it.Name,
		Type:          it.Type,
		Overview:      it.Overview,
		SeriesName:    it.SeriesName,
		Year:          it.ProductionYear,
		RuntimeTicks:  it.RunTimeTicks,
		SeasonNumber:  it.ParentIndexNumber,
		EpisodeNumber: it.IndexNumber,
		IndexNumber:   it.IndexNumber,
		Added:         parseJellyfinTime(it.DateCreated),
		SeriesStatus:  it.Status,
	}
	if it.UserData != nil {
		ji.Played = it.UserData.Played
		ji.Favorite = it.UserData.IsFavorite
		ji.PositionTicks = it.UserData.PlaybackPositionTicks
		ji.LastPlayed = parseJellyfinTime(it.UserData.LastPlayedDate)
		ji.PlayedPercentage = it.UserData.PlayedPercentage
	}
	imgType := ""
	if it.ImageTags["Primary"] != "" {
		imgType = "Primary"
	} else if it.ImageTags["Thumb"] != "" {
		imgType = "Thumb"
	}
	if it.ID != "" && jellyfinIDRe.MatchString(it.ID) && imgType != "" {
		ji.Image = "/api/jellyfin/image?id=" + url.QueryEscape(it.ID) + "&type=" + imgType + "&max=480"
	}
	writeJSON(w, map[string]any{"ok": true, "item": ji})
}

// handleJellyfinItem returns one Jellyfin item with its overview and larger art
// (used by the Show detail and Season/Episode views).
func (h *hdhr) handleJellyfinItem(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "GET only", http.StatusMethodNotAllowed)
		return
	}
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if !jellyfinIDRe.MatchString(id) {
		http.Error(w, "bad id", http.StatusBadRequest)
		return
	}
	vals := url.Values{}
	if uid := h.jellyfinUserID(); uid != "" {
		vals.Set("UserId", uid)
	}
	vals.Set("Fields", "MediaSources,MediaStreams")
	path := "/Items/" + url.PathEscape(id) + "?" + vals.Encode()
	body, status, err := h.jellyfinGet(path)
	if err != nil {
		if status == 0 {
			http.Error(w, err.Error(), http.StatusServiceUnavailable)
			return
		}
		h.log.Printf("jellyfin: item %s failed: %v", id, err)
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	var it jellyfinRawItem
	if err := json.Unmarshal(body, &it); err != nil || it.ID == "" {
		http.Error(w, "bad Jellyfin response", http.StatusBadGateway)
		return
	}
	ji := jellyfinItem{
		ID:              it.ID,
		Name:            it.Name,
		Type:            it.Type,
		Overview:        it.Overview,
		Genres:          it.Genres,
		CommunityRating: it.CommunityRating,
		OfficialRating:  it.OfficialRating,
		SeriesName:      it.SeriesName,
		Year:            it.ProductionYear,
		RuntimeTicks:    it.RunTimeTicks,
		Added:           parseJellyfinTime(it.DateCreated),
		SeriesStatus:    it.Status,
	}
	if it.UserData != nil {
		ji.Played = it.UserData.Played
		ji.Favorite = it.UserData.IsFavorite
		ji.PositionTicks = it.UserData.PlaybackPositionTicks
		ji.LastPlayed = parseJellyfinTime(it.UserData.LastPlayedDate)
		ji.PlayedPercentage = it.UserData.PlayedPercentage
	}
	imgType := ""
	if it.ImageTags["Primary"] != "" {
		imgType = "Primary"
	} else if it.ImageTags["Thumb"] != "" {
		imgType = "Thumb"
	}
	if imgType != "" {
		ji.Image = "/api/jellyfin/image?id=" + url.QueryEscape(it.ID) + "&type=" + imgType + "&max=600"
	}
	if len(it.MediaSources) > 0 {
		defAudio := -1
		if it.MediaSources[0].DefaultAudioStreamIndex != nil {
			defAudio = *it.MediaSources[0].DefaultAudioStreamIndex
		}
		for _, st := range it.MediaSources[0].MediaStreams {
			typ := strings.ToLower(strings.TrimSpace(st.Type))
			if typ != "video" && typ != "audio" {
				continue
			}
			fps := st.RealFrameRate
			if fps <= 0 {
				fps = st.AverageFrameRate
			}
			isDef := st.Default || (typ == "audio" && defAudio >= 0 && st.Index == defAudio)
			ji.Media = append(ji.Media, jellyfinMediaStream{
				Type:          typ,
				Codec:         st.Codec,
				Profile:       st.Profile,
				Width:         st.Width,
				Height:        st.Height,
				BitDepth:      st.BitDepth,
				VideoRange:    st.VideoRangeType,
				FrameRate:     fps,
				Channels:      st.Channels,
				ChannelLayout: st.ChannelLayout,
				Language:      st.Language,
				Title:         st.Title,
				Index:         st.Index,
				Default:       isDef,
			})
		}
	}
	if len(ji.Media) > 0 {
		// DirectPlayable on each audio track is the PlaybackInfo answer when
		// that track is selected (MediaSourceId + AudioStreamIndex). Tracks
		// with codecs outside the direct profile are never direct-playable;
		// once one allowed track proves the video/container direct playable,
		// the remaining allowed tracks are too.
		allowedAudio := map[string]bool{"aac": true, "ac3": true, "eac3": true}
		videoDirect := false
		for i := range ji.Media {
			if ji.Media[i].Type != "audio" {
				continue
			}
			codec := strings.ToLower(strings.TrimSpace(ji.Media[i].Codec))
			if !allowedAudio[codec] {
				continue
			}
			if videoDirect {
				ji.Media[i].DirectPlayable = true
				continue
			}
			if ch, perr := h.jellyfinPlaybackInfo(it.ID, jellyfinDirectMaxBitrate, false, ji.Media[i].Index); perr == nil && ch.Direct {
				ji.Media[i].DirectPlayable = true
				videoDirect = true
			}
		}
		// Choose the default track: Jellyfin's default if it direct plays,
		// otherwise the first direct-playable track, otherwise the Jellyfin
		// default (warning), otherwise the first audio track.
		defIdx, firstDirect, firstAudio := -1, -1, -1
		for i := range ji.Media {
			if ji.Media[i].Type != "audio" {
				continue
			}
			if firstAudio < 0 {
				firstAudio = i
			}
			if ji.Media[i].Default && defIdx < 0 {
				defIdx = i
			}
			if ji.Media[i].DirectPlayable && firstDirect < 0 {
				firstDirect = i
			}
		}
		selected := firstAudio
		if defIdx >= 0 && ji.Media[defIdx].DirectPlayable {
			selected = defIdx
		} else if firstDirect >= 0 {
			selected = firstDirect
		} else if defIdx >= 0 {
			selected = defIdx
		}
		ji.TranscodeTarget = "720p30 H.264/AAC (HLS)"
		if selected < 0 {
			typ := strings.ToLower(strings.TrimSpace(it.Type))
			if typ == "movie" || typ == "video" || typ == "episode" {
				if ch, perr := h.jellyfinPlaybackInfo(it.ID, jellyfinDirectMaxBitrate, false, -1); perr == nil && !ch.Direct {
					ji.NeedsTranscode = true
				}
			}
		} else if !ji.Media[selected].DirectPlayable {
			ji.NeedsTranscode = true
		}
	}
	writeJSON(w, map[string]any{"ok": true, "item": ji})
}

// handleJellyfinStream proxies the original Jellyfin file so the native player
// can play it directly without seeing the API key. Range requests are forwarded
// so seeking over direct HTTP works.
const (
	// Direct-play negotiation uses a high cap so high-bitrate HEVC files stay
	// direct. If Jellyfin says the source cannot direct play, a second request
	// negotiates a Jellyfin HLS transcode capped to 720p30 H.264/AAC at about
	// 4 Mbps. 4K HEVC transcode measured ~9 Mbps on the server (too slow for
	// 40 Mbps), and 1080p HLS stalled/rebooted the box; 720p30 plays reliably.
	jellyfinDirectMaxBitrate    = 120000000
	jellyfinTranscodeMaxBitrate = 4000000
)

// jellyfinDeviceProfile describes the FetchTV M616T native player to Jellyfin:
// HEVC up to 4K 10-bit and H.264 up to 1080p 8-bit play directly; other video
// (AV1, VP9, 4K H.264, etc.) is transcoded to 720p30 H.264 + stereo AAC in HLS
// for the page's hls.js player.
func jellyfinDeviceProfile(maxBitrate, maxFramerate int, hls bool) map[string]any {
	tc := map[string]any{
		"Container":           "mp4",
		"Type":                "Video",
		"VideoCodec":          "h264",
		"AudioCodec":          "aac",
		"Protocol":            "Http",
		"Context":             "Streaming",
		"MaxAudioChannels":    "2",
		"CopyTimestamps":      false,
		"BreakOnNonKeyFrames": true,
	}
	if hls {
		tc = map[string]any{
			"Container":           "ts",
			"Type":                "Video",
			"VideoCodec":          "h264",
			"AudioCodec":          "aac",
			"Protocol":            "Hls",
			"Context":             "Streaming",
			"MaxAudioChannels":    "2",
			"SegmentLength":       4,
			"MinSegments":         1,
			"BreakOnNonKeyFrames": true,
		}
	}
	return map[string]any{
		"Name":                "HDFetchRun FetchTV M616T",
		"MaxStreamingBitrate": maxBitrate,
		"DirectPlayProfiles": []map[string]any{
			{
				"Container":  "mkv,mp4,m4v,mov",
				"Type":       "Video",
				"VideoCodec": "h264,hevc",
				"AudioCodec": "aac,ac3,eac3",
			},
			{
				"Container":  "mp3",
				"Type":       "Audio",
				"AudioCodec": "mp3,aac,ac3,eac3",
			},
		},
		"TranscodingProfiles": []map[string]any{tc},
		"CodecProfiles": []map[string]any{
			{
				"Type":  "Video",
				"Codec": "h264",
				"Conditions": []map[string]any{
					{"Condition": "LessThanEqual", "Property": "Width", "Value": "1920", "IsRequired": false},
					{"Condition": "LessThanEqual", "Property": "Height", "Value": "1080", "IsRequired": false},
					{"Condition": "LessThanEqual", "Property": "VideoBitDepth", "Value": "8", "IsRequired": false},
				},
			},
			{
				"Type":  "Video",
				"Codec": "hevc",
				"Conditions": []map[string]any{
					{"Condition": "LessThanEqual", "Property": "Width", "Value": "3840", "IsRequired": false},
					{"Condition": "LessThanEqual", "Property": "Height", "Value": "2160", "IsRequired": false},
					{"Condition": "LessThanEqual", "Property": "VideoBitDepth", "Value": "10", "IsRequired": false},
				},
			},
			{
				"Type": "Video",
				"Conditions": []map[string]any{
					{"Condition": "LessThanEqual", "Property": "VideoFramerate", "Value": strconv.Itoa(maxFramerate), "IsRequired": false},
				},
			},
		},
	}
}

type jellyfinPlaybackChoice struct {
	Direct         bool
	TranscodingURL string
	PlaySessionID  string
	AudioIndex     int
	AudioCodec     string
	AudioChannels  int
	VideoCodec     string
	VideoWidth     int
	VideoHeight    int
}

func (h *hdhr) jellyfinPlaybackInfo(id string, maxBitrate int, hls bool, audioIndex int) (jellyfinPlaybackChoice, error) {
	maxFramerate := 60
	if hls {
		// 720p30 at ~4 Mbps keeps the server's transcode ahead of real time
		// and is light enough for the box's WebView hls.js decoder.
		maxFramerate = 30
	}
	return h.jellyfinPlaybackInfoProfile(id, maxBitrate, jellyfinDeviceProfile(maxBitrate, maxFramerate, hls), audioIndex)
}

// jellyfinAudioOnlyProfile keeps the H.264 video stream untouched (Jellyfin
// copies it) while transcoding the audio to stereo AAC in HLS/TS. Used for
// 2-channel E-AC-3, which the native player cannot output.
func jellyfinAudioOnlyProfile(maxBitrate int) map[string]any {
	tc := map[string]any{
		"Container":           "ts",
		"Type":                "Video",
		"VideoCodec":          "h264",
		"AudioCodec":          "aac",
		"Protocol":            "Hls",
		"Context":             "Streaming",
		"MaxAudioChannels":    "2",
		"SegmentLength":       4,
		"MinSegments":         1,
		"BreakOnNonKeyFrames": true,
	}
	return map[string]any{
		"Name":                "HDFetchRun FetchTV M616T (audio-only)",
		"MaxStreamingBitrate": maxBitrate,
		"DirectPlayProfiles": []map[string]any{
			{
				"Container":  "mkv,mp4,m4v,mov",
				"Type":       "Video",
				"VideoCodec": "h264,hevc",
				"AudioCodec": "aac,ac3",
			},
		},
		"TranscodingProfiles": []map[string]any{tc},
		"CodecProfiles": []map[string]any{
			{
				"Type":  "Video",
				"Codec": "h264",
				"Conditions": []map[string]any{
					{"Condition": "LessThanEqual", "Property": "Width", "Value": "1920", "IsRequired": false},
					{"Condition": "LessThanEqual", "Property": "Height", "Value": "1080", "IsRequired": false},
					{"Condition": "LessThanEqual", "Property": "VideoBitDepth", "Value": "8", "IsRequired": false},
				},
			},
			{
				"Type": "Video",
				"Conditions": []map[string]any{
					{"Condition": "LessThanEqual", "Property": "VideoFramerate", "Value": "60", "IsRequired": false},
				},
			},
		},
	}
}

func (h *hdhr) jellyfinPlaybackInfoProfile(id string, maxBitrate int, profile map[string]any, audioIndex int) (jellyfinPlaybackChoice, error) {
	var out jellyfinPlaybackChoice
	out.AudioIndex = -1
	uid := h.jellyfinUserID()
	if uid == "" {
		return out, errors.New("Jellyfin user not found")
	}
	body := map[string]any{
		"UserId":              uid,
		"MaxStreamingBitrate": maxBitrate,
		"DeviceProfile":       profile,
	}
	if audioIndex >= 0 {
		body["AudioStreamIndex"] = audioIndex
		body["MediaSourceId"] = id
	}
	path := "/Items/" + url.PathEscape(id) + "/PlaybackInfo?UserId=" + url.QueryEscape(uid)
	resp, status, err := h.jellyfinSendJSON(http.MethodPost, path, body)
	if err != nil {
		if status == 0 {
			return out, err
		}
		return out, fmt.Errorf("PlaybackInfo HTTP %d: %v", status, err)
	}
	var info struct {
		MediaSources []struct {
			SupportsDirectPlay      bool   `json:"SupportsDirectPlay"`
			SupportsTranscode       bool   `json:"SupportsTranscoding"`
			TranscodingURL          string `json:"TranscodingUrl"`
			DefaultAudioStreamIndex *int   `json:"DefaultAudioStreamIndex"`
			MediaStreams            []struct {
				Index    int    `json:"Index"`
				Type     string `json:"Type"`
				Codec    string `json:"Codec"`
				Channels int    `json:"Channels"`
				Width    int    `json:"Width"`
				Height   int    `json:"Height"`
				Default  *bool  `json:"Default"`
			} `json:"MediaStreams"`
		} `json:"MediaSources"`
		PlaySessionID string `json:"PlaySessionId"`
	}
	if err := json.Unmarshal(resp, &info); err != nil {
		return out, errors.New("bad PlaybackInfo response")
	}
	out.PlaySessionID = info.PlaySessionID
	if len(info.MediaSources) > 0 {
		ms := info.MediaSources[0]
		out.Direct = ms.SupportsDirectPlay
		out.TranscodingURL = ms.TranscodingURL
		if audioIndex >= 0 {
			out.AudioIndex = audioIndex
		} else if ms.DefaultAudioStreamIndex != nil && *ms.DefaultAudioStreamIndex >= 0 {
			out.AudioIndex = *ms.DefaultAudioStreamIndex
		} else {
			for _, st := range ms.MediaStreams {
				if st.Type == "Audio" {
					out.AudioIndex = st.Index
					if st.Default != nil && *st.Default {
						break
					}
				}
			}
		}
		for _, st := range ms.MediaStreams {
			if st.Type == "Audio" && st.Index == out.AudioIndex {
				out.AudioCodec = strings.ToLower(st.Codec)
				out.AudioChannels = st.Channels
				break
			}
		}
		for _, st := range ms.MediaStreams {
			if st.Type == "Video" {
				out.VideoCodec = strings.ToLower(st.Codec)
				out.VideoWidth = st.Width
				out.VideoHeight = st.Height
				break
			}
		}
	}
	return out, nil
}

func (h *hdhr) jellyfinStopSession(id, playSessionID string) {
	if playSessionID == "" {
		return
	}
	body := map[string]any{
		"ItemId":        id,
		"MediaSourceId": id,
		"PlaySessionId": playSessionID,
		"PositionTicks": 0,
	}
	_, _, _ = h.jellyfinSendJSON(http.MethodPost, "/Sessions/Playing/Stopped", body)
}

type jellyfinHLSSession struct {
	ItemID        string
	PlaySessionID string
	MasterURL     string
	Created       time.Time
}

var (
	jellyfinHLSMu       sync.Mutex
	jellyfinHLSSessions = map[string]*jellyfinHLSSession{}
)

// handleJellyfinPlan decides how a Jellyfin item should play. Direct-playable
// items return mode=direct (native player, static HTTP); unsupported codecs get
// a Jellyfin HLS transcode session (720p30 H.264/stereo AAC) for the page's hls.js
// player, because the box's native player cannot decode Jellyfin's fMP4
// progressive transcode stream.
func (h *hdhr) handleJellyfinPlan(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "GET only", http.StatusMethodNotAllowed)
		return
	}
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if !jellyfinIDRe.MatchString(id) {
		http.Error(w, "bad id", http.StatusBadRequest)
		return
	}
	base, key := h.jellyfinConfigured()
	if base == "" || key == "" {
		http.Error(w, "Jellyfin is not configured", http.StatusServiceUnavailable)
		return
	}
	audioIndex := -1
	if av := strings.TrimSpace(r.URL.Query().Get("audio")); av != "" {
		if n, aerr := strconv.Atoi(av); aerr == nil && n >= 0 {
			audioIndex = n
		}
	}
	choice, err := h.jellyfinPlaybackInfo(id, jellyfinDirectMaxBitrate, false, audioIndex)
	if err != nil {
		h.log.Printf("jellyfin: plan %s failed: %v", id, err)
		http.Error(w, "Jellyfin playback negotiation failed", http.StatusBadGateway)
		return
	}
	hlsAudio := audioIndex
	if hlsAudio < 0 && choice.AudioIndex >= 0 {
		hlsAudio = choice.AudioIndex
	}
	audioOnly := false
	if choice.Direct {
		// The M616T native player exposes 2-channel E-AC-3 as a valid track but
		// outputs silence for it (5.1 E-AC-3/Atmos passes through fine).
		if choice.AudioCodec == "eac3" && choice.AudioChannels == 2 {
			// For H.264 up to 1080p, keep the video stream untouched and only
			// transcode the audio: Jellyfin produces an HLS/TS session with
			// copied 1080p H.264 video and stereo AAC audio.
			if choice.VideoCodec == "h264" && choice.VideoWidth > 0 && choice.VideoWidth <= 1920 && choice.VideoHeight > 0 && choice.VideoHeight <= 1080 {
				ao, aoErr := h.jellyfinPlaybackInfoProfile(id, jellyfinDirectMaxBitrate, jellyfinAudioOnlyProfile(jellyfinDirectMaxBitrate), hlsAudio)
				if aoErr == nil && ao.TranscodingURL != "" {
					choice = ao
					audioOnly = true
					h.log.Printf("jellyfin: plan %s eac3 stereo -> audio-only hls (video copy)", id)
				} else {
					h.log.Printf("jellyfin: plan %s audio-only hls failed: %v; falling back to 720p transcode", id, aoErr)
				}
			}
			if !audioOnly {
				h.log.Printf("jellyfin: plan %s eac3 stereo -> hls", id)
			}
		} else {
			writeJSON(w, map[string]any{"ok": true, "mode": "direct", "audio_index": choice.AudioIndex})
			return
		}
	}
	if !audioOnly {
		choice, err = h.jellyfinPlaybackInfo(id, jellyfinTranscodeMaxBitrate, true, hlsAudio)
	}
	if err != nil || choice.TranscodingURL == "" {
		h.log.Printf("jellyfin: plan transcode %s failed: %v", id, err)
		http.Error(w, "Jellyfin could not prepare this video", http.StatusBadGateway)
		return
	}
	master := choice.TranscodingURL
	if !strings.HasPrefix(master, "http://") && !strings.HasPrefix(master, "https://") {
		master = base + master
	}
	if u, perr := url.Parse(master); perr == nil {
		q := u.Query()
		q.Del("ApiKey")
		q.Del("api_key")
		u.RawQuery = q.Encode()
		master = u.String()
	}
	var tb [12]byte
	_, _ = crand.Read(tb[:])
	token := fmt.Sprintf("%x", tb[:])
	psid := choice.PlaySessionID
	if u, perr := url.Parse(master); perr == nil {
		if v := u.Query().Get("PlaySessionId"); v != "" {
			psid = v
		}
	}
	now := time.Now()
	jellyfinHLSMu.Lock()
	for k, old := range jellyfinHLSSessions {
		if now.Sub(old.Created) > 6*time.Hour {
			delete(jellyfinHLSSessions, k)
			go h.jellyfinStopSession(old.ItemID, old.PlaySessionID)
		}
	}
	jellyfinHLSSessions[token] = &jellyfinHLSSession{ItemID: id, PlaySessionID: psid, MasterURL: master, Created: now}
	jellyfinHLSMu.Unlock()
	h.log.Printf("jellyfin: plan %s hls token=%s psid=%s", id, token, psid)
	writeJSON(w, map[string]any{"ok": true, "mode": "hls", "url": "/api/jellyfin/hls/" + token, "token": token})
}

// handleJellyfinHLS proxies a Jellyfin HLS session's playlists and segments.
// Playlist URIs are rewritten back through this endpoint with the upstream URL
// in ?u= so hls.js never needs the API key; the API key is replaced with the
// daemon's Authorization header.
func (h *hdhr) handleJellyfinHLS(w http.ResponseWriter, r *http.Request) {
	token := strings.TrimPrefix(r.URL.Path, "/api/jellyfin/hls/")
	if token == "" || strings.Contains(token, "/") {
		http.Error(w, "bad session", http.StatusBadRequest)
		return
	}
	jellyfinHLSMu.Lock()
	sess := jellyfinHLSSessions[token]
	jellyfinHLSMu.Unlock()
	if sess == nil {
		http.Error(w, "unknown session", http.StatusNotFound)
		return
	}
	if r.URL.Query().Get("stop") == "1" || r.Method == http.MethodPost || r.Method == http.MethodDelete {
		jellyfinHLSMu.Lock()
		delete(jellyfinHLSSessions, token)
		jellyfinHLSMu.Unlock()
		go h.jellyfinStopSession(sess.ItemID, sess.PlaySessionID)
		writeJSON(w, map[string]any{"ok": true})
		return
	}
	if r.Method != http.MethodGet {
		http.Error(w, "GET only", http.StatusMethodNotAllowed)
		return
	}
	base, key := h.jellyfinConfigured()
	if base == "" || key == "" {
		http.Error(w, "Jellyfin is not configured", http.StatusServiceUnavailable)
		return
	}
	upstreamStr := strings.TrimSpace(r.URL.Query().Get("u"))
	if upstreamStr == "" {
		upstreamStr = sess.MasterURL
	}
	bu, err := url.Parse(base)
	if err != nil {
		http.Error(w, "bad Jellyfin URL", http.StatusInternalServerError)
		return
	}
	uu, err := url.Parse(upstreamStr)
	if err != nil || (uu.Scheme != "http" && uu.Scheme != "https") || uu.Host != bu.Host || !strings.HasPrefix(uu.Path, "/videos/") {
		http.Error(w, "bad upstream", http.StatusBadRequest)
		return
	}
	q := uu.Query()
	q.Del("ApiKey")
	q.Del("api_key")
	uu.RawQuery = q.Encode()
	upstream := uu.String()
	cur := h.cfg()
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, upstream, nil)
	if err != nil {
		http.Error(w, "bad upstream", http.StatusBadGateway)
		return
	}
	req.Header.Set("Authorization", h.jellyfinAuthHeader(cur))
	req.Header.Set("Accept", "*/*")
	if rng := r.Header.Get("Range"); rng != "" {
		req.Header.Set("Range", rng)
	}
	tr := h.jellyfinHTTP().Transport
	client := &http.Client{Transport: tr, Timeout: 60 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		h.log.Printf("jellyfin: hls %s fetch failed: %v", token, err)
		http.Error(w, "Jellyfin HLS fetch failed", http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	ct := strings.ToLower(resp.Header.Get("Content-Type"))
	if strings.HasSuffix(uu.Path, ".m3u8") || strings.Contains(ct, "mpegurl") || strings.Contains(ct, "m3u8") {
		body, rerr := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
		if rerr != nil {
			http.Error(w, "Jellyfin playlist read failed", http.StatusBadGateway)
			return
		}
		if resp.StatusCode != http.StatusOK {
			http.Error(w, "Jellyfin playlist error", resp.StatusCode)
			return
		}
		lines := strings.Split(string(body), "\n")
		out := make([]string, 0, len(lines))
		for _, line := range lines {
			t := strings.TrimSpace(line)
			if t == "" || strings.HasPrefix(t, "#") {
				out = append(out, line)
				continue
			}
			ref, perr := url.Parse(t)
			if perr != nil {
				out = append(out, line)
				continue
			}
			abs := uu.ResolveReference(ref)
			aq := abs.Query()
			aq.Del("ApiKey")
			aq.Del("api_key")
			abs.RawQuery = aq.Encode()
			out = append(out, "/api/jellyfin/hls/"+token+"?u="+url.QueryEscape(abs.String()))
		}
		w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, strings.Join(out, "\n"))
		return
	}
	for _, k := range []string{"Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"} {
		if v := resp.Header.Get(k); v != "" {
			w.Header().Set(k, v)
		}
	}
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

func (h *hdhr) handleJellyfinStream(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "GET only", http.StatusMethodNotAllowed)
		return
	}
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if !jellyfinIDRe.MatchString(id) {
		http.Error(w, "bad id", http.StatusBadRequest)
		return
	}
	base, key := h.jellyfinConfigured()
	if base == "" || key == "" {
		http.Error(w, "Jellyfin is not configured", http.StatusServiceUnavailable)
		return
	}
	cur := h.cfg()
	upstream := fmt.Sprintf("%s/Videos/%s/stream?Static=true&MediaSourceId=%s", base, url.PathEscape(id), url.QueryEscape(id))
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, upstream, nil)
	if err != nil {
		http.Error(w, "bad upstream", http.StatusBadGateway)
		return
	}
	req.Header.Set("Authorization", h.jellyfinAuthHeader(cur))
	if rng := r.Header.Get("Range"); rng != "" {
		req.Header.Set("Range", rng)
	}
	tr := h.jellyfinHTTP().Transport
	client := &http.Client{Transport: tr} // no overall timeout: this is a long media response
	resp, err := client.Do(req)
	if err != nil {
		h.log.Printf("jellyfin: stream %s failed: %v", id, err)
		http.Error(w, "Jellyfin stream failed", http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	for _, k := range []string{"Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"} {
		if v := resp.Header.Get(k); v != "" {
			w.Header().Set(k, v)
		}
	}
	if resp.Header.Get("Content-Type") == "" {
		w.Header().Set("Content-Type", "video/x-matroska")
	}
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

func (h *hdhr) handleJellyfinImage(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "GET only", http.StatusMethodNotAllowed)
		return
	}
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if !jellyfinIDRe.MatchString(id) {
		http.Error(w, "bad id", http.StatusBadRequest)
		return
	}
	maxW := 480
	if v := r.URL.Query().Get("max"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 64 && n <= 1200 {
			maxW = n
		}
	}
	base, key := h.jellyfinConfigured()
	if base == "" || key == "" {
		http.Error(w, "Jellyfin is not configured", http.StatusServiceUnavailable)
		return
	}
	imgType := 0 // 0 = Primary, 1 = Thumb
	if strings.EqualFold(r.URL.Query().Get("type"), "thumb") {
		imgType = 1
	}
	cur := h.cfg()
	imgName := "Primary"
	if imgType == 1 {
		imgName = "Thumb"
	}
	upstream := fmt.Sprintf("%s/Items/%s/Images/%s?maxWidth=%d&quality=90", base, url.PathEscape(id), imgName, maxW)
	req, err := http.NewRequest(http.MethodGet, upstream, nil)
	if err != nil {
		http.Error(w, "bad upstream", http.StatusBadGateway)
		return
	}
	req.Header.Set("Authorization", h.jellyfinAuthHeader(cur))
	req.Header.Set("Accept", "image/*")
	client := h.jellyfinHTTP()
	resp, err := client.Do(req)
	if err != nil {
		http.Error(w, "Jellyfin image fetch failed", http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		http.Error(w, "Jellyfin image unavailable", resp.StatusCode)
		return
	}
	ct := resp.Header.Get("Content-Type")
	if ct == "" {
		ct = "image/jpeg"
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 6<<20))
	if err != nil {
		http.Error(w, "Jellyfin image read failed", http.StatusBadGateway)
		return
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", "public, max-age=3600")
	_, _ = w.Write(data)
}
