#!/usr/bin/env python3
"""A test update feed on http://127.0.0.1:8098/ for a folder: /v1/updates/melon -> melon.json, any other path is a file in it."""
import http.server, os, sys

root = sys.argv[1]

class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        path = self.path.split("?")[0]
        name = "melon.json" if path.startswith("/v1/updates/melon") else os.path.basename(path)
        full = os.path.join(root, name)
        if not os.path.isfile(full):
            self.send_response(404); self.end_headers(); return
        data = open(full, "rb").read()
        self.send_response(200)
        self.send_header("Content-Type", "application/json" if name.endswith(".json") else "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def log_message(self, *a): pass

http.server.ThreadingHTTPServer(("127.0.0.1", 8098), H).serve_forever()
