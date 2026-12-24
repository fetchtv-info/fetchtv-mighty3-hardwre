#!/bin/sh
# Install or replace the HDFR boot hook and its files. Run on the box as root.
# Reads its payload from the directory given as $1 (default /tmp/hdfr-stage).
#
# Safe to re-run: the vendor launcher is backed up once, and the file swap is
# copy-then-mv so a power cut cannot leave a half-written launcher.

set -u
STAGE=${1:-/tmp/hdfr-stage}
ROOT=/root/HDFR
X=/usr/local/bin/nxserver
HOOK=$X/nxserver

# Progress for a caller that is not watching stdout: the network installer runs
# this from a page, which polls one file. Off unless HDFI_PROGRESS is set, so a
# manual/console install is unchanged.
PROGRESS=${HDFI_PROGRESS:-}
progress() { [ -n "$PROGRESS" ] && echo "$*" >> "$PROGRESS" 2>/dev/null; return 0; }

fail() { progress "stage=failed $*"; echo "install: $*" >&2; exit 1; }

[ -r "$STAGE/hdfrd" ] || fail "no hdfrd in $STAGE"
[ -r "$STAGE/config.json" ] || fail "no config.json in $STAGE"
[ -r "$STAGE/index.html" ] || fail "no index.html in $STAGE"
[ -r "$STAGE/app.js" ] || fail "no app.js in $STAGE"
[ -r "$STAGE/ui.css" ] || fail "no ui.css in $STAGE"
[ -r "$STAGE/hls-1.2.0.min.js" ] || fail "no hls-1.2.0.min.js in $STAGE"
[ -r "$STAGE/nxserver" ] || fail "no boot hook in $STAGE"
progress "stage=payload_verified"

mkdir -p "$ROOT/logs" "$ROOT/backup" "$ROOT/guide" || fail "cannot create $ROOT"
# A CA bundle travels with the daemon: this box's own trust store predates the
# roots the guide feed chains to, and a verifiable fetch beats a skipped one.
if [ -r "$STAGE/ca-bundle.pem" ]; then
    mkdir -p "$ROOT/certs" && cp "$STAGE/ca-bundle.pem" "$ROOT/certs/ca-bundle.pem" || fail "copy CA bundle"
fi
# Debris from an interrupted install steals the few MB /root has: clear it first,
# then say plainly what is missing instead of dying with "No space left".
rm -f "$ROOT/hdfrd.new" "$ROOT/hdpump.new" "$ROOT/app.js.new" "$ROOT/index.html.new" "$ROOT/ui.css.new" "$ROOT/hls-1.2.0.min.js.new" 2>/dev/null
# df's "available" column reads 0 on this partition because the free blocks are
# inside the 5% root reserve, and root can still write them - so no df pre-check
# here; the daemon does a real statfs preflight, and this catches the rest.
cp "$STAGE/hdfrd"     "$ROOT/hdfrd.new"     || fail "copy hdfrd (no space on /root?)"
cp "$STAGE/config.json" "$ROOT/config.json.default" || fail "copy config"
cp "$STAGE/index.html" "$ROOT/index.html.new" || fail "copy index"
cp "$STAGE/app.js"    "$ROOT/app.js.new"    || fail "copy app.js"
cp "$STAGE/ui.css"    "$ROOT/ui.css.new"    || fail "copy ui.css"
cp "$STAGE/hls-1.2.0.min.js" "$ROOT/hls-1.2.0.min.js.new" || fail "copy hls-1.2.0.min.js"
chmod 755 "$ROOT/hdfrd.new"
mv "$ROOT/hdfrd.new" "$ROOT/hdfrd"             || fail "install hdfrd"
# An upgrade must never reset the operator's settings (guide_offset, port,
# friendly name) - seed a default only when there is no config yet.
if [ ! -r "$ROOT/config.json" ]; then
    mv "$ROOT/config.json.default" "$ROOT/config.json" || fail "install config"
else
    echo "keeping existing config.json (default left as config.json.default)"
