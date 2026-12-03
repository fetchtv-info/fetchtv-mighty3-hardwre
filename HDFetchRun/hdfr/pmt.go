package main

// PMT pruning.
//
// Some multiplexes carry elementary streams that no linear player needs and that
// ffprobe cannot classify - the DSM-CC data carousels (stream_type 0x0B/0x0C)
// used for MHEG/HbbTV, and the SL/FlexMux stream (0x12). Jellyfin's probe walks
// every stream in the PMT and dereferences a nullable aspect ratio on the ones
// it cannot classify, throwing "Nullable object must have a value"; with no
// MediaInfo it abandons direct play and falls back to -analyzeduration 3s
// -probesize 1G, which is what turned a 5 s cold start into ~35 s on 9GemHD
// (measured 2026-12-03).
//
// So: advertise only stream types that are video, audio or subtitles, and stop
// forwarding the rest. Channels with nothing to prune are served unchanged.

import (
	"bytes"
	"encoding/binary"
	"os"
)

// playableStreamType is the allow-list. Anything else is dropped from the PMT
// and no longer forwarded: 0x0B/0x0C (DSM-CC data carousels), 0x12 (SL/FlexMux),
// 0x05 (private sections) and the various 0x0D-0x16 data types.
func playableStreamType(t byte) bool {
	switch t {
	case 0x01, 0x02, // MPEG-1/2 video
		0x1B,       // H.264
		0x24,       // HEVC
		0x03, 0x04, // MPEG-1/2 audio
		0x0F, 0x11, // AAC ADTS / LATM
		0x06,                   // private PES: AC-3, DVB subtitles, teletext
		0x81, 0x82, 0x86, 0x87: // AC-3 / E-AC-3 / SCTE-35 variants
		return true
	}
	return false
}

// crcMPEG2 is the CRC-32/MPEG-2 the PSI sections use (poly 0x04C11DB7, no
// final XOR, MSB first) - a different CRC from the one in hdhomerun packets.
func crcMPEG2(b []byte) uint32 {
	crc := uint32(0xFFFFFFFF)
	for _, v := range b {
		crc ^= uint32(v) << 24
		for i := 0; i < 8; i++ {
			if crc&0x80000000 != 0 {
				crc = crc<<1 ^ 0x04C11DB7
			} else {
				crc <<= 1
			}
		}
	}
	return crc
}

// tsPackets wraps a PSI section in 188-byte TS packets on pid, starting at
// continuity counter cc. The first packet carries pointer_field 0.
func tsPackets(pid uint16, section []byte, cc uint8) []byte {
	payload := append([]byte{0x00}, section...) // pointer_field
	var out []byte
	first := true
	for len(payload) > 0 {
		pkt := make([]byte, 188)
		pkt[0] = 0x47
		pusi := byte(0)
		if first {
			pusi = 0x40
		}
		pkt[1] = pusi | byte(pid>>8&0x1f)
		pkt[2] = byte(pid)
		// payload only, no adaptation field
		pkt[3] = 0x10 | (cc & 0x0f)
		cc = (cc + 1) & 0x0f
		n := copy(pkt[4:], payload)
		if n < len(payload) {
			payload = payload[n:]
		} else {
			payload = nil
		}
		if n > 184 {
			n = 184
		}
		for i := 4 + n; i < 188; i++ {
			pkt[i] = 0xFF
		}
		out = append(out, pkt...)
		first = false
	}
	return out
}

// pmtEntry is one elementary stream in a PMT.
type pmtEntry struct {
	streamType byte
	pid        uint16
	desc       []byte // ES_info descriptors, verbatim
}

