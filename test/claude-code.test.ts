import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildFrames,
  Capture,
  clearLoginCooldown,
  isAccountRefusal,
  MAX_TOOL_NAME,
  normalizeSchema,
  pinMessageBreakpoint,
  signatureTag,
  streamClaude,
  wireToolName,
} from "../src/providers/claude-code.ts";

const ctx = (messages: any[]) => ({ messages }) as any;

test("buildFrames: merges user turns, pairs tools, drops orphans and blanks, ends with a user frame", () => {
  const tag = signatureTag(undefined, "claude-sonnet-5-5");
  const { frames } = buildFrames(ctx([
    { role: "system", content: "SYS", toolsAdded: [{ name: "bash", description: "d", parameters: { type: "object" } }], timestamp: 0 },
    { role: "user", content: "hi", timestamp: 1 },
    { role: "assistant", provider: "claude-code", content: [
      { type: "thinking", thinking: "t", thinkingSignature: tag + "SIG" },
      { type: "thinking", thinking: "foreign", thinkingSignature: "carl1:other:X" },
      { type: "text", text: "   " },
      { type: "toolCall", id: "call|1", name: "bash", arguments: { command: "ls" } },
      { type: "toolCall", id: "orphan", name: "bash", arguments: {} },
    ], timestamp: 2 },
    { role: "toolResult", toolCallId: "call|1", toolName: "bash", content: [{ type: "text", text: "" }], isError: false, timestamp: 3 },
    { role: "user", content: [{ type: "image", data: "x".repeat(10), mimeType: "image/heic" }], timestamp: 4 },
  ]), false, tag);
  assert.equal(frames.length, 3);
  const assistant = frames[1].message.content;
  assert.deepEqual(assistant.map((b: any) => b.type), ["thinking", "tool_use"]);
  assert.equal(assistant[0].signature, "SIG", "own signature replayed without the tag");
  assert.equal(assistant[1].id, "call_1", "tool ids sanitised");
  const lastUser = frames[2].message.content;
  assert.equal(lastUser[0].type, "tool_result");
  assert.equal(lastUser[0].tool_use_id, "call_1");
  assert.deepEqual(lastUser[0].content, [{ type: "text", text: "(no output)" }], "blank tool output never sent as an empty block");
  assert.match(lastUser[1].text, /image omitted: image\/heic/);
});

test("buildFrames: signatures from another login or model are dropped", () => {
  const ownTag = signatureTag("/a", "claude-sonnet-5-5");
  const { frames } = buildFrames(ctx([
    { role: "user", content: "q", timestamp: 1 },
    { role: "assistant", provider: "claude-code", content: [{ type: "thinking", thinking: "t", thinkingSignature: ownTag + "S" }, { type: "text", text: "a" }], timestamp: 2 },
    { role: "user", content: "q2", timestamp: 3 },
  ]), false, signatureTag("/b", "claude-sonnet-5-5"));
  assert.deepEqual(frames[1].message.content.map((b: any) => b.type), ["text"]);
});

