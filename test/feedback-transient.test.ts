import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Feedback, MAX_RETRY_AFTER_MS, TRANSIENT_ESCALATE_AFTER, retryAfterMs, sanitizeDetail } from "../src/feedback.ts";
import type { CarlConfig } from "../src/config.ts";
import type { Log } from "../src/log.ts";

type Entry = { level: string; msg: string; data: Record<string, unknown> };
const TOKEN = "feed-transient-secret-token";

async function harness(handler: (res: ServerResponse, hit: number) => void, opts: { port?: number } = {}) {
  const home = mkdtempSync(join(tmpdir(), "feedback-transient-")); mkdirSync(join(home, "state"));
  let hits = 0;
  const server = createServer((req, res) => { assert.equal(req.headers.authorization, `Bearer ${TOKEN}`); hits++; handler(res, hits); });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const port = opts.port ?? (server.address() as { port: number }).port;
  const cfg = { home, envFiles: [], work: { command: [process.execPath] }, feedback: { sources: [{ name: "example", url: `http://127.0.0.1:${port}/feed`, tokenEnv: "FEEDBACK_TRANSIENT_TOKEN", project: "example" }] } } as unknown as CarlConfig;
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
const busy = (res: ServerResponse, retryAfter = "5", code = "D1_BUSY") => { res.statusCode = 503; res.setHeader("content-type", "application/json"); res.setHeader("retry-after", retryAfter); res.end(JSON.stringify({ code, message: "database busy" })); };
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
  const h = await harness((res) => { res.statusCode = 500; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ code: "INTERNAL", message: `query failed for ${TOKEN} owner@example.com ${"z".repeat(300)}` })); });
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
