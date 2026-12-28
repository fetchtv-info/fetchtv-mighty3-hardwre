#!/usr/bin/env python3
"""Stage, install and uninstall HDFR on a FetchTV box, over its telnet shell.

    hdfrctl.py                       menu against 10.1.1.126:2323
    hdfrctl.py --host 10.1.1.94      menu against another box
    hdfrctl.py --action stage        scripted: stage only
    hdfrctl.py --action install --start --yes
    hdfrctl.py --target m605t --host 192.168.50.2   gen2 M605T payload from build/m605t/

`build.py` produces build/hdfr/* and build/recpump/hdpump. This script carries
that payload to /tmp/hdfr-stage on the box, verifies every file by md5, and then
runs the staged install.sh / uninstall.sh - it does none of the installing itself,
so the risky parts stay in one auditable place.

Two transports, chosen automatically:

* **http**  - a throwaway server here, the box pulls each file with curl. Fast, and
              the default whenever the box can reach this machine.
* **telnet** - the payload is pushed through the shell as base64. Slower, but it
              works from WSL2, whose own address the LAN cannot reach.

Nothing here trusts the transfer: each staged file is compared with the local build
by md5 before Install will run, and Install refuses a stage that no longer matches
build/.
"""

from __future__ import annotations

import argparse
import base64
import functools
import hashlib
import http.server
import json
import os
import re
import select
import shutil
import socket
import sys
import tempfile
import threading
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STAGE = "/tmp/hdfr-stage"
INSTALLED = "/root/HDFR/hdfrd"

# Per-target payload. The default M616T keeps build/ and the gen3 launcher hook;
# the M605T stages from build/m605t/ and ships the ramfs-aware boot page instead.
TARGETS = {
    "m616t": {
        "build": os.path.join(ROOT, "build"),
        "files": (
            "hdfrd", "hdpump", "config.json", "index.html", "app.js", "ui.css", "hls-1.2.0.min.js",
            "ca-bundle.pem", "nxserver", "install.sh", "uninstall.sh", "harden-localrc.sh",
        ),
        "backup": "/root/HDFR/backup/nxserver.orig",
        "backup_label": "vendor launcher backup",
    },
    "m605t": {
        "build": os.path.join(ROOT, "build", "m605t"),
        "files": (
            "hdfrd", "hdpump", "config.json", "index.html", "app.js", "ui.css", "hls-1.2.0.min.js",
            "ca-bundle.pem", "boot.html", "boot.sh", "install.sh", "uninstall.sh",
        ),
        "backup": "/root/HDFR/backup/yx_config_user.ini.orig",
        "backup_label": "vendor config backup",
    },
}

TARGET = "m616t"
BUILD = TARGETS[TARGET]["build"]
BACKUP = TARGETS[TARGET]["backup"]
BACKUP_LABEL = TARGETS[TARGET]["backup_label"]
FILES = TARGETS[TARGET]["files"]


class HDFRError(Exception):
    pass


def say(msg: str) -> None:
    print(msg, flush=True)


