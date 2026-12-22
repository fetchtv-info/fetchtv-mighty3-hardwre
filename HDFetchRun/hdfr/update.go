package main

// Software updates from the admin page.
//
// The release artifact is dist/hdfr-bundle-<version>.tar.gz, made by
// tools/make_bundle.py: a flat tarball of the runtime files plus manifest.json
// (per-file md5/size/mode) and MANIFEST.md5. Nothing here changes that format -
// this file only reads it, checks it against its own manifest, unpacks it into a
// staging directory and hands that directory to the bundle's own install.sh with
// HDFI_NOREBOOT=1. The operator decides when to reboot; until then the running
// daemon is still the old one, because install.sh swaps files with mv and a
// running binary keeps its deleted inode.
//
// Trust: the manifest proves the bundle is internally consistent, not that it is
// ours. The admin page is a LAN surface, and every POST here must carry the
// device id (X-HDFR), which a cross-site request cannot set without a CORS
// preflight this server never grants.

import (
	"archive/tar"
	"compress/gzip"
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	bundleMaxBytes = 64 << 20 // a bundle is ~3.5 MB; refuse anything absurd
	updateFormats  = 2
	updateProjName = "hdfr"
)

// runtime files worth keeping before an update so it can be undone.
var rollbackFiles = []string{"hdfrd", "hdpump", "app.js", "index.html", "ui.css", "config.json"}

type bundleFile struct {
	MD5  string `json:"md5"`
	Size int64  `json:"size"`
	Mode string `json:"mode"`
	From string `json:"from"`
}

type bundleManifest struct {
	Format    int                   `json:"format"`
	Project   string                `json:"project"`
	Target    string                `json:"target,omitempty"`
	Version   string                `json:"version"`
	BuiltUTC  string                `json:"built_utc"`
	Firmware  string                `json:"firmware"`
	Kernel    string                `json:"kernel"`
	ABIHeader string                `json:"abi_header"`
	Files     map[string]bundleFile `json:"files"`
}

type checkFile struct {
	Name string `json:"name"`
	MD5  string `json:"md5"`
	Size int64  `json:"size"`
	Exec bool   `json:"exec"`
	OK   bool   `json:"ok"`
	Note string `json:"note,omitempty"`
}

// bundleCheck is what an uploaded bundle turned out to be.
type bundleCheck struct {
	File      string         `json:"file"`
	Size      int64          `json:"size"`
	SHA256    string         `json:"sha256"`
	Manifest  bundleManifest `json:"manifest"`
	Files     []checkFile    `json:"files"`
	TotalSize int64          `json:"total_size"`
	Extra     []string       `json:"extra,omitempty"`    // members not in the manifest
	Missing   []string       `json:"missing,omitempty"`  // required files absent
	Problem   string         `json:"problem,omitempty"`  // non-empty: not installable
	Warnings  []string       `json:"warnings,omitempty"` // installable, but worth knowing
	Stage     string         `json:"-"`
	At        time.Time      `json:"at"`
}

type backupInfo struct {
	ID      string    `json:"id"`      // directory name: what a restore is asked for
	Seq     int       `json:"seq"`     // order of the backup, independent of the clock
	Version string    `json:"version"` // the build that was running
	At      time.Time `json:"at"`
	Files   []string  `json:"files"`   // what a restore puts back
	OnDisk  int       `json:"on_disk"` // everything the directory holds
	Dir     string    `json:"-"`
}

// maxBackups is how many pre-update states are kept. The copies live on the USB
// disk (223 GB free), but a long series of test installs should not turn into a
// library nobody reads.
const maxBackups = 5

// updateStore holds the one upload that is being considered and the state of the
// install that may be running. One at a time: two installers writing the same
// files would be indistinguishable from corruption.
type updateStore struct {
	mu       sync.Mutex
	check    *bundleCheck
	busy     bool
	done     bool
	ok       bool
	message  string
	started  time.Time
	progress string // file install.sh appends stage lines to
	log      string // combined output of install.sh
}

var updates = &updateStore{}

// updatesRoot is tmpfs: /root is a 240 MB partition with ~16 MB free, and the
// upload plus its extraction is 12 MB before anything is installed. /tmp is also
// the right place for a half-finished upload - it cannot survive a power cut and
// masquerade as a bundle.
func (h *hdhr) updatesRoot() string { return filepath.Join(os.TempDir(), "hdfr-update") }

