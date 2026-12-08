#!/usr/bin/env python3
"""Read Nexus struct layouts from a vendor binary's DWARF, and compare them.

The box's `play` ships with full debug info, so struct sizes and member offsets
are compiler metadata rather than guesses. This generates hdfr/vendor/nexus-abi.h
and is how a new firmware is adopted:

    python3 tools/nexus_abi.py emit play.bin > hdfr/vendor/nexus-abi.h
    python3 tools/nexus_abi.py diff play.bin hdfr/vendor/nexus-abi.h

`diff` exits 0 when the layouts match, 1 when they differ (printing the structs
and members involved), 2 when the binary has no usable DWARF.

The installer carries a copy of this reader (hdfi/abi.py) because it must diff a
`play` the box pushes at run time, when no repo is in reach. A test in the
installer compares the two emitters, so they cannot drift apart quietly.
"""
import re
import sys
from typing import Dict, List, Optional, Tuple

STRUCT_TAGS = {"DW_TAG_structure_type", "DW_TAG_union_type", "DW_TAG_class_type"}
MEMBER_TAG = "DW_TAG_member"


class NoTypes(Exception):
    """DWARF present but no struct definitions (partial/stripped debug info)."""


def _attr(die, name):
    return die.attributes.get(name)


def _name(die):
    a = die.attributes.get("DW_AT_name")
    if a is None:
        return None
    v = a.value
    if isinstance(v, (bytes, bytearray)):
        return bytes(v).decode("ascii", "replace")
    return v


def _own_size(die) -> Optional[int]:
    a = _attr(die, "DW_AT_byte_size")
    return a.value if a is not None else None


def _ref(die, dies):
    a = _attr(die, "DW_AT_type")
    if a is None:
        return None
    return dies.get(a.value)


def resolve_size(die, dies, depth=0) -> int:
    if depth > 8:
        return 0
    own = _own_size(die)
    if own is not None:
        return own
    if die.tag in ("DW_TAG_pointer_type", "DW_TAG_reference_type"):
        return 4                              # 32-bit ARM
    target = _ref(die, dies)
    if target is None:
        return 0
    if target.tag == "DW_TAG_array_type":
        elem = resolve_size(target, dies, depth + 1)
        count = 1
        for child in target.iter_children():
            if child.tag == "DW_TAG_subrange_type":
                ub = _attr(child, "DW_AT_upper_bound") or _attr(child, "DW_AT_count")
                count = (ub.value + 1) if ub is not None else 1
        return elem * count
    return resolve_size(target, dies, depth + 1)


def _member_offset(child) -> Optional[int]:
    a = _attr(child, "DW_AT_data_member_location")
    if a is None:
        return None
    v = a.value
    if isinstance(v, int):
        return v
    if isinstance(v, (bytes, bytearray)) and v and v[0] == 0x23:
        out, shift = 0, 0
        for b in bytes(v)[1:]:
            out |= (b & 0x7F) << shift
            if not b & 0x80:
                break
            shift += 7
        return out
    return None


def _walk(die, types, dies, depth=0):
    if die.tag in STRUCT_TAGS:
        name = _name(die)
        size = _own_size(die)
        if name is not None and size is not None:
            members = []
            for child in die.iter_children():
                if child.tag != MEMBER_TAG:
                    continue
                mname = _name(child)
                if mname is None:
                    continue
                off = _member_offset(child)
                members.append((mname, 0 if off is None else off,
                                resolve_size(child, dies)))
            prev = types.get(name)
            if prev is None or (members and not prev["members"]):
                types[name] = {"size": size, "members": members}
    for child in die.iter_children():
        _walk(child, types, dies, depth + 1)


def read_elf(path: str) -> Dict[str, dict]:
    from elftools.elf.elffile import ELFFile

    with open(path, "rb") as fh:
        elf = ELFFile(fh)
        if not elf.has_dwarf_info():
            raise ValueError("%s: no .debug_info (stripped, or not a debug build)" % path)
        dwarf = elf.get_dwarf_info()
        types: Dict[str, dict] = {}
        for cu in dwarf.iter_CUs():
            top = cu.get_top_DIE()
            dies = {}

            def collect(d, into=dies, base=cu.cu_offset):
                # DW_AT_type is CU-relative for DW_FORM_ref4, absolute for
                # DW_FORM_ref_addr; index both so either resolves.
                into[d.offset] = d
                into[d.offset - base] = d
                for child in d.iter_children():
                    collect(child)

            collect(top)
            _walk(top, types, dies)
        if not types:
            raise NoTypes(path)
    return types


_SIZE_RE = re.compile(r"^#define\s+(\w+)_SIZE\s+(\d+)\s*$")
_MEMBER_RE = re.compile(r"^#define\s+(\w+)__([A-Za-z0-9_]+)\s+0x([0-9a-fA-F]+)\s*/\*\s*(\d+)\s*bytes")


