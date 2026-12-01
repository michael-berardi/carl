import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import {
  agyProviderConfig,
  answerAgyPermission,
  clearAgyModelCache,
  closeAgySessions,
  isDeclaredPiBridgeTool,
  listAgyModelsSync,
  parseAgyModelsOutput,
  streamAgy,
} from "../src/providers/agy.ts";
import { createRouter, isExhaustion } from "../src/router.ts";

const FAKE_AGY_SCRIPT = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const logFile = process.env.FAKE_CARL_AGY_LOG;
const log = (o) => logFile && appendFileSync(logFile, JSON.stringify(o) + "\\n");
const args = process.argv.slice(2);
log({ event: "argv", args, acpHost: process.env.STEAK_PI_ACP_HOST });
if (args[0] === "models") {
  if (process.env.FAKE_CARL_AGY_MODELS_FAIL) {
    process.stderr.write(process.env.FAKE_CARL_AGY_MODELS_FAIL + "\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify([{ id: "synthetic-agy-high", displayName: "Synthetic AGY High", contextWindow: 500000, maxTokens: 32000 }]) + "\\n");
  process.exit(0);
}
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let mcp;
const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
    return;
  }
  if (msg.method === "session/new") {
    mcp = msg.params.mcpServers[0];
    const auth = mcp.headers.find((h) => h.name === "Authorization").value;
    const listRes = await fetch(mcp.url, { method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
    const listed = await listRes.json();
    log({ event: "tools", names: listed.result.tools.map((t) => t.name) });
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-1", configOptions: [{ id: "model", category: "model", currentValue: "synthetic-agy-high", options: [{ value: "synthetic-agy-high" }] }] } });
    return;
  }
  if (msg.method === "session/prompt") {
    if (process.env.FAKE_CARL_AGY_SCENARIO === "quota") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "RESOURCE_EXHAUSTED: quota limit reached" } });
      return;
    }
    const auth = mcp.headers.find((h) => h.name === "Authorization").value;
    const callRes = await fetch(mcp.url, {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "pi_read", arguments: { path: "note.txt" } } }),
    });
    const raw = await callRes.text();
    const dataLine = raw.split("\\n").find((l) => l.startsWith("data: "));
    const payload = JSON.parse(dataLine.slice(6));
    log({ event: "toolResult", text: payload.result.content[0].text });
    send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "checked" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Saw: " + payload.result.content[0].text } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;

const dirs: string[] = [];
function makeFakeAgy(): { bin: string; dir: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), "carl-agy-test-"));
  dirs.push(dir);
  const bin = join(dir, "fake-agy");
  writeFileSync(bin, FAKE_AGY_SCRIPT);
  chmodSync(bin, 0o755);
  return { bin, dir, log: join(dir, "events.log") };
}

