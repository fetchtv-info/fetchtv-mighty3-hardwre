#!/bin/sh
# Remove HDFR and return the box to a stock boot. Run on the box as root.
#
# Order matters: restore the config while hdfrd still exists, put the vendor
# launcher back, and only then delete the tree.

set -u
ROOT=/root/HDFR
X=/usr/local/bin/nxserver
HOOK=$X/nxserver

PROGRESS=${HDFI_PROGRESS:-}
progress() { [ -n "$PROGRESS" ] && echo "$*" >> "$PROGRESS" 2>/dev/null; return 0; }

fail() { progress "stage=failed $*"; echo "uninstall: $*" >&2; exit 1; }
progress "stage=start"

if [ -x "$ROOT/hdfrd" ]; then
    "$ROOT/hdfrd" -restore || fail "could not restore homepage_url"
    echo "uninstall: homepage_url restored"
fi

if [ ! -f "$ROOT/backup/nxserver.orig" ]; then
    fail "no launcher backup at $ROOT/backup/nxserver.orig - leaving the boot hook alone"
fi

mount -o remount,rw /usr || fail "remount /usr rw"
cp "$ROOT/backup/nxserver.orig" "$X/nxserver.new" || { mount -o remount,ro /usr; fail "stage launcher"; }
chmod 755 "$X/nxserver.new"
mv "$X/nxserver.new" "$HOOK" || { mount -o remount,ro /usr; fail "restore launcher"; }
sync
mount -o remount,ro /usr
progress "stage=launcher"
echo "uninstall: vendor launcher restored"

if [ -f "$ROOT/logs/hdfrd.pid" ]; then
    kill "$(cat "$ROOT/logs/hdfrd.pid")" 2>/dev/null
fi
rm -rf "$ROOT"
sync
progress "stage=dns"
# The box is going back to the vendor UI, which does need working DNS. Same rule
# as install: only touch dns1 if it still names the installer host.
INSTALLER=${HDFI_RESTORE_DNS:-}
NET=/root/yx_config_network.ini
if [ -n "$INSTALLER" ]; then
    CUR=`sed -n 's/^dns1=//p' "$NET" 2>/dev/null`
    if [ "$CUR" = "$INSTALLER" ]; then
        GW=`sed -n 's/^gate_address=//p' "$NET" 2>/dev/null`
        if [ -n "$GW" ]; then
            sed -i "s/^dns1=.*/dns1=$GW/" "$NET"
            sync
            progress "stage=dns_restored_$GW"
            echo "uninstall: DNS handed back to the gateway ($GW)"
        fi
    fi
fi

progress "stage=done"
echo "uninstall: done - power-cycle for a stock boot"
