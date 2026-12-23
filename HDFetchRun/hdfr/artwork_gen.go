package main

// Procedural artwork for shows that have no cached TVmaze image (offline box,
// no match, or a show whose feed has no art). Everything is deterministic from
// the normalised show name: the same title always gets the same palette,
// motif and layout, so the card is recognisable between reboots and screens.
//
// The output is a small 480x270 SVG. SVG keeps the generator dependency-free
// (no fonts, no image codecs), stays crisp at every card size, and the old
// WebKit on both boxes renders it as an ordinary <img>. The show title is
// drawn as text; the daemon escapes it before it goes into markup.

import (
	"crypto/sha1"
	"fmt"
	"html"
	"strings"
	"unicode/utf8"
)

type artPalette struct {
	bg1, bg2 string
	a1, a2   string
}

var artPalettes = []artPalette{
	{"#0b1020", "#1b2a4a", "#ff5c7a", "#5eead4"},
	{"#160b12", "#3b1220", "#ff8a3d", "#ffd166"},
	{"#071a14", "#12372a", "#a7f3d0", "#fbbf24"},
	{"#071521", "#0e2f44", "#38bdf8", "#f472b6"},
	{"#120b24", "#2b1b4d", "#c084fc", "#fb7185"},
	{"#0a0a0a", "#242424", "#e5e7eb", "#f59e0b"},
	{"#1b0d0d", "#3b1d1d", "#ff6b6b", "#4ecdc4"},
	{"#0c1405", "#1f3310", "#bef264", "#fb923c"},
	{"#1a0720", "#3b0f3f", "#f472b6", "#a78bfa"},
	{"#04161a", "#0b3038", "#2dd4bf", "#fde047"},
}

func artByte(h []byte, i int) int { return int(h[i%len(h)]) }

func artBool(h []byte, i int) bool { return h[i%len(h)]&1 == 1 }

func artInitials(name string) string {
	words := strings.Fields(name)
	var b strings.Builder
	for _, w := range words {
		if len([]rune(b.String())) >= 2 {
			break
		}
		r, _ := utf8.DecodeRuneInString(w)
		if r != utf8.RuneError && (r >= 'A' && r <= 'Z' || r >= 'a' && r <= 'z' || r >= '0' && r <= '9') {
			b.WriteRune(r)
		}
	}
	s := strings.ToUpper(b.String())
	if s == "" {
		return "TV"
	}
	return s
}

// artWrapTitle folds a title into at most two short lines. The card only has
// room for two lines, so a very long title is cut with an ellipsis.
func artWrapTitle(name string, maxRunes int) []string {
	words := strings.Fields(name)
	if len(words) == 0 {
		return []string{"Untitled"}
	}
	var lines []string
	cur := ""
	flush := func() {
		if cur != "" {
			lines = append(lines, cur)
			cur = ""
		}
	}
	for _, w := range words {
		cand := w
		if cur != "" {
			cand = cur + " " + w
		}
		if utf8.RuneCountInString(cand) <= maxRunes {
			cur = cand
			continue
		}
		flush()
		if utf8.RuneCountInString(w) > maxRunes {
			r := []rune(w)
			w = string(r[:maxRunes-1]) + "…"
		}
		cur = w
		if len(lines) == 1 {
			break
		}
	}
	flush()
	if len(lines) > 2 {
		lines = lines[:2]
	}
	if len(lines) == 2 && len(words) > 0 && lines[1] != "…" {
		// If there was more text than fits, mark the second line.
		joined := strings.Join(lines, " ")
		if utf8.RuneCountInString(joined) < utf8.RuneCountInString(strings.TrimSpace(name)) {
			r := []rune(lines[1])
			if len(r) > 1 && r[len(r)-1] != '…' {
				lines[1] = string(r[:len(r)-1]) + "…"
			}
		}
	}
	return lines
}

