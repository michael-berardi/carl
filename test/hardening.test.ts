// Regression tests for correctness fixes, bounds, and performance hardening.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalSummary } from "../src/approval-text.ts";
import { Brain, sweepMediaDir } from "../src/brain.ts";
import { sweepSpillDir } from "../src/budget.ts";
import { downloadCapped } from "../src/channels/attachment.ts";
import { chunkMarkdown, markdownToTelegramHtml } from "../src/channels/format.ts";
import { TelegramChannel } from "../src/channels/telegram.ts";
import { orderClaudeAccounts } from "../src/compat/ultraterm.ts";
import { loadConfig } from "../src/config.ts";
import { Gateway } from "../src/gateway.ts";
import { HookJournal } from "../src/hooks.ts";
import { Log } from "../src/log.ts";
import { deliveryRow } from "../src/message-log.ts";
import { mountPortal, readTailLines } from "../src/portal/api.ts";
import { CardDesk, CardStore } from "../src/post/cards.ts";
import { isProviderAccessFailure } from "../src/provider-failure.ts";
import { Admission, normalizeSchema } from "../src/providers/claude-code.ts";
import { Psyche } from "../src/psyche.ts";
import { cooldownMs, isExhaustion } from "../src/router.ts";
import { Scheduler } from "../src/scheduler.ts";
import { carlTools } from "../src/tools.ts";
import { autoLog } from "../src/update.ts";
import { runStopCommand } from "../src/work.ts";

