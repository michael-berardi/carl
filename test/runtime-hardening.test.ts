import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeSliceHead, safeSliceTail, safeSplitIndex, stripReasoningTags } from "../src/reply-text.ts";
import { capText, pruneOrphanToolResults } from "../src/budget.ts";
import { chunkMarkdown } from "../src/channels/format.ts";
import { splitCard } from "../src/channels/telegram.ts";
import { mountPortal, publicAsset, transcript } from "../src/portal/api.ts";
import { ApiServer } from "../src/server.ts";
import { Brain, latestSessionActivityAt, sessionDir } from "../src/brain.ts";
import { ensureHome, loadConfig } from "../src/config.ts";
import { Log } from "../src/log.ts";
import { Psyche } from "../src/psyche.ts";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function makeTemp(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("UTF-16 surrogate-safe slicing never splits emoji pairs in capText, chunkMarkdown, or splitCard", () => {
  const emojis = "🚀".repeat(50);
  assert.equal(safeSliceHead(emojis, 5), "🚀🚀");
  assert.equal(safeSliceHead(emojis, 1), "");
  assert.equal(safeSliceTail(emojis, 5), "🚀🚀");
  assert.equal(safeSliceTail(emojis, 1), "");
  assert.equal(safeSplitIndex("a🚀b", 2, 1), 1);
  assert.equal(safeSplitIndex("🚀b", 1, 1), 2);

  const big = "🚀".repeat(1_000);
  for (const max of [99, 100, 101, 203, 505]) {
    const capped = capText(big, max, "/tmp/spill.txt");
    assert.equal(hasLoneSurrogate(capped), false, `capText(${max}) produced a lone surrogate`);
  }

  const chunks = chunkMarkdown("🚀".repeat(400), 101);
  assert.ok(chunks.length > 1);
  for (const c of chunks) assert.equal(hasLoneSurrogate(c), false, "chunkMarkdown split a surrogate pair");
  assert.equal(chunks.join(""), "🚀".repeat(400));

  const cards = splitCard("🚀".repeat(120), 25);
  assert.ok(cards.length > 1);
  for (const c of cards) assert.equal(hasLoneSurrogate(c), false, "splitCard split a surrogate pair");
  assert.equal(cards.join(""), "🚀".repeat(120));
});

test("stripReasoningTags leaves ordinary 'think' prose untouched on the fast path and still strips real tags", () => {
  const prose = "I think this plan is solid. Let's think carefully about edge cases.";
  assert.equal(stripReasoningTags(prose), prose);
  assert.equal(stripReasoningTags("Answer</think:12ab>"), "Answer");
  assert.equal(stripReasoningTags("<thinking>hidden</thinking>Visible"), "Visible");
  assert.equal(stripReasoningTags("Code `<think>x</think>` stays</think>"), "Code `<think>x</think>` stays");
});

test("pruneOrphanToolResults drops orphaned, out-of-turn, and duplicate tool results while preserving valid calls", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "hi" }] },
    // Orphan left at the start after a compaction boundary:
    { role: "toolResult", toolCallId: "orphan_before", toolName: "read", content: [{ type: "text", text: "stale" }] },
    // Errored assistant whose toolCall will be skipped by pi-ai transformMessages:
    {
      role: "assistant",
      stopReason: "error",
      content: [{ type: "toolCall", id: "call_err|fc_1", name: "bash", arguments: {} }],
    },
    { role: "toolResult", toolCallId: "call_err|fc_1", toolName: "bash", content: [{ type: "text", text: "stale err" }] },
    // Aborted assistant:
    {
      role: "assistant",
      stopReason: "aborted",
      content: [{ type: "toolCall", id: "call_abort", name: "bash", arguments: {} }],
    },
    { role: "toolResult", toolCallId: "call_abort", toolName: "bash", content: [{ type: "text", text: "stale abort" }] },
    // Earlier valid assistant turn:
    {
      role: "assistant",
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: "call_prev_turn", name: "read", arguments: {} }],
    },
    { role: "toolResult", toolCallId: "call_prev_turn", toolName: "read", content: [{ type: "text", text: "ok prev" }] },
    // New user message clears previous turn's pending tool calls:
    { role: "user", content: [{ type: "text", text: "next" }] },
    // Out-of-turn stale result referencing previous turn's call id:
    { role: "toolResult", toolCallId: "call_prev_turn", toolName: "read", content: [{ type: "text", text: "out of turn" }] },
    // Current surviving assistant turn with pipe-delimited Responses call id + exact call id:
    {
      role: "assistant",
      stopReason: "toolUse",
      content: [
        { type: "toolCall", id: "call_ok|fc_9", name: "read", arguments: {} },
        { type: "toolCall", id: "call_exact", name: "bash", arguments: {} },
      ],
    },
    { role: "toolResult", toolCallId: "call_ok", toolName: "read", content: [{ type: "text", text: "good base" }] },
    // Duplicate result for the same canonical call id (both exact and base rejected once answered):
    { role: "toolResult", toolCallId: "call_ok|fc_9", toolName: "read", content: [{ type: "text", text: "duplicate" }] },
    { role: "toolResult", toolCallId: "call_exact", toolName: "bash", content: [{ type: "text", text: "good exact" }] },
    { role: "toolResult", toolCallId: "call_missing", toolName: "bash", content: [{ type: "text", text: "orphan" }] },
  ];

  const { messages: cleaned, pruned } = pruneOrphanToolResults(messages);
  assert.equal(pruned, 6);
  const resultTexts = cleaned.filter((m: any) => m.role === "toolResult").map((m: any) => m.content[0].text);
  assert.deepEqual(resultTexts, ["ok prev", "good base", "good exact"]);

  // Clean history returns the original array reference untouched.
  const cleanCheck = pruneOrphanToolResults(cleaned);
  assert.equal(cleanCheck.pruned, 0);
  assert.equal(cleanCheck.messages, cleaned);
});

