#!/bin/sh
# Neutralise the vendor's destructive mkfs.ext4 paths in /home/hybroad/local.rc.
#
# The stock script formats the /root partition - where HDFR lives - in three places:
#
#   1. after ANY failed mount of /root. The guard under that mount is dead code
#      (`if [ "$?" != 32 ]` re-reads $? after the outer test has run, so it is
#      always true), so one transient mount failure erases the install.
#   2. whenever /root/format_flag exists - a file any root process can create.
#   3. when the factory UI (eWindow) exits with status 142.
#
# This rewrites them to:
#   1. `/sbin/e2fsck -p` then retry the mount (real recovery, no data loss)
#   2. require a second, explicit /root/ALLOW_FORMAT marker
#   3. a logged no-op - the RUNLEVEL reset and reboot still run, so the box leaves
#      factory mode instead of looping in eWindow
#
# Usage: harden-localrc.sh [path]        (default /home/hybroad/local.rc)
#
# Idempotent: a second run reports "already hardened" and exits 0. Backs up to
# <path>.bak-<timestamp>, syntax-checks the result, and restores the backup if the
# check fails.

set -u
F=${1:-/home/hybroad/local.rc}

[ -r "$F" ] || { echo "harden: cannot read $F" >&2; exit 1; }

# Backups left by the old timestamped scheme, named from a clock stuck in 1970. Done
# before the early exits below, so a boot that finds the file already hardened still
# tidies them away.
for old in "$F".bak-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-*; do
    [ -e "$old" ] && rm -f "$old"
done

n=$(grep -c 'mkfs\.ext4' "$F" 2>/dev/null || true)
if [ "${n:-0}" -eq 0 ]; then
    echo "harden: $F has no mkfs.ext4 calls - already hardened"
    exit 0
fi
case $(grep -c 'ALLOW_FORMAT' "$F" 2>/dev/null || true) in
    0) ;;
    *) echo "harden: $F already carries the ALLOW_FORMAT guard - already hardened"; exit 0 ;;
esac

for pat in 'Mount roothome failed! ext4 format' 'format /root begin' 'now format the roothome' \
           'if \[ -f /root/format_flag \]; then'; do
    grep -q "$pat" "$F" || { echo "harden: $F is not the expected local.rc (missing: $pat)" >&2; exit 1; }
done

# No timestamps: this box has no RTC, so before NTP answers `date` reports 1970 and
# every backup would be called .bak-19700101-000000. A rotating pair is enough - the
# content is always the same pristine vendor file.
if [ -f "$F.bak-1" ]; then
    mv -f "$F.bak-1" "$F.bak-2" 2>/dev/null
fi
BAK="$F.bak-1"
cp -p "$F" "$BAK" || { echo "harden: backup failed" >&2; exit 1; }
TMP="$F.hdfr-new"

awk '
function lead(s) { sub(/[^ \t].*/, "", s); return s }
function refuse(s) { return lead(s) "echo hdfr: refused mkfs.ext4 $EMMC_DEV\"p\"$ROOTHOME" }
BEGIN { fsck = 0; guard = 0; refused = 0; other = 0 }
{
    for (i = 8; i > 1; i--) prev[i] = prev[i-1]
    prev[1] = $0
    ctx = ""
    for (i = 1; i <= 8; i++) ctx = ctx prev[i]

    if ($0 ~ /if \[ -f \/root\/format_flag \]; then/) {
        # Build the line from the indentation: awk sub() would expand the "&&" as
        # the matched text and duplicate the whole condition.
        print lead($0) "if [ -f /root/format_flag ] && [ -f /root/ALLOW_FORMAT ]; then"
        guard++
        next
    }
    if ($0 ~ /mkfs\.ext4/) {
        if (ctx ~ /Mount roothome failed! ext4 format/) {
            print lead($0) "/sbin/e2fsck -p $EMMC_DEV\"p\"$ROOTHOME"
            fsck++
            next
        }
        if (ctx ~ /format \/root begin/ || ctx ~ /now format the roothome/ || ctx ~ /format error,try it again/) {
            print refuse($0)
            refused++
            next
        }
        # Nothing local recognises: refuse rather than format. Every mkfs in this
        # script targets /root, so the safe default is "do not erase the install".
        print refuse($0)
        refused++
        next
    }
    print
}
' "$F" > "$TMP" || { echo "harden: rewrite failed" >&2; rm -f "$TMP"; exit 1; }

chmod 775 "$TMP" 2>/dev/null
# The vendor script is bash 3.2 (that is what /bin/sh is on the box); dash rejects
# constructs it uses. Prefer bash for the parse so the check means something.
if command -v bash >/dev/null 2>&1; then CHK=bash; else CHK=sh; fi
if ! "$CHK" -n "$TMP" 2>/dev/null; then
    echo "harden: syntax check failed - restored the original, nothing changed" >&2
    rm -f "$TMP"
    exit 1
fi

mv "$TMP" "$F" || { echo "harden: install failed" >&2; exit 1; }
sync
echo "harden: patched $F (original kept as $BAK)"
echo "harden: fsck=$(grep -c '/sbin/e2fsck -p' "$F") allow_format_guard=$(grep -c 'ALLOW_FORMAT' "$F") refused=$(grep -c 'refused mkfs.ext4' "$F")"