// backupsDir is the external disk when there is one: a rollback copy of the
// runtime files is ~8 MB, which the root partition cannot afford on top of a
// working install. Falls back to /root when no USB disk is mounted (the caller
// checks free space before using it).
func (h *hdhr) backupsDir() string {
	for _, disk := range []string{"/mnt/usb1", "/mnt/usb2"} {
		if fi, err := os.Stat(filepath.Join(disk, "PVR")); err == nil && fi.IsDir() {
			return filepath.Join(disk, "HDFR-backups")
		}
	}
	return filepath.Join(h.root, "backup", "versions")
}

// freeBytes reports the space available to root on the filesystem holding path.
// The root partition is 100% "used" by df because of reserved blocks, so a plain
// df check would refuse an update that in fact fits.
func freeBytes(path string) (int64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, err
	}
	return int64(st.Bavail) * int64(st.Bsize), nil
}

// spaceFor is the smallest free space worth starting a step with: room for the
// working copy plus a margin, so a full filesystem fails the check rather than a
// half-written file.
func spaceFor(dir string, need int64) error {
	// The directory may not exist yet (first backup on a fresh disk); statfs needs
	// a path that does, so create it rather than fail with ENOENT.
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	have, err := freeBytes(dir)
	if err != nil {
		return err
	}
	if have < need {
		return fmt.Errorf("needs %d MB free on %s, %d MB available", need>>20, dir, have>>20)
	}
	return nil
}

// ---------- incoming bundle: verify and unpack -------------------------