fi
mv "$ROOT/index.html.new" "$ROOT/index.html"   || fail "install index"
mv "$ROOT/app.js.new" "$ROOT/app.js"           || fail "install app.js"
mv "$ROOT/ui.css.new" "$ROOT/ui.css"           || fail "install ui.css"
mv "$ROOT/hls-1.2.0.min.js.new" "$ROOT/hls-1.2.0.min.js" || fail "install hls-1.2.0.min.js"
progress "stage=files"

# The tuner sidecar. Not part of the vendor payload, but stream_source=recpump has
# nothing to talk to without it: build.py stages it at build/recpump/hdpump and the
# remote staging step places it here under the name hdpump.
if [ -r "$STAGE/hdpump" ]; then
    cp "$STAGE/hdpump" "$ROOT/hdpump.new" || fail "copy hdpump"
    chmod 755 "$ROOT/hdpump.new"          || fail "chmod hdpump"
    mv "$ROOT/hdpump.new" "$ROOT/hdpump"  || fail "install hdpump"
    echo "install: hdpump installed (recpump sidecar)"
elif [ -x "$ROOT/hdpump" ]; then
    echo "install: no hdpump in $STAGE - keeping the installed one"
else
    echo "install: no hdpump in $STAGE - recpump unavailable, recorder only"
fi
sync

# Keep the original launcher exactly once, so revert never depends on a build.
if [ ! -f "$ROOT/backup/nxserver.orig" ]; then
    cp -p "$HOOK" "$ROOT/backup/nxserver.orig" || fail "backup launcher"
    sync
fi

echo "install: config check"
"$ROOT/hdfrd" -configure -root "$ROOT" || fail "config/hdfrd self-check failed"
"$ROOT/hdfrd" -version

# Keep a copy of the installer beside the install: a console recovery can re-run it,
# and the update page puts one in every rollback directory.
cp "$STAGE/install.sh" "$ROOT/install.sh" 2>/dev/null && chmod 755 "$ROOT/install.sh"

# An update that does not change the hook must not touch /usr: remounting it rw and
# replacing the launcher is the riskiest step here, and on a routine software update
# the file is usually identical. HDFI_FORCE_HOOK=1 overrides.
NEW_HOOK=`md5sum "$STAGE/nxserver" 2>/dev/null`
CUR_HOOK=`md5sum "$HOOK" 2>/dev/null`
NEW_HOOK=`echo "$NEW_HOOK" | sed -n 's/^\([0-9a-f]*\).*/\1/p'`
CUR_HOOK=`echo "$CUR_HOOK" | sed -n 's/^\([0-9a-f]*\).*/\1/p'`
if [ "${HDFI_FORCE_HOOK:-0}" != "1" ] && [ -n "$NEW_HOOK" ] && [ "$NEW_HOOK" = "$CUR_HOOK" ]; then
    echo "install: boot hook unchanged - not rewriting it"
    progress "stage=hook_unchanged"
else
progress "stage=hook"
echo "install: writing boot hook (remount /usr rw)"
mount -o remount,rw /usr || fail "remount /usr rw"
# The hook we install execs nxserver.real, so that file must exist before the
# launcher is replaced. On a stock box the only launcher is nxserver itself, so
# keep a copy under the name the hook expects - without it the box has nothing
# to fall back to and does not boot the vendor UI.
if [ ! -f "$X/nxserver.real" ]; then
    cp -p "$HOOK" "$X/nxserver.real" || { mount -o remount,ro /usr; fail "create nxserver.real"; }
    sync
    echo "install: preserved the vendor launcher as nxserver.real"
fi
cp "$STAGE/nxserver" "$X/nxserver.new" || { mount -o remount,ro /usr; fail "stage hook"; }
chmod 755 "$X/nxserver.new" || { mount -o remount,ro /usr; fail "chmod hook"; }
mv "$X/nxserver.new" "$X/nxserver" || { mount -o remount,ro /usr; fail "replace hook"; }
sync
# Verify before declaring success: if nxserver.real is missing or not executable
# the boot would land nowhere, so put the vendor launcher back and fail loudly.
if [ ! -x "$X/nxserver.real" ]; then
    cp -p "$ROOT/backup/nxserver.orig" "$X/nxserver.new" 2>/dev/null && \
        chmod 755 "$X/nxserver.new" && mv "$X/nxserver.new" "$X/nxserver"
    sync
    mount -o remount,ro /usr
    fail "nxserver.real missing - vendor launcher restored"
