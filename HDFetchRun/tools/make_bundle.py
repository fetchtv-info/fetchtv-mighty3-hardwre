#!/usr/bin/env python3
"""Assemble the release tarball an installer feeds to a box.

This belongs to hdfr, not to any installer: the tarball *is* hdfr's release
artifact, and everything in it comes from this repo. An installer only needs to
carry the bytes and serve them.

Every file in build/hdfr/ goes in, plus build/recpump/hdpump. The boot scripts
in hdfr/boot/ then OVERRIDE their copies: build/hdfr/* is a snapshot taken by
build.py, and the source can be newer (it was, the first time this ran - the
snapshot predated the HDFI_PROGRESS change and would have shipped a script that
reported nothing).

The bundle is self-describing. manifest.json lists every member with its md5 and
carries hdfr/vendor/fingerprints.json plus nexus-abi.h, so an installer can gate
on the vendor files and diff a recovered `play` without hdfr source in reach.

    python3 tools/make_bundle.py                      # M616T: dist/hdfr-bundle-<VERSION>.tar.gz
    python3 tools/make_bundle.py --target m605t       # M605T: dist/hdfr-bundle-m605t-<VERSION>.tar.gz
    python3 tools/make_bundle.py --out /tmp/x.tar.gz  # explicit name wins
"""
import argparse
import datetime
import gzip
import hashlib
import io
import json
import os
import subprocess
import sys
import tarfile
from pathlib import Path

FORMAT = 2

# Per-target layout. The default M616T keeps the original build/ paths and file
# set; the M605T stages under build/m605t/ and uses the ramfs-aware boot page
# (boot.html + boot.sh) instead of the gen3 nxserver launcher hook.
TARGETS = {
    "m616t": {
        "build": "build",
        "boot": "hdfr/boot",
        "vendor": "hdfr/vendor",
        "boot_override": ["install.sh", "uninstall.sh", "nxserver", "harden-localrc.sh"],
        "exec": {"install.sh", "uninstall.sh", "nxserver", "harden-localrc.sh", "hdfrd", "hdpump"},
        "required": ["hdfrd", "install.sh", "nxserver", "app.js", "index.html", "ui.css", "hls-1.2.0.min.js"],
        "suffix": "",
    },
    "m605t": {
        "build": "build/m605t",
        "boot": "hdfr/boot/m605t",
        "vendor": "hdfr/vendor/m605t",
        "boot_override": ["install.sh", "uninstall.sh", "boot.html", "boot.sh"],
        "exec": {"install.sh", "uninstall.sh", "boot.sh", "hdfrd", "hdpump"},
        "required": ["hdfrd", "install.sh", "boot.html", "boot.sh", "app.js", "index.html", "ui.css", "hls-1.2.0.min.js"],
        "suffix": "-m605t",
    },
}


def commit_time(repo):
    """HEAD's commit date, or VERSION's mtime when this is not a git checkout."""
    try:
        out = subprocess.run(["git", "-C", str(repo), "log", "-1", "--format=%cI"],
                             capture_output=True, text=True, timeout=10)
        if out.returncode == 0 and out.stdout.strip():
            return out.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        pass
    stamp = datetime.datetime.fromtimestamp((repo / "VERSION").stat().st_mtime,
                                            datetime.timezone.utc)
    return stamp.replace(microsecond=0).isoformat()