// inspectBundle unpacks a bundle into stage while checking every member against
// the manifest it carries. Any mismatch leaves Problem set and the stage deleted:
// a bundle that fails here is never handed to install.sh.
func inspectBundle(bundlePath, stage string, runningVersion string) *bundleCheck {
	c := &bundleCheck{File: filepath.Base(bundlePath), Stage: stage, At: time.Now()}

	if st, err := os.Stat(bundlePath); err == nil {
		c.Size = st.Size()
	}
	if raw, err := os.ReadFile(bundlePath); err == nil {
		sum := sha256.Sum256(raw)
		c.SHA256 = hex.EncodeToString(sum[:])
	}

	_ = os.RemoveAll(stage)
	if err := os.MkdirAll(stage, 0o755); err != nil {
		c.Problem = "cannot create the staging directory: " + err.Error()
		return c
	}

	f, err := os.Open(bundlePath)
	if err != nil {
		c.Problem = "cannot read the upload: " + err.Error()
		return c
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		c.Problem = "not a gzip file: " + err.Error()
		return c
	}
	defer gz.Close()
	tr := tar.NewReader(gz)

	var manifestRaw []byte
	seen := map[string]bool{}
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			c.Problem = "damaged tarball: " + err.Error()
			_ = os.RemoveAll(stage)
			return c
		}
		name := hdr.Name
		if name == "" || name == "." {
			continue
		}
		// Flat archive of plain files only: no directories, no paths, no links.
		if strings.ContainsAny(name, "/\\") || name == ".." || hdr.Typeflag != tar.TypeReg {
			c.Problem = fmt.Sprintf("refusing %q: the bundle must be flat, plain files", name)
			_ = os.RemoveAll(stage)
			return c
		}
		if seen[name] {
			c.Problem = fmt.Sprintf("refusing %q: appears twice", name)
			_ = os.RemoveAll(stage)
			return c
		}
		seen[name] = true

		if name == "manifest.json" {
			manifestRaw, err = io.ReadAll(io.LimitReader(tr, 4<<20))
			if err != nil {
				c.Problem = "cannot read manifest.json: " + err.Error()
				_ = os.RemoveAll(stage)
				return c
			}
			continue
		}
		if name == "MANIFEST.md5" {
			_, _ = io.Copy(io.Discard, tr)
			continue
		}

		mode := os.FileMode(0o644)
		if strings.HasSuffix(name, ".sh") || name == "nxserver" || name == "hdfrd" || name == "hdpump" {
			mode = 0o755
		}
		dst, err := os.OpenFile(filepath.Join(stage, name), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, mode)
		if err != nil {
			c.Problem = "cannot write " + name + ": " + err.Error()
			_ = os.RemoveAll(stage)
			return c
		}
		if _, err := io.Copy(dst, tr); err != nil {
			dst.Close()
			c.Problem = "cannot write " + name + ": " + err.Error()
			_ = os.RemoveAll(stage)
			return c
		}
		dst.Close()
	}

	if len(manifestRaw) == 0 {
		c.Problem = "no manifest.json in the bundle"
		_ = os.RemoveAll(stage)
		return c
	}
	if err := json.Unmarshal(manifestRaw, &c.Manifest); err != nil {
		c.Problem = "manifest.json is not valid JSON: " + err.Error()
		_ = os.RemoveAll(stage)
		return c
	}
	m := c.Manifest
	if m.Format != updateFormats {
		c.Problem = fmt.Sprintf("bundle format %d, this build reads %d - make the bundle with a matching make_bundle.py", m.Format, updateFormats)
	}
	if m.Project != updateProjName {
		c.Problem = fmt.Sprintf("this is a %q bundle, not %q", m.Project, updateProjName)
	}
	if m.Version == "" {
		c.Problem = "the manifest has no version"
	}
	if m.Target != "" && m.Target != targetID {
		c.Problem = fmt.Sprintf("bundle is for %s, this build is %s", m.Target, targetID)
	}
	if m.Target == "" && !allowsUntaggedBundles {
		c.Problem = "the bundle has no target - make it with tools/make_bundle.py --target " + targetID
	}
	if c.Problem != "" {
		_ = os.RemoveAll(stage)
		return c
	}

	// Every file the manifest names, checked on disk.
	names := make([]string, 0, len(m.Files))
	for n := range m.Files {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		want := m.Files[n]
		got := filepath.Join(stage, n)
		fi, err := os.Stat(got)
		if err != nil {
			c.Problem = fmt.Sprintf("%s is in the manifest but not in the tarball", n)
			continue
		}
		sum, err := md5File(got)
		if err != nil {
			c.Problem = fmt.Sprintf("%s cannot be read: %v", n, err)
			continue
		}
		f := checkFile{Name: n, MD5: sum, Size: fi.Size(), Exec: want.Mode == "0755", OK: true}
		if sum != want.MD5 {
			f.OK, f.Note = false, "md5 mismatch"
			if c.Problem == "" {
				c.Problem = fmt.Sprintf("%s does not match its manifest (%s != %s)", n, sum[:12], want.MD5[:12])
			}
		}
		if want.Size != 0 && fi.Size() != want.Size {
			f.OK, f.Note = false, "size mismatch"
			if c.Problem == "" {
				c.Problem = fmt.Sprintf("%s is %d bytes, the manifest says %d", n, fi.Size(), want.Size)
			}
		}
		c.Files = append(c.Files, f)
		c.TotalSize += fi.Size()
	}

	for _, n := range updateRequired {
		if _, ok := m.Files[n]; !ok {
			c.Missing = append(c.Missing, n)
		}
	}
	if len(c.Missing) > 0 && c.Problem == "" {
		c.Problem = "bundle is incomplete: missing " + strings.Join(c.Missing, ", ")
	}
	// Members the manifest does not describe are refused rather than ignored: a
	// file that arrives without a checksum has not been verified.
	for name := range seen {
		if name == "manifest.json" || name == "MANIFEST.md5" {
			continue
		}
		if _, ok := m.Files[name]; !ok {
			c.Extra = append(c.Extra, name)
		}
	}
	if len(c.Extra) > 0 && c.Problem == "" {
		sort.Strings(c.Extra)
		c.Problem = "tarball carries files the manifest does not describe: " + strings.Join(c.Extra, ", ")
	}

	if c.Problem != "" {
		_ = os.RemoveAll(stage)
	}

	// The bundle carries its own install.sh, so an older bundle behaves the way
	// installers used to: it rewrites the boot hook (remounting /usr) and, on an
	// older one, reboots at the end. Neither is visible in the manifest - say so
	// before the install rather than after.
	if script, err := os.ReadFile(filepath.Join(stage, "install.sh")); err == nil {
		text := string(script)
		if usesNxserverHook && !strings.Contains(text, "hook_unchanged") {
			c.Warnings = append(c.Warnings,
				"this bundle predates the boot-hook guard: its install.sh rewrites /usr/local/bin/nxserver (the hook content is unchanged, but it remounts /usr read-write to do it)")
		}
		if !strings.Contains(text, "HDFI_NOREBOOT") {
			c.Warnings = append(c.Warnings,
				"this bundle predates HDFI_NOREBOOT: its install.sh reboots the box when it finishes")
		}
	}

	// Advisory only: the box can install a different version in either direction.
	if c.Problem == "" && m.Version == runningVersion {
		c.Files = append(c.Files, checkFile{Name: "", OK: true, Note: "same version as the one running"})
	}
	return c
}

