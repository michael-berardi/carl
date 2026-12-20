#!/usr/bin/env python3
"""Local stand-in for the Telegram Bot API, used only by test_carl_clack.sh.

Scripted conversation:
  poll 1: an allowed chat sends /run commands, an unlisted chat tries too
  poll 2: button taps (unlisted chat, valid approve, replayed approve, deny)
  poll 3+: nothing, so `gateway --telegram --once` exits
Every request is appended to the log file as one JSON line.
"""
import http.server, json, sys

port_file, log_file, marker = sys.argv[1], sys.argv[2], sys.argv[3]
ALLOWED, STRANGER = 4242, 999
state = {"polls": 0, "cards": [], "next_message_id": 77}


def log(entry):
    with open(log_file, "a") as f:
        f.write(json.dumps(entry) + "\n")


def message(update_id, chat, text):
    return {"update_id": update_id, "message": {"message_id": update_id, "chat": {"id": chat, "type": "private"},
                                                 "from": {"id": chat}, "text": text}}


def tap(update_id, cb_id, chat, data, message_id):
    return {"update_id": update_id, "callback_query": {"id": cb_id, "from": {"id": chat}, "data": data,
            "message": {"message_id": message_id, "chat": {"id": chat, "type": "private"}}}}


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length).decode()
        try:
            body = json.loads(raw) if raw else {}
        except ValueError:
            body = {"_raw": raw}
        parts = self.path.strip("/").split("/")
        method = parts[-1]
        log({"path": self.path, "method": method, "body": body})
        result = True
        if method == "getUpdates":
            state["polls"] += 1
            result = []
            if state["polls"] == 1:
                result = [
                    message(1, ALLOWED, "/run echo hello"),
                    message(2, STRANGER, "/run echo intruder"),
                    message(3, ALLOWED, "/run rm -rf /"),
                    message(4, ALLOWED, "/run touch " + marker),
                ]
            elif state["polls"] == 2 and len(state["cards"]) >= 2:
                first, second = state["cards"][0], state["cards"][1]
                result = [
                    tap(5, "cb-stranger", STRANGER, "approve:" + first["id"], first["message_id"]),
                    tap(6, "cb-approve", ALLOWED, "approve:" + first["id"], first["message_id"]),
                    tap(7, "cb-replay", ALLOWED, "approve:" + first["id"], first["message_id"]),
                    tap(8, "cb-deny", ALLOWED, "deny:" + second["id"], second["message_id"]),
                ]
        elif method == "sendMessage":
            mid = state["next_message_id"]
            state["next_message_id"] += 1
            keyboard = (body.get("reply_markup") or {}).get("inline_keyboard")
            if keyboard:
                data = keyboard[0][0].get("callback_data", "")
                if data.startswith("approve:"):
                    state["cards"].append({"id": data.split(":", 1)[1], "message_id": mid})
            result = {"message_id": mid, "chat": {"id": body.get("chat_id")}}
        out = json.dumps({"ok": True, "result": result}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
with open(port_file, "w") as f:
    f.write(str(server.server_address[1]))
server.serve_forever()
