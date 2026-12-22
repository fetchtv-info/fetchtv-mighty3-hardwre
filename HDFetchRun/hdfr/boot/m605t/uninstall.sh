#!/bin/sh
# Remove HDFetchRun from the FetchTV M605T and restore the stock homepage.
set -u
ROOT=/root/HDFR
INI=/root/yx_config_user.ini
STOCK='file:///home/fetchtv/sui/internet_test_redirect.html'
PROGRESS=${HDFI_PROGRESS:-}
progress() { [ -n "$PROGRESS" ] && echo "$*" >> "$PROGRESS" 2>/dev/null; return 0; }

if [ -x "$ROOT/hdfrd" ]; then
    "$ROOT/hdfrd" -restore -ini "$INI" || true
fi
if [ -f "$ROOT/backup/yx_config_user.ini.orig" ]; then
    cp -p "$ROOT/backup/yx_config_user.ini.orig" "$INI" 2>/dev/null || true
fi
if ! grep -q '^homepage_url=' "$INI" 2>/dev/null; then
    echo "homepage_url=$STOCK" >> "$INI"
fi
sync
killall hdfrd 2>/dev/null
killall hdpump 2>/dev/null
rm -rf "$ROOT"
rm -f /root/boot_count
sync
progress "stage=done"
echo "uninstall: done - power-cycle for a stock boot"
