import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ERROR_BODY_LIMIT, Feedback, MAX_RETRY_AFTER_MS, TRANSIENT_ESCALATE_AFTER, errorDetail, readCapped, retryAfterMs, sanitizeDetail } from "../src/feedback.ts";
import type { CarlConfig } from "../src/config.ts";
import type { Log } from "../src/log.ts";

type Entry = { level: string; msg: string; data: Record<string, unknown> };
const TOKEN = "feed-transient-secret-token";

async function harness(handler: (res: ServerResponse, hit: number, req: IncomingMessage) => void, opts: { port?: number; queue?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "feedback-transient-")); mkdirSync(join(home, "state"));
  let hits = 0;
  const server = createServer((req, res) => { assert.equal(req.headers.authorization, `Bearer ${TOKEN}`); hits++; handler(res, hits, req); });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const port = opts.port ?? (server.address() as { port: number }).port;
  const script = join(home, "queue.cjs"); writeFileSync(script, "process.stdin.resume();process.stdin.on('end',()=>console.log('job-1'))");
  const cfg = { home, envFiles: [], work: { command: opts.queue ? [process.execPath, script] : [process.execPath] }, feedback: { sources: [{ name: "example", url: `http://127.0.0.1:${port}/feed`, tokenEnv: "FEEDBACK_TRANSIENT_TOKEN", project: "example" }] } } as unknown as CarlConfig;
  const logs: Entry[] = []; const sleeps: number[] = [];
  const log = { warn: (msg: string, data: Record<string, unknown>) => logs.push({ level: "warn", msg, data }), error: (msg: string, data: Record<string, unknown>) => logs.push({ level: "error", msg, data }) } as unknown as Log;
  const f = new Feedback(cfg, log, async () => {}, { sleep: async (ms) => { sleeps.push(ms); } });
  const health = () => { const n = readdirSync(join(home, "state")).find(x => x.endsWith(".health")); return n ? JSON.parse(readFileSync(join(home, "state", n), "utf8")) : undefined; };
  process.env.FEEDBACK_TRANSIENT_TOKEN = TOKEN;
  const clock = Date.now; let now = clock(); Date.now = () => now;
  const advance = (ms: number) => { now += ms; };
  const close = async () => { Date.now = clock; delete process.env.FEEDBACK_TRANSIENT_TOKEN; server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); rmSync(home, { recursive: true, force: true }); };
  return { f, logs, sleeps, health, advance, close, hits: () => hits, server };
}
const busy = (res: ServerResponse, retryAfter = "5", code = "D1_BUSY") => { res.statusCode = 503; res.setHeader("content-type", "application/json"); res.setHeader("retry-after", retryAfter); res.end(JSON.stringify({ error: { code, message: "database busy" } })); };
const empty = (res: ServerResponse) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ items: [], next: null })); };

test("Retry-After parsing is bounded and tolerant", () => {
  assert.equal(retryAfterMs("5"), 5_000);
  assert.equal(retryAfterMs("0"), 0);
  assert.equal(retryAfterMs("3600"), MAX_RETRY_AFTER_MS);
  assert.equal(retryAfterMs(new Date(1_000_000 + 7_000).toUTCString(), 1_000_000), 7_000);
  assert.equal(retryAfterMs(new Date(0).toUTCString(), 1_000_000), 0);
  assert.equal(retryAfterMs(null), undefined); assert.equal(retryAfterMs("soon"), undefined); assert.equal(retryAfterMs("-1"), undefined);
});

test("sanitizeDetail redacts tokens, emails and secret-like runs and truncates", () => {
  assert.equal(sanitizeDetail(`bad ${TOKEN} for someone@example.com`, TOKEN), "bad [redacted] for [email]");
  assert.equal(sanitizeDetail(`key ${"a".repeat(40)} line\nbreak`), "key [redacted] line break");
  const long = sanitizeDetail("x ".repeat(200))!; assert.ok(long.length <= 120 && long.endsWith("…"));
  assert.equal(sanitizeDetail(42), undefined); assert.equal(sanitizeDetail("  "), undefined);
});