def md5_file(path: str) -> str:
    h = hashlib.md5()
    with open(path, "rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def manifest() -> dict[str, str]:
    """name -> local path, for everything build.py produced."""
    out: dict[str, str] = {}
    for name in FILES:
        for base in ("hdfr", "recpump"):
            path = os.path.join(BUILD, base, name)
            if os.path.isfile(path):
                out[name] = path
                break
    return out


TEXT_FILES = ("install.sh", "uninstall.sh", "nxserver", "boot.html", "boot.sh", "config.json", "index.html", "app.js", "ui.css", "hls-1.2.0.min.js")


def normalise(name: str, data: bytes) -> bytes:
    """CRLF -> LF for the payloads the box executes or parses as text."""
    return data.replace(b"\r\n", b"\n") if name in TEXT_FILES else data


def human(n: float) -> str:
    for unit in ("B", "KB", "MB"):
        if n < 1024 or unit == "MB":
            return f"{n:.0f} B" if unit == "B" else f"{n:.1f} {unit}"
        n /= 1024
    return f"{n:.1f} MB"


# --------------------------------------------------------------------------- #
# The box's shell over telnet
# --------------------------------------------------------------------------- #

class Shell:
    """A command channel that knows when a command has finished.

    Every command is followed by `echo <marker>$?`, so the reader waits for the
    marker instead of guessing a delay - the same trick tools/qc.py uses. Output
    is returned verbatim apart from carriage returns and the echoed command.
    """

    def __init__(self, host: str, port: int, timeout: float = 20.0):
        self.host, self.port = host, port
        try:
            self.sock = socket.create_connection((host, port), timeout=timeout)
        except OSError as exc:
            raise HDFRError(f"cannot reach {host}:{port} - is the box powered on and on this network? ({exc})")
        self.sock.settimeout(2.0)
        self._n = 0
        self._pending = b""
        self._drain(0.7)  # banner and first prompt
        # The shell echoes what we type; a multi-megabyte payload would otherwise
        # come back at us and stall the transfer. Not fatal if it is unsupported.
        self.run("stty -echo 2>/dev/null; true", timeout=15)

    # -- plumbing ---------------------------------------------------------- #
    def _drain(self, seconds: float) -> None:
        """Read whatever is waiting into _pending. Nothing is ever discarded:
        on a fast link the answer to a command can arrive while the sender is
        still draining, and dropping it would make the marker wait forever."""
        end = time.time() + seconds
        while time.time() < end:
            try:
                chunk = self.sock.recv(65536)
            except socket.timeout:
                continue
            except OSError:
                break
            if not chunk:
                break
            self._pending += chunk
            end = min(end, time.time() + 0.25)

    def _mark(self) -> str:
        self._n += 1
        return f"__HDFRCTL{self._n}__"

    def _pump(self, keep: int | None = None) -> None:
        """Move everything readable into _pending without ever discarding output."""
        while True:
            ready, _, _ = select.select([self.sock], [], [], 0)
            if not ready:
                return
            try:
                chunk = self.sock.recv(65536)
            except OSError:
                return
            if not chunk:
                raise HDFRError("the connection closed")
            self._pending += chunk
            if keep and len(self._pending) > keep:
                self._pending = self._pending[-keep:]

    def _send(self, data: bytes) -> None:
        view = memoryview(data)
        while view:
            self._pump(keep=1 << 20)  # echo backlog is not needed, the marker still is
            part, view = view[:8192], view[8192:]
            self.sock.settimeout(60.0)
            self.sock.sendall(part)
        self.sock.settimeout(2.0)

    def _read_until(self, mark: str, timeout: float) -> tuple[int, str]:
        pattern = re.compile(re.escape(mark) + r"(\d+)")
        end = time.time() + timeout
        while True:
            text = self._pending.decode("utf-8", "replace")
            m = pattern.search(text)
            if m:
                out = text[: m.start()]
                after = text[m.end() :]
                for lead in ("\r\n", "\n"):
                    if after.startswith(lead):
                        after = after[len(lead) :]
                        break
                self._pending = after.encode("utf-8", "replace")
                return int(m.group(1)), out
            if time.time() > end:
                raise HDFRError(f"the shell did not answer within {timeout:.0f}s")
            try:
                chunk = self.sock.recv(65536)
            except socket.timeout:
                continue
            if not chunk:
                raise HDFRError("the connection closed before the command finished")
            self._pending += chunk

    # -- public ------------------------------------------------------------ #
    def run(self, cmd: str, timeout: float = 60.0) -> tuple[int, str]:
        mark = self._mark()
        self._send(f"{cmd}\necho {mark}$?\n".encode())
        return self._read_until(mark, timeout)

    def probe(self, key: str, cmd: str, timeout: float = 30.0) -> str:
        """Run `cmd` and return its first line of output, via a KEY= prefix."""
        # stderr is dropped: a command that chatters on stderr still has a value
        # worth reading, and a merged stream would corrupt it.
        rc, out = self.run(f'echo "{key}=$({{ {cmd} ; }} 2>/dev/null)"', timeout)
        # The shell prompt can share the line with the answer, so match the value
        # wherever it appears rather than requiring the line to start with it.
        m = re.search(r"(?:^|\s)" + re.escape(key) + r"=([^\r\n]*)", out)
        if m:
            return m.group(1).strip()
        raise HDFRError(f"could not read {key} from the shell (rc={rc}): {out.strip()[:200]}")

    def encoder(self) -> str:
        """How this shell can be given binary: base64, hex or octal.

        Not every busybox ships base64 (measured: 1.21 without the applet), but its
        printf understands hex ('\\x41') and octal ('\\101') escapes, so hex is the
        fallback and octal the last resort. Each is verified by writing one byte and
        counting it.
        """
        cached = getattr(self, "_enc", None)
        if cached:
            return cached
        if self.probe("B64", "command -v base64 || echo none") not in ("", "none"):
            self._enc = "base64"
        elif self.probe("B64B", "busybox base64 </dev/null >/dev/null 2>&1; echo $?") == "0":
            self._enc = "busybox-base64"
        elif self.probe("HEX", "printf '\\x41' > /tmp/.hdfrctl_p; wc -c < /tmp/.hdfrctl_p; rm -f /tmp/.hdfrctl_p") == "1":
            self._enc = "hex"
        elif self.probe("OCT", "printf '%b' '\\101' > /tmp/.hdfrctl_p; wc -c < /tmp/.hdfrctl_p; rm -f /tmp/.hdfrctl_p") == "1":
            self._enc = "octal"
        else:
            self._enc = "none"
        return self._enc

    def push(self, remote: str, data: bytes, timeout: float = 900.0) -> str:
        enc = self.encoder()
        if enc in ("base64", "busybox-base64"):
            prefix = "busybox " if enc == "busybox-base64" else ""
            encoded = base64.b64encode(data).decode()
            body = "\n".join(encoded[i : i + 76] for i in range(0, len(encoded), 76))
            script = f"{prefix}base64 -d > {remote} <<'__HDFRCTL_B64__'\n{body}\n__HDFRCTL_B64__"
            rc, out = self.run(script, timeout)
            if rc != 0:
                raise HDFRError(f"pushing {remote} failed (rc={rc}): {out.strip()[-300:]}")
            return enc
        if enc == "none":
            raise HDFRError("this shell has no base64 and no printf escapes - use --method http")
        # Escapes are 4 characters per byte for hex, 4 for octal; send a slice at a
        # time so the shell never has to hold a whole file in one command line.
        chunk = 32768 if enc == "hex" else 24576
        rc, _ = self.run(f": > {remote}")
        if rc != 0:
            raise HDFRError(f"cannot create {remote}")
        for start in range(0, len(data), chunk):
            part = data[start : start + chunk]
            if enc == "hex":
                escapes = "".join(f"\\x{b:02x}" for b in part)
                cmd = f"printf '{escapes}' >> {remote}"
            else:
                escapes = "".join(f"\\{b:03o}" for b in part)
                cmd = f"printf '%b' '{escapes}' >> {remote}"
            rc, out = self.run(cmd, timeout=180)
            if rc != 0:
                raise HDFRError(f"pushing {remote} (offset {start}) failed (rc={rc}): {out.strip()[-200:]}")
        return enc

    def close(self) -> None:
        try:
            self.sock.close()
        except OSError:
            pass


# --------------------------------------------------------------------------- #
# Transport: a throwaway HTTP server for the box to pull from
# --------------------------------------------------------------------------- #

class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, fmt, *args):  # noqa: D401 - silence the access log
        pass


