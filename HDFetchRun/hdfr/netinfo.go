package main

// What the box thinks its network is.
//
// The vendor keeps the mode in /root/yx_config_network.ini. Their numbering is the
// reverse of the obvious one and was confirmed on the box: 0 = manual/static, 1 =
// DHCP. (network_type: 0 is
// DHCP, 1 is manual) and the DNS servers beside it; the address, mask and
// gateway live in the kernel, so they are read from the interface and the route
// table rather than trusted from a file that may be stale.

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const networkIniPath = "/root/yx_config_network.ini"

// networkIniFile is a var so tests can point it at a temporary file.
var networkIniFile = networkIniPath

// pendingNet is a static configuration that is written but not yet in force: the
// vendor applies it at boot, so until then the running address is the old one.
type pendingNet struct {
	Mode    string `json:"mode"`
	IP      string `json:"ip"`
	Mask    string `json:"mask"`
	Gateway string `json:"gateway"`
	DNS     string `json:"dns,omitempty"`
}

type networkInfo struct {
	Iface   string      `json:"iface"`
	MAC     string      `json:"mac"`
	IPv4    string      `json:"ip"`
	Mask    string      `json:"mask"`
	Prefix  int         `json:"prefix"`
	Gateway string      `json:"gateway"`
	DNS     []string    `json:"dns"`
	Mode    string      `json:"mode"` // "dhcp" or "manual"
	LinkUp  bool        `json:"link_up"`
	WiFi    bool        `json:"wifi"` // this product has no usable Wi-Fi
	Pending *pendingNet `json:"pending,omitempty"`
	/* File is what /root/yx_config_network.ini says whenever it holds a static
	   configuration - whether or not it matches the interface. The editor seeds
	   from this so the fields show the stored settings, not what DHCP handed out. */
	File *pendingNet `json:"file,omitempty"`
}

// readNetworkIni returns the key/value pairs of the vendor's network file.
func readNetworkIni() map[string]string {
	out := map[string]string{}
	raw, err := os.ReadFile(networkIniFile)
	if err != nil {
		return out
	}
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimRight(line, "\r")
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		out[strings.TrimSpace(k)] = strings.TrimSpace(v)
	}
	return out
}

// defaultRouteGateway reports the gateway of the default IPv4 route.
func defaultRouteGateway(iface string) string {
	raw, err := os.ReadFile("/proc/net/route")
	if err != nil {
		return ""
	}
	lines := strings.Split(string(raw), "\n")
	for _, line := range lines[1:] {
		f := strings.Fields(line)
		if len(f) < 3 || f[0] != iface || f[1] != "00000000" {
			continue
		}
		// The kernel prints the address in host byte order, little-endian hex.
		v, err := strconv.ParseUint(f[2], 16, 32)
		if err != nil {
			continue
		}
		// 0x0101010A -> 10.1.1.1: the kernel stores it little-endian.
		return net.IPv4(byte(v), byte(v>>8), byte(v>>16), byte(v>>24)).String()
	}
	return ""
}

func resolvDNS() []string {
	raw, err := os.ReadFile("/etc/resolv.conf")
	if err != nil {
		return nil
	}
	var out []string
	for _, line := range strings.Split(string(raw), "\n") {
		f := strings.Fields(line)
		if len(f) == 2 && f[0] == "nameserver" && f[1] != "0.0.0.0" {
			out = append(out, f[1])
		}
	}
	return out
}

func networkState(ifaceName string) networkInfo {
	info := networkInfo{Iface: ifaceName, DNS: []string{}}

	ini := readNetworkIni()
	info.Mode = "dhcp"
	if ini["network_type"] == "0" {
		info.Mode = "manual" /* 0 = static, 1 = DHCP on this product */
	}

	ifi, err := net.InterfaceByName(ifaceName)
	if err != nil {
		return info
	}
	info.MAC = ifi.HardwareAddr.String()
	info.LinkUp = ifi.Flags&net.FlagUp != 0

	addrs, err := ifi.Addrs()
	if err == nil {
		for _, a := range addrs {
			ipnet, ok := a.(*net.IPNet)
			if !ok || ipnet.IP.To4() == nil {
				continue
			}
			info.IPv4 = ipnet.IP.String()
			info.Mask = net.IP(ipnet.Mask).String()
			ones, _ := ipnet.Mask.Size()
			info.Prefix = ones
			break
		}
	}

	info.Gateway = defaultRouteGateway(ifaceName)

	// The vendor's stock template and takin.elf use netmask_address; our
	// earlier builds wrote submask, which the vendor ignored (leaving a
	// /32 255.255.255.255 mask and no route to the gateway). Read either,
	// prefer the vendor key.
	mask := ini["netmask_address"]
	if mask == "" {
		mask = ini["submask"]
	}
	if ini["network_type"] == "0" && ini["ip_address"] != "" && mask != "" {
		p := &pendingNet{Mode: "manual", IP: ini["ip_address"], Mask: mask,
			Gateway: ini["gate_address"], DNS: ini["dns1"]}
		if p.DNS == "0.0.0.0" {
			p.DNS = ""
		}
		info.File = p
		/* Only worth showing when it differs from what is running: after a boot
		   the file and the interface agree and there is nothing pending. */
		if p.IP != info.IPv4 || p.Mask != info.Mask || p.Gateway != info.Gateway {
			info.Pending = p
		}
	}

	if d := resolvDNS(); len(d) > 0 {
		info.DNS = d
	} else {
		for _, k := range []string{"dns1", "dns2"} {
			if v := ini[k]; v != "" && v != "0.0.0.0" {
				info.DNS = append(info.DNS, v)
			}
		}
	}
	return info
}