test("a single 503 D1_BUSY is retried in-poll after Retry-After and logs nothing", async () => {
  const h = await harness((res, hit) => hit === 1 ? busy(res) : empty(res));
  try {
    await h.f.tick();
    assert.equal(h.hits(), 2); assert.deepEqual(h.sleeps, [5_000]); assert.deepEqual(h.logs, []);
    assert.equal(h.health(), undefined);
  } finally { await h.close(); }
});

test("persistent 503 warns with status, code and cause, then escalates to error after consecutive failures", async () => {
  const h = await harness((res) => busy(res, "3600", "D1_UNAVAILABLE"));
  try {
    for (let i = 1; i <= TRANSIENT_ESCALATE_AFTER; i++) { await h.f.tick(); h.advance(15 * 60_000); }
    assert.equal(h.hits(), TRANSIENT_ESCALATE_AFTER * 2);
    assert.ok(h.sleeps.every(ms => ms === MAX_RETRY_AFTER_MS), "Retry-After bounded to 60 s");
    const warns = h.logs.filter(l => l.level === "warn"), errors = h.logs.filter(l => l.level === "error");
    assert.equal(warns.length, TRANSIENT_ESCALATE_AFTER - 1); assert.equal(errors.length, 1);
    assert.equal(warns[0].msg, "feedback feed busy, will retry next poll");
    assert.deepEqual(warns[0].data, { source: "example", error: "feed HTTP 503 D1_UNAVAILABLE", status: 503, code: "D1_UNAVAILABLE", cause: "database busy", failures: 1 });
    assert.equal(errors[0].msg, "feedback feed failed"); assert.equal(errors[0].data.failures, TRANSIENT_ESCALATE_AFTER); assert.equal(errors[0].data.status, 503);
    assert.equal(h.health().failures, TRANSIENT_ESCALATE_AFTER);
    assert.ok(!JSON.stringify(h.logs).includes(TOKEN));
  } finally { await h.close(); }
});

test("a successful poll resets the transient failure count", async () => {
  let ok = false;
  const h = await harness((res) => ok ? empty(res) : busy(res));
  try {
    for (let i = 0; i < 3; i++) { await h.f.tick(); h.advance(15 * 60_000); }
    assert.equal(h.health().failures, 3);
    ok = true; await h.f.tick(); h.advance(15 * 60_000); assert.equal(h.health().failures, 0);
    ok = false; await h.f.tick();
    assert.equal(h.logs.at(-1)!.level, "warn"); assert.equal(h.logs.at(-1)!.data.failures, 1);
    assert.ok(h.logs.every(l => l.level === "warn"));
  } finally { await h.close(); }
});

test("429, 502 and 504 are transient too; missing Retry-After uses a short default", async () => {
  for (const status of [429, 502, 504]) {
    const h = await harness((res, hit) => { if (hit === 1) { res.statusCode = status; res.end("<html>gateway</html>"); } else empty(res); });
    try { await h.f.tick(); assert.equal(h.hits(), 2, `status ${status}`); assert.deepEqual(h.sleeps, [5_000]); assert.deepEqual(h.logs, []); }
    finally { await h.close(); }
  }
});

test("non-transient 500 is an immediate error naming the server code and message without retry or secrets", async () => {
  const h = await harness((res) => { res.statusCode = 500; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ error: { code: "INTERNAL", message: `query failed for ${TOKEN} owner@example.com ${"z".repeat(300)}` } })); });
  try {
    await h.f.tick();
    assert.equal(h.hits(), 1); assert.deepEqual(h.sleeps, []);
    assert.equal(h.logs.length, 1); const [entry] = h.logs;
    assert.equal(entry.level, "error"); assert.equal(entry.msg, "feedback feed failed");
    assert.equal(entry.data.status, 500); assert.equal(entry.data.code, "INTERNAL");
    assert.match(String(entry.data.error), /^feed HTTP 500 INTERNAL: query failed for \[redacted\] \[email\]/);
    assert.ok(String(entry.data.cause).length <= 120);
    const text = JSON.stringify(h.logs); assert.ok(!text.includes(TOKEN)); assert.ok(!text.includes("owner@example.com"));
  } finally { await h.close(); }
});