func md5File(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	d := md5.New()
	if _, err := io.Copy(d, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(d.Sum(nil)), nil
}

// ---------- backups ----------------------------------------------------

// snapshotCurrent copies the running files aside under their version, so the
// previous build can be put back from the page without a bundle in hand.
func (h *hdhr) snapshotCurrent() (*backupInfo, error) {
	// Identified by a sequence number rather than a timestamp: this box has no RTC,
	// so before NTP answers the clock reads 1970 and every backup would collide on
	// the same name. Reinstalling the same version must not overwrite the state it
	// replaced, and a counter guarantees that whether or not time is ticking.
	at := time.Now()
	seq := 1
	for {
		if _, err := os.Stat(filepath.Join(h.backupsDir(),
			fmt.Sprintf("%s-%d", version, seq))); os.IsNotExist(err) {
			break
		}
		seq++
	}
	id := fmt.Sprintf("%s-%d", version, seq)
	dir := filepath.Join(h.backupsDir(), id)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	info := &backupInfo{ID: id, Seq: seq, Version: version, At: at, Dir: dir}
	for _, name := range rollbackFiles {
		src := filepath.Join(h.root, name)
		if _, err := os.Stat(src); err != nil {
			continue
		}
		if err := copyFileKeepMode(src, filepath.Join(dir, name)); err != nil {
			return nil, fmt.Errorf("backup %s: %w", name, err)
		}
		info.Files = append(info.Files, name)
	}
	// Keep the bundle's install.sh with the backup: restoring the boot hook is not
	// part of a rollback (updates no longer touch it), but a console recovery can
	// still use it.
	if raw, err := os.ReadFile(filepath.Join(h.root, "install.sh")); err == nil {
		_ = os.WriteFile(filepath.Join(dir, "install.sh"), raw, 0o755)
	}
	b, _ := json.MarshalIndent(info, "", " ")
	_ = os.WriteFile(filepath.Join(dir, "backup.json"), b, 0o644)
	h.pruneBackups()
	return info, nil
}

// pruneBackups keeps the newest maxBackups directories and removes the rest. It is
// called after a snapshot, so a failed install always leaves at least one usable
// previous state.
func (h *hdhr) pruneBackups() []string {
	list := h.listBackups()
	var removed []string
	for i, b := range list {
		if i < maxBackups {
			continue
		}
		if err := os.RemoveAll(b.Dir); err == nil {
			removed = append(removed, b.ID)
			if h.log != nil {
				h.log.Printf("update: removed old backup %s (keeping %d)", b.ID, maxBackups)
			}
		}
	}
	return removed
}

func (h *hdhr) listBackups() []backupInfo {
	entries, err := os.ReadDir(h.backupsDir())
	if err != nil {
		return nil
	}
	out := []backupInfo{}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		dir := filepath.Join(h.backupsDir(), e.Name())
		info := backupInfo{ID: e.Name(), Version: e.Name(), Dir: dir}
		if raw, err := os.ReadFile(filepath.Join(dir, "backup.json")); err == nil {
			_ = json.Unmarshal(raw, &info)
		}
		if info.Seq == 0 {
			info.Seq = backupSeq(e.Name())
		}
		info.ID, info.Dir = e.Name(), dir
		if info.At.IsZero() {
			if fi, err := os.Stat(dir); err == nil {
				info.At = fi.ModTime()
			}
		}
		// Count what is really there: the directory also holds backup.json and the
		// install.sh the backup was taken with, which a restore does not write back.
		if entries, err := os.ReadDir(dir); err == nil {
			for _, e := range entries {
				if !e.IsDir() {
					info.OnDisk++
				}
			}
		}
		out = append(out, info)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Seq > out[j].Seq })
	return out
}

// backupSeq is the number in "<version>-<n>". Older builds named directories with a
// timestamp ("0.9.1-20261209-080719") or the bare version; both read as 0 so they
// sort as the oldest and are the first to be pruned.
func backupSeq(id string) int {
	i := strings.LastIndex(id, "-")
	if i < 0 {
		return 0
	}
	tail := id[i+1:]
	if len(tail) >= 6 { // a timestamp fragment, not a counter
		return 0
	}
	n, err := strconv.Atoi(tail)
	if err != nil {
		return 0
	}
	return n
}

