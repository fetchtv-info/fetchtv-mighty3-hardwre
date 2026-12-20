package main

// Probing a saved recording's MPEG-TS structure for the Info/Engineering view.
//
// The live tuner exposes its PMT through hdpump; a file on disk has no tuner,
// so the page asks the daemon for the stream list instead. This reads the first
// few megabytes of the recording, finds PAT -> PMT, and reports the elementary
// streams (video/audio/subtitle), their PIDs, codecs and languages. It never
// writes to the file and returns quickly on a normal HDFR recording.

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
)

type recStream struct {
	PID        int    `json:"pid"`
	Hex        string `json:"hex"`
	Kind       string `json:"kind"` // video | audio | subtitle | other
	Codec      string `json:"codec"`
	Language   string `json:"language,omitempty"`
	Page       string `json:"page,omitempty"`        // teletext subtitle page, e.g. 801
	StreamType string `json:"stream_type,omitempty"` // raw PMT stream_type
}

func recPayload(pkt []byte) ([]byte, bool) {
	if len(pkt) < 4 || pkt[0] != 0x47 {
		return nil, false
	}
	afc := (pkt[3] >> 4) & 3
	if afc == 0 || afc == 2 { // nothing / adaptation only
		return nil, false
	}
	off := 4
	if afc == 3 {
		if len(pkt) < 5 {
			return nil, false
		}
		off = 5 + int(pkt[4])
	}
	if off >= len(pkt) {
		return nil, false
	}
	return pkt[off:], true
}

// recSection extracts a PSI section starting at a PUSI payload (skipping the
// pointer_field). It returns nil if the section runs past this packet, which
// should not happen for the small PAT/PMT of a single-service recording.
func recSection(pl []byte) []byte {
	if len(pl) < 2 {
		return nil
	}
	ptr := int(pl[0])
	if 1+ptr+3 > len(pl) {
		return nil
	}
	sec := pl[1+ptr:]
	if len(sec) < 3 {
		return nil
	}
	seclen := int(sec[1]&0x0f)<<8 | int(sec[2])
	total := 3 + seclen
	if total > len(sec) || total < 12 {
		return nil
	}
	return sec[:total]
}

func recParsePAT(sec []byte) uint16 {
	if len(sec) < 12 || sec[0] != 0x00 {
		return 0
	}
	end := len(sec) - 4 // CRC
	for p := 8; p+4 <= end; p += 4 {
		prog := binary.BigEndian.Uint16(sec[p:])
		pid := binary.BigEndian.Uint16(sec[p+2:]) & 0x1fff
		if prog != 0 && pid != 0x1fff {
			return pid
		}
	}
	return 0
}

func recTeletextPage(d []byte) (page string, subtitle bool) {
	var pages []string
	for i := 0; i+5 <= len(d); i += 5 {
		ttype := d[i+3] >> 3
		mag := int(d[i+3] & 0x07)
		if mag == 0 {
			mag = 8
		}
		pb := d[i+4]
		if ttype != 2 && ttype != 5 { // 2 = teletext subtitle, 5 = subtitling
			continue
		}
		subtitle = true
		pages = append(pages, fmt.Sprintf("%d%02x", mag, pb))
	}
	return strings.Join(pages, "/"), subtitle
}

