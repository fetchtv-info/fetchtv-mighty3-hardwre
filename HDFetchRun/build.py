#!/usr/bin/env python3
"""Build HDFR (the daemon) and the recpump tuner sidecar for the FetchTV M616T.

Checks the build inputs, compiles both components, verifies the ARM binaries
against the vendor runtime, and stages a deployable tree in build/.

    python3 build.py            # check, build, verify
    python3 build.py --check    # preflight only, build nothing
    python3 build.py --clean    # remove build/ and exit

Environment overrides:
    CROSS_COMPILE   prefix for the ARM toolchain (default arm-linux-gnueabihf-)
    SYSROOT         extra --sysroot for an unpacked toolchain, if you need one
    GO              path to the go command (default: go from PATH)
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
VENDOR = ROOT / "vendor"
RECPUMP_DIR = ROOT / "recpump"
HDFR_DIR = ROOT / "hdfr"
BUILD = ROOT / "build"
LD_SCRIPT = ROOT / "tools" / "arm-relocations.ld"
VERIFY = ROOT / "tools" / "verify-arm.py"

# Exactly what the build needs from the device (see vendor/README.md).
VENDOR_FILES = [
    "libc.so.6",
    "libpthread.so.0",
    "libdl.so.2",
    "libm.so.6",
    "librt.so.1",
    "ld-linux-armhf.so.3",
]

GO_MIN = (1, 21)
INTERP = "/lib/ld-linux-armhf.so.3"


class Fail(Exception):
    pass


def say(msg: str) -> None:
    print(f"==> {msg}")


def run(cmd: list[str], cwd: Path | None = None, env: dict | None = None) -> str:
    printable = " ".join(str(c) for c in cmd)
    try:
        out = subprocess.run(
            [str(c) for c in cmd],
            cwd=str(cwd) if cwd else None,
            env={**os.environ, **env} if env else None,
            capture_output=True,
            text=True,
            check=False,
        )
    except FileNotFoundError:
        raise Fail(f"command not found: {cmd[0]}")
    if out.returncode != 0:
        raise Fail(f"command failed ({out.returncode}): {printable}\n{out.stderr.strip()}")
    return out.stdout


def toolchain() -> dict[str, str]:
    prefix = os.environ.get("CROSS_COMPILE", "arm-linux-gnueabihf-")
    cc = prefix + "gcc"
    if not shutil.which(cc):
        raise Fail(
            f"{cc} not found.\n"
            "  Install the ARM hard-float cross toolchain:\n"
            "    Debian/Ubuntu: sudo apt-get install build-essential gcc-arm-linux-gnueabihf\n"
            "    Fedora:        sudo dnf install gcc-arm-linux-gnu\n"
            "  On Windows run this inside WSL2 (see BUILDING.md)."
        )
    return {
        "cc": cc,
        "readelf": prefix + "readelf",
        "nm": prefix + "nm",
        "objcopy": prefix + "objcopy",
    }


def check_vendor() -> None:
    if not VENDOR.is_dir():
        VENDOR.mkdir(parents=True, exist_ok=True)
    missing = [f for f in VENDOR_FILES if not (VENDOR / f).is_file()]
    if missing:
        raise Fail(
            "missing vendor runtime files in vendor/:\n"
            + "\n".join(f"    {f}" for f in missing)
            + "\n  Copy them from a working device - see vendor/README.md."
        )


def check_go() -> str:
    go = os.environ.get("GO", "go")
    if not shutil.which(go):
        raise Fail(
            "go not found. Install Go %d.%d or newer (https://go.dev/dl/)."
            % (GO_MIN[0], GO_MIN[1])
        )
    raw = run([go, "version"])
    m = re.search(r"go(\d+)\.(\d+)", raw)
    if not m:
        raise Fail(f"could not parse `go version`: {raw.strip()}")
    have = (int(m.group(1)), int(m.group(2)))
    if have < GO_MIN:
        raise Fail(f"Go {have[0]}.{have[1]} is too old; need %d.%d+" % GO_MIN)
    return go


def version() -> str:
    f = ROOT / "VERSION"
    return f.read_text().strip() if f.is_file() else "dev"


def build_recpump(tc: dict[str, str]) -> Path:
    out_dir = BUILD / "recpump"
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / "hdpump"
    say("building recpump (C, ARMv7 hard-float, vendor glibc)")

    cmd = [
        tc["cc"],
        "-g0",
        "-U_TIME_BITS",
        "-D_TIME_BITS=32",
        "-U_FILE_OFFSET_BITS",
        "-std=c11",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-O2",
        "-ffile-prefix-map=" + str(ROOT) + "=/src",
        "-nostdlib",
        "-fno-builtin",
        "-fno-stack-protector",
        "-fno-unwind-tables",
        "-fno-asynchronous-unwind-tables",
        "-fno-pie",
        "-no-pie",
        "-marm",
        "-march=armv7-a",
        "-mfpu=vfpv3-d16",
        "-mfloat-abi=hard",
        f"-Wl,--dynamic-linker={INTERP}",
        "-Wl,--build-id=none",
        "-Wl,--no-as-needed",
        # vendor libpthread references _dl_make_stack_executable@GLIBC_PRIVATE,
        # which only the device's loader can satisfy.
        "-Wl,--allow-shlib-undefined",
    ]
    if os.environ.get("SYSROOT"):
        cmd.append("--sysroot=" + os.environ["SYSROOT"])
    if LD_SCRIPT.is_file():
        cmd.append(f"-Wl,-T,{LD_SCRIPT}")
    cmd += [
        "-Wl,-rpath-link," + str(VENDOR),
        "-o",
        str(out),
        str(RECPUMP_DIR / "hdpump.c"),
        str(VENDOR / "libc.so.6"),
        str(VENDOR / "libpthread.so.0"),
        str(VENDOR / "libdl.so.2"),
        "-lgcc",
    ]
    run(cmd)

    # Only non-loadable compiler metadata may be removed; keep dynamic symbols
    # and relocation tables, the loader needs them.
    run([tc["objcopy"], "--remove-section", ".comment", str(out)])
    return out


def build_hdfr(go: str) -> Path:
    out_dir = BUILD / "hdfr"
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / "hdfrd"
    say("building hdfr (Go, static ARMv7)")
    run(
        [
            go,
            "build",
            "-trimpath",
            "-ldflags",
            f"-s -w -X main.version={version()}",
            "-o",
            str(out),
            ".",
        ],
        cwd=HDFR_DIR,
        # Static binary: the device's 2013 glibc is not a build or run dependency
        # for the daemon, only for the tuner sidecar.
        env={"CGO_ENABLED": "0", "GOOS": "linux", "GOARCH": "arm", "GOARM": "7"},
    )
    # Everything the installer needs travels with the binary.
    for item in ("index.html", "app.js", "ui.css", "config.json", "ca-bundle.pem"):
        src = HDFR_DIR / "assets" / item
        if src.is_file():
            shutil.copy2(src, out_dir / item)
    boot = HDFR_DIR / "boot"
    if boot.is_dir():
        for item in ("install.sh", "uninstall.sh", "nxserver"):
            src = boot / item
            if src.is_file():
                shutil.copy2(src, out_dir / item)
    return out


def verify(tc: dict[str, str], binaries: list[Path]) -> None:
    say("verifying ARM binaries against the vendor runtime")
    cmd = [
        sys.executable,
        str(VERIFY),
        "--readelf",
        tc["readelf"],
        "--nm",
        tc["nm"],
        "--vendor",
        str(VENDOR),
        "--expect-interp",
        INTERP,
        *[str(b) for b in binaries],
    ]
    out = subprocess.run(cmd, capture_output=True, text=True, check=False)
    for line in (out.stdout + out.stderr).splitlines():
        print("    " + line)
    if out.returncode != 0:
        raise Fail("binary verification failed (see above)")


def tree() -> None:
    say("staged in build/")
    for path in sorted(BUILD.rglob("*")):
        if path.is_file():
            rel = path.relative_to(ROOT)
            print(f"    {rel}  ({path.stat().st_size} bytes)")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--check", action="store_true", help="preflight only")
    ap.add_argument("--clean", action="store_true", help="remove build/ and exit")
    ap.add_argument("--skip-verify", action="store_true", help="do not run tools/verify-arm.py")
    args = ap.parse_args()

    if args.clean:
        shutil.rmtree(BUILD, ignore_errors=True)
        say("removed build/")
        return 0

    try:
        check_vendor()
        tc = toolchain()
        go = check_go()
        say("all build inputs present")
        if args.check:
            return 0

        BUILD.mkdir(parents=True, exist_ok=True)
        hdpump = build_recpump(tc)
        hdfrd = build_hdfr(go)
        if not args.skip_verify:
            verify(tc, [hdpump, hdfrd])
        tree()
        print("\nOK - build/recpump/hdpump and build/hdfr/hdfrd are ready")
        return 0
    except Fail as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