func copyFileKeepMode(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	st, err := in.Stat()
	if err != nil {
		return err
	}
	tmp := dst + ".new"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, st.Mode().Perm())
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		os.Remove(tmp)
		return err
	}
	if err := out.Close(); err != nil {
		os.Remove(tmp)
		return err
	}
	if err := os.Chmod(tmp, st.Mode().Perm()); err != nil {
		os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, dst)
}

// ---------- install ----------------------------------------------------

// makeRoomForInstall frees the space an install needs. The /root partition is
// 240 MB and already holds the guide cache (9 MB) plus the running binary, so
// copying a second hdfrd beside the old one can fail on a full box. Leftovers from
// an interrupted attempt go first, then the guide cache - it is a download that
// comes back by itself, unlike a binary.
func (h *hdhr) makeRoomForInstall(c *bundleCheck) ([]string, error) {
	var notes []string
	// Stale .new files are the debris of an install that did not finish.
	for _, n := range []string{"hdfrd.new", "hdpump.new", "app.js.new", "index.html.new", "ui.css.new"} {
		p := filepath.Join(h.root, n)
		if fi, err := os.Stat(p); err == nil {
			if err := os.Remove(p); err == nil {
				notes = append(notes, fmt.Sprintf("removed %s (%d MB from an interrupted install)", n, fi.Size()>>20))
			}
		}
	}
	// install.sh copies the new binary beside the old one and then renames it, so
	// the requirement is one binary plus a little; the partition is 240 MB with the
	// guide cache and the install on it, and a 4 MB margin refused updates that fit.
	need := int64(4 << 20)
	if fi, err := os.Stat(filepath.Join(c.Stage, "hdfrd")); err == nil {
		// A 1 MB margin was itself 150 KB too generous for a 240 MB partition that
		// already holds the binary: install.sh needs the new file beside the old one
		// and nothing else, and it fails loudly if the copy does not fit.
		need = fi.Size() + 256<<10
	}
	have, err := freeBytes(h.root)
	if err != nil {
		return notes, err
	}
	if have >= need {
		return notes, nil
	}
	guide := filepath.Join(h.root, "guide", "guide.xml")
	if fi, err := os.Stat(guide); err == nil {
		if err := os.Remove(guide); err == nil {
			notes = append(notes, fmt.Sprintf("cleared the guide cache (%d MB, it downloads again on the next refresh) to make room", fi.Size()>>20))
			if have, err = freeBytes(h.root); err != nil {
				return notes, err
			}
		}
	}
	if have < need {
		return notes, fmt.Errorf("the install needs %d MB free on /root and only %d MB can be freed - remove files from /root/HDFR and try again", need>>20, have>>20)
	}
	return notes, nil
}