func classifyRecStream(st byte, desc []byte) (kind, codec, lang, page string) {
	tele := false
	var telePages string
	var subLang string
	var ac3, eac3 bool
	for len(desc) >= 2 {
		tag := desc[0]
		l := int(desc[1])
		if 2+l > len(desc) {
			break
		}
		d := desc[2 : 2+l]
		switch tag {
		case 0x0A: // ISO 639 language descriptor (3-byte codes, optional audio_type byte after)
			if lang == "" && len(d) >= 3 {
				lang = strings.TrimRight(string(d[:3]), "\x00 ")
			}
		case 0x56: // teletext descriptor
			if p, ok := recTeletextPage(d); ok {
				tele = true
				if telePages == "" {
					telePages = p
				}
				if subLang == "" && len(d) >= 3 {
					subLang = strings.TrimRight(string(d[:3]), "\x00 ")
				}
			}
		case 0x59: // DVB subtitling descriptor
			tele = true
			if subLang == "" && len(d) >= 3 {
				subLang = strings.TrimRight(string(d[:3]), "\x00 ")
			}
		case 0x6A: // AC-3 descriptor
			ac3 = true
		case 0x7A: // enhanced AC-3 descriptor
			eac3 = true
		}
		desc = desc[2+l:]
	}
	switch st {
	case 0x01:
		return "video", "MPEG-1 Video", "", ""
	case 0x02:
		return "video", "MPEG-2 Video", "", ""
	case 0x1B:
		return "video", "H.264", "", ""
	case 0x24:
		return "video", "HEVC", "", ""
	case 0x03:
		return "audio", "MPEG-1 Audio", lang, ""
	case 0x04:
		return "audio", "MPEG-2 Audio", lang, ""
	case 0x0F:
		return "audio", "AAC (ADTS)", lang, ""
	case 0x11:
		return "audio", "AAC-LATM (HE-AAC)", lang, ""
	case 0x81:
		return "audio", "AC-3", lang, ""
	case 0x87:
		return "audio", "E-AC-3", lang, ""
	case 0x06:
		if tele {
			return "subtitle", "Teletext", subLang, telePages
		}
		if ac3 {
			return "audio", "AC-3", lang, ""
		}
		if eac3 {
			return "audio", "E-AC-3", lang, ""
		}
		return "other", "Private PES", lang, ""
	default:
		return "other", "Stream type", lang, ""
	}
}

// probeRecordingStreams scans the head of a TS file for PAT/PMT.
func probeRecordingStreams(path string) ([]recStream, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	const maxScan = 4 << 20
	buf := make([]byte, maxScan)
	n, err := io.ReadFull(f, buf)
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return nil, err
	}
	buf = buf[:n]
	// Find the first TS sync byte so a non-aligned file still works.
	start := -1
	for i := 0; i+188 <= len(buf) && i < 188; i++ {
		if buf[i] == 0x47 && buf[i+188] == 0x47 {
			start = i
			break
		}
	}
	if start < 0 {
		return nil, errors.New("no MPEG-TS sync found")
	}
	var pmtPID uint16
	for off := start; off+188 <= len(buf); off += 188 {
		pkt := buf[off : off+188]
		if pkt[0] != 0x47 {
			continue
		}
		pid := binary.BigEndian.Uint16(pkt[1:]) & 0x1fff
		pusi := pkt[1]&0x40 != 0
		if !pusi {
			continue
		}
		pl, ok := recPayload(pkt)
		if !ok {
			continue
		}
		if pid == 0 && pmtPID == 0 {
			if sec := recSection(pl); sec != nil && sec[0] == 0x00 {
				if p := recParsePAT(sec); p != 0 {
					pmtPID = p
				}
			}
			continue
		}
		if pmtPID != 0 && pid == pmtPID {
			sec := recSection(pl)
			if sec == nil {
				continue
			}
			_, _, _, _, entries, ok := parsePMTSection(sec)
			if !ok {
				continue
			}
			out := make([]recStream, 0, len(entries))
			for _, e := range entries {
				kind, codec, lang, page := classifyRecStream(e.streamType, e.desc)
				out = append(out, recStream{
					PID:        int(e.pid),
					Hex:        fmt.Sprintf("0x%03X", e.pid),
					Kind:       kind,
					Codec:      codec,
					Language:   lang,
					Page:       page,
					StreamType: fmt.Sprintf("0x%02X", e.streamType),
				})
			}
			return out, nil
		}
	}
	return nil, errors.New("PAT/PMT not found in recording head")
}