test("Capture rebuilds the message, guards cut-off tool arguments, records stream errors", () => {
  const c = new Capture();
  const sse = (o: any) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
  c.feed(sse({ type: "message_start", message: { id: "m", content: [], usage: { input_tokens: 5 } } }));
  c.feed(sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
  c.feed(sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hel" } }) + sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } }));
  c.feed(sse({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t", name: "mcp__carl__bash", input: {} } }));
  c.feed(sse({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"command":"l' } }));
  c.feed(sse({ type: "content_block_stop", index: 1 }));
  c.feed(sse({ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 9 } }));
  c.feed(sse({ type: "message_stop" }));
  assert.equal(c.message.content[0].text, "hello");
  assert.deepEqual(c.message.content[1].input, {});
  assert.ok(c.truncatedArgs);
  assert.equal(c.message.usage.output_tokens, 9);
  assert.ok(c.complete);
  const e = new Capture();
  e.feed(sse({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }));
  assert.equal(e.streamError?.type, "overloaded_error");
});

test("normalizeSchema strips null branches anywhere and top-level combinators", () => {
  const s = normalizeSchema({ anyOf: [{ type: "object" }], properties: { a: { anyOf: [{ type: "string" }, { type: "null" }] }, b: { type: ["number", "null"] } } });
  assert.equal(s.anyOf, undefined);
  assert.deepEqual(s.properties.a, { type: "string" });
  assert.equal(s.properties.b.type, "number");
});

test("pinMessageBreakpoint moves a trailing mark onto the replayed prefix and is fail-open", () => {
  const queried = [{ type: "tool_result", tool_use_id: "t1", content: "out" }];
  const body = { system: [{ type: "text", text: "S", cache_control: { type: "ephemeral" } }], messages: [
    { role: "user", content: [{ type: "text", text: "q" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "x", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "out" }, { type: "text", text: "<reminder date>", cache_control: { type: "ephemeral" } }] },
  ] };
  const out = JSON.parse(pinMessageBreakpoint(Buffer.from(JSON.stringify(body)), queried as any).toString());
  assert.equal(out.messages[2].content[1].cache_control, undefined, "mark removed from per-request context");
  assert.ok(out.messages[2].content[0].cache_control, "mark now on the replayed tool result (the stable prefix)");
  assert.ok(out.system[0].cache_control, "system marks untouched");
  const junk = Buffer.from("not json");
  assert.equal(pinMessageBreakpoint(junk, queried as any), junk);
});

test("buildFrames: tool names over 50 characters get a stable alias that maps back", () => {
  const long = "mcp__overseer__overseer_coordinator_note_disposition";
  const { tools, frames, toolNames } = buildFrames(ctx([
    { role: "system", content: "S", toolsAdded: [{ name: long, description: "d", parameters: { type: "object" } }, { name: "bash", description: "d", parameters: { type: "object" } }], timestamp: 0 },
    { role: "user", content: "q", timestamp: 1 },
    { role: "assistant", provider: "claude-code", content: [{ type: "toolCall", id: "c1", name: long, arguments: {} }], timestamp: 2 },
    { role: "toolResult", toolCallId: "c1", toolName: long, content: [{ type: "text", text: "ok" }], isError: false, timestamp: 3 },
  ]));
  const alias = tools[0].name;
  assert.ok(alias.length <= MAX_TOOL_NAME && /^[A-Za-z0-9_-]+$/.test(alias), alias);
  assert.equal(alias, wireToolName(long), "alias is stable across turns");
  assert.ok(alias.startsWith("mcp__overseer__overseer_coordinator_note"), "alias stays readable");
  assert.equal(tools[1].name, "bash", "short names unchanged");
  assert.equal(toolNames.get(alias), long);
  assert.equal(frames[1].message.content[0].name, "mcp__carl__" + alias, "history replays the alias");
  assert.ok(("mcp__carl__" + alias).length <= 64);
});

test("isAccountRefusal matches HTTP 401/402/429 and text-only quota/auth refusals without matching 400/500", () => {
  assert.equal(isAccountRefusal({ status: 429, message: "rate limited" }), true);
  assert.equal(isAccountRefusal({ status: 401, message: "unauthorized" }), true);
  assert.equal(isAccountRefusal({ status: 402, message: "payment required" }), true);
  assert.equal(isAccountRefusal({ status: 403, message: "billing_error: account suspended" }), true);
  assert.equal(isAccountRefusal({ message: "Claude upstream error: This request would exceed your account's rate limit. Please try again later." }), true);
  assert.equal(isAccountRefusal({ message: "Claude Code error: You've hit your limit · resets 1pm" }), true);
  assert.equal(isAccountRefusal({ message: "OAuth token has expired" }), true);
  assert.equal(isAccountRefusal({ status: 403, message: "Claude upstream error (HTTP 403): OAuth authentication is currently not allowed for this organization." }), true);
  assert.equal(isAccountRefusal({ status: 403, message: "forbidden: request blocked" }), false);
  assert.equal(isAccountRefusal({ status: 400, message: "Tool web_fetch is not allowed for this organization" }), false);
  assert.equal(isAccountRefusal({ status: 400, message: "invalid_request_error: bad input" }), false);
  assert.equal(isAccountRefusal({ status: 400, message: "rate limit field is invalid" }), false);
  assert.equal(isAccountRefusal({ status: 500, message: "internal server error: rate limit tracker failed" }), false);
  assert.equal(isAccountRefusal({ message: "Claude declined: policy" }), false);
  assert.equal(signatureTag("/acct/", "claude-sonnet-5-5"), signatureTag("/acct", "claude-sonnet-5-5"));
});

test("streamClaude fails over to the backup login on HTTP 429 and cools down the limited login", async (t) => {
  clearLoginCooldown();
  const dir = mkdtempSync(join(tmpdir(), "carl-claude-failover-"));
  t.after(() => {
    clearLoginCooldown();
    rmSync(dir, { recursive: true, force: true });
  });
  const acct1 = join(dir, "acct-1");
  const acct2 = join(dir, "acct-2");
  const seenAccounts: string[] = [];

  const upstream = createServer((req, res) => {
    const account = String(req.headers["x-test-account"] ?? "");
    seenAccounts.push(account);
    if (account === acct1) {
      const body = JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "This request would exceed your account's rate limit. Please try again later." } });
      res.writeHead(429, { "content-type": "application/json" }).end(body);
      return;
    }
    const sse = (o: any) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(sse({ type: "message_start", message: { id: "msg_backup", content: [], usage: { input_tokens: 4 } } }));
    res.write(sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
    res.write(sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok from backup" } }));
    res.write(sse({ type: "content_block_stop", index: 0 }));
    res.write(sse({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }));
    res.write(sse({ type: "message_stop" }));
    res.end();
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  t.after(() => upstream.close());
  const port = (upstream.address() as any).port;
  const prevUpstream = process.env.CARL_CLAUDE_UPSTREAM;
  process.env.CARL_CLAUDE_UPSTREAM = `http://127.0.0.1:${port}`;
  t.after(() => {
    if (prevUpstream === undefined) delete process.env.CARL_CLAUDE_UPSTREAM;
    else process.env.CARL_CLAUDE_UPSTREAM = prevUpstream;
  });

  // Minimal stub CLI that posts one request through Carl's loopback admission relay with its CLAUDE_CONFIG_DIR.
  const stub = join(dir, "claude-stub");
  writeFileSync(stub, `#!/usr/bin/env node
const base = process.env.ANTHROPIC_BASE_URL;
const acct = process.env.CLAUDE_CONFIG_DIR || "default";
async function main() {
  for await (const _ of process.stdin) {}
  const res = await fetch(base + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-account": acct },
    body: JSON.stringify({ messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }),
  });
  if (!res.ok) {
    process.stdout.write(JSON.stringify({ type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: await res.text() }] } }) + "\\n");
    process.exit(1);
  }
  const text = await res.text();
  for (const frame of text.split("\\n\\n")) {
    const line = frame.split("\\n").find((l) => l.startsWith("data:"));
    if (line) process.stdout.write(JSON.stringify({ type: "stream_event", event: JSON.parse(line.slice(5).trim()) }) + "\\n");
  }
  process.stdout.write(JSON.stringify({ type: "result", num_turns: 1, is_error: false }) + "\\n");
}
main().catch((e) => { console.error(e); process.exit(1); });
`);
  chmodSync(stub, 0o755);

  const logs: { level: string; msg: string; data?: Record<string, unknown> }[] = [];
  const opts = {
    command: stub,
    workdir: join(dir, "cwd"),
    tmpRoot: join(dir, "tmp"),
    configDirs: () => [acct1, acct2],
    log: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => logs.push({ level, msg, data }),
  };
  const model = { id: "claude-sonnet-5-5", maxTokens: 4096 } as any;
  const runOnce = async () => {
    const s = streamClaude(model, ctx([{ role: "user", content: "ping", timestamp: 1 }]), undefined, opts);
    const events: any[] = [];
    for await (const ev of s) events.push(ev);
    return { events, result: await s.result() };
  };

  // Call 1: acct1 gets 429, immediately fails over to acct2 in the same call.
  const first = await runOnce();
  assert.equal(first.result.stopReason, "stop");
  assert.equal((first.result.content[0] as any).text, "ok from backup");
  assert.deepEqual(seenAccounts, [acct1, acct2]);
  assert.equal(first.events.filter((e) => e.type === "start").length, 1);
  assert.ok(logs.some((l) => l.msg.includes("trying the next one") && l.data?.configDir === acct1 && l.data?.nextConfigDir === acct2));

  // Call 2: acct1 is cooling down, so acct2 is tried first without hitting acct1 again.
  seenAccounts.length = 0;
  const second = await runOnce();
  assert.equal(second.result.stopReason, "stop");
  assert.deepEqual(seenAccounts, [acct2]);
});

test("streamClaude fails over to the backup login when an organization refuses OAuth (HTTP 403) and cools down that login", async (t) => {
  clearLoginCooldown();
  const dir = mkdtempSync(join(tmpdir(), "carl-claude-org-oauth-"));
  t.after(() => {
    clearLoginCooldown();
    rmSync(dir, { recursive: true, force: true });
  });
  const acct1 = join(dir, "acct-1");
  const acct2 = join(dir, "acct-2");
  const seenAccounts: string[] = [];

  const upstream = createServer((req, res) => {
    const account = String(req.headers["x-test-account"] ?? "");
    seenAccounts.push(account);
    if (account === acct1) {
      const body = JSON.stringify({ type: "error", error: { type: "permission_error", message: "OAuth authentication is currently not allowed for this organization." } });
      res.writeHead(403, { "content-type": "application/json" }).end(body);
      return;
    }
    const sse = (o: any) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(sse({ type: "message_start", message: { id: "msg_backup", content: [], usage: { input_tokens: 4 } } }));
    res.write(sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
    res.write(sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok from backup" } }));
    res.write(sse({ type: "content_block_stop", index: 0 }));
    res.write(sse({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }));
    res.write(sse({ type: "message_stop" }));
    res.end();
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  t.after(() => upstream.close());
  const port = (upstream.address() as any).port;
  const prevUpstream = process.env.CARL_CLAUDE_UPSTREAM;
  process.env.CARL_CLAUDE_UPSTREAM = `http://127.0.0.1:${port}`;
  t.after(() => {
    if (prevUpstream === undefined) delete process.env.CARL_CLAUDE_UPSTREAM;
    else process.env.CARL_CLAUDE_UPSTREAM = prevUpstream;
  });

  // Minimal stub CLI that posts one request through Carl's loopback admission relay with its CLAUDE_CONFIG_DIR.
  const stub = join(dir, "claude-stub");
  writeFileSync(stub, `#!/usr/bin/env node
const base = process.env.ANTHROPIC_BASE_URL;
const acct = process.env.CLAUDE_CONFIG_DIR || "default";
async function main() {
  for await (const _ of process.stdin) {}
  const res = await fetch(base + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-account": acct },
    body: JSON.stringify({ messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }),
  });
  if (!res.ok) {
    process.stdout.write(JSON.stringify({ type: "assistant", error: "permission_error", message: { content: [{ type: "text", text: await res.text() }] } }) + "\\n");
    process.exit(1);
  }
  const text = await res.text();
  for (const frame of text.split("\\n\\n")) {
    const line = frame.split("\\n").find((l) => l.startsWith("data:"));
    if (line) process.stdout.write(JSON.stringify({ type: "stream_event", event: JSON.parse(line.slice(5).trim()) }) + "\\n");
  }
  process.stdout.write(JSON.stringify({ type: "result", num_turns: 1, is_error: false }) + "\\n");
}
main().catch((e) => { console.error(e); process.exit(1); });
`);
  chmodSync(stub, 0o755);

  const logs: { level: string; msg: string; data?: Record<string, unknown> }[] = [];
  const opts = {
    command: stub,
    workdir: join(dir, "cwd"),
    tmpRoot: join(dir, "tmp"),
    configDirs: () => [acct1, acct2],
    log: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => logs.push({ level, msg, data }),
  };
  const model = { id: "claude-sonnet-5-5", maxTokens: 4096 } as any;
  const runOnce = async () => {
    const s = streamClaude(model, ctx([{ role: "user", content: "ping", timestamp: 1 }]), undefined, opts);
    const events: any[] = [];
    for await (const ev of s) events.push(ev);
    return { events, result: await s.result() };
  };

  // Call 1: acct1 gets the org OAuth 403, immediately fails over to acct2 in the same call.
  const first = await runOnce();
  assert.equal(first.result.stopReason, "stop");
  assert.equal((first.result.content[0] as any).text, "ok from backup");
  assert.deepEqual(seenAccounts, [acct1, acct2]);
  assert.equal(first.events.filter((e) => e.type === "start").length, 1);
  assert.ok(logs.some((l) => l.msg.includes("trying the next one") && l.data?.configDir === acct1 && l.data?.nextConfigDir === acct2));

  // Call 2: acct1 is cooling down, so acct2 is tried first without hitting acct1 again.
  seenAccounts.length = 0;
  const second = await runOnce();
  assert.equal(second.result.stopReason, "stop");
  assert.deepEqual(seenAccounts, [acct2]);
});

test("streamClaude fails over to the backup login on a text-only rate-limit refusal without HTTP status", async (t) => {
  clearLoginCooldown();
  const dir = mkdtempSync(join(tmpdir(), "carl-claude-text-refusal-"));
  t.after(() => {
    clearLoginCooldown();
    rmSync(dir, { recursive: true, force: true });
  });
  const acct1 = join(dir, "acct-1");
  const acct2 = join(dir, "acct-2");

  const upstream = createServer((_req, res) => {
    const sse = (o: any) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(sse({ type: "message_start", message: { id: "msg_2", content: [], usage: { input_tokens: 2 } } }));
    res.write(sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
    res.write(sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "recovered" } }));
    res.write(sse({ type: "content_block_stop", index: 0 }));
    res.write(sse({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }));
    res.write(sse({ type: "message_stop" }));
    res.end();
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  t.after(() => upstream.close());
  const port = (upstream.address() as any).port;
  const prevUpstream = process.env.CARL_CLAUDE_UPSTREAM;
  process.env.CARL_CLAUDE_UPSTREAM = `http://127.0.0.1:${port}`;
  t.after(() => {
    if (prevUpstream === undefined) delete process.env.CARL_CLAUDE_UPSTREAM;
    else process.env.CARL_CLAUDE_UPSTREAM = prevUpstream;
  });

  const seen: string[] = [];
  const stub = join(dir, "claude-text-stub");
  writeFileSync(stub, `#!/usr/bin/env node
const fs = require("node:fs");
const base = process.env.ANTHROPIC_BASE_URL;
const acct = process.env.CLAUDE_CONFIG_DIR || "default";
fs.appendFileSync(${JSON.stringify(join(dir, "seen.log"))}, acct + "\\n");
async function main() {
  for await (const _ of process.stdin) {}
  if (acct === ${JSON.stringify(acct1)}) {
    process.stdout.write(JSON.stringify({ type: "assistant", error: "unknown", message: { content: [{ type: "text", text: "You've hit your limit · resets in 2 hours" }] } }) + "\\n", () => process.exit(1));
    return;
  }
  const res = await fetch(base + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }),
  });
  const text = await res.text();
  for (const frame of text.split("\\n\\n")) {
    const line = frame.split("\\n").find((l) => l.startsWith("data:"));
    if (line) process.stdout.write(JSON.stringify({ type: "stream_event", event: JSON.parse(line.slice(5).trim()) }) + "\\n");
  }
  process.stdout.write(JSON.stringify({ type: "result", num_turns: 1, is_error: false }) + "\\n");
}
main().catch((e) => { console.error(e); process.exit(1); });
`);
  chmodSync(stub, 0o755);

  const opts = { command: stub, workdir: join(dir, "cwd"), tmpRoot: join(dir, "tmp"), configDirs: () => [acct1, acct2] };
  const s = streamClaude({ id: "claude-sonnet-5-5", maxTokens: 4096 } as any, ctx([{ role: "user", content: "ping", timestamp: 1 }]), undefined, opts);
  const result = await s.result();
  assert.equal(result.stopReason, "stop");
  assert.equal((result.content[0] as any).text, "recovered");

  // Second call skips cooled-down acct1 and goes straight to acct2.
  const s2 = streamClaude({ id: "claude-sonnet-5-5", maxTokens: 4096 } as any, ctx([{ role: "user", content: "ping2", timestamp: 2 }]), undefined, opts);
  assert.equal((await s2.result()).stopReason, "stop");
  const { readFileSync } = await import("node:fs");
  seen.push(...readFileSync(join(dir, "seen.log"), "utf8").trim().split("\n"));
  assert.deepEqual(seen, [acct1, acct2, acct2]);
});

test("streamClaude when all logins refuse surfaces earliest reset and quota cause for model-level fallback", async (t) => {
  clearLoginCooldown();
  const dir = mkdtempSync(join(tmpdir(), "carl-claude-all-refused-"));
  t.after(() => {
    clearLoginCooldown();
    rmSync(dir, { recursive: true, force: true });
  });
  const acct1 = join(dir, "acct-1");
  const acct2 = join(dir, "acct-2");

  const upstream = createServer((req, res) => {
    const account = String(req.headers["x-test-account"] ?? "");
    if (account === acct1) {
      res.writeHead(429, { "content-type": "application/json" }).end(JSON.stringify({
        type: "error",
        error: { type: "rate_limit_error", message: "Rate limit exceeded; resets in 3 hours" },
      }));
      return;
    }
    res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({
      type: "error",
      error: { type: "authentication_error", message: "OAuth token expired" },
    }));
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  t.after(() => upstream.close());
  const port = (upstream.address() as any).port;
  const prevUpstream = process.env.CARL_CLAUDE_UPSTREAM;
  process.env.CARL_CLAUDE_UPSTREAM = `http://127.0.0.1:${port}`;
  t.after(() => {
    if (prevUpstream === undefined) delete process.env.CARL_CLAUDE_UPSTREAM;
    else process.env.CARL_CLAUDE_UPSTREAM = prevUpstream;
  });

  const stub = join(dir, "claude-all-refuse");
  writeFileSync(stub, `#!/usr/bin/env node
const base = process.env.ANTHROPIC_BASE_URL;
const acct = process.env.CLAUDE_CONFIG_DIR || "default";
async function main() {
  for await (const _ of process.stdin) {}
  const res = await fetch(base + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-account": acct },
    body: JSON.stringify({ messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }),
  });
  await res.text();
  process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
`);
  chmodSync(stub, 0o755);

  const s = streamClaude(
    { id: "claude-sonnet-5-5", maxTokens: 4096 } as any,
    ctx([{ role: "user", content: "ping", timestamp: 1 }]),
    undefined,
    { command: stub, workdir: join(dir, "cwd"), tmpRoot: join(dir, "tmp"), configDirs: () => [acct1, acct2] },
  );
  const res = await s.result();
  assert.equal(res.stopReason, "error");
  assert.match(res.errorMessage ?? "", /All 2 Claude logins refused \(next login resets in 5m\)/);
  assert.match(res.errorMessage ?? "", /HTTP 429/);
  const { cooldownMs, isExhaustion } = await import("../src/router.ts");
  assert.equal(isExhaustion(res), true, "router recognizes combined refusal as exhaustion so fallback model runs");
  assert.equal(cooldownMs(res.errorMessage ?? ""), 5 * 60_000, "router benches Claude for earliest login cooldown, not 3h");
});