// startInstall runs the bundle's own install.sh against the staged directory with
// HDFI_NOREBOOT=1. The caller decides when to reboot.
func (h *hdhr) startInstall(c *bundleCheck, notes []string) error {
	stage := c.Stage
	script := filepath.Join(stage, "install.sh")
	if _, err := os.Stat(script); err != nil {
		return fmt.Errorf("the bundle has no install.sh")
	}
	updates.mu.Lock()
	if updates.busy {
		updates.mu.Unlock()
		return fmt.Errorf("an update is already running")
	}
	progressPath := filepath.Join(h.updatesRoot(), "progress.log")
	logPath := filepath.Join(h.updatesRoot(), "install.log")
	_ = os.Remove(progressPath)
	_ = os.Remove(logPath)
	if len(notes) > 0 {
		f, _ := os.OpenFile(progressPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		for _, n := range notes {
			fmt.Fprintf(f, "note=%s\n", n)
		}
		if f != nil {
			f.Close()
		}
	}
	updates.busy, updates.done, updates.ok = true, false, false
	updates.message = "installing " + c.Manifest.Version
	updates.started = time.Now()
	updates.progress, updates.log = progressPath, logPath
	updates.mu.Unlock()

	go func() {
		logf, err := os.OpenFile(logPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
		if err != nil {
			updates.finish(false, "cannot write the install log: "+err.Error())
			return
		}
		defer logf.Close()

		cmd := exec.Command("/bin/sh", script, stage)
		// HDFI_PROGRESS is what the page polls; the bundle's install.sh appends
		// stage= lines to it, so no extra protocol is invented here.
		cmd.Env = append(os.Environ(), "HDFI_PROGRESS="+progressPath, "HDFI_NOREBOOT=1")
		cmd.Stdout, cmd.Stderr = logf, logf
		cmd.Dir = stage
		err = cmd.Run()

		if err != nil {
			updates.finish(false, "install.sh failed: "+err.Error())
			return
		}
		h.log.Printf("update: installed %s - waiting for a reboot", c.Manifest.Version)
		updates.finish(true, "installed "+c.Manifest.Version)
	}()
	return nil
}

func (s *updateStore) finish(ok bool, message string) {
	s.mu.Lock()
	s.busy, s.done, s.ok = false, true, ok
	s.message = message
	s.mu.Unlock()
}

// progressLines reads the install.sh progress file and the tail of its output.
func (s *updateStore) progressLines() []string {
	s.mu.Lock()
	progressPath, logPath, busy := s.progress, s.log, s.busy
	s.mu.Unlock()
	var lines []string
	if progressPath != "" {
		if raw, err := os.ReadFile(progressPath); err == nil {
			for _, ln := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
				if ln != "" {
					lines = append(lines, ln)
				}
			}
		}
	}
	if logPath != "" {
		if raw, err := os.ReadFile(logPath); err == nil {
			text := strings.TrimRight(string(raw), "\n")
			all := strings.Split(text, "\n")
			if len(all) > 40 {
				all = all[len(all)-40:]
			}
			for _, ln := range all {
				if strings.TrimSpace(ln) != "" {
					lines = append(lines, "· "+ln)
				}
			}
		}
	}
	_ = busy
	return lines
}

// restoreBackup puts the files of a previous version back and reports what it did.
// Only /root is touched: an update no longer rewrites the boot hook, so undoing one
// does not need to either.
func (h *hdhr) restoreBackup(dir string) ([]string, error) {
	var done []string
	for _, name := range rollbackFiles {
		src := filepath.Join(dir, name)
		if _, err := os.Stat(src); err != nil {
			continue
		}
		if err := copyFileKeepMode(src, filepath.Join(h.root, name)); err != nil {
			return done, fmt.Errorf("%s: %w", name, err)
		}
		done = append(done, name)
	}
	return done, nil
}

// ---------- HTTP -------------------------------------------------------

// needDevice rejects a POST that does not carry this daemon's device id in X-HDFR.
// A page served from another origin cannot add that header without a preflight
// this server never answers, which keeps a stray tab from installing files.
func (h *hdhr) needDevice(w http.ResponseWriter, r *http.Request) bool {
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return false
	}
	if r.Header.Get("X-HDFR") != h.cfg().DeviceID {
		http.Error(w, "missing device id", http.StatusForbidden)
		return false
	}
	return true
}

func (h *hdhr) handleUpdateState(w http.ResponseWriter, r *http.Request) {
	updates.mu.Lock()
	c := updates.check
	busy, done, ok, msg := updates.busy, updates.done, updates.ok, updates.message
	updates.mu.Unlock()
	out := map[string]any{
		"running":    version,
		"busy":       busy,
		"done":       done,
		"ok":         ok,
		"message":    msg,
		"bundle":     c,
		"backups":    h.listBackups(),
		"backup_dir": h.backupsDir(),
		"progress":   updates.progressLines(),
	}
	if done {
		out["log"] = tailFile(updates.log, 40)
	}
	writeJSON(w, out)
}

func tailFile(path string, n int) []string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	lines := strings.Split(strings.TrimRight(string(raw), "\n"), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return lines
}