test("portal SSE stream preserves full text frames by default and sends incremental delta frames when delta: true", async (t) => {
  const home = makeTemp(t, "carl-portal-delta-");
  const routes: { method: string; pattern: RegExp; handler: any }[] = [];
  const api = { route: (method: string, pattern: RegExp, handler: any) => routes.push({ method, pattern, handler }) };
  const gw = {
    cfg: loadConfig(home),
    health: () => ({}),
    brain: {
      routerState: new Map(),
      activeConversations: () => [],
      stop: async () => true,
      ask: async (_key: string, _in: any, sink: any) => {
        sink.onRunStart?.(1);
        sink.onMessageStart?.();
        sink.onText?.("Hello");
        sink.onText?.("Hello world");
        sink.onText?.("Hello world!");
        // Simulate a reasoning tag getting stripped mid-stream (does not start with prior text):
        sink.onText?.("Hello!");
        sink.onTool?.("read", "README.md");
        sink.onMessageStart?.();
        sink.onText?.("Done");
        sink.onText?.("Done.");
        return { text: "Done.", ok: true, aborted: false, toolCalls: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 }, model: "p/m", ms: 5 };
      },
    },
    scheduler: { list: () => [] },
    psyche: { read: () => "", shadowSince: () => [], decisions: () => [], lastIndividuation: () => undefined },
  } as any;
  mountPortal(api as any, gw);

  const postMsg = routes.find((r) => r.method === "POST" && r.pattern.test("/carl/conversations/web%3A1/messages"))!;
  const runSse = async (body: Record<string, unknown>) => {
    const frames: { event: string; data: any }[] = [];
    const res: any = {
      writableEnded: false,
      destroyed: false,
      writeHead: () => {},
      on: () => {},
      write: (chunk: string) => {
        const event = chunk.match(/^event: (.+)$/m)?.[1] ?? "";
        const data = JSON.parse(chunk.match(/^data: (.+)$/m)?.[1] ?? "{}");
        frames.push({ event, data });
      },
      end: () => { res.writableEnded = true; },
    };
    await postMsg.handler({}, res, new URL("http://localhost/carl/conversations/web%3A1/messages"), body);
    return frames;
  };

  // Legacy/default callers (no delta: true) still receive full `text` frames.
  const legacyFrames = await runSse({ text: "go" });
  assert.equal(legacyFrames.some((f) => f.event === "delta"), false);
  assert.deepEqual(
    legacyFrames.filter((f) => f.event === "text").map((f) => f.data.text),
    ["Hello", "Hello world", "Hello world!", "Hello!", "Done", "Done."],
  );

  // Updated portal client opts in with delta: true and receives compact deltas.
  const deltaFrames = await runSse({ text: "go", delta: true });
  assert.deepEqual(
    deltaFrames.filter((f) => f.event !== "done"),
    [
      { event: "text", data: { text: "Hello" } },
      { event: "delta", data: { delta: " world" } },
      { event: "delta", data: { delta: "!" } },
      { event: "text", data: { text: "Hello!" } },
      { event: "tool", data: { name: "read", detail: "README.md" } },
      { event: "text", data: { text: "Done" } },
      { event: "delta", data: { delta: "." } },
    ],
  );
  assert.equal(deltaFrames.at(-1)?.event, "done");
});