// ---------- validation -------------------------------------------------

// parseIPv4 accepts exactly four decimal octets, no shorthand. A leading zero is
// refused: "010.1.1.1" is octal in some stacks and 10.1.1.1 in others, and this
// value ends up in a config the vendor's daemon reads.
func parseIPv4(s string) (net.IP, error) {
	parts := strings.Split(strings.TrimSpace(s), ".")
	if len(parts) != 4 {
		return nil, fmt.Errorf("%q is not four octets", s)
	}
	out := make(net.IP, 4)
	for i, p := range parts {
		if p == "" || (len(p) > 1 && p[0] == '0') {
			return nil, fmt.Errorf("%q has an empty or zero-padded octet", s)
		}
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 || n > 255 {
			return nil, fmt.Errorf("%q octet %q out of range", s, p)
		}
		out[i] = byte(n)
	}
	return out, nil
}

// maskBits requires a contiguous netmask; a non-contiguous one is accepted by the
// kernel but leaves hosts unreachable in ways that are painful to diagnose.
func maskBits(m net.IP) (int, error) {
	ones, bits := net.IPMask(m).Size()
	if bits != 32 || ones < 1 {
		// Size() returns 0,0 for a non-contiguous mask.
		return 0, fmt.Errorf("%s is not a contiguous netmask", m)
	}
	return ones, nil
}

func inSubnet(ip, gw net.IP, bits int) bool {
	return ip.Mask(net.CIDRMask(bits, 32)).Equal(gw.Mask(net.CIDRMask(bits, 32)))
}

// validateNetwork is the whole rule set, shared by the UI's pre-check and this
// handler: the UI must never be the only thing standing between a typo and a box
// that cannot be reached.
func validateNetwork(ip, mask, gw, dns string) (net.IP, net.IP, net.IP, net.IP, error) {
	var zero net.IP
	i, err := parseIPv4(ip)
	if err != nil {
		return zero, zero, zero, zero, fmt.Errorf("address: %w", err)
	}
	m, err := parseIPv4(mask)
	if err != nil {
		return zero, zero, zero, zero, fmt.Errorf("subnet mask: %w", err)
	}
	bits, err := maskBits(m)
	if err != nil {
		return zero, zero, zero, zero, err
	}
	g, err := parseIPv4(gw)
	if err != nil {
		return zero, zero, zero, zero, fmt.Errorf("gateway: %w", err)
	}
	if !inSubnet(i, g, bits) {
		return zero, zero, zero, zero, fmt.Errorf("gateway %s is outside %s/%d", g, i, bits)
	}
	if i.Equal(g) {
		return zero, zero, zero, zero, fmt.Errorf("gateway cannot be the box's own address")
	}
	network := i.Mask(net.CIDRMask(bits, 32))
	broadcast := make(net.IP, 4)
	for k := 0; k < 4; k++ {
		broadcast[k] = network[k] | ^net.IPMask(net.CIDRMask(bits, 32))[k]
	}
	if i.Equal(network) || i.Equal(broadcast) {
		return zero, zero, zero, zero, fmt.Errorf("%s is the network or broadcast address of /%d", i, bits)
	}
	if g.Equal(network) || g.Equal(broadcast) {
		return zero, zero, zero, zero, fmt.Errorf("gateway %s is the network or broadcast address", g)
	}
	var d net.IP
	if strings.TrimSpace(dns) != "" {
		d, err = parseIPv4(dns)
		if err != nil {
			return zero, zero, zero, zero, fmt.Errorf("DNS: %w", err)
		}
	}
	return i, m, g, d, nil
}

