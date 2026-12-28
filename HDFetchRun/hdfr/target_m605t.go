//go:build m605t

package main

import "os/exec"

// FetchTV M605T (gen2): 3 tuners; module 1 belongs to the vendor live view.
// The sidecar has two session slots (modules 2-3) and the signal sweep uses
// the last one, skipping a sweep while a viewer holds it.
const (
	tunerCount            = 2
	signalTuner           = 3
	platformName          = "M605T"
	userAgent             = "HDFR/0.9 (FetchTV M605T)"
	usesNxserverHook      = false
	targetID              = "m605t"
	allowsUntaggedBundles = false
)

// runtime files a bundle must contain for install.sh to work. The gen2 boot
// rein points the browser at boot.html, which starts hdfrd through the takin
// bridge; there is no nxserver launcher to replace on this box.
var updateRequired = []string{"hdfrd", "install.sh", "boot.html", "boot.sh", "app.js", "index.html", "ui.css", "hls-1.2.0.min.js"}

// hdpumpCommand launches the gen2 sidecar directly: it is a normal MIPS/uClibc
// executable with /lib/ld-uClibc.so.0 as its interpreter, and it dlopen()s the
// vendor libraries from /home/hybroad/lib by absolute path.
func hdpumpCommand(bin, port, warm string) *exec.Cmd {
	// The gen2 vendor timeshift player needs the second tuner/playpump free on
	// resume; a warm hdpump session holds it and leaves pause/resume wedged
	// (nexus playpump errors). Never keep a warm session on this target.
	return exec.Command(bin, "--serve", port, "--warm", "0")
}

// homepageFor points the gen2 browser at the persistent bootstrap page. That
// page loads on every boot, starts the daemon and then navigates to the HTTP
// UI. It cannot be the HTTP URL directly: on gen2 the daemon is not started by
// a vendor launcher, so something has to run before the first HTTP request.
func homepageFor(port int) string {
	return "file:///root/HDFR/boot.html"
}