test("portal transcript tail-reader handles invalid limits, multi-MB files, and window growth for oversized lines", (t) => {
  const dir = makeTemp(t, "carl-transcript-");
  const file = join(dir, "session.jsonl");
  const lines: string[] = [];
  const pad = "x".repeat(400);
  for (let i = 0; i < 3_000; i++) {
    lines.push(JSON.stringify({
      type: "message",
      timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
      message: { role: "user", content: `msg-${i} ${pad}` },
    }));
  }
  writeFileSync(file, lines.join("\n") + "\n");
  assert.deepEqual(transcript(file, 0), []);
  assert.deepEqual(transcript(file, -5), []);
  assert.deepEqual(transcript(file, Number.NaN), []);

  const tail = transcript(file, 50);
  assert.equal(tail.length, 50);
  assert.ok(tail[0].text.startsWith("msg-2950 "));
  assert.ok(tail[49].text.startsWith("msg-2999 "));

  // Exercise the window-growth loop: a file whose lines are >150 KB each so initial 256 KB window has < 3 lines.
  const hugeFile = join(dir, "huge-lines.jsonl");
  const hugePad = "y".repeat(160_000);
  const hugeRows = Array.from({ length: 6 }, (_, i) => JSON.stringify({
    type: "message",
    timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
    message: { role: "user", content: `big-${i} ${hugePad}` },
  }));
  writeFileSync(hugeFile, hugeRows.join("\n") + "\n");
  const hugeTail = transcript(hugeFile, 4);
  assert.equal(hugeTail.length, 4);
  assert.ok(hugeTail[0].text.startsWith("big-2 "));
  assert.ok(hugeTail[3].text.startsWith("big-5 "));
});

test("portal static assets emit content-hash ETag and ApiServer returns 304 Not Modified on matching If-None-Match", async (t) => {
  const home = makeTemp(t, "carl-etag-");
  const asset = publicAsset("/app.js");
  assert.ok(asset && /^"[A-Za-z0-9_-]{16}"$/.test(asset.etag));
  const second = publicAsset("/app.js");
  assert.equal(second?.body, asset.body);
  assert.equal(second?.etag, asset.etag);

  const cfg = loadConfig(home);
  cfg.api.port = 0;
  const server = new ApiServer(cfg, "k".repeat(24), { listModels: () => [] } as any, new Log(join(home, "logs", "carl.log")), () => ({}));
  server.publicAsset = publicAsset;
  await server.start();
  t.after(() => server.stop());
  const port = ((server as any).server.address() as { port: number }).port;

  const r1 = await fetch(`http://127.0.0.1:${port}/app.js`);
  assert.equal(r1.status, 200);
  const etag = r1.headers.get("etag");
  assert.equal(etag, asset.etag);
  const body1 = await r1.text();
  assert.ok(body1.includes("visibilitychange"));
  assert.ok(body1.includes("delta: true"));

  const r2 = await fetch(`http://127.0.0.1:${port}/app.js`, { headers: { "if-none-match": etag! } });
  assert.equal(r2.status, 304);
  assert.equal(await r2.text(), "");
});