function makeTemp(t: any, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("gateway outbox forwards file attachments from send_message to Gateway.send", async (t) => {
  const home = makeTemp(t, "carl-outbox-file-");
  writeFileSync(join(home, "carl.json"), JSON.stringify({ model: "provider-a/model-1" }));
  const gw = new Gateway(loadConfig(home));
  const calls: { target: string; text: string; file?: { name: string; data: Uint8Array } }[] = [];
  gw.send = async (target, text, file) => {
    calls.push({ target, text, file });
    return "Delivered (1 message).";
  };
  const attachment = join(gw.cfg.workspace, "report.txt");
  writeFileSync(attachment, "hello attachment");
  const tools = (gw.brain as any).tools() as any[];
  const sendTool = tools.find((x) => x.name === "send_message");
  assert.ok(sendTool, "send_message tool registered");
  await sendTool.execute("1", { target: "home", text: "see attached", file: attachment }, undefined, undefined, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, "home");
  assert.equal(calls[0].text, "see attached");
  assert.equal(calls[0].file?.name, "report.txt");
  assert.equal(Buffer.from(calls[0].file!.data).toString("utf8"), "hello attachment");
});

test("router & provider-failure classify deprecated, plan-ineligible, and throttled errors without bare-number false positives", () => {
  for (const msg of [
    "HTTP 410 ModelDeprecated: this model is no longer available",
    "400 server_error: Model free-model isn't included in your plan",
    "400: Model free-model is not included in the current tier",
    "Provider is not configured for this account",
    "Throttling error: 429: Too many requests, please wait before trying again.",
    "Error: 429 Too Many Requests",
    "Request failed: 402 Payment Required",
  ]) {
    assert.equal(isExhaustion({ stopReason: "error", errorMessage: msg }), true, `isExhaustion: ${msg}`);
    assert.equal(isProviderAccessFailure(msg), true, `isProviderAccessFailure: ${msg}`);
  }
  for (const msg of [
    "processed 429 rows in batch 402",
    "ticket 402 closed after 429 retries",
  ]) {
    assert.equal(isExhaustion({ stopReason: "error", errorMessage: msg }), false, `should not match bare number: ${msg}`);
  }
  assert.equal(cooldownMs("rate limit resets in 2h 30m"), 2.5 * 3_600_000);
  assert.equal(cooldownMs("quota resets in 45s"), 45_000);
  assert.equal(cooldownMs("resets at 25:99"), 30 * 60_000);
});

test("sweepSpillDir cleans aged spill/tmp and spill/cache while skipping symlinks and fresh empty dirs", (t) => {
  const dir = makeTemp(t, "carl-spill-");
  const spill = join(dir, "spill");
  const oldSub = join(spill, "tmp", "old-nested");
  const freshSub = join(spill, "tmp", "fresh-empty");
  const cacheSub = join(spill, "cache", "npm");
  const outside = join(dir, "outside.txt");
  mkdirSync(oldSub, { recursive: true });
  mkdirSync(freshSub, { recursive: true });
  mkdirSync(cacheSub, { recursive: true });
  writeFileSync(outside, "keep me");

  const oldTmp = join(oldSub, "old.tmp");
  const freshTmp = join(spill, "tmp", "fresh.tmp");
  const oldCache = join(cacheSub, "old.tgz");
  const link = join(spill, "tmp", "link.tmp");
  writeFileSync(oldTmp, "old");
  writeFileSync(freshTmp, "fresh");
  writeFileSync(oldCache, "cached");
  symlinkSync(outside, link);

  const now = Date.now();
  const twoDaysAgo = new Date(now - 2 * 86_400_000);
  const tenDaysAgo = new Date(now - 10 * 86_400_000);
  utimesSync(oldTmp, twoDaysAgo, twoDaysAgo);
  utimesSync(oldSub, twoDaysAgo, twoDaysAgo);
  utimesSync(oldCache, tenDaysAgo, tenDaysAgo);

  const res = sweepSpillDir(spill, { now });
  assert.equal(res.removed, 2);
  assert.equal(existsSync(oldTmp), false);
  assert.equal(existsSync(oldSub), false, "aged empty nested tmp dir pruned");
  assert.equal(existsSync(freshSub), true, "fresh empty temp dir kept for active tools");
  assert.equal(existsSync(oldCache), false);
  assert.equal(existsSync(freshTmp), true);
  assert.equal(existsSync(outside), true, "symlink target untouched");
});

test("sweepMediaDir removes only aged inbound attachments and leaves agent files, subdirs, and symlinks alone", (t) => {
  const dir = makeTemp(t, "carl-media-");
  const media = join(dir, "media");
  const sub = join(media, "agent-outputs");
  const outside = join(dir, "secret.txt");
  mkdirSync(sub, { recursive: true });
  writeFileSync(outside, "keep");

  const oldTg = join(media, "12345-67-a1b2c3d4.jpg");
  const oldSlack = join(media, "1700000000000-deadbeef-report.pdf");
  const freshTg = join(media, "12345-68-a1b2c3d5.jpg");
  const agentFile = join(media, "chart.png");
  const nestedFile = join(sub, "12345-69-a1b2c3d6.jpg");
  const link = join(media, "12345-70-a1b2c3d7.jpg");
  for (const f of [oldTg, oldSlack, freshTg, agentFile, nestedFile]) writeFileSync(f, "data");
  symlinkSync(outside, link);

  const now = Date.now();
  const oldTime = new Date(now - 40 * 86_400_000);
  for (const f of [oldTg, oldSlack, agentFile, nestedFile]) utimesSync(f, oldTime, oldTime);

  assert.equal(sweepMediaDir(media, { now }), 2);
  assert.equal(existsSync(oldTg), false);
  assert.equal(existsSync(oldSlack), false);
  assert.equal(existsSync(freshTg), true);
  assert.equal(existsSync(agentFile), true, "agent-created file in media/ is untouched");
  assert.equal(existsSync(nestedFile), true, "nested subfolder is untouched");
  assert.equal(existsSync(outside), true, "symlink target is untouched");
});

test("TelegramChannel.stop() cancels waiting post cards without deleting them or writing a fake operator Deny", async (t) => {
  const home = makeTemp(t, "carl-stop-card-");
  mkdirSync(join(home, "state"), { recursive: true });
  writeFileSync(join(home, "carl.json"), JSON.stringify({ telegram: { allowFrom: [1], homeChat: 1 } }));
  const ch = new TelegramChannel(loadConfig(home), "123456:TEST_TOKEN_abcdefghijklmnopqrstuvwxyz", {} as any, new Log(undefined));
  const sent: string[] = [];
  t.mock.method(ch.api, "sendMessage", async (_chat: number, text: string) => {
    sent.push(text);
    return { message_id: sent.length };
  });
  const store = new CardStore(home);
  const { card } = store.add({ id: "", kind: "approve", draft: "/tmp/draft.md", by: "api", at: new Date().toISOString() });
  const fakeSvc = {
    deps: { home, now: Date.now },
    describeCard: () => ({ text: "Approve draft body", bind: "hmac" }),
    applyCard: async () => "approved",
  } as any;
  const desk = new CardDesk(fakeSvc, (text) => ch.requestCard(1, text, "Allow"), () => {});
  const pumping = desk.pump();
  for (let i = 0; i < 100 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(sent.length, 1);
  await ch.stop();
  await pumping;
  assert.equal(store.list().length, 1, "card stays on disk for the next gateway start");
  assert.equal(store.list()[0].id, card.id);
  const denyFiles = readdirSync(store.dir).filter((f) => f.startsWith("deny-"));
  assert.deepEqual(denyFiles, [], "shutdown never records a fake operator denial");
  assert.equal(sent.some((s) => s.includes("denied")), false, "shutdown never posts a denied notice");
});

test("downloadCapped aborts an oversized chunked response without buffering the whole stream", async (t) => {
  let chunksSent = 0;
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    const timer = setInterval(() => {
      if (res.destroyed || chunksSent >= 500) { clearInterval(timer); res.end(); return; }
      chunksSent++;
      res.write(Buffer.alloc(16 * 1024, 0x61));
    }, 5);
    res.on("close", () => clearInterval(timer));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as any).port}/big`;
  await assert.rejects(downloadCapped(url, 32 * 1024), /attachment exceeds 32768 byte limit/);
  assert.ok(chunksSent < 100, `expected early abort, sent ${chunksSent} chunks`);
});

test("format.ts preserves literal NUL placeholders without duplicating links and chunks large markdown quickly", () => {
  const html = markdownToTelegramHtml("literal \u00000\u0000 and [link](https://example.com)");
  assert.ok(!html.includes("undefined"), `unexpected undefined in: ${html}`);
  assert.ok(html.includes("literal \u00000\u0000 and "), `literal NUL sequence must survive intact: ${JSON.stringify(html)}`);
  assert.equal((html.match(/<a /g) ?? []).length, 1, "link must not be duplicated into literal NUL placeholder");

  const large = Array.from({ length: 1_200 }, (_, i) => `Line ${i}: **bold** item with \`code\` and text.`).join("\n");
  const t0 = Date.now();
  const chunks = chunkMarkdown(large);
  const elapsed = Date.now() - t0;
  assert.ok(chunks.length > 5);
  for (const c of chunks) assert.ok(markdownToTelegramHtml(c).length <= 4096);
  assert.ok(elapsed < 2_000, `chunkMarkdown took ${elapsed}ms`);
});