def local_address_towards(host: str, port: int) -> str:
    s = socket.socket()
    try:
        s.connect((host, port))
        return s.getsockname()[0]
    finally:
        s.close()


def start_file_server(directory: str, port: int) -> http.server.ThreadingHTTPServer:
    handler = functools.partial(QuietHandler, directory=directory)
    httpd = http.server.ThreadingHTTPServer(("0.0.0.0", port), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


CURL = "$(command -v curl || echo /usr/local/bin/curl/curl)"


# --------------------------------------------------------------------------- #
# Commands
# --------------------------------------------------------------------------- #

def cmd_status(sh: Shell, man: dict[str, str]) -> dict:
    installed = sh.probe("INSTALLED", f"test -x {INSTALLED} && echo yes || echo no")
    staged = sh.probe("STAGED", f"test -r {STAGE}/hdfrd && md5sum {STAGE}/hdfrd || echo none")
    version = ""
    if installed == "yes":
        version = sh.probe("VERSION", f"{INSTALLED} -version")
    info = {"installed": installed == "yes", "version": version, "staged_md5": staged.split()[0] if staged else "none"}
    info["staged"] = info["staged_md5"] in {md5_file(p) for p in man.values()}
    info["build_md5"] = md5_file(man["hdfrd"]) if "hdfrd" in man else "none"
    return info


def cmd_stage(sh: Shell, man: dict[str, str], host: str, port: int, http_port: int, method: str) -> None:
    if "hdfrd" not in man:
        raise HDFRError(f"{os.path.relpath(BUILD, ROOT)}/hdfr/hdfrd is missing - run build.py first")
    if "install.sh" not in man:
        raise HDFRError(f"{os.path.relpath(BUILD, ROOT)}/hdfr/install.sh is missing - run build.py first")

    # Text payloads are normalised before they leave: a CRLF checkout produces a
    # shell script that dies on its first line on the box ("set -u\r").
    payload: dict[str, bytes] = {}
    for name, path in man.items():
        with open(path, "rb") as fh:
            payload[name] = normalise(name, fh.read())

    rc, _ = sh.run(f"mkdir -p {STAGE} && rm -f {STAGE}/*")
    if rc != 0:
        raise HDFRError("could not create the stage directory on the box")

    transport = method
    base = ""
    httpd = None
    workspace = None
    if method in ("auto", "http"):
        workspace = tempfile.mkdtemp(prefix="hdfr-stage-")
        for name, data in payload.items():
            with open(os.path.join(workspace, name), "wb") as fh:
                fh.write(data)
        httpd = start_file_server(workspace, http_port)
        ip = local_address_towards(host, port)
        base = f"http://{ip}:{http_port}"
        code = sh.probe("PROBE", f"{CURL} -s -m 5 -o /dev/null -w '%{{http_code}}' {base}/hdfrd")
        if code == "200":
            transport = "http"
            say(f"    transport: http - the box pulls from {base}")
        else:
            say(f"    transport: http unreachable from the box (probe returned {code!r}), falling back to telnet")
            transport = "telnet"

    try:
        if transport == "telnet":
            encoding = sh.encoder()
            if encoding == "none":
                raise HDFRError(
                    "this shell has neither base64 nor working printf escapes - "
                    "run from a host the box can reach and use --method http"
                )
            say(f"    encoding: {encoding}")

        for name, data in sorted(payload.items()):
            if transport == "http":
                rc, out = sh.run(f"{CURL} -fsS -m 240 -o {STAGE}/{name} {base}/{name}", timeout=300)
                if rc != 0:
                    raise HDFRError(f"the box could not fetch {name}: {out.strip()[-200:]}")
            else:
                sh.push(f"{STAGE}/{name}", data)
            remote = sh.probe(f"MD5_{name.upper().replace('.', '_')}", f"md5sum {STAGE}/{name} | cut -d' ' -f1")
            local = hashlib.md5(data).hexdigest()
            ok = remote == local
            say(f"    {'ok  ' if ok else 'BAD '} {name:<18} {human(len(data)):>9}  {remote[:8]}  {transport}")
            if not ok:
                raise HDFRError(f"{name} arrived corrupted (md5 {remote} != {local})")

        # A syntax check on the box catches a damaged or CRLF script here rather
        # than half way through an install.
        for name in ("install.sh", "uninstall.sh"):
            if name in payload:
                rc, out = sh.run(f"sh -n {STAGE}/{name}")
                if rc != 0:
                    raise HDFRError(f"{name} is not valid shell on the box: {out.strip()[-200:]}")

        say(f"    staged {len(payload)} files in {STAGE}")
    finally:
        if httpd is not None:
            httpd.shutdown()
        if workspace:
            shutil.rmtree(workspace, ignore_errors=True)


def cmd_install(sh: Shell, man: dict[str, str], start: bool, host: str) -> None:
    if "hdfrd" not in man:
        raise HDFRError(f"{os.path.relpath(BUILD, ROOT)}/hdfr/hdfrd is missing - run build.py first")
    want = md5_file(man["hdfrd"])
    have = sh.probe("STAGED", f"test -r {STAGE}/hdfrd && md5sum {STAGE}/hdfrd || echo none")
    if have == "none":
        raise HDFRError(f"nothing staged in {STAGE} - run Stage (1) first")
    if have.split()[0] != want:
        raise HDFRError(
            f"the staged hdfrd does not match {os.path.relpath(BUILD, ROOT)}/hdfr/hdfrd - stage again so the box gets this build"
        )

    say("    running the staged install.sh")
    # Never let a remote install reboot the box: this tool starts the daemon
    # itself (--start) and a reboot would kill the session mid-stage.
    # gen2 writes hdfrd + assets to UBIFS and syncs; allow more than the gen3
    # timeout for the slow flash on that box.
    rc, out = sh.run(f"HDFI_NOREBOOT=1 sh {STAGE}/install.sh {STAGE}", timeout=600)
    for line in out.replace("\r", "\n").split("\n"):
        if line.strip() and not line.startswith("sh-3.2#"):
            say("      " + line.strip())
    if rc != 0:
        raise HDFRError(f"install.sh failed (rc={rc})")

    version = sh.probe("VERSION", f"{INSTALLED} -version")
    say(f"    installed: {version}")

    if start:
        say("    starting the daemon now (otherwise it starts on the next boot)")
        if TARGET == "m605t":
            sh.run("sh /root/HDFR/boot.sh >/dev/null 2>&1; echo ok", timeout=30)
        else:
            sh.run(f"cd /root/HDFR && setsid ./hdfrd -serve >>logs/hdfrd.log 2>&1 & echo ok", timeout=30)
        deadline = time.time() + 30
        while time.time() < deadline:
            try:
                with urllib.request.urlopen(f"http://{host}:8080/discover.json", timeout=3) as r:
                    if r.status == 200:
                        info = json.loads(r.read().decode())
                        say(f"    answering on :8080 - {info.get('FriendlyName')} / {info.get('FirmwareVersion')}")
                        break
            except Exception:
                time.sleep(1.5)
        else:
            say("    warning: the daemon is not answering on :8080 yet - check /root/HDFR/logs/hdfrd.log")


def cmd_uninstall(sh: Shell) -> None:
    installed = sh.probe("INSTALLED", f"test -x {INSTALLED} && echo yes || echo no")
    backup = sh.probe("BACKUP", f"test -f {BACKUP} && echo yes || echo no")
    if installed != "yes":
        raise HDFRError("HDFR does not look installed (no /root/HDFR/hdfrd) - nothing to uninstall")
    if backup != "yes":
        raise HDFRError(
            f"no {BACKUP_LABEL} at {BACKUP} - refusing, "
            "the boot hook could not be restored"
        )

    script = f"{STAGE}/uninstall.sh"
    have = sh.probe("STAGED", f"test -r {script} && echo yes || echo no")
    if have != "yes":
        raise HDFRError(f"{script} is not staged - run Stage (1) first so the box has uninstall.sh")

    say("    running uninstall.sh")
    rc, out = sh.run(f"sh {script}", timeout=180)
    for line in out.replace("\r", "\n").split("\n"):
        if line.strip() and not line.startswith("sh-3.2#"):
            say("      " + line.strip())
    if rc != 0:
        raise HDFRError(f"uninstall.sh failed (rc={rc})")

    gone = sh.probe("GONE", f"test -d /root/HDFR && echo no || echo yes")
    if gone != "yes":
        raise HDFRError("/root/HDFR still exists after uninstall")
    if TARGET == "m605t":
        say("    removed /root/HDFR; the vendor homepage is back - power-cycle for a stock boot")
    else:
        say("    removed /root/HDFR; the vendor launcher is back - power-cycle for a stock boot")


# --------------------------------------------------------------------------- #
# Menu
# --------------------------------------------------------------------------- #

def menu(sh_factory, host: str, port: int, args) -> int:
    man = manifest()
    say("")
    while True:
        try:
            sh = sh_factory()
        except HDFRError as exc:
            say(f"error: {exc}")
            return 1
        try:
            st = cmd_status(sh, man)
        finally:
            sh.close()

        say(f"  box {host}:{port}  target {TARGET}")
        say(f"    installed  {'yes - ' + st['version'] if st['installed'] else 'no'}")
        if not man:
            say("    build      missing - run build.py")
        else:
            say(f"    build      {len(man)} files, hdfrd {st['build_md5'][:8]}")
        staged = "none"
        if st["staged_md5"] != "none":
            staged = st["staged_md5"][:8] + (" (matches build)" if st["staged"] else " (STALE)")
        say(f"    staged     {staged}")
        say("")

        choose = input("  1 stage   2 install   3 uninstall   0 exit\n  > ").strip()
        if choose in ("0", "q", ""):
            return 0
        try:
            sh = sh_factory()
            try:
                if choose == "1":
                    cmd_stage(sh, man, host, port, args.http_port, args.method)
                elif choose == "2":
                    if not st["staged"]:
                        raise HDFRError("nothing staged that matches build/ - run Stage (1) first")
                    if st["installed"] and not args.yes:
                        ans = input("  HDFR is already installed - replace it? [y/N] ").strip().lower()
                        if ans != "y":
                            say("  cancelled")
                            continue
                    cmd_install(sh, man, args.start, host)
                elif choose == "3":
                    if not args.yes:
                        ans = input("  remove HDFR from the box (launcher restored, /root/HDFR deleted)? type yes: ").strip()
                        if ans != "yes":
                            say("  cancelled")
                            continue
                    cmd_uninstall(sh)
                else:
                    say("  unknown choice")
            finally:
                sh.close()
        except HDFRError as exc:
            say(f"  error: {exc}")
        say("")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--target", choices=sorted(TARGETS), default="m616t",
                    help="device generation payload to use (default: m616t)")
    ap.add_argument("--host", default="10.1.1.126", help="box address for telnet (default 10.1.1.126)")
    ap.add_argument("--port", type=int, default=2323, help="telnet port (default 2323)")
    ap.add_argument("--action", choices=("stage", "install", "uninstall", "status"), help="run one command instead of the menu")
    ap.add_argument("--method", choices=("auto", "http", "telnet"), default="auto", help="how files reach the box")
    ap.add_argument("--http-port", type=int, default=8099, help="port for the throwaway staging server")
    ap.add_argument("--start", action="store_true", help="start the daemon after install instead of waiting for a power-cycle")
    ap.add_argument("--yes", action="store_true", help="do not ask before replacing or removing")
    args = ap.parse_args()

    global TARGET, BUILD, BACKUP, BACKUP_LABEL, FILES
    TARGET = args.target
    spec = TARGETS[TARGET]
    BUILD = spec["build"]
    BACKUP = spec["backup"]
    BACKUP_LABEL = spec["backup_label"]
    FILES = spec["files"]

    build_label = os.path.relpath(BUILD, ROOT)
    if not os.path.isdir(BUILD):
        say(f"error: {build_label}/ does not exist - run build.py --target {TARGET} first")
        return 1

    if not os.access(os.path.join(BUILD, "hdfr", "hdfrd"), os.R_OK):
        say(f"error: {build_label}/hdfr/hdfrd is missing - run build.py --target {TARGET} first")
        return 1

    def open_shell() -> Shell:
        return Shell(args.host, args.port)

    if args.action is None:
        return menu(open_shell, args.host, args.port, args)

    man = manifest()
    try:
        sh = open_shell()
    except HDFRError as exc:
        say(f"error: {exc}")
        return 1
    try:
        if args.action == "status":
            st = cmd_status(sh, man)
            say(f"  installed  {'yes - ' + st['version'] if st['installed'] else 'no'}")
            say(f"  build      {len(man)} files, hdfrd {st['build_md5'][:8]}")
            say(f"  staged     {st['staged_md5'][:8] if st['staged_md5'] != 'none' else 'none'}"
                + (" (matches build)" if st["staged"] else ""))
        elif args.action == "stage":
            cmd_stage(sh, man, args.host, args.port, args.http_port, args.method)
        elif args.action == "install":
            cmd_install(sh, man, args.start, args.host)
        elif args.action == "uninstall":
            if not args.yes and input("  remove HDFR? type yes: ").strip() != "yes":
                say("  cancelled")
                return 1
            cmd_uninstall(sh)
    except HDFRError as exc:
        say(f"error: {exc}")
        return 1
    finally:
        sh.close()
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        say("\ninterrupted")
        sys.exit(130)
