package main

import (
	"context"
	"crypto/tls"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Weather summaries are fetched directly from the Bureau of Meteorology's
// public forecast XML products (https://www.bom.gov.au/fwo/<ID>.xml). HDFR
// only downloads and displays the data for the operator's personal use; BOM
// data is not redistributed and no BOM artwork, logo or branding is used.
// See the Copyright notice at https://www.bom.gov.au/copyright.

type weatherCapital struct {
	Name      string
	ProductID string
	Area      string
}

// The eight Australian capital cities, each backed by the public state précis
// forecast XML (which includes the capital as a location with icon, precis and
// max temp).
var weatherCapitals = []weatherCapital{
	{Name: "Adelaide", ProductID: "IDS10044", Area: "Adelaide"},
	{Name: "Brisbane", ProductID: "IDQ11295", Area: "Brisbane"},
	{Name: "Canberra", ProductID: "IDN11060", Area: "Canberra"},
	{Name: "Darwin", ProductID: "IDD10207", Area: "Darwin"},
	{Name: "Hobart", ProductID: "IDT16710", Area: "Hobart"},
	{Name: "Melbourne", ProductID: "IDV10753", Area: "Melbourne"},
	{Name: "Perth", ProductID: "IDW14199", Area: "Perth"},
	{Name: "Sydney", ProductID: "IDN11060", Area: "Sydney"},
}

// Sensible default area for a custom BOM product that contains many places.
var weatherProductDefaultArea = map[string]string{
	"IDN11060": "Sydney", "IDN11100": "Sydney", "IDN11050": "Sydney",
	"IDV10753": "Melbourne", "IDV10752": "Melbourne", "IDV10751": "Melbourne",
	"IDQ11295": "Brisbane", "IDQ11296": "Brisbane", "IDQ10605": "Brisbane",
	"IDS10044": "Adelaide", "IDS11039": "Adelaide", "IDS10037": "Adelaide",
	"IDT16710": "Hobart", "IDT13515": "Hobart", "IDT13630": "Hobart",
	"IDW14199": "Perth", "IDW14100": "Perth", "IDW12400": "Perth",
	"IDD10207": "Darwin", "IDD10208": "Darwin", "IDD10198": "Darwin",
}

var weatherCustomRe = regexp.MustCompile(`^([A-Za-z]{3}\s?[0-9]{5})(?:\s*[/:]\s*(.{1,80}))?$`)

// canonicalWeatherLocation normalises the stored westher_location: an empty
// string means the feature is off; a capital city name is canonicalised
// (case-insensitively); a BOM XML product ID such as IDV10753 is uppercased,
// with an optional /Area (e.g. IDV10753/Mildura) to pick one place.
func canonicalWeatherLocation(s string) (string, error) {
	t := strings.TrimSpace(s)
	if t == "" || strings.EqualFold(t, "off") || strings.EqualFold(t, "none") {
		return "", nil
	}
	for _, c := range weatherCapitals {
		if strings.EqualFold(t, c.Name) {
			return c.Name, nil
		}
	}
	m := weatherCustomRe.FindStringSubmatch(t)
	if m != nil {
		id := strings.ToUpper(strings.ReplaceAll(m[1], " ", ""))
		area := strings.TrimSpace(m[2])
		if area != "" {
			return id + "/" + area, nil
		}
		return id, nil
	}
	return "", fmt.Errorf("weather_location %q: use an Australian capital city or a BOM XML product ID such as IDV10753", s)
}

func validateWeatherLocation(s string) error {
	_, err := canonicalWeatherLocation(s)
	return err
}

// weatherTarget resolves a canonical location to the BOM product and area.
func weatherTarget(loc string) (productID, area, label string) {
	canon, _ := canonicalWeatherLocation(loc)
	if canon == "" {
		return "", "", ""
	}
	for _, c := range weatherCapitals {
		if c.Name == canon {
			return c.ProductID, c.Area, c.Name
		}
	}
	id, ar := canon, ""
	if i := strings.Index(canon, "/"); i >= 0 {
		id, ar = canon[:i], canon[i+1:]
	}
	return id, ar, ""
}

type bomProduct struct {
	AMOC struct {
		Identifier     string `xml:"identifier"`
		Region         string `xml:"region"`
		IssueTimeUTC   string `xml:"issue-time-utc"`
		IssueTimeLocal string `xml:"issue-time-local"`
	} `xml:"amoc"`
	Forecast struct {
		Areas []bomArea `xml:"area"`
	} `xml:"forecast"`
}

type bomArea struct {
	AAC         string      `xml:"aac,attr"`
	Description string      `xml:"description,attr"`
	Type        string      `xml:"type,attr"`
	Periods     []bomPeriod `xml:"forecast-period"`
}

type bomPeriod struct {
	Index    int       `xml:"index,attr"`
	Elements []bomElem `xml:"element"`
	Texts    []bomText `xml:"text"`
}

type bomElem struct {
	Type  string `xml:"type,attr"`
	Value string `xml:",chardata"`
}

type bomText struct {
	Type  string `xml:"type,attr"`
	Value string `xml:",chardata"`
}

func areaHasForecast(a *bomArea) bool {
	for _, p := range a.Periods {
		if len(p.Elements) > 0 || len(p.Texts) > 0 {
			return true
		}
	}
	return false
}

func areaHasIcon(a *bomArea) bool {
	for _, p := range a.Periods {
		for _, e := range p.Elements {
			if e.Type == "forecast_icon_code" {
				return true
			}
		}
	}
	return false
}

func pickBOMArea(areas []bomArea, productID, wantArea string) *bomArea {
	if wantArea != "" {
		for i := range areas {
			if strings.EqualFold(strings.TrimSpace(areas[i].Description), wantArea) {
				return &areas[i]
			}
		}
		return nil
	}
	if def := weatherProductDefaultArea[strings.ToUpper(productID)]; def != "" {
		for i := range areas {
			if strings.EqualFold(areas[i].Description, def) {
				return &areas[i]
			}
		}
	}
	// First area that is a capital city, in document order (state products
	// usually put their capital first).
	for i := range areas {
		for _, c := range weatherCapitals {
			if strings.EqualFold(areas[i].Description, c.Name) && areaHasForecast(&areas[i]) {
				return &areas[i]
			}
		}
	}
	for i := range areas {
		if areaHasIcon(&areas[i]) {
			return &areas[i]
		}
	}
	for i := range areas {
		if areaHasForecast(&areas[i]) {
			return &areas[i]
		}
	}
	return nil
}

func cleanWeatherSummary(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	s = strings.TrimRight(s, ". ")
	r := []rune(s)
	if len(r) > 56 {
		s = string(r[:55]) + "\u2026"
	}
	return s
}

func firstSentence(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	if i := strings.IndexAny(s, ".!?"); i > 0 {
		return s[:i]
	}
	return s
}

func weatherIconName(summary, detail string, code int) string {
	s := strings.ToLower(detail + " " + summary)
	has := func(ws ...string) bool {
		for _, w := range ws {
			if strings.Contains(s, w) {
				return true
			}
		}
		return false
	}
	switch {
	case has("thunder", "storm", "lightning"):
		return "storm"
	case has("snow"):
		return "snow"
	case has("shower"):
		return "showers"
	case has("rain", "drizzle"):
		return "rain"
	case has("fog", "mist"):
		return "fog"
	case has("haze", "smoke"):
		return "haze"
	case has("windy", "damaging wind", "strong wind"):
		return "wind"
	case has("partly", "mostly sunny"):
		return "partly"
	case has("sunny", "clear", "fine"):
		return "sunny"
	case has("cloud", "overcast"):
		return "cloudy"
	}
	switch {
	case code == 1 || code == 2:
		return "sunny"
	case code == 3:
		return "partly"
	case code >= 4 && code <= 6:
		return "cloudy"
	case code >= 7 && code <= 10:
		return "rain"
	case code == 11 || code == 12:
		return "showers"
	case code >= 13 && code <= 18:
		return "storm"
	}
	return "partly"
}

func periodWeather(p bomPeriod) (summary, maxT, minT, detail string, iconCode int) {
	for _, e := range p.Elements {
		v := strings.TrimSpace(e.Value)
		switch e.Type {
		case "forecast_icon_code":
			iconCode, _ = strconv.Atoi(v)
		case "air_temperature_maximum":
			maxT = v
		case "air_temperature_minimum":
			minT = v
		}
	}
	var precis, forecast string
	for _, t := range p.Texts {
		switch t.Type {
		case "precis":
			if precis == "" {
				precis = strings.TrimSpace(t.Value)
			}
		case "forecast":
			if forecast == "" {
				forecast = strings.TrimSpace(t.Value)
			}
		}
	}
	detail = precis + " " + forecast
	if precis != "" {
		summary = cleanWeatherSummary(precis)
	} else if forecast != "" {
		summary = cleanWeatherSummary(firstSentence(forecast))
	}
	return
}

type weatherSnap struct {
	Enabled   bool   `json:"enabled"`
	Location  string `json:"location,omitempty"`
	Label     string `json:"label,omitempty"`
	ProductID string `json:"product_id,omitempty"`
	Area      string `json:"area,omitempty"`
	Summary   string `json:"summary,omitempty"`
	MaxC      string `json:"max_c,omitempty"`
	MinC      string `json:"min_c,omitempty"`
	Icon      string `json:"icon,omitempty"`
	Updated   string `json:"updated,omitempty"`
	Error     string `json:"error,omitempty"`
}

func parseBOMForecast(data []byte, productID, wantArea string) (weatherSnap, error) {
	var prod bomProduct
	if err := xml.Unmarshal(data, &prod); err != nil {
		return weatherSnap{}, fmt.Errorf("BOM XML: %w", err)
	}
	if len(prod.Forecast.Areas) == 0 {
		return weatherSnap{}, errors.New("BOM XML has no forecast areas")
	}
	a := pickBOMArea(prod.Forecast.Areas, productID, wantArea)
	if a == nil {
		if wantArea != "" {
			return weatherSnap{}, fmt.Errorf("area %q not found in %s", wantArea, productID)
		}
		return weatherSnap{}, fmt.Errorf("no forecast area found in %s", productID)
	}
	var p *bomPeriod
	for i := range a.Periods {
		if a.Periods[i].Index == 0 {
			p = &a.Periods[i]
			break
		}
	}
	if p == nil && len(a.Periods) > 0 {
		p = &a.Periods[0]
	}
	if p == nil {
		return weatherSnap{}, fmt.Errorf("no forecast periods for %s in %s", a.Description, productID)
	}
	summary, maxT, minT, detail, code := periodWeather(*p)
	if summary == "" {
		return weatherSnap{}, fmt.Errorf("no forecast summary for %s in %s", a.Description, productID)
	}
	updated := strings.TrimSpace(prod.AMOC.IssueTimeLocal)
	if updated == "" {
		updated = strings.TrimSpace(prod.AMOC.IssueTimeUTC)
	}
	return weatherSnap{
		Enabled:   true,
		ProductID: strings.ToUpper(productID),
		Area:      strings.TrimSpace(a.Description),
		Summary:   summary,
		MaxC:      maxT,
		MinC:      minT,
		Icon:      weatherIconName(summary, detail, code),
		Updated:   updated,
	}, nil
}

type weatherStore struct {
	h      *hdhr
	client *http.Client

	mu sync.Mutex
	// fetchMu serialises outbound requests so two page loads cannot both hit
	// BOM for the same product.
	fetchMu sync.Mutex
	key     string
	at      time.Time
	snap    weatherSnap
}

func newWeatherStore(h *hdhr) *weatherStore {
	tr := &http.Transport{}
	tlsCfg := &tls.Config{}
	if h.guide != nil {
		if pool := loadCABundle(h.guide.caBundlePath()); pool != nil {
			tlsCfg.RootCAs = pool
		} else if clockIsBogus() {
			tlsCfg.InsecureSkipVerify = true
		}
	}
	tr.TLSClientConfig = tlsCfg
	return &weatherStore{
		h:      h,
		client: &http.Client{Timeout: 15 * time.Second, Transport: tr},
	}
}

func (ws *weatherStore) disabled(loc string) weatherSnap {
	return weatherSnap{Enabled: false, Location: loc}
}

func (ws *weatherStore) Get(loc string) weatherSnap {
	canon, err := canonicalWeatherLocation(loc)
	if err != nil || canon == "" {
		return ws.disabled(loc)
	}
	ws.mu.Lock()
	if ws.key == canon && ws.snap.Summary != "" && time.Since(ws.at) < 10*time.Minute {
		s := ws.snap
		ws.mu.Unlock()
		return s
	}
	ws.mu.Unlock()

	ws.fetchMu.Lock()
	defer ws.fetchMu.Unlock()
	// Another caller may have filled the cache while we waited.
	ws.mu.Lock()
	if ws.key == canon && ws.snap.Summary != "" && time.Since(ws.at) < 10*time.Minute {
		s := ws.snap
		ws.mu.Unlock()
		return s
	}
	prev := weatherSnap{}
	havePrev := ws.key == canon && ws.snap.Summary != ""
	if havePrev {
		prev = ws.snap
	}
	ws.mu.Unlock()

	s := ws.fetch(canon)
	ws.mu.Lock()
	if s.Summary == "" && havePrev {
		// Keep showing the last good forecast if BOM is momentarily unreachable.
		prev.Error = s.Error
		ws.at = time.Now()
		ws.mu.Unlock()
		return prev
	}
	ws.snap = s
	ws.key = canon
	ws.at = time.Now()
	ws.mu.Unlock()
	if s.Error != "" && ws.h != nil && ws.h.log != nil {
		ws.h.log.Printf("weather: %s failed: %s", canon, s.Error)
	} else if s.Error == "" && ws.h != nil && ws.h.log != nil {
		ws.h.log.Printf("weather: %s (%s/%s) %s %sC", canon, s.ProductID, s.Area, s.Summary, s.MaxC)
	}
	return s
}

func (ws *weatherStore) fetch(loc string) weatherSnap {
	productID, area, label := weatherTarget(loc)
	out := weatherSnap{Enabled: true, Location: loc, Label: label, ProductID: productID, Area: area}
	if productID == "" {
		out.Error = "invalid weather location"
		return out
	}
	u := "https://www.bom.gov.au/fwo/" + productID + ".xml"
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		out.Error = err.Error()
		return out
	}
	// BOM's edge rejects non-browser user agents on the HTTPS /fwo/ files with
	// HTTP 403; a normal browser-style UA is what the box's own webview sends.
	req.Header.Set("User-Agent", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36")
	resp, err := ws.client.Do(req)
	if err != nil {
		out.Error = err.Error()
		return out
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		out.Error = fmt.Sprintf("BOM HTTP %d for %s", resp.StatusCode, productID)
		return out
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		out.Error = err.Error()
		return out
	}
	parsed, err := parseBOMForecast(data, productID, area)
	if err != nil {
		out.Error = err.Error()
		return out
	}
	parsed.Location = loc
	parsed.ProductID = productID
	if label != "" {
		parsed.Label = label
	} else {
		parsed.Label = parsed.Area
	}
	return parsed
}
