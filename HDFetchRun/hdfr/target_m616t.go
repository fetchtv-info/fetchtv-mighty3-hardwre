//go:build !m605t

package main

import (
	"fmt"
	"os/exec"
)

// FetchTV M616T (gen3): 4 tuners; module 1 belongs to the vendor live view.
const (
	tunerCount            = 3 // honest: 4 tuners, 1 left for live TV on the box
	signalTuner           = 4 // modules 2-4 are the session slots; sweep takes the last
	platformName          = "M616T"
	userAgent             = "HDFR/0.9 (FetchTV M616T)"
	usesNxserverHook      = true
	targetID              = "m616t"
	allowsUntaggedBundles = true
)

// runtime files a bundle must contain for install.sh to work.
var updateRequired = []string{"hdfrd", "install.sh", "nxserver", "app.js", "index.html", "ui.css", "hls-1.2.0.min.js"}

// hdpumpCommand launches the sidecar through the vendor glibc loader, the way
// the gen3 image's own binaries are started.
func hdpumpCommand(bin, port, warm string) *exec.Cmd {
	return exec.Command("/lib/ld-linux-armhf.so.3",
		"--library-path", "/lib:/usr/local/lib:/home/hybroad/lib",
		bin, "--serve", port, "--warm", warm)
}

// homepageFor returns the URL the box's browser loads. It is loopback on
// purpose: the wrapper runs before DHCP completes, so any address-based URL
// would be empty or stale at boot. It points at /ui/ because "/" is the
// transport stream (see hdhr.go).
func homepageFor(port int) string {
	return fmt.Sprintf("http://127.0.0.1:%d/ui/", port)
}
