#!/usr/bin/env python3
"""Local stand-in for a chat-completions API, used only by test_carl_clack.sh to drive a real Gauss.

A user message "agent-runs: <command>" is answered with a bash tool call for that command; the result of the tool is then
repeated as the reply, so a test sees exactly what the model was told. "agent-delegates: <command>" first starts a worker
that is told to run the command.
"""
import http.server, json, sys


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
        text = lambda m: m["content"] if isinstance(m.get("content"), str) else "".join(p.get("text", "") for p in m.get("content") or [])
        last = body["messages"][-1]
        if last["role"] == "tool":
            delta, finish = {"role": "assistant", "content": "TOOL SAID " + text(last)}, "stop"
        else:
            name, arguments = "bash", {"command": text(last).split("agent-runs: ", 1)[-1].split("\n")[0]}
            if "agent-delegates: " in text(last):
                task = "agent-runs: " + text(last).split("agent-delegates: ", 1)[-1].split("\n")[0]
                name, arguments = "usap_subagents", {"goal": "test", "tasks": [{"label": "helper", "task": task}]}
            call = {"index": 0, "id": "call_1", "type": "function", "function": {"name": name, "arguments": json.dumps(arguments)}}
            delta, finish = {"role": "assistant", "tool_calls": [call]}, "tool_calls"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for choice in ({"index": 0, "delta": delta, "finish_reason": None}, {"index": 0, "delta": {}, "finish_reason": finish}):
            self.wfile.write(("data: " + json.dumps({"id": "x", "object": "chat.completion.chunk", "choices": [choice]}) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
with open(sys.argv[1], "w") as f:
    f.write(str(server.server_address[1]))
server.serve_forever()