afterEach(async () => {
  await closeAgySessions();
  clearAgyModelCache();
  delete process.env.FAKE_CARL_AGY_LOG;
  delete process.env.FAKE_CARL_AGY_MODELS_FAIL;
  delete process.env.FAKE_CARL_AGY_SCENARIO;
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("Carl agy provider", () => {
  it("parses JSON and text model listings and caches probes with failure backoff", () => {
    assert.deepEqual(
      parseAgyModelsOutput(JSON.stringify([{ id: "m-one", displayName: "M One", contextWindow: 256000 }])).map((m) => [m.id, m.contextWindow]),
      [["m-one", 256000]],
    );
    assert.deepEqual(
      parseAgyModelsOutput("Available models:\n- alpha-1\n- beta-2 (high)\n").map((m) => m.id),
      ["alpha-1", "beta-2"],
    );

    const { bin, dir, log } = makeFakeAgy();
    process.env.FAKE_CARL_AGY_LOG = log;
    const t0 = 1_700_000_000_000;
    const first = listAgyModelsSync({ command: bin, stateDir: dir, workdir: dir, now: t0 });
    const second = listAgyModelsSync({ command: bin, stateDir: dir, workdir: dir, now: t0 + 1_000 });
    assert.equal(first.length, 1);
    assert.equal(first[0].id, "synthetic-agy-high");
    assert.equal(second[0].id, "synthetic-agy-high");
    const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(calls.length, 1, "positive cache prevents repeated agy models spawns");

    // Throttle failure backs off for >= 15 minutes and does not loop.
    clearAgyModelCache();
    process.env.FAKE_CARL_AGY_MODELS_FAIL = "RESOURCE_EXHAUSTED: HARD_THROTTLE";
    const stateDir2 = mkdtempSync(join(tmpdir(), "carl-agy-fail-"));
    dirs.push(stateDir2);
    assert.deepEqual(listAgyModelsSync({ command: bin, stateDir: stateDir2, workdir: dir, now: t0 }), []);
    assert.deepEqual(listAgyModelsSync({ command: bin, stateDir: stateDir2, workdir: dir, now: t0 + 60_000 }), []);
    const callsAfterFail = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(callsAfterFail.length, 2, "failure backoff skips second probe inside throttle window");
  });

  it("merges operator-configured agy/<id> models even when agy models fails, with no built-in model IDs", () => {
    const { bin, dir } = makeFakeAgy();
    process.env.FAKE_CARL_AGY_MODELS_FAIL = "429 rate limit";
    const cfg = agyProviderConfig({
      command: bin,
      stateDir: dir,
      workdir: dir,
      configuredModelIds: ["agy/configured-model-high"],
    });
    assert.deepEqual(cfg.models.map((m) => m.id), ["configured-model-high"]);
  });

  it("allows ONLY declared loopback pi-tools MCP calls and rejects all native agy or external tools", () => {
    const declared = new Set(["read", "bash"]);
    const options = [
      { optionId: "allow-once", kind: "allow_once" },
      { optionId: "reject-once", kind: "reject_once" },
    ];
    assert.equal(isDeclaredPiBridgeTool("mcp_pi-tools_pi_read", declared), true);
    assert.equal(isDeclaredPiBridgeTool(undefined, declared, "MCP Tool pi_bash"), true);
    assert.equal(isDeclaredPiBridgeTool("read_file", declared), false);
    assert.equal(isDeclaredPiBridgeTool(undefined, declared, "MCP Tool ultraterm_hub"), false);
    assert.deepEqual(
      answerAgyPermission({ toolCall: { name: "mcp_pi-tools_pi_read" }, options }, false, declared),
      { outcome: { outcome: "selected", optionId: "allow-once" } },
    );
    assert.deepEqual(
      answerAgyPermission({ toolCall: { name: "run_command", title: "Run Command" }, options }, false, declared),
      { outcome: { outcome: "selected", optionId: "reject-once" } },
    );
  });

  it("streams thinking/text and bridges tool calls back through Carl with STEAK_PI_ACP_HOST=1", async () => {
    const { bin, dir, log } = makeFakeAgy();
    process.env.FAKE_CARL_AGY_LOG = log;
    const tools = [{ name: "read", description: "Read file", parameters: { type: "object", properties: { path: { type: "string" } } } }];
    const model = { id: "synthetic-agy-high", api: "agy-acp", provider: "agy", contextWindow: 500_000, maxTokens: 32_000 } as any;
    const ctx1 = normalizeContext({ messages: [{ role: "user", content: "read note", timestamp: 1 }] as never, tools: tools as never }) as never;

    const ev1: any[] = [];
    for await (const e of streamAgy(model, ctx1, { sessionId: "conv-1" }, { command: bin, workdir: dir, stateDir: dir })) ev1.push(e);
    const assistant = ev1.at(-1).message;
    assert.equal(assistant.stopReason, "toolUse");
    const call = assistant.content.find((b: any) => b.type === "toolCall");
    assert.equal(call.name, "read");

    const ctx2 = normalizeContext({
      messages: [
        { role: "system", content: "Carl", timestamp: 0, toolsAdded: tools as never },
        assistant,
        { role: "toolResult", toolCallId: call.id, toolName: "read", content: [{ type: "text", text: "hello from Carl" }], isError: false, timestamp: 2 },
      ] as never,
    }) as never;
    const ev2: any[] = [];
    for await (const e of streamAgy(model, ctx2, { sessionId: "conv-1" }, { command: bin, workdir: dir, stateDir: dir })) ev2.push(e);
    const final = ev2.at(-1).message;
    assert.equal(final.stopReason, "stop");
    assert.match(final.content.map((b: any) => b.text ?? "").join(""), /Saw: hello from Carl/);

    const logged = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(logged.find((e) => e.event === "argv").acpHost, "1");
    assert.deepEqual(logged.find((e) => e.event === "tools").names, ["pi_read"]);
  });

  it("falls back from Claude to agy on exhaustion and from agy RESOURCE_EXHAUSTED to the next tier", () => {
    assert.equal(isExhaustion({ stopReason: "error", errorMessage: "RESOURCE_EXHAUSTED: quota exceeded" }), true);
    const models: Record<string, any> = {
      "claude-code/claude-sonnet-5-5": { provider: "claude-code", id: "claude-sonnet-5-5" },
      "agy/synthetic-agy-high": { provider: "agy", id: "synthetic-agy-high" },
      "openrouter/paid-fallback": { provider: "openrouter", id: "paid-fallback" },
    };
    const fallbacks: string[] = [];
    const router = createRouter({
      primary: "claude-code/claude-sonnet-5-5",
      fallbacks: ["agy/synthetic-agy-high", "openrouter/paid-fallback"],
      resolve: (ref) => models[ref],
      events: { onFallback: (from, to) => fallbacks.push(`${from}->${to}`) },
    });
    const r1 = router.route({
      reason: "retry",
      failed: { model: models["claude-code/claude-sonnet-5-5"], message: { content: [], errorMessage: "usage limit reached" } },
      thinkingLevel: "medium",
    });
    assert.equal(`${r1.model.provider}/${r1.model.id}`, "agy/synthetic-agy-high");
    const r2 = router.route({
      reason: "retry",
      failed: { model: models["agy/synthetic-agy-high"], message: { content: [], errorMessage: "RESOURCE_EXHAUSTED" } },
      thinkingLevel: "medium",
    });
    assert.equal(`${r2.model.provider}/${r2.model.id}`, "openrouter/paid-fallback");
    assert.deepEqual(fallbacks, [
      "claude-code/claude-sonnet-5-5->agy/synthetic-agy-high",
      "agy/synthetic-agy-high->openrouter/paid-fallback",
    ]);
  });
});