def sha256_bytes(raw):
    return hashlib.sha256(raw).hexdigest()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", default=os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                    help="hdfr checkout (default: the repo this script lives in)")
    ap.add_argument("--target", choices=sorted(TARGETS), default="m616t",
                    help="device generation to bundle (default: m616t)")
    ap.add_argument("--out", default=None,
                    help="default: dist/hdfr-bundle[-m605t]-<VERSION>.tar.gz")
    args = ap.parse_args()
    spec = TARGETS[args.target]
    build_root = spec["build"]

    repo = Path(args.repo)
    build = repo / build_root / "hdfr"
    recpump = repo / build_root / "recpump" / "hdpump"
    boot = repo / spec["boot"]
    vendor = repo / spec["vendor"]
    if not build.is_dir():
        sys.exit("no %s - run build.py --target %s first" % (build, args.target))
    if not recpump.exists():
        sys.exit("no %s - run build.py --target %s first" % (recpump, args.target))

    version = (repo / "VERSION").read_text().strip() if (repo / "VERSION").exists() else "unknown"
    # The name carries the version and target, so two builds never collide in
    # dist/ and a tarball on a USB stick says what it is without opening it.
    if not args.out:
        args.out = str(repo / "dist" / ("hdfr-bundle%s-%s.tar.gz" % (spec["suffix"], version)))

    chosen = {}
    for p in sorted(build.iterdir()):
        if p.is_file():
            chosen[p.name] = (f"{build_root}/hdfr", p)
    chosen["hdpump"] = (f"{build_root}/recpump", recpump)
    for name in spec["boot_override"]:
        p = boot / name
        if p.exists():
            chosen[name] = (spec["boot"], p)
    # Sidecars the installer reads rather than parses out of source.
    for name in ("fingerprints.json", "nexus-abi.h"):
        p = vendor / name
        if p.exists():
            chosen[name] = (spec["vendor"], p)

    required = spec["required"]
    missing = [n for n in required if n not in chosen]
    if missing:
        sys.exit("bundle incomplete, missing: %s" % ", ".join(missing))

    # A stale snapshot install.sh has no HDFI_PROGRESS, and the install then runs
    # silently - which reads as a hang. Refuse to build that bundle.
    inst = chosen["install.sh"][1].read_text()
    if "HDFI_PROGRESS" not in inst:
        sys.exit("install.sh in the bundle has no HDFI_PROGRESS (stale copy from "
                 "%s) - the install would run silently" % chosen["install.sh"][0])

    # A stale hdfrd is the one thing this script cannot detect from content: the
    # binary is staged by build.py and shipped as-is, so an old snapshot installs
    # an old hdfrd without complaint.
    hdfrd = chosen["hdfrd"][1]
    # hdfrd is Go: only .go sources (not tests, not the boot scripts) can make it
    # stale. Boot scripts change on their own schedule and are taken from source.
    newest = max((q.stat().st_mtime for q in (repo / "hdfr").rglob("*.go")
                  if q.is_file() and not q.name.endswith("_test.go")), default=0)
    if newest and hdfrd.stat().st_mtime < newest:
        print("warning: %s/hdfr/hdfrd is older than the sources - run build.py first" % build_root,
              file=sys.stderr)

    files, members = {}, {}
    for name in sorted(chosen):
        raw = chosen[name][1].read_bytes()
        members[name] = raw
        files[name] = {"md5": hashlib.md5(raw).hexdigest(), "size": len(raw),
                       "mode": "0755" if name in spec["exec"] else "0644",
                       "from": chosen[name][0]}

    fp = {}
    if "fingerprints.json" in members:
        try:
            fp = json.loads(members["fingerprints.json"])
        except ValueError as exc:
            sys.exit("hdfr/vendor/fingerprints.json is not valid JSON: %s" % exc)

    manifest = {
        "format": FORMAT,
        "project": "hdfr",
        "target": args.target,
        "version": version,
        # The commit date, not "now": otherwise two builds of the same tree
        # differ in the manifest and the md5 stops meaning anything.
        "built_utc": commit_time(repo),
        "firmware": fp.get("firmware"),
        "kernel": fp.get("kernel"),
        "files": files,
        "fingerprints": fp.get("files", {}),
        "abi_header": "nexus-abi.h" if "nexus-abi.h" in members else None,
    }
    members["manifest.json"] = json.dumps(manifest, indent=2, sort_keys=True).encode() + b"\n"
    members["MANIFEST.md5"] = ("\n".join("%s  %s" % (files[n]["md5"], n)
                                        for n in sorted(files)) + "\n").encode()

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    # Reproducible: same inputs must give the same md5, so a published hash can
    # be checked against a rebuild. Gzip records a timestamp by default.
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tar:
        for name in sorted(members):
            raw = members[name]
            info = tarfile.TarInfo(name)
            info.size = len(raw)
            info.mode = 0o755 if name in spec["exec"] else 0o644
            info.uid = info.gid = 0
            info.uname = info.gname = "root"
            info.mtime = 0
            tar.addfile(info, io.BytesIO(raw))
    out.write_bytes(gzip.compress(buf.getvalue(), mtime=0, compresslevel=9))

    raw = out.read_bytes()
    print("%s  hdfr %s %s  %d bytes" % (out, version, args.target, len(raw)))
    print("   md5    %s" % hashlib.md5(raw).hexdigest())
    print("   sha256 %s" % sha256_bytes(raw))
    for name in sorted(members):
        if name in ("manifest.json", "MANIFEST.md5"):
            continue
        print("   %-20s %-12s %s" % (name, files[name]["from"], files[name]["md5"][:12]))


if __name__ == "__main__":
    main()