def read_header(path: str) -> Dict[str, dict]:
    types: Dict[str, dict] = {}
    pending: List[Tuple[str, str, int, int]] = []
    with open(path) as fh:
        for line in fh:
            m = _SIZE_RE.match(line)
            if m:
                types[m.group(1)] = {"size": int(m.group(2)), "members": []}
                continue
            m = _MEMBER_RE.match(line)
            if m:
                pending.append((m.group(1), m.group(2), int(m.group(3), 16), int(m.group(4))))
    for owner, member, off, size in pending:
        if owner in types:
            types[owner]["members"].append((member, off, size))
    return types


def emit(types: Dict[str, dict]) -> str:
    out = ["/* Generated by tools/nexus_abi.py from the target binary's DWARF. Do not edit. */",
           "#ifndef NEXUS_ABI_H", "#define NEXUS_ABI_H", ""]
    for name in sorted(types):
        info = types[name]
        out.append("#define %s_SIZE %d" % (name, info["size"]))
        for member, off, size in info["members"]:
            out.append("#define %s__%s 0x%x /* %d bytes */" % (name, member, off, size))
        out.append("")
    out.append("#endif")
    return "\n".join(out) + "\n"


def diff(ref: Dict[str, dict], got: Dict[str, dict]):
    """Return (hard, soft): ABI breaks, and types only one side has."""
    hard: List[str] = []
    for name in sorted(set(ref) & set(got)):
        if ref[name]["size"] != got[name]["size"]:
            hard.append("size     %s: %d -> %d" % (name, ref[name]["size"], got[name]["size"]))
        ra = {m: (o, s) for m, o, s in ref[name]["members"]}
        ga = {m: (o, s) for m, o, s in got[name]["members"]}
        for member in sorted(set(ra) & set(ga)):
            if ra[member][0] != ga[member][0]:
                hard.append("moved    %s.%s: 0x%x -> 0x%x"
                            % (name, member, ra[member][0], ga[member][0]))
            if ra[member][1] != ga[member][1]:
                hard.append("resized  %s.%s: %d -> %d bytes"
                            % (name, member, ra[member][1], ga[member][1]))
        for member in sorted(set(ra) - set(ga)):
            hard.append("removed  %s.%s (was 0x%x)" % (name, member, ra[member][0]))
        for member in sorted(set(ga) - set(ra)):
            hard.append("added    %s.%s (now 0x%x)" % (name, member, ga[member][0]))
    for name in sorted(set(ref) - set(got)):
        hard.append("missing  %s (in reference, not in binary)" % name)
    soft = sorted(set(got) - set(ref))
    return hard, soft


def analyse(elf_path: str, reference_header: str, max_listed: int = 40):
    """Compare a binary's layouts against a reference header.

    Returns a dict: ok, hard, soft_count, compared, header (regenerated text),
    summary. Raises ValueError/NoTypes when the binary has no usable DWARF.
    """
    got = read_elf(elf_path)
    ref = read_header(reference_header)
    hard, soft = diff(ref, got)
    common = set(ref) & set(got)
    members = sum(len(got[n]["members"]) for n in common)
    if hard:
        summary = ("%d ABI difference(s) across %d shared types (%d members compared):\n  %s"
                   % (len(hard), len(common), members, "\n  ".join(hard[:max_listed])))
        if len(hard) > max_listed:
            summary += "\n  ... %d more" % (len(hard) - max_listed)
    else:
        summary = ("layouts identical across %d shared types (%d members compared)"
                   % (len(common), members))
    return {"ok": not hard, "hard": hard, "soft_count": len(soft),
            "common": len(common), "members": members,
            "header": emit(got), "summary": summary}


def main(argv=None):
    """So the emitter can be run, not just imported.

        python3 tools/nexus_abi.py emit play.bin > hdfr/vendor/nexus-abi.h
        python3 tools/nexus_abi.py diff play.bin hdfr/vendor/nexus-abi.h
    """
    import argparse
    import sys

    ap = argparse.ArgumentParser(prog="nexus_abi.py")
    sub = ap.add_subparsers(dest="cmd", required=True)
    e = sub.add_parser("emit", help="write the header for one binary")
    e.add_argument("elf")
    d = sub.add_parser("diff", help="compare a binary against a reference header")
    d.add_argument("elf")
    d.add_argument("header")
    args = ap.parse_args(argv)
    try:
        if args.cmd == "emit":
            try:
                print(emit(read_elf(args.elf)), end="")
            except BrokenPipeError:      # piped into head/less
                pass
            return 0
        result = analyse(args.elf, args.header)
    except (OSError, ValueError) as exc:
        print("abi: %s" % exc, file=sys.stderr)
        return 2
    print(result["summary"])
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())