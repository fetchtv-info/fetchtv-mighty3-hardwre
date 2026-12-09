#!/usr/bin/env python3
"""Stub host for the on-box UI: serves hdfr/assets and a fake /api/* so the page
can be exercised in a desktop browser (no AVPlayer, no tuner)."""
import json, os, sys
from http.server import BaseHTTPRequestHandler, HTTPServer

ASSETS = os.environ.get("ASSETS", "/home/hermes/hdfr-repo/hdfr/assets")

STATE = {
    "version": "0.9.1", "phase": 6, "ip": "10.1.1.94", "http_port": 8080,
    "friendly_name": "FetchTV M616T", "device_id": "1064B1A0", "debug": True,
    "uptime_s": 547, "boot_count": 2, "engine": "recorder", "tuner_count": 3,
    "streams": ["7", "70", "72", "74", "75", "76"],
    "slots": ["tuner3: 177.500 MHz, lcn 74 7mate Adelaide, lcn 7 7 Adelaide (6 viewers)"],
    "network": {"iface": "eth0", "mac": "0c:56:5c:65:f2:27", "ip": "10.1.1.94",
                "mask": "255.255.255.0", "prefix": 24, "gateway": "10.1.1.1",
                "dns": ["10.1.1.1"], "mode": "manual", "link_up": True, "wifi": False,
                # deliberately different from the live address: the editor must show
                # what the file says, not what the interface has
                "file": {"mode": "manual", "ip": "10.1.1.51", "mask": "255.255.255.0",
                         "gateway": "10.1.1.254", "dns": "9.9.9.9"},
                "pending": {"mode": "manual", "ip": "10.1.1.51", "mask": "255.255.255.0",
                            "gateway": "10.1.1.254", "dns": "9.9.9.9"}},
    "pump": [],
    "viewing_lcn": {"lcn": 7, "name": "7 Adelaide"},
    "pvr_free_gb": 223.4, "pvr_low": False, "max_stream_h": 0,
    "tuner_warning": "", "last_report": {"id": 231, "cmd": "setfile", "ok": True, "detail": "set file record51.mpg"},
    "learn": {"running": False, "unmapped": 0}, "aliases": {}, "unrecordable": [],
    "config_error": "", "guide_offset": 0, "log_bytes": 101311,
}

GUIDE = {"age_hours": 1, "city": "Adelaide", "size": 9261015, "source": "downloaded",
         "refreshing": False, "last_ok": "2026-12-07T08:07:37Z",
         "last_error": "lookup xmltv.net: connection refused (retried at next refresh)",
         "path": "/root/HDFR/guide/guide.xml", "url": "https://xmltv.net/xml_files/Adelaide.xml"}

CITIES = {"cities": ["Adelaide", "Brisbane", "Canberra", "Darwin", "Hobart", "Melbourne", "Perth", "Sydney"]}


class H(BaseHTTPRequestHandler):
    def _send(self, code, body, ctype="application/json"):
        if isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        p = self.path.split("?")[0]
        if p in ("/ui/", "/ui/index.html", "/index.html"):
            return self._file("index.html", "text/html; charset=utf-8")
        if p == "/app.js":
            return self._file("app.js", "application/javascript; charset=utf-8")
        if p == "/ui.css":
            return self._file("ui.css", "text/css; charset=utf-8")
        if p == "/frame.html":
            with open("/tmp/osd_frame.html", "rb") as fh:
                return self._send(200, fh.read(), "text/html; charset=utf-8")
        if p == "/api/network":
            self._send(200, json.dumps(STATE["network"]))
            return
        if p == "/api/state":
            return self._send(200, json.dumps(STATE))
        if p == "/api/guide":
            return self._send(200, json.dumps(GUIDE))
        if p == "/api/cities":
            return self._send(200, json.dumps(CITIES))
        if p == "/api/next":
            return self._send(200, "{}")
        if p == "/api/log":
            from urllib.parse import unquote, urlparse
            q = urlparse(self.path).query
            msg = unquote(q.split("msg=")[1]) if "msg=" in q else ""
            if msg:
                with open("/tmp/uistub.log", "a") as fh:
                    fh.write(msg + "\n")
            return self._send(200, "ok", "text/plain")
        if p == "/api/pvr":
            return self._send(200, json.dumps({"files": []}))
        return self._send(404, "not found", "text/plain")

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        self.rfile.read(n)
        return self._send(200, json.dumps({"ok": True}))

    def _file(self, name, ctype):
        with open(os.path.join(ASSETS, name), "rb") as fh:
            self._send(200, fh.read(), ctype)

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8099
    print("ui stub on http://127.0.0.1:%d/ui/" % port, flush=True)
    HTTPServer(("127.0.0.1", port), H).serve_forever()
