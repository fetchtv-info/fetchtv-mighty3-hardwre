package main

import (
	"context"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// Boot-time outbound requests wait here until the network is usable. The
// vendor's boot hook starts hdfrd before DHCP/DNS is necessarily ready (the
// first requests fail with "lookup ... on [::1]:53: connection refused") and
// the box clock is still 1970 until SNTP succeeds, which makes HTTPS CA
// validation fail as well. Callers in background goroutines wait here instead
// of logging a permanent-looking failure on the first attempt.
const (
	netWaitTimeoutDefault = 4 * time.Minute
)

var netWaitPoll = time.Second

// netReadyFunc and clockReadyFunc are replaceable in tests.
var (
	netReadyFunc   = defaultNetworkReady
	clockReadyFunc = func() bool { return !clockIsBogus() }
)

// networkReachable checks for a non-loopback interface address and working DNS.
func defaultNetworkReady() bool {
	ifaces, err := net.Interfaces()
	if err != nil {
		return false
	}
	haveAddr := false
	for _, ifc := range ifaces {
		if ifc.Flags&net.FlagUp == 0 || ifc.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := ifc.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			var ip net.IP
			switch v := a.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip == nil || ip.IsLoopback() || ip.IsUnspecified() || ip.IsLinkLocalUnicast() {
				continue
			}
			haveAddr = true
			break
		}
		if haveAddr {
			break
		}
	}
	if !haveAddr || !hasDefaultRoute() {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	hosts, err := net.DefaultResolver.LookupHost(ctx, "raw.githubusercontent.com")
	return err == nil && len(hosts) > 0
}

func hasDefaultRoute() bool {
	raw, err := os.ReadFile("/proc/net/route")
	if err != nil {
		// Non-Linux test hosts: rely on the address/DNS check.
		return true
	}
	lines := strings.Split(string(raw), "\n")
	for _, line := range lines[1:] {
		f := strings.Fields(line)
		if len(f) < 8 || f[1] != "00000000" || f[7] != "00000000" {
			continue
		}
		flags, err := strconv.ParseUint(f[3], 16, 32)
		if err == nil && flags&0x1 != 0 {
			return true
		}
	}
	return false
}

// isLoopbackURL reports whether raw points at this machine (unit tests and
// local playlists must not wait for Internet).
func isLoopbackURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	h := strings.ToLower(u.Hostname())
	return h == "localhost" || h == "127.0.0.1" || h == "::1"
}

// internetWaitState reports (ready, reason). Both the network and a plausible
// clock are required because the feeds are HTTPS.
func internetWaitState() (bool, string) {
	if !netReadyFunc() {
		return false, "no network/DNS yet"
	}
	if !clockReadyFunc() {
		return false, "network up, waiting for clock sync"
	}
	return true, ""
}

// waitForInternet blocks until network+DNS and a plausible clock are available,
// polling once a second up to timeout. It logs only when it actually waits.
func waitForInternet(label string, log *Logger, timeout time.Duration) bool {
	if timeout <= 0 {
		timeout = netWaitTimeoutDefault
	}
	start := time.Now()
	waiting := false
	lastReason := ""
	for {
		ok, why := internetWaitState()
		if ok {
			if waiting && log != nil {
				log.Printf("%s: network ready after %s", label, time.Since(start).Round(time.Second))
			}
			return true
		}
		if why != lastReason {
			lastReason = why
		}
		if !waiting && log != nil {
			log.Printf("%s: waiting for network (%s)", label, why)
			waiting = true
		}
		if time.Since(start) >= timeout {
			if log != nil {
				log.Printf("%s: network still unavailable after %s (%s)", label, timeout, lastReason)
			}
			return false
		}
		time.Sleep(netWaitPoll)
	}
}