// parsePMTSection reads a program map table. Returns the sections fields the
// rebuild needs; ok is false when the section is malformed or truncated.
func parsePMTSection(sec []byte) (program uint16, version uint8, pcrPID uint16, progDesc []byte, entries []pmtEntry, ok bool) {
	if len(sec) < 12 || sec[0] != 0x02 {
		return 0, 0, 0, nil, nil, false
	}
	seclen := int(sec[1]&0x0f)<<8 | int(sec[2])
	end := 3 + seclen - 4 // exclude the CRC
	if end > len(sec) || end < 12 {
		return 0, 0, 0, nil, nil, false
	}
	program = binary.BigEndian.Uint16(sec[3:])
	version = (sec[5] >> 1) & 0x1f
	pcrPID = uint16(sec[8]&0x1f)<<8 | uint16(sec[9])
	piLen := int(sec[10]&0x0f)<<8 | int(sec[11])
	p := 12
	if p+piLen > end {
		return 0, 0, 0, nil, nil, false
	}
	progDesc = append([]byte(nil), sec[p:p+piLen]...)
	p += piLen
	for p+5 <= end {
		esLen := int(sec[p+3]&0x0f)<<8 | int(sec[p+4])
		if p+5+esLen > end {
			break
		}
		entries = append(entries, pmtEntry{
			streamType: sec[p],
			pid:        uint16(sec[p+1]&0x1f)<<8 | uint16(sec[p+2]),
			desc:       append([]byte(nil), sec[p+5:p+5+esLen]...),
		})
		p += 5 + esLen
	}
	return program, version, pcrPID, progDesc, entries, true
}

// buildPMT re-serialises a PMT section (table_id 0x02) with a fresh CRC.
func buildPMT(program uint16, version uint8, pcrPID uint16, progDesc []byte, entries []pmtEntry) []byte {
	body := make([]byte, 0, 32)
	body = append(body, byte(program>>8), byte(program))
	body = append(body, 0xC1|((version&0x1f)<<1)) // reserved '11', version, current_next=1
	body = append(body, 0x00, 0x00)               // section_number, last_section_number
	body = append(body, 0xE0|byte(pcrPID>>8), byte(pcrPID))
	body = append(body, 0xF0|byte(len(progDesc)>>8), byte(len(progDesc)))
	body = append(body, progDesc...)
	for _, e := range entries {
		body = append(body, e.streamType)
		body = append(body, 0xE0|byte(e.pid>>8), byte(e.pid))
		body = append(body, 0xF0|byte(len(e.desc)>>8), byte(len(e.desc)))
		body = append(body, e.desc...)
	}
	secLen := len(body) + 4 // body + CRC
	sec := make([]byte, 0, 3+secLen)
	sec = append(sec, 0x02)
	sec = append(sec, 0xB0|byte(secLen>>8), byte(secLen))
	sec = append(sec, body...)
	crc := crcMPEG2(sec)
	sec = append(sec, byte(crc>>24), byte(crc>>16), byte(crc>>8), byte(crc))
	return sec
}

// psiPlan is what serveStream uses to rewrite the stream: the PMT to advertise,
// the PIDs to stop forwarding, and the PMT PID whose packets are replaced.
type psiPlan struct {
	pmtPID  uint16
	pmtTS   []byte // replacement PMT packets (ours, with our own continuity counter)
	drop    map[uint16]bool
	changed bool // false: nothing to prune, serve verbatim
}

