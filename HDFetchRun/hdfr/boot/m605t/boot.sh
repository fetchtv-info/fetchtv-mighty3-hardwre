#!/bin/sh
# HDFetchRun gen2 boot step. Loaded from homepage_url on every boot by boot.html,
# which starts this script through the takin shell bridge. Everything here lives
# in /root (the only persistent filesystem on the M605T): the rootfs is a ramfs.
ROOT=/root/HDFR
INI=/root/yx_config_user.ini
BC=/root/boot_count
LOG=$ROOT/hdfrd-boot.log
STOCK='file:///home/fetchtv/sui/internet_test_redirect.html'
GRACE=90

log() { echo "$(date -u '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null) $*" >> "$LOG" 2>/dev/null; }

# Keep the root console on 2323 that the persistent-root page (p.html) provided.
# The gen2 box has no other remote shell; install.sh drops the SHELL marker by
# default (remove it to turn the console off). Start it before any check so a
# broken payload still leaves a way in on this boot.
[ -f "$ROOT/SHELL" ] && /sbin/telnetd -p 2323 -l /bin/sh 2>/dev/null

restore_stock() {
    _cur=`sed -n 's/^homepage_url=//p' "$INI" 2>/dev/null | tr -d ' \t\r'`
    if [ "$_cur" != "$STOCK" ]; then
        sed -i "s|^homepage_url=.*|homepage_url=$STOCK|" "$INI" && sync
        log "homepage_url restored to stock (was: $_cur)"
    fi
}

fallback() {
    restore_stock
    killall hdfrd 2>/dev/null
    # Do not kill takin.elf: local.rc treats a non-zero takin exit as a crash and
    # reboots the box, which turns any boot failure into a reboot loop.
    exit 0
}

[ -x "$ROOT/hdfrd" ] || { fallback; }
[ -r "$ROOT/config.json" ] || { log "config.json missing"; fallback; }
[ -f "$ROOT/DISABLE" ] && { log "DISABLE file present - stock boot"; fallback; }

[ -f "$LOG" ] && [ `wc -c < "$LOG"` -gt 32768 ] && mv "$LOG" "$LOG.1"

[ -f "$BC" ] || echo 0 > "$BC"
COUNT=`cat "$BC" 2>/dev/null`
case "$COUNT" in ''|*[!0-9]*) COUNT=0 ;; esac
COUNT=$((COUNT + 1))
echo "$COUNT" > "$BC"
sync
setsid sh -c "sleep $GRACE; echo 0 > $BC" >/dev/null 2>&1 < /dev/null &

if [ "$COUNT" -gt 3 ]; then
    log "boot_count=$COUNT - too many short boots, skipping HDFR"
    fallback
fi

# Re-run configure only when the boot page is not already pointed at; it waits
# up to 5 s for IPv4, and on a normal boot the installer already set this, so
# skipping it keeps the daemon start well inside boot.html's redirect delay.
if ! grep -q '^homepage_url=file:///root/HDFR/boot.html' "$INI" 2>/dev/null; then
    "$ROOT/hdfrd" -configure -root "$ROOT" -ini "$INI" >> "$LOG" 2>&1 || {
        log "configure failed - stock boot"
        fallback
    }
fi

mkdir -p "$ROOT/logs" 2>/dev/null
if [ -f "$ROOT/logs/daemon.out" ] && [ `wc -c < "$ROOT/logs/daemon.out"` -gt 131072 ]; then
    mv "$ROOT/logs/daemon.out" "$ROOT/logs/daemon.out.1"
fi
if [ -f "$ROOT/logs/hdfrd.pid" ]; then
    PID=`cat "$ROOT/logs/hdfrd.pid" 2>/dev/null`
    if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
        log "hdfrd already running (pid $PID)"
        exit 0
    fi
fi
/bin/setsid "$ROOT/hdfrd" -serve -root "$ROOT" >> "$ROOT/logs/daemon.out" 2>&1 < /dev/null &
log "hdfrd started"
