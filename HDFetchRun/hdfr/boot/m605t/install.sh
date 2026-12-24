#!/bin/sh
# Install or replace HDFetchRun on the FetchTV M605T (gen2). Run on the box as root.
# Reads its payload from $1 (default /tmp/hdfr-stage). The gen2 rootfs is a ramfs,
# so only /root persists: HDFR lives in /root/HDFR and the vendor config points
# the browser at /root/HDFR/boot.html. Nothing under /usr is modified.

set -u
STAGE=${1:-/tmp/hdfr-stage}
ROOT=/root/HDFR
INI=/root/yx_config_user.ini

PROGRESS=${HDFI_PROGRESS:-}
progress() { [ -n "$PROGRESS" ] && echo "$*" >> "$PROGRESS" 2>/dev/null; return 0; }
fail() { progress "stage=failed $*"; echo "install: $*" >&2; exit 1; }

for f in hdfrd config.json index.html app.js ui.css hls-1.2.0.min.js boot.html boot.sh install.sh uninstall.sh; do
    [ -r "$STAGE/$f" ] || fail "no $f in $STAGE"
done
progress "stage=payload_verified"

mkdir -p "$ROOT/logs" "$ROOT/backup" || fail "cannot create $ROOT"
if [ -r "$STAGE/ca-bundle.pem" ]; then
    mkdir -p "$ROOT/certs" && cp "$STAGE/ca-bundle.pem" "$ROOT/certs/ca-bundle.pem" || fail "copy CA bundle"
fi
rm -f "$ROOT/hdfrd.new" "$ROOT/hdpump.new" "$ROOT/app.js.new" "$ROOT/index.html.new" "$ROOT/ui.css.new" "$ROOT/hls-1.2.0.min.js.new" "$ROOT/boot.html.new" "$ROOT/boot.sh.new" "$ROOT/install.sh.new" "$ROOT/uninstall.sh.new" 2>/dev/null

cp "$STAGE/hdfrd"      "$ROOT/hdfrd.new"     || fail "copy hdfrd (no space on /root?)"
cp "$STAGE/config.json" "$ROOT/config.json.default" || fail "copy config"
cp "$STAGE/index.html" "$ROOT/index.html.new" || fail "copy index"
cp "$STAGE/app.js"     "$ROOT/app.js.new"    || fail "copy app.js"
cp "$STAGE/ui.css"     "$ROOT/ui.css.new"    || fail "copy ui.css"
cp "$STAGE/hls-1.2.0.min.js" "$ROOT/hls-1.2.0.min.js.new" || fail "copy hls-1.2.0.min.js"
cp "$STAGE/boot.html"  "$ROOT/boot.html.new" || fail "copy boot.html"
cp "$STAGE/boot.sh"    "$ROOT/boot.sh.new"   || fail "copy boot.sh"
chmod 755 "$ROOT/hdfrd.new" "$ROOT/boot.sh.new"
mv "$ROOT/hdfrd.new" "$ROOT/hdfrd"             || fail "install hdfrd"
if [ ! -r "$ROOT/config.json" ]; then
    mv "$ROOT/config.json.default" "$ROOT/config.json" || fail "install config"
else
    echo "install: keeping existing config.json (default left as config.json.default)"
fi
mv "$ROOT/index.html.new" "$ROOT/index.html"   || fail "install index"
mv "$ROOT/app.js.new" "$ROOT/app.js"           || fail "install app.js"
mv "$ROOT/ui.css.new" "$ROOT/ui.css"           || fail "install ui.css"
mv "$ROOT/hls-1.2.0.min.js.new" "$ROOT/hls-1.2.0.min.js" || fail "install hls-1.2.0.min.js"
mv "$ROOT/boot.html.new" "$ROOT/boot.html"     || fail "install boot.html"
mv "$ROOT/boot.sh.new" "$ROOT/boot.sh"         || fail "install boot.sh"
progress "stage=files"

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

if [ ! -f "$ROOT/backup/yx_config_user.ini.orig" ] && [ -f "$INI" ]; then
    cp -p "$INI" "$ROOT/backup/yx_config_user.ini.orig" || fail "backup config"
    sync
fi

echo "install: config check"
"$ROOT/hdfrd" -configure -root "$ROOT" -ini "$INI" || fail "config/hdfrd self-check failed"
"$ROOT/hdfrd" -version

cp "$STAGE/install.sh" "$ROOT/install.sh.new" 2>/dev/null && chmod 755 "$ROOT/install.sh.new" && mv "$ROOT/install.sh.new" "$ROOT/install.sh"
cp "$STAGE/uninstall.sh" "$ROOT/uninstall.sh.new" 2>/dev/null && chmod 755 "$ROOT/uninstall.sh.new" && mv "$ROOT/uninstall.sh.new" "$ROOT/uninstall.sh"
# The gen2 deployment replaces the persistent-root homepage page, so keep that
# root console available by default. Create NO_SHELL (and remove SHELL) to turn
# it off; boot.sh starts telnetd only when SHELL exists.
if [ ! -f "$ROOT/SHELL" ] && [ ! -f "$ROOT/NO_SHELL" ]; then
    echo 1 > "$ROOT/SHELL"
fi
if [ -f "$ROOT/SHELL" ]; then
    /sbin/telnetd -p 2323 -l /bin/sh 2>/dev/null
fi
progress "stage=done"
sync
if [ "${HDFI_NOREBOOT:-0}" != "1" ]; then
    progress "stage=rebooting"
    echo "install: done - rebooting into HDFR"
    sync
    (sleep 3; reboot) >/dev/null 2>&1 &
else
    echo "install: done - power-cycle to load the HDFR boot page"
fi
