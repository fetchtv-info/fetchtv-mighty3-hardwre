#!/usr/bin/env python3
"""Check that a built binary can actually run on the target device.

Usage:
    verify-arm.py --readelf <readelf> --nm <nm> --vendor <dir> binary [binary...]

Checks performed on each binary:
  * ELF32, ARM, EABI5, hard-float ABI
  * the interpreter is the device loader
  * every DT_NEEDED library is one the device ships
  * DT_REL + DT_RELSZ ends exactly at DT_JMPREL (glibc 2.18 loader requirement)
  * no symbol newer than GLIBC_2.18, no __isoc23_*, no 64-bit time_t symbols
  * no debug sections
  * every undefined symbol is exported by one of the vendor libraries

Exit status is 0 only if every check passes.
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from pathlib import Path

# Libraries the device provides under /lib. Anything else must not be NEEDED.
ALLOWED_NEEDED = {
    "libc.so.6",
    "libpthread.so.0",
    "libdl.so.2",
    "librt.so.1",
    "libm.so.6",
}

# Undefined symbols that are expected to be unresolved at link time.
SYMBOL_SKIP = {"__gmon_start__", "_ITM_deregisterTMCloneTable", "_ITM_registerTMCloneTable", "__cxa_finalize"}

GLIBC_TOO_NEW = re.compile(r"@GLIBC_2\.((?:1[9])|(?:[2-9]\d))")
TIME64 = re.compile(r"(__isoc23_|_time64$|_time64@)")


def run(cmd: list[str]) -> str:
    out = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if out.returncode != 0:
        raise SystemExit(f"error: {' '.join(cmd)} failed:\n{out.stderr.strip()}")
    return out.stdout


class Report:
    def __init__(self, path: Path) -> None:
        self.path = path
        self.problems: list[str] = []

    def need(self, ok: bool, msg: str) -> None:
        if not ok:
            self.problems.append(msg)

    def done(self) -> bool:
        if self.problems:
            print(f"FAIL {self.path.name}")
            for p in self.problems:
                print(f"     - {p}")
            return False
        print(f"PASS {self.path.name}")
        return True


def check_binary(path: Path, a: argparse.Namespace, vendor_exports: set[str]) -> bool:
    r = Report(path)
    hdr = run([a.readelf, "-h", str(path)])
    r.need("Class:                             ELF32" in hdr, "not a 32-bit ELF")
    r.need(re.search(r"Machine:\s+ARM", hdr) is not None, "not built for ARM")
    r.need("Version5 EABI" in hdr, "not EABI5")

    prog = run([a.readelf, "-l", str(path)])
    interp = re.search(r"\[Requesting program interpreter: ([^\]]+)\]", prog)
    sections = run([a.readelf, "-S", str(path)])
    is_dynamic = interp is not None or ".dynamic" in sections

    if not is_dynamic:
        # Static binary (the Go daemon): nothing may be imported at run time.
        r.need(re.search(r"Type:\s+EXEC", hdr) is not None, "static binary is not ET_EXEC")
        undef = run([a.nm, "--undefined-only", str(path)]).split()
        r.need(not undef, f"static binary has undefined symbols: {' '.join(sorted(set(undef))[:5])}")
        return r.done()

    r.need("hard-float ABI" in hdr, "dynamic binary is not hard-float ABI")
    r.need(interp is not None, "dynamic binary has no program interpreter")
    if interp:
        r.need(
            interp.group(1) == a.expect_interp,
            f"interpreter is {interp.group(1)}, expected {a.expect_interp}",
        )

    dyn = run([a.readelf, "-d", str(path)])
    needed = set(re.findall(r"\(NEEDED\)\s+Shared library: \[([^\]]+)\]", dyn))
    unexpected = needed - ALLOWED_NEEDED
    r.need(not unexpected, f"unexpected DT_NEEDED: {', '.join(sorted(unexpected))}")
    r.need(bool(needed), "no DT_NEEDED entries at all")

    # The stock glibc 2.18 loader requires the REL block to end at DT_JMPREL.
    def dynval(tag: str) -> int | None:
        # readelf prints small values in decimal ("8 (bytes)") and larger ones
        # in hex, so accept both.
        m = re.search(rf"\({tag}\)\s+(0x[0-9a-f]+|\d+)", dyn)
        if not m:
            return None
        return int(m.group(1), 16) if m.group(1).startswith("0x") else int(m.group(1))

    rel, relsz, jmprel = dynval("REL"), dynval("RELSZ"), dynval("JMPREL")
    if rel is not None and jmprel is not None:
        end = rel + (relsz or 0)
        r.need(end == jmprel, f"DT_REL+DT_RELSZ ends at 0x{end:x}, DT_JMPREL is 0x{jmprel:x}")

    debugs = re.findall(r"\.debug_[a-z_]+", sections)
    r.need(not debugs, f"debug sections present: {', '.join(sorted(set(debugs)))}")

    undefined_raw = run([a.nm, "-D", "--undefined-only", str(path)])
    undefined: set[str] = set()
    for line in undefined_raw.splitlines():
        parts = line.split()
        if len(parts) < 2:
            continue
        kind, name = parts[0], parts[1]
        if kind == "w":  # weak undefined: resolved lazily, fine
            continue
        undefined.add(name)

    too_new = [s for s in undefined if GLIBC_TOO_NEW.search(s)]
    r.need(not too_new, f"symbols newer than GLIBC_2.18: {', '.join(sorted(too_new))}")
    time64 = [s for s in undefined if TIME64.search(s)]
    r.need(not time64, f"64-bit time symbols: {', '.join(sorted(time64))}")

    unresolved = sorted(
        s.split("@")[0] for s in undefined
        if s.split("@")[0] not in vendor_exports
        and s.split("@")[0] not in SYMBOL_SKIP
        and not s.startswith("__gnu_")
    )
    r.need(not unresolved, f"symbols not exported by the vendor libraries: {', '.join(unresolved)}")

    return r.done()


def vendor_symbols(a: argparse.Namespace) -> set[str]:
    exports: set[str] = set()
    for lib in sorted(Path(a.vendor).glob("*.so*")):
        out = subprocess.run([a.nm, "-D", "--defined-only", str(lib)],
                             capture_output=True, text=True, check=False)
        for line in out.stdout.splitlines():
            parts = line.split()
            if len(parts) >= 3 and parts[1] in {"T", "B", "D", "R", "W", "V", "i"}:
                exports.add(parts[2].split("@")[0])
    return exports


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("binaries", nargs="+", type=Path)
    ap.add_argument("--readelf", default="readelf")
    ap.add_argument("--nm", default="nm")
    ap.add_argument("--vendor", default="vendor")
    ap.add_argument("--expect-interp", default="/lib/ld-linux-armhf.so.3")
    a = ap.parse_args()

    exports = vendor_symbols(a)
    if not exports:
        print(f"error: no exported symbols found in {a.vendor}", file=sys.stderr)
        return 1

    ok = True
    for path in a.binaries:
        if not path.is_file():
            print(f"error: missing binary {path}", file=sys.stderr)
            return 1
        ok = check_binary(path, a, exports) and ok
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