test("non-JSON 4xx is an error naming the status", async () => {
  const h = await harness((res) => { res.statusCode = 401; res.end("nope"); });
  try {
    await h.f.tick();
    assert.equal(h.hits(), 1); assert.equal(h.logs[0].level, "error"); assert.equal(h.logs[0].data.error, "feed HTTP 401"); assert.equal(h.logs[0].data.status, 401);
  } finally { await h.close(); }
});

test("network errors are transient: retried once, then warned with the cause", async () => {
  // Grab a port, then close it so connections are refused.
  const probe = createServer(); await new Promise<void>(r => probe.listen(0, "127.0.0.1", r));
  const port = (probe.address() as { port: number }).port; await new Promise<void>(r => probe.close(() => r()));
  const h = await harness(() => {}, { port });
  try {
    await h.f.tick();
    assert.deepEqual(h.sleeps, [5_000]);
    assert.equal(h.logs.length, 1); assert.equal(h.logs[0].level, "warn");
    assert.match(String(h.logs[0].data.cause), /^network error/); assert.match(String(h.logs[0].data.error), /^feed network error/);
    assert.equal(h.logs[0].data.status, undefined);
  } finally { await h.close(); }
});

test("errorDetail reads the nested {error: {code, message}} shape and still accepts flat bodies", async () => {
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 503 });
  assert.deepEqual(await errorDetail(json({ error: { code: "D1_BUSY", message: "database busy" } }), TOKEN), { code: "D1_BUSY", message: "database busy" });
  assert.deepEqual(await errorDetail(json({ code: "D1_BUSY", message: "database busy" }), TOKEN), { code: "D1_BUSY", message: "database busy" });
  assert.deepEqual(await errorDetail(json({ code: "FLAT", error: "flat error text" }), TOKEN), { code: "FLAT", message: "flat error text" });
  assert.deepEqual(await errorDetail(json({ error: { code: `x${TOKEN}`, message: `leak ${TOKEN}` } }), TOKEN), { code: undefined, message: "leak [redacted]" });
  assert.deepEqual(await errorDetail(json({ error: { code: "bad code!" } }), TOKEN), { code: undefined, message: undefined });
});

test("a flat {code, message} busy body still surfaces the code in the warning", async () => {
  const h = await harness((res) => { res.statusCode = 503; res.end(JSON.stringify({ code: "D1_BUSY", message: "database busy" })); });
  try {
    await h.f.tick();
    assert.equal(h.logs.length, 1); assert.equal(h.logs[0].level, "warn");
    assert.equal(h.logs[0].data.code, "D1_BUSY"); assert.equal(h.logs[0].data.cause, "database busy"); assert.equal(h.logs[0].data.error, "feed HTTP 503 D1_BUSY");
  } finally { await h.close(); }
});

test("readCapped stops after the 4 KB limit and cancels an endless body", async () => {
  let pulls = 0, cancelled = false;
  const stream = new ReadableStream<Uint8Array>({ pull(c) { pulls++; c.enqueue(new Uint8Array(1024).fill(120)); }, cancel() { cancelled = true; } }, { highWaterMark: 0 });
  const text = await readCapped(new Response(stream));
  assert.equal(text.length, ERROR_BODY_LIMIT); assert.ok(cancelled); assert.ok(pulls <= ERROR_BODY_LIMIT / 1024 + 1, `pulled ${pulls} chunks`);
  assert.equal(await readCapped(new Response(null)), "");
});