func (h *hdhr) handleUpdateUpload(w http.ResponseWriter, r *http.Request) {
	if !h.needDevice(w, r) {
		return
	}
	updates.mu.Lock()
	busy := updates.busy
	updates.mu.Unlock()
	if busy {
		http.Error(w, "an update is already running", http.StatusConflict)
		return
	}
	_ = os.RemoveAll(h.updatesRoot())
	_ = os.MkdirAll(h.updatesRoot(), 0o755)
	// /tmp is 648 MB on this box; 48 MB is four times the largest bundle seen.
	if err := spaceFor(h.updatesRoot(), 48<<20); err != nil {
		http.Error(w, "not enough room to unpack a bundle: "+err.Error(), http.StatusInsufficientStorage)
		return
	}
	tmp := filepath.Join(h.updatesRoot(), "upload.tar.gz.part")
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
	if err != nil {
		http.Error(w, "cannot write the upload: "+err.Error(), http.StatusInternalServerError)
		return
	}
	n, err := io.Copy(f, io.LimitReader(r.Body, bundleMaxBytes+1))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(tmp)
		http.Error(w, "upload failed: "+err.Error(), http.StatusInternalServerError)
		return
	}
	if n > bundleMaxBytes {
		os.Remove(tmp)
		http.Error(w, "that file is too large to be a bundle", http.StatusRequestEntityTooLarge)
		return
	}
	final := filepath.Join(h.updatesRoot(), "upload.tar.gz")
	if err := os.Rename(tmp, final); err != nil {
		http.Error(w, "cannot keep the upload: "+err.Error(), http.StatusInternalServerError)
		return
	}
	stage := filepath.Join(h.updatesRoot(), "stage")
	c := inspectBundle(final, stage, version)
	updates.mu.Lock()
	updates.check = c
	updates.done, updates.ok, updates.message = false, false, ""
	updates.mu.Unlock()
	if c.Problem != "" {
		h.log.Printf("update: rejected %s: %s", c.File, c.Problem)
	} else {
		h.log.Printf("update: %s %s verified (%d files, %d bytes)", c.File, c.Manifest.Version, len(c.Files), c.TotalSize)
	}
	writeJSON(w, c)
}

func (h *hdhr) handleUpdateInstall(w http.ResponseWriter, r *http.Request) {
	if !h.needDevice(w, r) {
		return
	}
	updates.mu.Lock()
	c := updates.check
	updates.mu.Unlock()
	if c == nil || c.Problem != "" {
		http.Error(w, "no verified bundle to install", http.StatusConflict)
		return
	}
	// Back up the running build before anything is replaced. A failure here stops
	// the update: without a backup there is no undo.
	if err := spaceFor(h.backupsDir(), 24<<20); err != nil {
		http.Error(w, "not enough room for a rollback copy: "+err.Error(), http.StatusInsufficientStorage)
		return
	}
	if _, err := h.snapshotCurrent(); err != nil {
		http.Error(w, "cannot back up the current build: "+err.Error(), http.StatusInternalServerError)
		return
	}
	notes, err := h.makeRoomForInstall(c)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInsufficientStorage)
		return
	}
	for _, n := range notes {
		h.log.Printf("update: %s", n)
	}
	if err := h.startInstall(c, notes); err != nil {
		http.Error(w, err.Error(), http.StatusConflict)
		return
	}
	writeJSON(w, map[string]any{"started": true, "version": c.Manifest.Version})
}

func (h *hdhr) handleUpdateRollback(w http.ResponseWriter, r *http.Request) {
	if !h.needDevice(w, r) {
		return
	}
	updates.mu.Lock()
	busy := updates.busy
	updates.mu.Unlock()
	if busy {
		http.Error(w, "an update is already running", http.StatusConflict)
		return
	}
	v := r.URL.Query().Get("version")
	if v == "" || v == "." || v == ".." || strings.ContainsAny(v, "/\\") {
		http.Error(w, "version= required", http.StatusBadRequest)
		return
	}
	dir := filepath.Join(h.backupsDir(), v)
	if _, err := os.Stat(dir); err != nil {
		http.Error(w, "no backup of "+v, http.StatusNotFound)
		return
	}
	done, err := h.restoreBackup(dir)
	if err != nil {
		http.Error(w, "restore failed: "+err.Error(), http.StatusInternalServerError)
		return
	}
	shown := v
	if raw, err := os.ReadFile(filepath.Join(dir, "backup.json")); err == nil {
		var b backupInfo
		if json.Unmarshal(raw, &b) == nil && b.Version != "" {
			shown = b.Version
		}
	}
	h.log.Printf("update: restored %s from backup %s (%s) - reboot to run it", shown, v, strings.Join(done, ", "))
	updates.mu.Lock()
	updates.done, updates.ok = true, true
	updates.message = "restored " + shown
	updates.mu.Unlock()
	writeJSON(w, map[string]any{"restored": shown, "backup": v, "files": done,
		"note": "reboot to run the restored build"})
}

var _ = strconv.Itoa