test("approvalSummary supports custom botName and defaults to UltraBot", () => {
  assert.match(approvalSummary('mcp__vault__note_add {"title":"Plan"}', "fallback"), /^UltraBot wants to add a note/);
  assert.match(approvalSummary('mcp__vault__note_add {"title":"Plan"}', "fallback", "Carl"), /^Carl wants to add a note/);
});

test("deliveryRow records photo filenames as well as document filenames", () => {
  const row = deliveryRow("sendPhoto", { chat_id: 123, caption: "hi", photo: { file_name: "shot.png" } }, { message_id: 9 });
  assert.equal(row?.file, "shot.png");
});

test("tools.ts names missing field 'name' for post_draft dry_run", async (t) => {
  const home = makeTemp(t, "carl-tools-");
  const psyche = new Psyche(home);
  const scheduler = new Scheduler(home, new Log(undefined), { prompt: async () => "", builtin: {}, deliver: async () => {} });
  const fakePost = { list: () => [], dryRun: async () => "", requestCard: () => "", schedule: () => "" } as any;
  const tools = carlTools(psyche, scheduler, { send: async () => "" }, fakePost);
  const postTool = tools.find((x) => x.name === "post_draft") as any;
  await assert.rejects(postTool.execute("1", { action: "dry_run" }), /this action needs name/);
});

test("runStopCommand handles early process exit without unhandled EPIPE", async (t) => {
  const dir = makeTemp(t, "carl-stop-epipe-");
  const script = join(dir, "fast-exit.sh");
  writeFileSync(script, "#!/bin/sh\necho busy\nexit 1\n");
  chmodSync(script, 0o755);
  const res = await runStopCommand([script], { chat: -100, project: "demo", payload: "x".repeat(200_000) });
  assert.equal(res.halted, false);
  assert.equal(res.text, "busy");
});

test("scheduler disables uppercase ONCE schedules after running", async (t) => {
  const home = makeTemp(t, "carl-once-");
  const s = new Scheduler(home, new Log(undefined), { prompt: async () => "done", builtin: {}, deliver: async () => {} });
  const job = s.add({ name: "one-off", when: "ONCE 2020-01-01T00:00:00Z", prompt: "hi", deliver: "none" });
  await s.runNow(job.id);
  assert.equal(s.get(job.id).enabled, false);
});

test("psyche.recordDecision produces distinct IDs within the same millisecond", (t) => {
  const home = makeTemp(t, "carl-psyche-");
  mkdirSync(join(home, "psyche"), { recursive: true });
  const psyche = new Psyche(home);
  const a = psyche.recordDecision({ decision: "first" });
  const b = psyche.recordDecision({ decision: "second" });
  assert.notEqual(a.id, b.id);
  assert.equal(psyche.decisions().length, 2);
});