// ---------- writing the vendor's file ----------------------------------

// writeNetworkIni rewrites the keys the vendor's network daemon reads, keeping
// every other line. A timestamped copy is left beside it: telnet is reachable only
// while the address works, so the previous values must survive on disk.
func writeNetworkIni(mode, ip, mask, gw, dns string) (string, error) {
	raw, err := os.ReadFile(networkIniFile)
	if err != nil && !os.IsNotExist(err) {
		return "", err
	}
	/* One backup, overwritten each time: the previous values are all that is
	   needed, and the box can be re-pointed from the UI. Timestamped copies from
	   earlier builds are removed. */
	backup := networkIniFile + ".bak"
	if len(raw) > 0 {
		if err := os.WriteFile(backup, raw, 0o644); err != nil {
			return "", fmt.Errorf("backup: %w", err)
		}
	}
	if old, _ := filepath.Glob(networkIniFile + ".bak-*"); len(old) > 0 {
		for _, f := range old {
			_ = os.Remove(f)
		}
	}

	/* Their numbering is reversed: 0 is static, 1 is DHCP. Confirmed on the box -
	   network_type=1 kept DHCP even with ip_address set, and switching it to 0
	   brought the box up on the configured address. */
	set := map[string]string{
		"network_type":    "1",
		"gate_address":    "0.0.0.0",
		"dns1":            "0.0.0.0",
		"netmask_address": "",
	}
	if mode == "manual" {
		set["network_type"] = "0"
		set["gate_address"] = gw
		set["dns1"] = dns
		if dns == "" {
			set["dns1"] = "0.0.0.0"
		}
		set["netmask_address"] = mask
	}

	lines := strings.Split(string(raw), "\n")
	seen := map[string]bool{}
	drop := map[string]bool{"ip_address": true, "submask": true}
	out := make([]string, 0, len(lines)+4)
	for _, line := range lines {
		trimmed := strings.TrimRight(line, "\r")
		if strings.TrimSpace(trimmed) == "" {
			continue /* the vendor file has blank lines; they only accumulate */
		}
		k, _, ok := strings.Cut(trimmed, "=")
		key := strings.TrimSpace(k)
		if ok {
			if v, managed := set[key]; managed {
				out = append(out, key+"="+v)
				seen[key] = true
				continue
			}
			if drop[key] {
				continue /* legacy/submask keys are re-added below only in manual mode */
			}
		}
		out = append(out, trimmed)
	}
	for k, v := range set {
		if !seen[k] {
			out = append(out, k+"="+v)
		}
	}
	// Static address is our own key; the vendor file may not know it. The
	// mask goes in the vendor's netmask_address key (set above), not submask.
	if mode == "manual" {
		out = append(out, "ip_address="+ip)
	}
	if err := os.WriteFile(networkIniFile, []byte(strings.Join(out, "\n")+"\n"), 0o644); err != nil {
		return backup, err
	}
	return backup, nil
}

// handleNetworkSave is POST /api/network.
func (h *hdhr) handleNetworkSave(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	var in struct {
		Mode    string `json:"mode"`
		IP      string `json:"ip"`
		Mask    string `json:"mask"`
		Gateway string `json:"gateway"`
		DNS     string `json:"dns"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	in.Mode = strings.TrimSpace(strings.ToLower(in.Mode))
	switch in.Mode {
	case "dhcp":
		backup, err := writeNetworkIni("dhcp", "", "", "", "")
		if err != nil {
			http.Error(w, "could not save: "+err.Error(), http.StatusInternalServerError)
			return
		}
		h.log.Printf("network: mode -> dhcp (backup %s), applies at next boot", backup)
		writeJSON(w, map[string]any{"ok": true, "applies": "next boot", "backup": backup})
		return
	case "manual":
	default:
		http.Error(w, "mode must be dhcp or manual", http.StatusBadRequest)
		return
	}

	ip, mask, gw, dns, err := validateNetwork(in.IP, in.Mask, in.Gateway, in.DNS)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	dnsStr := ""
	if dns != nil {
		dnsStr = dns.String()
	}
	backup, err := writeNetworkIni("manual", ip.String(), mask.String(), gw.String(), dnsStr)
	if err != nil {
		http.Error(w, "could not save: "+err.Error(), http.StatusInternalServerError)
		return
	}
	h.log.Printf("network: manual %s/%s gw %s dns %q (backup %s), applies at next boot",
		ip, mask, gw, dnsStr, backup)
	writeJSON(w, map[string]any{"ok": true, "applies": "next boot", "backup": backup})
}
