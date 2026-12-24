#!/usr/bin/env python3
"""Build HDFR (the daemon) and the recpump tuner sidecar.

The default target is the FetchTV M616T (gen3, ARMv7 hard-float).  Pass
--target m605t for the FetchTV M605T (gen2, little-endian MIPS32 / uClibc).
The source tree is shared; only the toolchain, vendor runtime files and the
target ABI/loader paths change.

    python3 build.py                    # M616T: check, build, verify
    python3 build.py --target m605t     # M605T: same, staged in build/m605t/
    python3 build.py --check            # preflight only, build nothing
    python3 build.py --clean            # remove build/ and exit

Environment overrides:
    CROSS_COMPILE   cross prefix (default arm-linux-gnueabihf- / mipsel-linux-gnu-)
    SYSROOT         sysroot with the M605T uClibc headers (REQUIRED for --target m605t)
    M605T_VENDOR    directory holding the M605T vendor runtime (default vendor/m605t)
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
VERIFY_ARM = ROOT / "tools" / "verify-arm.py"
VERIFY_MIPS = ROOT / "tools" / "verify-mips.py"

# Exactly what each build needs from the device (see vendor/README.md).
TARGETS = {
    "m616t": {
        "vendor": VENDOR,
        "vendor_files": [
            "libc.so.6",
            "libpthread.so.0",
            "libdl.so.2",
            "libm.so.6",
            "librt.so.1",
            "ld-linux-armhf.so.3",
        ],
        "cross": "arm-linux-gnueabihf-",
        "interp": "/lib/ld-linux-armhf.so.3",
    },
    "m605t": {
        "vendor": Path(os.environ.get("M605T_VENDOR", str(VENDOR / "m605t"))),
        "vendor_files": [
            "libc.so.0",
            "libpthread.so.0",
            "libdl.so.0",
            "libm.so.0",
            "librt.so.0",
            "ld-uClibc.so.0",
        ],
        "cross": "mipsel-linux-gnu-",
        "interp": "/lib/ld-uClibc.so.0",
    },
}

GO_MIN = (1, 21)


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


def toolchain(target: str) -> dict[str, str]:
    spec = TARGETS[target]
    prefix = os.environ.get("CROSS_COMPILE", spec["cross"])
    cc = prefix + "gcc"
    if not shutil.which(cc):
        if target == "m605t":
            hint = (
                "  Install the MIPS little-endian cross toolchain:\n"
                "    Debian/Ubuntu: sudo apt-get install build-essential gcc-mipsel-linux-gnu\n"
            )
        else:
            hint = (
                "  Install the ARM hard-float cross toolchain:\n"
                "    Debian/Ubuntu: sudo apt-get install build-essential gcc-arm-linux-gnueabihf\n"
                "    Fedora:        sudo dnf install gcc-arm-linux-gnu\n"
                "  On Windows run this inside WSL2 (see BUILDING.md).\n"
            )
        raise Fail(f"{cc} not found.\n{hint}")
    return {
        "cc": cc,
        "readelf": prefix + "readelf",
        "nm": prefix + "nm",
        "objcopy": prefix + "objcopy",
    }


def copy_text(src: Path, dst: Path) -> None:
    """Copy a text payload, normalising CRLF to LF and keeping the mode."""
    data = src.read_bytes().replace(b"\r\n", b"\n")
    dst.write_bytes(data)
    if src.stat().st_mode & 0o111:
        dst.chmod(0o755)


def vendor_dir(target: str) -> Path:
    return TARGETS[target]["vendor"]


def check_vendor(target: str) -> None:
    vdir = vendor_dir(target)
    if not vdir.is_dir():
        vdir.mkdir(parents=True, exist_ok=True)
    missing = [f for f in TARGETS[target]["vendor_files"] if not (vdir / f).is_file()]
    if missing:
        where = vdir.relative_to(ROOT) if vdir.is_relative_to(ROOT) else vdir
        raise Fail(
            f"missing vendor runtime files in {where}/:\n"
            + "\n".join(f"    {f}" for f in missing)
            + "\n  Copy them from a working device - see vendor/README.md."
        )


def check_vendor_symbols(target: str, tc: dict[str, str]) -> None:
    vdir = vendor_dir(target)
    libc = "libc.so.6" if target == "m616t" else "libc.so.0"
    # A real glibc 2.18 / uClibc 0.9.32 libc exports hundreds of functions. A
    # file with a handful is a stub, or was mangled on the way here (Git, a zip,
    # a Windows copy), and then every libc symbol comes back undefined at link
    # time - which looks like a toolchain problem and is not one.
    try:
        out = run([tc["readelf"], "-sW", "--dyn-syms", str(vdir / libc)])
    except Fail:
        raise Fail(
            f"{vdir.name}/{libc} is not an ELF file - re-copy the runtime files from the box's /lib; see vendor/README.md."
        )
    funcs = sum(1 for line in out.splitlines() if " FUNC " in line)
    if funcs < 500:
        raise Fail(
            f"{vdir.name}/{libc} exports only {funcs} functions - that is not a real copy from the device.\n"
            "  Re-copy the runtime files from the box's /lib; see vendor/README.md."
        )


def check_m605t_sysroot() -> str:
    sysroot = os.environ.get("SYSROOT") or os.environ.get("M605T_SYSROOT")
    if not sysroot:
        raise Fail(
            "--target m605t needs a uClibc header sysroot.\n"
            "  Set SYSROOT=/path/to/m605t-sysroot whose usr/include contains the\n"
            "  uClibc 0.9.32 headers (stdio.h, pthread.h, bits/uClibc_config.h, ...)."
        )
    inc = Path(sysroot) / "usr" / "include"
    for needed in ("stdio.h", "pthread.h", "bits/uClibc_config.h"):
        if not (inc / needed).is_file():
            raise Fail(f"SYSROOT {sysroot} is missing usr/include/{needed}")
    return sysroot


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


def build_recpump(target: str, tc: dict[str, str], build_dir: Path) -> Path:
    out_dir = build_dir / "recpump"
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / "hdpump"
    vdir = vendor_dir(target)

    if target == "m605t":
        say("building recpump (C, MIPS32 little-endian, vendor uClibc 0.9.32)")
        sysroot = check_m605t_sysroot()
        cmd = [
            tc["cc"],
            "-g0",
            "-U_TIME_BITS",
            "-D_TIME_BITS=32",
            "-U_FILE_OFFSET_BITS",
            "-D_GNU_SOURCE",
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
            "-EL",
            "-march=mips32",
            "-mabi=32",
            "-mfp32",             # matches the vendor "hard float (double)" tag
            "-DHDFR_TARGET_M605T",
            "--sysroot=" + sysroot,
            f"-Wl,--dynamic-linker={TARGETS[target]['interp']}",
            "-Wl,-e,_start",       # MIPS ld defaults to __start; our asm entry is _start
            "-Wl,--build-id=none",
            "-Wl,--no-as-needed",
            "-Wl,--allow-shlib-undefined",
            "-Wl,--hash-style=sysv",   # uClibc 0.9.32 loader wants DT_HASH
            "-Wl,-rpath-link," + str(vdir),
            "-o",
            str(out),
            str(RECPUMP_DIR / "hdpump.c"),
            str(vdir / "libc.so.0"),
            str(vdir / "libpthread.so.0"),
            str(vdir / "libdl.so.0"),
            "-lgcc",
        ]
    else:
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
            f"-Wl,--dynamic-linker={TARGETS[target]['interp']}",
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
            "-Wl,-rpath-link," + str(vdir),
            "-o",
            str(out),
            str(RECPUMP_DIR / "hdpump.c"),
            str(vdir / "libc.so.6"),
            str(vdir / "libpthread.so.0"),
            str(vdir / "libdl.so.2"),
            "-lgcc",
        ]

    res = subprocess.run([str(c) for c in cmd], capture_output=True, text=True)
    if res.returncode != 0:
        if "undefined reference" not in res.stderr:
            raise Fail(f"command failed ({res.returncode}): {' '.join(map(str, cmd))}\n{res.stderr.strip()}")
        # Some cross toolchains will not let an executable's undefined symbols
        # be satisfied by a shared object passed by path, not even with
        # --no-as-needed, so every libc symbol comes back undefined. The vendor
        # libc is the device's own that its loader resolves at run time anyway,
        # so relax the check and then prove the NEEDED entries survived - without
        # them the binary would not find libc.
        say("link retry: this toolchain will not resolve the vendor libc at link time")
        at = cmd.index("-o")
        cmd2 = cmd[:at] + ["-Wl,--unresolved-symbols=ignore-in-object-files"] + cmd[at:]
        run(cmd2)
    needed = run([tc["readelf"], "-d", str(out)])
    needed_libs = ("libc.so.0", "libpthread.so.0", "libdl.so.0") if target == "m605t" else ("libc.so.6", "libpthread.so.0", "libdl.so.2")
    for lib in needed_libs:
        if f"[{lib}]" not in needed:
            raise Fail(f"{out.name}: {lib} is missing from DT_NEEDED - the device's loader could not find it")

    # Only non-loadable compiler metadata may be removed; keep dynamic symbols
    # and relocation tables, the loader needs them.
    run([tc["objcopy"], "--remove-section", ".comment", str(out)])
    return out


def build_hdfr(target: str, go: str, build_dir: Path) -> Path:
    out_dir = build_dir / "hdfr"
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / "hdfrd"
    if target == "m605t":
        say("building hdfr (Go, static MIPS32 little-endian, soft-float)")
        goenv = {"CGO_ENABLED": "0", "GOOS": "linux", "GOARCH": "mipsle", "GOMIPS": "softfloat"}
    else:
        say("building hdfr (Go, static ARMv7)")
        goenv = {"CGO_ENABLED": "0", "GOOS": "linux", "GOARCH": "arm", "GOARM": "7"}
    gocmd = [
        go,
        "build",
        "-trimpath",
        "-ldflags",
        f"-s -w -X main.version={version()}",
        "-o",
        str(out),
    ]
    if target == "m605t":
        gocmd += ["-tags", "m605t"]
    gocmd.append(".")
    run(
        gocmd,
        cwd=HDFR_DIR,
        # Static binary: the device libc is not a build or run dependency for
        # the daemon, only for the tuner sidecar.
        env=goenv,
    )
    # Everything the installer needs travels with the binary. Text payloads are
    # rewritten with LF endings: a CRLF checkout (Windows, core.autocrlf) would
    # otherwise ship a shell script that dies on its first line on the box.
    for item in ("index.html", "app.js", "ui.css", "hls-1.2.0.min.js", "config.json", "ca-bundle.pem"):
        src = HDFR_DIR / "assets" / item
        if src.is_file():
            copy_text(src, out_dir / item)
    boot = HDFR_DIR / "boot" / "m605t" if target == "m605t" else HDFR_DIR / "boot"
    boot_items = (("install.sh", "uninstall.sh", "boot.html", "boot.sh")
                  if target == "m605t"
                  else ("install.sh", "uninstall.sh", "nxserver", "harden-localrc.sh"))
    if boot.is_dir():
        for item in boot_items:
            src = boot / item
            if src.is_file():
                copy_text(src, out_dir / item)
    # Drop boot files left by a previous target's build in this directory.
    for item in ("install.sh", "uninstall.sh", "nxserver", "harden-localrc.sh", "boot.html", "boot.sh"):
        if item not in boot_items:
            try:
                (out_dir / item).unlink()
            except FileNotFoundError:
                pass
    return out


def verify(target: str, tc: dict[str, str], binaries: list[Path]) -> None:
    vdir = vendor_dir(target)
    if target == "m605t":
        say("verifying MIPS/uClibc binaries against the vendor runtime")
        script = VERIFY_MIPS
    else:
        say("verifying ARM binaries against the vendor runtime")
        script = VERIFY_ARM
    cmd = [
        sys.executable,
        str(script),
        "--readelf",
        tc["readelf"],
        "--nm",
        tc["nm"],
        "--vendor",
        str(vdir),
        "--expect-interp",
        TARGETS[target]["interp"],
        *[str(b) for b in binaries],
    ]
    out = subprocess.run(cmd, capture_output=True, text=True, check=False)
    for line in (out.stdout + out.stderr).splitlines():
        print("    " + line)
    if out.returncode != 0:
        raise Fail("binary verification failed (see above)")


def tree(build_dir: Path) -> None:
    rel = build_dir.relative_to(ROOT)
    say(f"staged in {rel}/")
    for path in sorted(build_dir.rglob("*")):
        if path.is_file():
            print(f"    {path.relative_to(ROOT)}  ({path.stat().st_size} bytes)")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--target", choices=sorted(TARGETS), default="m616t",
                    help="device generation to build for (default: m616t)")
    ap.add_argument("--check", action="store_true", help="preflight only")
    ap.add_argument("--clean", action="store_true", help="remove build/ and exit")
    ap.add_argument("--skip-verify", action="store_true", help="do not run the binary verifier")
    args = ap.parse_args()

    if args.clean:
        shutil.rmtree(BUILD, ignore_errors=True)
        say("removed build/")
        return 0

    build_dir = BUILD if args.target == "m616t" else BUILD / args.target
    try:
        check_vendor(args.target)
        tc = toolchain(args.target)
        check_vendor_symbols(args.target, tc)
        go = check_go()
        if args.target == "m605t":
            check_m605t_sysroot()
        say("all build inputs present")
        if args.check:
            return 0

        build_dir.mkdir(parents=True, exist_ok=True)
        hdpump = build_recpump(args.target, tc, build_dir)
        hdfrd = build_hdfr(args.target, go, build_dir)
        if not args.skip_verify:
            verify(args.target, tc, [hdpump, hdfrd])
        tree(build_dir)
        rel = build_dir.relative_to(ROOT)
        print(f"\nOK - {rel}/recpump/hdpump and {rel}/hdfr/hdfrd are ready ({args.target})")
        return 0
    except Fail as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