test("readTailLines reads only complete trailing lines from large log files", (t) => {
  const dir = makeTemp(t, "carl-tail-");
  const log = join(dir, "carl.log");
  const lines = Array.from({ length: 12_000 }, (_, i) => JSON.stringify({ n: i, msg: "x".repeat(80) }));
  writeFileSync(log, lines.join("\n") + "\n");
  const tail = readTailLines(log, 25);
  assert.equal(tail.length, 25);
  assert.equal(JSON.parse(tail[0]).n, 11_975);
  assert.equal(JSON.parse(tail[24]).n, 11_999);
});

test("portal SSE stream stops a queued or active run on disconnect and does not write to closed sockets", async (t) => {
  const home = makeTemp(t, "carl-portal-sse-");
  const routes: { method: string; pattern: RegExp; handler: any }[] = [];
  const api = { route: (method: string, pattern: RegExp, handler: any) => routes.push({ method, pattern, handler }) };
  const stopped: { key: string; runId: number }[] = [];
  const gw = {
    cfg: loadConfig(home),
    health: () => ({}),
    brain: {
      routerState: new Map(),
      activeConversations: () => [],
      stop: async (key: string, runId: number) => { stopped.push({ key, runId }); return true; },
      ask: async (_key: string, _in: any, sink: any) => {
        // Simulate client disconnecting while waiting behind another run, before onRunStart fires.
        await new Promise((r) => setTimeout(r, 20));
        sink.onRunStart?.(7);
        sink.onText?.("late text");
        return { text: "late", ok: false, aborted: true, toolCalls: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, model: "p/m", ms: 20 };
      },
    },
    scheduler: { list: () => [] },
    psyche: { read: () => "" },
    log: { info: () => {}, warn: () => {}, error: () => {} },
  } as any;
  mountPortal(api as any, gw);
  const postMsg = routes.find((r) => r.method === "POST" && r.pattern.test("/carl/conversations/web%3A1/messages"))!;
  const res: any = Object.assign(new EventEmitter(), {
    writableEnded: false,
    destroyed: false,
    writes: [] as string[],
    writeHead() {},
    write(chunk: string) { if (this.destroyed) throw new Error("write after close"); this.writes.push(chunk); },
    end() { this.writableEnded = true; },
  });
  const reqPromise = postMsg.handler({}, res, new URL("http://localhost/carl/conversations/web%3A1/messages"), { text: "hello" });
  res.destroyed = true;
  res.emit("close");
  await reqPromise;
  assert.deepEqual(stopped, [{ key: "web:1", runId: 7 }]);
  assert.equal(res.writes.length, 0, "no writes attempted after disconnect");
});

test("HookJournal prunes aged finished rows hourly while preserving accepted/running rows", (t) => {
  const dir = makeTemp(t, "carl-hooks-prune-");
  const dbPath = join(dir, "hooks.db");
  const j = new HookJournal(dbPath);
  t.after(() => j.close());
  const oldDone = j.accept("demo", undefined, "{}");
  j.mark(oldDone.id, "done");
  const oldRunning = j.accept("demo", undefined, "{}");
  j.mark(oldRunning.id, "running");
  const eightDaysAgo = Date.now() - 8 * 86_400_000;
  (j as any).db.prepare("UPDATE deliveries SET updated_at = ? WHERE id IN (?, ?)").run(eightDaysAgo, oldDone.id, oldRunning.id);

  // Within the hour since last prune, accept() skips pruning.
  j.accept("demo", undefined, "{}");
  assert.ok((j as any).db.prepare("SELECT id FROM deliveries WHERE id = ?").get(oldDone.id), "prune skipped within 1 hour");

  // Once more than an hour has passed, accept() prunes aged done rows but keeps running rows.
  (j as any).lastPrune = 0;
  j.accept("demo", undefined, "{}");
  assert.equal((j as any).db.prepare("SELECT id FROM deliveries WHERE id = ?").get(oldDone.id), undefined, "aged done row pruned");
  assert.ok((j as any).db.prepare("SELECT id FROM deliveries WHERE id = ?").get(oldRunning.id), "running row preserved");
});

test("config rejects api.port above 65535", (t) => {
  const home = makeTemp(t, "carl-port-");
  writeFileSync(join(home, "carl.json"), JSON.stringify({ api: { port: 70000 } }));
  assert.throws(() => loadConfig(home), /api\.port must be <= 65535/);
});

