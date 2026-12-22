#!/usr/bin/env python3
"""Check that a built M605T (gen2) binary can actually run on the device.

Usage:
    verify-mips.py --readelf <readelf> --nm <nm> --vendor <dir> binary [binary...]

Checks performed on each binary:
  * ELF32, little-endian MIPS, o32/mips32
  * dynamic binaries: interpreter is /lib/ld-uClibc.so.0, DT_NEEDED is one of
    the uClibc libraries the box ships, DT_HASH present (uClibc 0.9.32 loader),
    hard-float double-precision ABI tag
  * no debug sections
  * every undefined symbol is exported by one of the vendor libraries
  * static binaries (the Go daemon): ET_EXEC with no undefined symbols

Exit status is 0 only if every check passes.
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from pathlib import Path

ALLOWED_NEEDED = {
    "libc.so.0",
    "libpthread.so.0",
    "libdl.so.0",
    "libm.so.0",
    "librt.so.0",
}

SYMBOL_SKIP = {
    "__gmon_start__",
    "_ITM_deregisterTMCloneTable",
    "_ITM_registerTMCloneTable",
    "__cxa_finalize",
    "_gp",
    "_fini",
    "_init",
}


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
    r.need(re.search(r"Machine:\s+MIPS", hdr) is not None, "not built for MIPS")
    r.need("little endian" in hdr, "not little-endian")
    r.need("o32" in hdr, "not the o32 ABI")
    r.need("mips32" in hdr, "not MIPS32")

    prog = run([a.readelf, "-l", str(path)])
    interp = re.search(r"\[Requesting program interpreter: ([^\]]+)\]", prog)
    sections = run([a.readelf, "-S", str(path)])
    is_dynamic = interp is not None or ".dynamic" in sections

    debugs = re.findall(r"\.debug_[a-z_]+", sections)
    r.need(not debugs, f"debug sections present: {', '.join(sorted(set(debugs)))}")

    if not is_dynamic:
        # Static binary (the Go daemon): nothing may be imported at run time.
        r.need(re.search(r"Type:\s+EXEC", hdr) is not None, "static binary is not ET_EXEC")
        undef = run([a.nm, "--undefined-only", str(path)]).split()
        r.need(not undef, f"static binary has undefined symbols: {' '.join(sorted(set(undef))[:5])}")
        return r.done()

    attrs = run([a.readelf, "-A", str(path)])
    r.need("Hard float (double precision)" in attrs,
           "not the vendor hard-float double-precision FP ABI")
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
    # The uClibc 0.9.32 loader uses SysV hash tables; GNU_HASH-only binaries
    # fail to load on this generation.
    r.need(".hash" in sections, "no SysV .hash section (uClibc loader needs DT_HASH)")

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
    ap.add_argument("--readelf", default="mipsel-linux-gnu-readelf")
    ap.add_argument("--nm", default="mipsel-linux-gnu-nm")
    ap.add_argument("--vendor", default="vendor/m605t")
    ap.add_argument("--expect-interp", default="/lib/ld-uClibc.so.0")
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
