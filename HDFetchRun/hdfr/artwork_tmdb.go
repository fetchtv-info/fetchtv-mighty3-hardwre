package main

// Optional TMDB artwork fallback. TVmaze stays the first source for TV
// recordings, but it has no entries for many films (e.g. GoldenEye) and no
// entry at all for some specials. When the operator saves a TMDB API key
// through the admin page, a miss on TVmaze is retried against TMDB's movie
// and TV search, and the chosen backdrop/poster is cached in the same
// 480x270 JPEG format as TVmaze artwork.

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
)

const (
	tmdbAPIBase   = "https://api.themoviedb.org/3"
	tmdbImageBase = "https://image.tmdb.org/t/p/"
)

type tmdbSearchItem struct {
	ID            int     `json:"id"`
	Title         string  `json:"title"`
	OriginalTitle string  `json:"original_title"`
	Name          string  `json:"name"`
	OriginalName  string  `json:"original_name"`
	Popularity    float64 `json:"popularity"`
	BackdropPath  string  `json:"backdrop_path"`
	PosterPath    string  `json:"poster_path"`
}

type tmdbSearchResponse struct {
	Results []tmdbSearchItem `json:"results"`
}

type tmdbImageDoc struct {
	FilePath    string  `json:"file_path"`
	Width       int     `json:"width"`
	Height      int     `json:"height"`
	VoteAverage float64 `json:"vote_average"`
	ISO639      string  `json:"iso_639_1"`
}

type tmdbImagesResponse struct {
	Backdrops []tmdbImageDoc `json:"backdrops"`
	Posters   []tmdbImageDoc `json:"posters"`
}

// tmdbIsBearer reports whether key looks like a v4 Read Access Token (a JWT)
// rather than a v3 API key. Both forms are accepted from the admin page.
func tmdbIsBearer(key string) bool {
	return strings.HasPrefix(key, "eyJ") && strings.Count(key, ".") == 2
}

func (a *artStore) tmdbRequest(key, path string, q url.Values) (*http.Request, error) {
	if q == nil {
		q = url.Values{}
	}
	bearer := tmdbIsBearer(key)
	if !bearer {
		q.Set("api_key", key)
	}
	u := tmdbAPIBase + path
	if enc := q.Encode(); enc != "" {
		u += "?" + enc
	}
	req, err := http.NewRequest(http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Accept", "application/json")
	if bearer {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	return req, nil
}

func (a *artStore) tmdbGetJSON(key, path string, q url.Values, out any) error {
	req, err := a.tmdbRequest(key, path, q)
	if err != nil {
		return err
	}
	resp, err := a.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 160))
		return fmt.Errorf("status %s: %s", resp.Status, strings.TrimSpace(string(body)))
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, out)
}

// tmdbPickSearch chooses the exact-title match (normalised) with the highest
// popularity. TMDB search is a fuzzy match, so an approximate hit is ignored
// just as the TVmaze lookup ignores one.
func tmdbPickSearch(target string, items []tmdbSearchItem, media string) *tmdbSearchItem {
	var best *tmdbSearchItem
	for i := range items {
		it := &items[i]
		a, b := it.Title, it.OriginalTitle
		if media == "tv" {
			a, b = it.Name, it.OriginalName
		}
		if normShow(a) != target && normShow(b) != target {
			continue
		}
		if best == nil || it.Popularity > best.Popularity {
			best = it
		}
	}
	return best
}

func (a *artStore) tmdbSearch(key, media, name string) (*tmdbSearchItem, error) {
	target := normShow(name)
	if target == "" {
		return nil, nil
	}
	q := url.Values{}
	q.Set("query", name)
	q.Set("include_adult", "false")
	path := "/search/movie"
	if media == "tv" {
		path = "/search/tv"
	}
	var resp tmdbSearchResponse
	if err := a.tmdbGetJSON(key, path, q, &resp); err != nil {
		return nil, err
	}
	return tmdbPickSearch(target, resp.Results, media), nil
}