test("autoLog trims cleanly past 256 KB without throwing or losing the newest line", (t) => {
  const home = makeTemp(t, "carl-autolog-");
  for (let i = 0; i < 160; i++) autoLog(home, "info", "fill", { i, pad: "a".repeat(2_000) });
  autoLog(home, "info", "latest", { marker: "ok" });
  const logPath = join(home, "logs", "auto-update.log");
  assert.ok(statSync(logPath).size <= 256 * 1024, `auto-update.log exceeded 256 KB: ${statSync(logPath).size}`);
  const lines = readFileSync(logPath, "utf8").trim().split("\n");
  assert.doesNotThrow(() => lines.forEach((l) => JSON.parse(l)), "every trimmed line is valid JSON");
  assert.equal(JSON.parse(lines.at(-1)!).marker, "ok");
});

test("claude-code Admission.errorText and normalizeSchema handle edge inputs cleanly", () => {
  const a = new Admission("http://127.0.0.1:9999");
  a.errorBody = JSON.stringify({ message: "top-level error" });
  assert.equal(a.errorText(), "top-level error");
  a.errorBody = "plain text error";
  assert.equal(a.errorText(), "plain text error");

  const norm = normalizeSchema({ type: "object", properties: { a: { anyOf: [{ type: "string" }, { type: "null" }], extra: undefined } } });
  assert.deepEqual(norm, { type: "object", properties: { a: { type: "string" } } });
});

test("orderClaudeAccounts keeps backup logins behind usable accounts, preserves 25% hysteresis, and normalizes trailing slashes", () => {
  const accounts = [
    { configured: true, eligible: false, signedOut: false, cooldown: true, usedPercent: 100, configDir: "/acct-a/" },
    { configured: true, eligible: true, signedOut: false, cooldown: false, usedPercent: 60, configDir: "/acct-b" },
    { configured: true, eligible: false, signedOut: true, cooldown: false, usedPercent: 0, configDir: "/acct-c" },
  ];
  const r1 = orderClaudeAccounts(accounts, ["/acct-a", "/acct-b/", "/acct-c", "/acct-d/"]);
  assert.deepEqual(r1.order, ["/acct-b", "/acct-a", "/acct-d"]);
  assert.equal(r1.preferred, "/acct-b");

  // 25% sticky hysteresis holds across trailing-slash differences.
  const bothUsable = [
    { configured: true, eligible: true, signedOut: false, cooldown: false, usedPercent: 30, configDir: "/acct-a" },
    { configured: true, eligible: true, signedOut: false, cooldown: false, usedPercent: 50, configDir: "/acct-b/" },
  ];
  const sticky = orderClaudeAccounts(bothUsable, [], "/acct-b");
  assert.deepEqual(sticky.order, ["/acct-b", "/acct-a"]);
  assert.equal(sticky.preferred, "/acct-b");

  // Even if every account looks temporarily cooling down in a cached snapshot, non-signed-out backups remain ordered.
  const allCooling = accounts.map((a) => ({ ...a, eligible: false, cooldown: true }));
  const r2 = orderClaudeAccounts(allCooling, []);
  assert.deepEqual(r2.order, ["/acct-b", "/acct-a"]);

  // Router also parses Claude CLI's "hit your limit · resets 1pm" format without "at".
  const noon = new Date("2026-11-30T12:00:00").getTime();
  assert.equal(isExhaustion({ stopReason: "error", errorMessage: "You've hit your limit · resets 1pm" }), true);
  assert.equal(cooldownMs("You've hit your limit · resets 1pm", noon), 3_600_000);
});

test("Brain.init warns when a configured fallback model has no credentials in agentDir", async (t) => {
  const prevKey = process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  t.after(() => {
    if (prevKey !== undefined) process.env.OPENROUTER_API_KEY = prevKey;
  });
  const home = makeTemp(t, "carl-fallback-creds-");
  const agentDir = join(home, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "auth.json"), "{}\n");
  writeFileSync(join(home, "carl.json"), JSON.stringify({
    model: "claude-code/claude-sonnet-5-5",
    fallbackModels: ["openrouter/anthropic/claude-haiku-4.5"],
    agentDir,
  }));
  const cfg = loadConfig(home);
  const warnings: { msg: string; data?: Record<string, unknown> }[] = [];
  const log = {
    info: () => {},
    warn: (msg: string, data?: Record<string, unknown>) => warnings.push({ msg, data }),
    error: () => {},
  } as any;
  const brain = new Brain(cfg, new Psyche(home), log, () => []);
  await brain.init();
  t.after(() => brain.shutdown());
  assert.ok(
    warnings.some((w) => w.msg.includes("fallback model has no credentials") && w.data?.model === "openrouter/anthropic/claude-haiku-4.5"),
    `expected missing-credentials warning, got: ${JSON.stringify(warnings)}`,
  );
});