// generatedArtSVG returns a deterministic landscape card for a show name.
func generatedArtSVG(name string) []byte {
	key := normShow(name)
	if key == "" {
		key = "untitled"
	}
	sum := sha1.Sum([]byte(key))
	h := sum[:]
	p := artPalettes[artByte(h, 0)%len(artPalettes)]
	motif := artByte(h, 1) % 4

	var b strings.Builder
	b.Grow(2600)
	b.WriteString(`<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270" viewBox="0 0 480 270">`)
	fmt.Fprintf(&b, `<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="%s"/><stop offset="1" stop-color="%s"/></linearGradient>`, p.bg1, p.bg2)
	fmt.Fprintf(&b, `<linearGradient id="acc" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="%s"/><stop offset="1" stop-color="%s"/></linearGradient>`, p.a1, p.a2)
	b.WriteString(`<linearGradient id="scrim" x1="0" y1="0" x2="0" y2="1"><stop offset="0.42" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.72"/></linearGradient>`)
	b.WriteString(`<radialGradient id="glow" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="` + p.a1 + `" stop-opacity="0.38"/><stop offset="1" stop-color="` + p.a1 + `" stop-opacity="0"/></radialGradient></defs>`)
	b.WriteString(`<rect width="480" height="270" fill="url(#bg)"/>`)

	switch motif {
	case 0: // eclipse: a bright disc with rings, placed by the hash
		cx := 310 + artByte(h, 2)%110
		cy := 82 + artByte(h, 3)%46
		r := 68 + artByte(h, 4)%26
		fmt.Fprintf(&b, `<circle cx="%d" cy="%d" r="%d" fill="url(#acc)" opacity="0.95"/>`, cx, cy, r)
		fmt.Fprintf(&b, `<circle cx="%d" cy="%d" r="%d" fill="none" stroke="%s" stroke-width="2" opacity="0.35"/>`, cx, cy, r+28, p.a2)
		fmt.Fprintf(&b, `<circle cx="%d" cy="%d" r="%d" fill="none" stroke="%s" stroke-width="1" opacity="0.25"/>`, cx, cy, r+56, p.a2)
		fmt.Fprintf(&b, `<circle cx="%d" cy="%d" r="%d" fill="url(#glow)"/>`, cx, cy, r*2)
		if artBool(h, 5) {
			fmt.Fprintf(&b, `<path d="M0 208 L480 120" stroke="%s" stroke-width="1" opacity="0.16"/>`, p.a2)
		}
	case 1: // diagonal bands sweeping across the right half
		dx := 280 + artByte(h, 2)%90
		fmt.Fprintf(&b, `<g opacity="0.55">`)
		for i := 0; i < 5; i++ {
			x := dx + i*46 + artByte(h, 3+i)%18
			wd := 10 + artByte(h, 8+i)%22
			col := p.a1
			if i%2 == 1 {
				col = p.a2
			}
			fmt.Fprintf(&b, `<path d="M%d -20 L%d -20 L%d 290 L%d 290 Z" fill="%s" opacity="%s"/>`, x, x+wd, x-wd-56, x-56, col, []string{"0.34", "0.22", "0.14"}[i%3])
		}
		b.WriteString(`</g>`)
		fmt.Fprintf(&b, `<circle cx="%d" cy="%d" r="%d" fill="url(#glow)"/>`, 360+artByte(h, 4)%70, 80+artByte(h, 5)%60, 120)
	case 2: // mosaic grid with a few lit tiles
		fmt.Fprintf(&b, `<g opacity="0.5">`)
		gs := 46
		ox := artByte(h, 2) % gs
		oy := artByte(h, 3) % gs
		for y := -gs; y < 300; y += gs {
			for x := -gs; x < 510; x += gs {
				if artByte(h, 4+x/gs+y/gs) > 190 {
					col := p.a2
					if artByte(h, 5+x/gs) > 127 {
						col = p.a1
					}
					fmt.Fprintf(&b, `<rect x="%d" y="%d" width="%d" height="%d" fill="%s" opacity="0.28"/>`, x+ox+3, y+oy+3, gs-6, gs-6, col)
				}
			}
			fmt.Fprintf(&b, `<line x1="0" y1="%d" x2="480" y2="%d" stroke="%s" stroke-width="1" opacity="0.12"/>`, y+oy, y+oy, p.a2)
		}
		b.WriteString(`</g>`)
		fmt.Fprintf(&b, `<circle cx="%d" cy="%d" r="%d" fill="url(#glow)"/>`, 330+artByte(h, 6)%100, 70+artByte(h, 7)%80, 150)
	case 3: // layered curves / waves
		for i := 0; i < 3; i++ {
			amp := 28 + artByte(h, 2+i)%38
			y0 := 122 + i*34 + artByte(h, 5+i)%18
			col := p.a1
			if i == 1 {
				col = p.a2
			}
			fmt.Fprintf(&b, `<path d="M-20 %d C %d %d, %d %d, 240 %d S %d %d, 500 %d L500 290 L-20 290 Z" fill="%s" opacity="%s"/>`,
				y0, 80+artByte(h, 8+i)%80, y0-amp, 320+artByte(h, 9+i)%70, y0+amp, y0,
				420+artByte(h, 10+i)%60, y0-amp/2, y0+8, col, []string{"0.30", "0.22", "0.16"}[i])
		}
		fmt.Fprintf(&b, `<circle cx="%d" cy="%d" r="%d" fill="url(#glow)"/>`, 360+artByte(h, 6)%70, 110+artByte(h, 7)%50, 130)
	}

	// Oversized initials tucked behind the title give every show a mark.
	initials := artInitials(name)
	fmt.Fprintf(&b, `<text x="462" y="236" text-anchor="end" font-family="Helvetica,Arial,sans-serif" font-weight="800" font-size="190" fill="#ffffff" opacity="0.07">%s</text>`, html.EscapeString(initials))

	b.WriteString(`<rect y="145" width="480" height="125" fill="url(#scrim)"/>`)
	fmt.Fprintf(&b, `<rect x="24" y="%d" width="34" height="4" rx="2" fill="url(#acc)"/>`, 181)
	lines := artWrapTitle(name, 15)
	fontSize := 44
	maxLen := 0
	for _, ln := range lines {
		if n := utf8.RuneCountInString(ln); n > maxLen {
			maxLen = n
		}
	}
	if len(lines) > 1 {
		fontSize = 36
	}
	if maxLen > 0 {
		if f := int(405 / (0.58 * float64(maxLen))); f < fontSize {
			fontSize = f
		}
	}
	if fontSize < 24 {
		fontSize = 24
	}
	y := 230
	if len(lines) > 1 {
		y = 210
	}
	for i, ln := range lines {
		yy := y + i*(fontSize+8)
		fmt.Fprintf(&b, `<text x="24" y="%d" font-family="Helvetica,Arial,sans-serif" font-weight="700" font-size="%d" fill="#f8fafc" letter-spacing="-0.5">%s</text>`, yy, fontSize, html.EscapeString(ln))
	}
	b.WriteString(`</svg>`)
	return []byte(b.String())
}