test("readCapped slices oversized chunks to max - size before concatenating", async () => {
  let cancelled = false;
  const chunks = [new Uint8Array(10).fill(97), new Uint8Array(65_536).fill(98)];
  let i = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(c) { if (i < chunks.length) c.enqueue(chunks[i++]); else c.close(); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const origConcat = Buffer.concat;
  let seenChunkBytes = 0;
  Buffer.concat = ((list: readonly Uint8Array[], totalLength?: number) => {
    seenChunkBytes = list.reduce((sum, buf) => sum + buf.byteLength, 0);
    return origConcat(list, totalLength);
  }) as typeof Buffer.concat;
  try {
    const text = await readCapped(new Response(stream), 24);
    assert.equal(text, `${"a".repeat(10)}${"b".repeat(14)}`);
    assert.equal(seenChunkBytes, 24);
    assert.ok(cancelled);
  } finally {
    Buffer.concat = origConcat;
  }
});

test("an error body that never ends does not stall the poll", async () => {
  const h = await harness((res) => { res.statusCode = 500; res.write(`{"error":{"code":"BIG","message":"${"y".repeat(8192)}`); /* never ends */ });
  try {
    const started = performance.now();
    await Promise.race([h.f.tick(), new Promise((_, reject) => setTimeout(() => reject(new Error("tick stalled reading the error body")), 5_000).unref())]);
    assert.ok(performance.now() - started < 5_000);
    assert.equal(h.logs.length, 1); assert.equal(h.logs[0].level, "error"); assert.equal(h.logs[0].data.error, "feed HTTP 500");
  } finally { await h.close(); }
});

const feedItem = { id: "a1", site: "example", kind: "bug", message: "broken button", pageUrl: "", createdAt: "2026-12-06" };
function ackServer(ack: (res: ServerResponse, n: number) => void, acked: string[]) {
  let acks = 0;
  return (res: ServerResponse, _hit: number, req: IncomingMessage) => {
    if (req.method === "POST") { let body = ""; req.on("data", c => body += c); req.on("end", () => { acks++; ack(res, acks); if (res.writableEnded) return; acked.push(JSON.parse(body).ids[0]); res.end("{}"); }); return; }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ items: [{ ...feedItem, pageUrl: `http://${req.headers.host}/page` }], next: null }));
  };
}

test("a single busy /ack is retried in-poll after Retry-After and logs nothing", async () => {
  const acked: string[] = [];
  const h = await harness(ackServer((res, n) => { if (n === 1) busy(res, "2"); }, acked), { queue: true });
  try {
    await h.f.tick();
    assert.deepEqual(acked, ["a1"]); assert.deepEqual(h.sleeps, [2_000]); assert.deepEqual(h.logs, []);
  } finally { await h.close(); }
});

test("a persistently busy /ack warns until the escalation threshold, then errors", async () => {
  const acked: string[] = [];
  const h = await harness(ackServer((res) => busy(res, "1", "D1_BUSY"), acked), { queue: true });
  try {
    for (let i = 1; i <= TRANSIENT_ESCALATE_AFTER; i++) { await h.f.tick(); h.advance(4 * 3_600_000); }
    assert.deepEqual(acked, []);
    const warns = h.logs.filter(l => l.level === "warn"), errors = h.logs.filter(l => l.level === "error");
    assert.equal(warns.length, TRANSIENT_ESCALATE_AFTER - 1); assert.equal(errors.length, 1);
    assert.equal(warns[0].msg, "feedback ack busy, will retry next poll");
    assert.deepEqual(warns[0].data, { source: "example", error: "ack HTTP 503 D1_BUSY", status: 503, code: "D1_BUSY", cause: "database busy", failures: 1 });
    assert.equal(errors[0].msg, "feedback ack failed");
    assert.equal(errors[0].data.failures, TRANSIENT_ESCALATE_AFTER); assert.equal(errors[0].data.reason, "transient failures persisted");
    assert.ok(h.sleeps.length === TRANSIENT_ESCALATE_AFTER && h.sleeps.every(ms => ms === 1_000));
    assert.ok(!JSON.stringify(h.logs).includes(TOKEN));
  } finally { await h.close(); }
});

test("a non-transient /ack failure is an immediate error without retry", async () => {
  const acked: string[] = [];
  const h = await harness(ackServer((res) => { res.statusCode = 400; res.end(JSON.stringify({ error: { code: "BAD_REF", message: "unknown ref" } })); }, acked), { queue: true });
  try {
    await h.f.tick();
    assert.deepEqual(acked, []); assert.deepEqual(h.sleeps, []);
    assert.equal(h.logs.length, 1); assert.equal(h.logs[0].level, "error"); assert.equal(h.logs[0].msg, "feedback ack failed"); assert.equal(h.logs[0].data.error, "ack HTTP 400 BAD_REF: unknown ref");
  } finally { await h.close(); }
});