fi
mount -o remount,ro /usr
ls -l "$X" | grep -E 'nxserver'
fi
# Second-hand boxes often arrive with the vendor UI's mute latched on
# (audio_mute=1 in the persistent audio state), which reads as a dead "no
# sound". Clear it once here at install time. Deliberately NOT in the per-boot
# hook (boot/nxserver): audio is an operator choice, so a later mute/volume
# must survive reboots rather than being forced back off every boot.
AUDIO_INI=/root/yx_config_out.ini
if grep -q '^audio_mute=1$' "$AUDIO_INI" 2>/dev/null; then
    sed -i 's/^audio_mute=1$/audio_mute=0/' "$AUDIO_INI"
    sync
    echo "install: cleared latched audio mute (audio_mute=0)"
fi

# The vendor's local.rc formats the /root partition - where HDFR lives - after any
# failed mount of it, on a marker file, and when the factory UI exits 142. One
# transient mount failure would therefore erase the install. Neutralise those paths
# before the box is handed back. Optional: skipped if the tool was not staged, and a
# no-op on an image that is already hardened.
progress "stage=harden"
# The boot hook re-runs this every boot, so it lives in $ROOT rather than in a stage
# directory under /tmp. Run that installed copy, so what runs here is byte-identical
# to what runs at boot; -x is not tested because the stage copy travels as text and
# may not be executable.
if [ -r "$STAGE/harden-localrc.sh" ]; then
    cp "$STAGE/harden-localrc.sh" "$ROOT/harden-localrc.sh" 2>/dev/null && chmod 755 "$ROOT/harden-localrc.sh"
    sh "$ROOT/harden-localrc.sh" || echo "install: local.rc hardening FAILED (see above)" >&2
fi

progress "stage=dns"
# Hand the box back to the network it came from. The installer had to point the
# box's DNS at the laptop, and a departed laptop is a dead resolver. If dns1 still
# names the installer host, put the gateway back: a router answers DNS, and this
# is the value the box was using before we asked the user to change it.
# No pipes: this file is staged through Ag_textFile on the network install path.
INSTALLER=${HDFI_RESTORE_DNS:-}
# The installer's own upstream, when it knows one: the gateway is the usual DNS
# server but not universally, and handing back a resolver that does not answer
# leaves the box unable to reach the vendor.
TO=${HDFI_RESTORE_DNS_TO:-}
NET=${HDFI_NET_INI:-/root/yx_config_network.ini}   # overridable for tests
if [ -n "$INSTALLER" ]; then
    CUR=`sed -n 's/^dns1=//p' "$NET" 2>/dev/null`
    if [ "$CUR" = "$INSTALLER" ]; then
        GW=`sed -n 's/^gate_address=//p' "$NET" 2>/dev/null`
        TARGET=$TO
        WHAT="the installer's upstream"
        if [ -z "$TARGET" ]; then TARGET=$GW; WHAT="the gateway"; fi
        if [ -n "$TARGET" ]; then
            sed -i "s/^dns1=.*/dns1=$TARGET/" "$NET"
            sync
            progress "stage=dns_restored_$TARGET"
            echo "%s: DNS handed back to $WHAT ($TARGET)"
        fi
    else
        echo "install: dns1 is '$CUR', not the installer - left alone"
    fi
fi

progress "stage=done"
sync
# The installer's instructions say the box reboots when done, so do it. HDFI_NOREBOOT
# is for a console install where the operator wants to look at the box first.
if [ "${HDFI_NOREBOOT:-0}" != "1" ]; then
    progress "stage=rebooting"
    echo "install: done - rebooting into HDFR"
    sync
    (sleep 3; reboot) >/dev/null 2>&1 &
else
    echo "install: done - power-cycle to boot HDFR"
fi