func tmdbPickImage(docs []tmdbImageDoc, backdrop bool) tmdbImageDoc {
	var best tmdbImageDoc
	bestScore := -1
	for _, d := range docs {
		if strings.TrimSpace(d.FilePath) == "" {
			continue
		}
		score := d.Width
		if d.Height > 0 && d.Width > 0 {
			ratio := float64(d.Width) / float64(d.Height)
			if backdrop && ratio > 1.5 && ratio < 2.1 {
				score += 2000
			}
			if !backdrop && ratio < 0.8 && ratio > 0.5 {
				score += 2000
			}
		}
		if d.ISO639 == "en" {
			score += 100
		} else if d.ISO639 != "" {
			score -= 300
		}
		score += int(d.VoteAverage * 10)
		if score > bestScore {
			best = d
			bestScore = score
		}
	}
	return best
}

func (a *artStore) tmdbDownload(file, size string) ([]byte, error) {
	if !strings.HasPrefix(file, "/") {
		file = "/" + file
	}
	req, err := http.NewRequest(http.MethodGet, tmdbImageBase+size+file, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", userAgent)
	resp, err := a.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("image status %s", resp.Status)
	}
	limit := int64(8<<20) + 1
	if size == "w500" {
		limit = int64(6<<20) + 1
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit))
	if err != nil {
		return nil, err
	}
	if len(data) == 0 || int64(len(data)) >= limit {
		return nil, fmt.Errorf("image empty or too large (%d bytes)", len(data))
	}
	return data, nil
}

// fetchTMDBArt looks up a title on TMDB, preferring a movie exact match and
// then a TV exact match. It returns reduced 480x270 JPEG bytes on success;
// retry=true means a network/API failure (including a rejected key) and the
// caller should retry later rather than caching a negative result.
func (a *artStore) fetchTMDBArt(name, key string) (data []byte, id int, media, kind string, retry bool) {
	for _, mt := range []string{"movie", "tv"} {
		item, err := a.tmdbSearch(key, mt, name)
		if err != nil {
			a.h.log.Printf("artwork: %q tmdb %s search failed: %v", name, mt, err)
			return nil, 0, "", "", true
		}
		if item == nil {
			continue
		}
		var imgs tmdbImagesResponse
		if err := a.tmdbGetJSON(key, "/"+mt+"/"+fmt.Sprintf("%d", item.ID)+"/images", nil, &imgs); err != nil {
			a.h.log.Printf("artwork: %q tmdb %s id=%d images failed: %v", name, mt, item.ID, err)
			return nil, item.ID, mt, "", true
		}
		bg := tmdbPickImage(imgs.Backdrops, true)
		if bg.FilePath == "" && item.BackdropPath != "" {
			bg = tmdbImageDoc{FilePath: item.BackdropPath}
		}
		if bg.FilePath != "" {
			raw, err := a.tmdbDownload(bg.FilePath, "w1280")
			if err != nil {
				a.h.log.Printf("artwork: %q tmdb %s id=%d backdrop failed: %v", name, mt, item.ID, err)
			} else if out, err := renderBackgroundJPEG(raw); err == nil {
				return out, item.ID, mt, "backdrop", false
			} else {
				a.h.log.Printf("artwork: %q tmdb %s id=%d backdrop decode failed: %v", name, mt, item.ID, err)
			}
		}
		po := tmdbPickImage(imgs.Posters, false)
		if po.FilePath == "" && item.PosterPath != "" {
			po = tmdbImageDoc{FilePath: item.PosterPath}
		}
		if po.FilePath != "" {
			raw, err := a.tmdbDownload(po.FilePath, "w500")
			if err != nil {
				a.h.log.Printf("artwork: %q tmdb %s id=%d poster failed: %v", name, mt, item.ID, err)
			} else if out, err := renderPosterJPEG(raw); err == nil {
				return out, item.ID, mt, "poster", false
			} else {
				a.h.log.Printf("artwork: %q tmdb %s id=%d poster decode failed: %v", name, mt, item.ID, err)
			}
		}
		a.h.log.Printf("artwork: %q tmdb %s id=%d had no usable image", name, mt, item.ID)
		return nil, item.ID, mt, "", false
	}
	a.h.log.Printf("artwork: %q tmdb no exact match", name)
	return nil, 0, "", "", false
}