// planPSI finds the PAT/PMT in a window at floor and decides what to prune.
// prune=false returns a plan with changed=false, so the serve path costs nothing
// when the feature is disabled.
func planPSI(f *os.File, floor, size int64, prune bool) *psiPlan {
	if !prune || floor < 0 {
		return nil
	}
	window := size - floor
	if window > 4<<20 {
		window = 4 << 20
	}
	if window <= 0 {
		return nil
	}
	buf := make([]byte, window)
	n, err := f.ReadAt(buf, floor)
	if err != nil && n == 0 {
		return nil
	}
	buf = buf[:n]

	var pmtPIDs []uint16
	for off := 0; off+188 <= len(buf); off += 188 {
		pkt := buf[off : off+188]
		if pkt[0] != 0x47 || pkt[1]&0x40 == 0 {
			continue
		}
		if pid := uint16(pkt[1]&0x1f)<<8 | uint16(pkt[2]); pid != 0 {
			continue
		}
		ptr := int(pkt[4])
		if 5+ptr+8 > len(pkt) || pkt[5+ptr] != 0x00 {
			continue
		}
		sec := pkt[5+ptr:]
		seclen := int(sec[1]&0x0f)<<8 | int(sec[2])
		end := 3 + seclen - 4
		if end > len(sec) || end < 12 {
			continue
		}
		for j := 8; j+4 <= end; j += 4 {
			prog := uint16(sec[j])<<8 | uint16(sec[j+1])
			pmt := uint16(sec[j+2]&0x1f)<<8 | uint16(sec[j+3])
			if prog != 0 && pmt != 0x1fff {
				pmtPIDs = append(pmtPIDs, pmt)
			}
		}
		break
	}
	if len(pmtPIDs) == 0 {
		return nil
	}

	for _, want := range pmtPIDs {
		for off := 0; off+188 <= len(buf); off += 188 {
			pkt := buf[off : off+188]
			if pkt[0] != 0x47 || pkt[1]&0x40 == 0 {
				continue
			}
			if pid := uint16(pkt[1]&0x1f)<<8 | uint16(pkt[2]); pid != want {
				continue
			}
			ptr := int(pkt[4])
			if 5+ptr+3 > len(pkt) || pkt[5+ptr] != 0x02 {
				continue
			}
			sec := pkt[5+ptr:]
			seclen := int(sec[1]&0x0f)<<8 | int(sec[2])
			if 3+seclen > len(sec) {
				continue // PMT spans packets: leave this mux alone
			}
			program, version, pcr, progDesc, entries, ok := parsePMTSection(sec[:3+seclen])
			if !ok || len(entries) == 0 {
				continue
			}
			var keep []pmtEntry
			drop := map[uint16]bool{}
			for _, e := range entries {
				if playableStreamType(e.streamType) {
					keep = append(keep, e)
				} else {
					drop[e.pid] = true
				}
			}
			if len(drop) == 0 || len(keep) == 0 {
				return nil // nothing to prune (or nothing left): serve verbatim
			}
			sec2 := buildPMT(program, version, pcr, progDesc, keep)
			return &psiPlan{
				pmtPID:  want,
				pmtTS:   tsPackets(want, sec2, 0),
				drop:    drop,
				changed: true,
			}
		}
	}
	return nil
}

// filterTS applies a plan to one read's worth of packets: dropped PIDs are
// skipped, the original PMT is replaced by ours, and our PMT is repeated every
// ~250 ms so a client that joins late still sees it.
// filterTS applies the plan to complete packets in in and returns whatever tail
// did not fill a packet. The caller must prepend that tail to its next read:
// 64 KB is 348 packets plus 112 bytes, and dropping those bytes both loses data
// and misaligns every packet after them (measured 2026-12-03: 116 decode errors
// against 5 without pruning).
func (p *psiPlan) filterTS(in []byte, out *bytes.Buffer, cc *uint8, packetsSincePMT *int) []byte {
	whole := len(in) / tsPacketSize * tsPacketSize
	tail := append([]byte(nil), in[whole:]...)
	in = in[:whole]
	for off := 0; off+188 <= len(in); off += 188 {
		pkt := in[off : off+188]
		if pkt[0] != 0x47 {
			continue // loss of alignment: never forward a partial packet
		}
		pid := uint16(pkt[1]&0x1f)<<8 | uint16(pkt[2])
		if pid == p.pmtPID {
			continue // replaced below
		}
		if p.drop[pid] {
			continue
		}
		out.Write(pkt)
		*packetsSincePMT++
		if *packetsSincePMT >= 400 { // ~250 ms at this bitrate
			pmt := p.pmtWithCC(cc)
			out.Write(pmt)
			*packetsSincePMT = 0
		}
	}
	return tail
}

// pmtWithCC returns our PMT packets with the next continuity counter.
func (p *psiPlan) pmtWithCC(cc *uint8) []byte {
	out := append([]byte(nil), p.pmtTS...)
	for off := 0; off+188 <= len(out); off += 188 {
		out[off+3] = 0x10 | (*cc & 0x0f)
		*cc = (*cc + 1) & 0x0f
	}
	return out
}