test("disposeIdle releases RAM at 30m even with long idleResetMinutes, and non-message writes do not reset idleResetMinutes", async (t) => {
  const root = makeTemp(t, "carl-idle-reset-");
  const home = join(root, "carl"), agentDir = join(root, "agent");
  mkdirSync(home);
  mkdirSync(agentDir);
  const faux = registerFauxProvider({ models: [{ id: "faux-idle", contextWindow: 200_000, maxTokens: 8_000 }] });
  t.after(() => faux.unregister());
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      "test-idle": {
        api: faux.api,
        baseUrl: "http://127.0.0.1:9",
        apiKey: "test",
        models: [{ id: "faux-idle", name: "faux-idle", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 8_000 }],
      },
    },
  }));
  writeFileSync(join(home, "carl.json"), JSON.stringify({
    model: "test-idle/faux-idle",
    agentDir,
    idleResetMinutes: 120,
    tools: [],
    claude: { enabled: false },
    agy: { enabled: false },
    ultracompress: "off",
    mcp: false,
    telegram: { enabled: false },
    api: { enabled: false },
  }));
  faux.setResponses([
    () => fauxAssistantMessage(fauxText("first")),
    () => fauxAssistantMessage(fauxText("second")),
    () => fauxAssistantMessage(fauxText("third")),
  ]);

  const cfg = loadConfig(home);
  ensureHome(cfg);
  const log = new Log(join(home, "logs", "carl.log"));
  const psyche = new Psyche(home);
  psyche.seed();

  const brain1 = new Brain(cfg, psyche, log, () => []);
  await brain1.init();
  const r1 = await brain1.ask("cli:idle-test", { text: "hello 1", source: "cli" });
  assert.equal(r1.ok, true);
  const firstSessionId = (await brain1.status("cli:idle-test")).sessionId;
  assert.ok(firstSessionId);
  assert.equal(brain1.activeConversations().length, 1);

  // Even though idleResetMinutes is 120, disposeIdle releases the inactive session from RAM after 31 minutes.
  const closed = brain1.disposeIdle(Date.now() + 31 * 60_000);
  assert.equal(closed, 1);
  assert.equal(brain1.activeConversations().length, 0);

  // Returning before idleResetMinutes (120m) resumes the exact same session from disk.
  const r2 = await brain1.ask("cli:idle-test", { text: "hello 2", source: "cli" });
  assert.equal(r2.ok, true);
  assert.equal((await brain1.status("cli:idle-test")).sessionId, firstSessionId);
  await brain1.shutdown();

  // Simulate an old transcript (3 hours ago) where a non-message custom entry was written just now (fresh file mtime):
  // latestSessionActivityAt must read the last user/assistant message timestamp, not the fresh file mtime.
  const dir = sessionDir(home, "cli:idle-test");
  const file = join(dir, readdirSync(dir).find((f) => f.endsWith(".jsonl"))!);
  const threeHoursAgo = Date.now() - 180 * 60_000;
  const oldIso = new Date(threeHoursAgo).toISOString();
  const rewritten = readFileSync(file, "utf8").trim().split("\n").map((line) => {
    const obj = JSON.parse(line);
    obj.timestamp = oldIso;
    if (obj.message && typeof obj.message.timestamp === "number") obj.message.timestamp = threeHoursAgo;
    return JSON.stringify(obj);
  });
  rewritten.push(JSON.stringify({ type: "custom", id: "meta01", parentId: null, timestamp: new Date().toISOString(), customType: "housekeeping", data: {} }));
  writeFileSync(file, rewritten.join("\n") + "\n");

  const recordedAt = latestSessionActivityAt(home, "cli:idle-test");
  assert.ok(recordedAt !== undefined && Math.abs(recordedAt - threeHoursAgo) < 1_000);

  const brain2 = new Brain(cfg, psyche, log, () => []);
  await brain2.init();
  t.after(() => brain2.shutdown());
  const r3 = await brain2.ask("cli:idle-test", { text: "hello 3", source: "cli" });
  assert.equal(r3.ok, true);
  assert.notEqual((await brain2.status("cli:idle-test")).sessionId, firstSessionId);
});

