#!/usr/bin/env python3
"""Local stand-in for a model CLI that reaches Gauss's tools over MCP, used only by test_carl_clack.sh.

It calls bash once with the command after "agent-runs: " in the prompt and repeats the result as its answer.
"""
import json, sys, urllib.request

argv, prompt = sys.argv[1:], sys.stdin.read()
server = list(json.load(open(argv[argv.index("--mcp-config") + 1]))["mcpServers"].values())[0]
command = prompt.rsplit("agent-runs: ", 1)[-1].split('"')[0].split("\\")[0]
request = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "bash", "arguments": {"command": command}}}
answer = urllib.request.urlopen(urllib.request.Request(server["url"], data=json.dumps(request).encode(), method="POST",
                                headers={"Content-Type": "application/json", **server["headers"]}), timeout=60)
said = "TOOL SAID " + json.load(answer)["result"]["content"][0]["text"]
print(json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": said}]}}), flush=True)
print(json.dumps({"type": "result", "subtype": "success", "is_error": False, "result": said}), flush=True)
