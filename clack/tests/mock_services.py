#!/usr/bin/env python3
"""Local stand-in for GitHub releases, Slack and Discord, used only by test_carl_clack.sh.

Usage: mock_services.py PORT_FILE LOG_FILE DOWNLOADS. Each service answers as the real one does to a request it cannot read:
without the JSON content type or the right token nothing is accepted. Every request is appended to the log as one JSON line.
"""
import http.server, json, os, sys

port_file, log_file, downloads = sys.argv[1:4]


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def answer(self, status, body, kind="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def note(self, body=""):
        seen = {k: self.headers.get(k, "") for k in ("User-Agent", "Accept", "Content-Type", "Authorization")}
        with open(log_file, "a") as f:
            f.write(json.dumps({"path": self.path, "body": body, **seen}) + "\n")

    def do_GET(self):
        self.note()
        if self.path == "/health":  # the Node.js gateway refuses a request without its key, this one too
            return self.answer(401, {"error": {"message": "missing or wrong bearer key", "type": "unauthorized"}})
        if self.path == "/release":
            return self.answer(200, {"tag_name": "v9.9.9"})
        if self.path == "/limited":
            return self.answer(403, {"message": "API rate limit exceeded"})
        name = os.path.join(downloads, os.path.basename(self.path))
        if self.path.startswith("/dl/") and os.path.isfile(name):
            with open(name, "rb") as f:
                return self.answer(200, f.read(), "application/octet-stream")
        self.answer(404, {"message": "Not Found"})

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
        self.note(raw)
        is_json = self.headers.get("Content-Type", "").startswith("application/json")
        token = self.headers.get("Authorization", "")
        body = json.loads(raw) if is_json else {}
        if self.path == "/slack/chat.postMessage":
            if token != "Bearer xoxb-test":
                return self.answer(200, {"ok": False, "error": "not_authed"})
            if body.get("channel") != "C1":
                return self.answer(200, {"ok": False, "error": "channel_not_found"})
            return self.answer(200, {"ok": True})
        if self.path.startswith("/discord/channels/"):
            if token != "Bot discord-test":
                return self.answer(401, {"message": "401: Unauthorized"})
            if self.path != "/discord/channels/42/messages":
                return self.answer(404, {"message": "Unknown Channel"})
            return self.answer(200, {"id": "1"}) if body.get("content") else self.answer(400, {"message": "Cannot send an empty message"})
        if self.path == "/hook":
            return self.answer(200, b"ok", "text/plain") if body.get("text") or body.get("content") else self.answer(400, b"no_text", "text/plain")
        self.answer(404, {"message": "Not Found"})


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
with open(port_file + ".tmp", "w") as f:
    f.write(str(server.server_address[1]))
os.replace(port_file + ".tmp", port_file)
server.serve_forever()