test("Brain context hook strips orphaned toolResult entries persisted in a session before sending to the provider", async (t) => {
  const root = makeTemp(t, "carl-orphan-e2e-");
  const home = join(root, "carl"), agentDir = join(root, "agent");
  mkdirSync(home);
  mkdirSync(agentDir);
  const faux = registerFauxProvider({ models: [{ id: "faux-orphan", contextWindow: 200_000, maxTokens: 8_000 }] });
  t.after(() => faux.unregister());
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      "test-orphan": {
        api: faux.api,
        baseUrl: "http://127.0.0.1:9",
        apiKey: "test",
        models: [{ id: "faux-orphan", name: "faux-orphan", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 8_000 }],
      },
    },
  }));
  writeFileSync(join(home, "carl.json"), JSON.stringify({
    model: "test-orphan/faux-orphan",
    agentDir,
    tools: [],
    claude: { enabled: false },
    agy: { enabled: false },
    ultracompress: "off",
    mcp: false,
    telegram: { enabled: false },
    api: { enabled: false },
  }));

  let seenMessages: any[] = [];
  faux.setResponses([
    () => fauxAssistantMessage(fauxText("seed ok")),
    (ctx) => {
      seenMessages = ctx.messages;
      return fauxAssistantMessage(fauxText("recovered ok"));
    },
  ]);

  const cfg = loadConfig(home);
  ensureHome(cfg);
  const log = new Log(join(home, "logs", "carl.log"));
  const psyche = new Psyche(home);
  psyche.seed();
  const brain1 = new Brain(cfg, psyche, log, () => []);
  await brain1.init();
  const r1 = await brain1.ask("cli:orphan-e2e", { text: "first", source: "cli" });
  assert.equal(r1.ok, true);
  await brain1.shutdown();

  // Inject an orphaned toolResult directly into the persisted session JSONL.
  const dir = sessionDir(home, "cli:orphan-e2e");
  const file = join(dir, readdirSync(dir).find((f) => f.endsWith(".jsonl"))!);
  const entries = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const leafId = entries[entries.length - 1].id;
  appendFileSync(file, JSON.stringify({
    type: "message",
    id: "orphan01",
    parentId: leafId,
    timestamp: new Date().toISOString(),
    message: {
      role: "toolResult",
      toolCallId: "call_missing_xyz",
      toolName: "read",
      content: [{ type: "text", text: "stale orphan" }],
      isError: false,
      timestamp: Date.now(),
    },
  }) + "\n");

  const brain2 = new Brain(cfg, psyche, log, () => []);
  await brain2.init();
  t.after(() => brain2.shutdown());
  const r2 = await brain2.ask("cli:orphan-e2e", { text: "continue", source: "cli" });
  assert.equal(r2.ok, true);
  assert.equal(r2.text, "recovered ok");
  assert.equal(seenMessages.some((m) => m.role === "toolResult" && m.toolCallId === "call_missing_xyz"), false);
});
