// A send that never left this machine is a plain failure (retried), not an "unknown delivery" held for the operator;
// a held reply expires after 24 h instead of nagging forever. (Regression: a stale held reply was resent days later.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config.ts";
import { Log } from "../src/log.ts";
import { TelegramApi, TelegramError, preConnectCause } from "../src/channels/telegram-api.ts";
import { chunkMarkdown } from "../src/channels/format.ts";
import { Gateway } from "../src/gateway.ts";
const channelURL = new URL("../src/channels/telegram.ts", import.meta.url).href;
const hook = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL === channelURL && specifier === "../brain.ts") return { url: "data:text/javascript,export function toolsRanAfter() { return false; }", shortCircuit: true };
  return next(specifier, context);
} });
const { TelegramChannel, HELD_REPLY_TTL_MS } = await import("../src/channels/telegram.ts");
hook.deregister();
const token = "123456:TEST_TOKEN_abcdefghijklmnopqrstuvwxyz";

/** A localhost port that nothing listens on (bound, then closed). */
async function closedPort(): Promise<number> {
  const s = createServer().listen(0, "127.0.0.1");
  await new Promise((r) => s.once("listening", r));
  const port = (s.address() as any).port;
  await new Promise((r) => s.close(r));
  return port;
}

test("preConnectCause: refused/DNS are pre-connect, a reset after connect is not", async () => {
  const refused = await fetch(`http://127.0.0.1:${await closedPort()}/`).catch((e) => e);
  assert.equal(preConnectCause(refused), "ECONNREFUSED");
  assert.equal(preConnectCause({ cause: { code: "ENOTFOUND" } }), "ENOTFOUND");
  assert.equal(preConnectCause({ cause: { errors: [{ code: "EHOSTUNREACH" }] } }), "EHOSTUNREACH");
  const server = createServer((c) => c.destroy()).listen(0);
  await new Promise((r) => server.once("listening", r));
  const reset = await fetch(`http://127.0.0.1:${(server.address() as any).port}/`).catch((e) => e);
  server.close();
  assert.equal(preConnectCause(reset), undefined, "a reset after connect may have been delivered");
});

test("sendMessage that cannot connect fails plainly (status failed), so the outbox retries instead of holding it", async () => {
  const api = new TelegramApi(token) as any;
  api.base = `http://127.0.0.1:${await closedPort()}/bot`;
  const err = await api.call("sendMessage", { chat_id: 1, text: "x" }).catch((e: unknown) => e);
  assert.ok(err instanceof TelegramError);
  assert.equal(err.status, "failed");
  assert.match(err.message, /ECONNREFUSED: not sent/);
});

test("a held reply older than 24 h is dropped without resending and without another notice", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "carl-held-ttl-"));
  mkdirSync(join(home, "state"));
  writeFileSync(join(home, "carl.json"), JSON.stringify({ telegram: { allowFrom: [1], homeChat: 1, stream: false } }));
  const file = join(home, "state", "outbox.json");
  const old = Date.now() - HELD_REPLY_TTL_MS - 60_000;
  writeFileSync(file, JSON.stringify([
    { id: "stale", chatId: 1, chunks: ["old answer"], firstAt: old, attempts: 1, status: "unknown", unknownNoticeAttempted: true },
    { id: "fresh", chatId: 1, chunks: ["new answer"], firstAt: Date.now(), attempts: 1, status: "unknown", unknownNoticeAttempted: true },
  ]));
  const ch = new TelegramChannel(loadConfig(home), token, {} as any, new Log(undefined));
  t.after(async () => { await ch.stop(); rmSync(home, { recursive: true, force: true }); });
  const sent: string[] = [];
  t.mock.method(ch.api, "sendMessage", async (_c: number, text: string) => { sent.push(text); return { message_id: 1 }; });
  await ch.flushOutbox();
  assert.deepEqual(sent, [], "nothing resent, no repeat notice");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).map((i: any) => i.id), ["fresh"]);
});

test("two flushers log held-reply expiry once per state change", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "carl-held-concurrent-"));
  mkdirSync(join(home, "state"));
  writeFileSync(join(home, "carl.json"), JSON.stringify({ telegram: { allowFrom: [1], homeChat: 1, stream: false } }));
  const file = join(home, "state", "outbox.json");
  const stale = (id: string) => ({ id, chatId: 1, chunks: ["old answer"], firstAt: Date.now() - HELD_REPLY_TTL_MS - 60_000, attempts: 1, status: "unknown", unknownNoticeAttempted: true });
  writeFileSync(file, JSON.stringify([stale("stale-one"), { id: "fresh", chatId: 1, chunks: ["new answer"], firstAt: Date.now(), attempts: 1, status: "unknown", unknownNoticeAttempted: true }]));
  const cfg = loadConfig(home);
  const logs = [new Log(undefined), new Log(undefined)];
  const warnings = [[], []] as string[][];
  logs.forEach((log, i) => t.mock.method(log, "warn", (message: string) => { warnings[i].push(message); }));
  const channels = logs.map((log) => new TelegramChannel(cfg, token, {} as any, log));
  t.after(async () => { for (const ch of channels) await ch.stop(); rmSync(home, { recursive: true, force: true }); });
  for (const ch of channels) {
    t.mock.method(ch.api, "sendMessage", async () => { throw new Error("no resend expected"); });
  }
  await Promise.all(channels.map((ch) => ch.flushOutbox()));
  const expiryWarnings = () => warnings.flat().filter((m) => m.includes("held reply with unknown delivery expired"));
  assert.equal(expiryWarnings().length, 1);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).map((i: any) => i.id), ["fresh"]);

  const items = JSON.parse(readFileSync(file, "utf8"));
  items.push(stale("stale-two"));
  writeFileSync(file, JSON.stringify(items));
  for (const ch of channels) { (ch as any).outbox = undefined; await ch.flushOutbox(); }
  assert.equal(expiryWarnings().length, 2, "a later state change warns once more");
});

// A failure that provably never left the machine (TLS handshake drop, connect-syscall timeout) must be a plain
// failure the outbox retries, not an "unknown delivery" held for the operator and dropped after 24 h.
test("preConnectCause: TLS handshake drops and connect-syscall timeouts are pre-connect; post-send resets stay unknown", async () => {
  // Real TLS FIN before ServerHello (Node: "Client network socket disconnected before secure TLS connection was established")
  const tlsFin = createServer((c) => c.end()).listen(0, "127.0.0.1");
  await new Promise((r) => tlsFin.once("listening", r));
  const finErr = await fetch(`https://127.0.0.1:${(tlsFin.address() as any).port}/`, { method: "POST", body: "{}" }).catch((e) => e);
  tlsFin.close();
  assert.equal(preConnectCause(finErr), "TLS_HANDSHAKE_DISCONNECTED");

  // Real TLS RST after ClientHello: surfaces as read ECONNRESET, proven unsent by undici's own request lifecycle
  const tlsRst = createServer((c) => c.once("data", () => c.resetAndDestroy())).listen(0, "127.0.0.1");
  await new Promise((r) => tlsRst.once("listening", r));
  const rstErr = await fetch(`https://127.0.0.1:${(tlsRst.address() as any).port}/`, { method: "POST", body: "{}" }).catch((e) => e);
  tlsRst.close();
  assert.equal(preConnectCause(rstErr), "PRE_SEND_ECONNRESET");

  // Real HTTP RST after headers were written must fail closed as unknown
  const httpRst = createServer((c) => c.once("data", () => c.resetAndDestroy())).listen(0, "127.0.0.1");
  await new Promise((r) => httpRst.once("listening", r));
  const postSendErr = await fetch(`http://127.0.0.1:${(httpRst.address() as any).port}/`, { method: "POST", body: "{}" }).catch((e) => e);
  httpRst.close();
  assert.equal(preConnectCause(postSendErr), undefined, "a reset after HTTP headers were sent is ambiguous");

  // Syscall scope: connect() failures are pre-connect, read() failures are not
  assert.equal(preConnectCause({ cause: { code: "ETIMEDOUT", syscall: "connect" } }), "connect:ETIMEDOUT");
  assert.equal(preConnectCause({ cause: { code: "ECONNRESET", syscall: "connect" } }), "connect:ECONNRESET");
  assert.equal(preConnectCause({ cause: { code: "ETIMEDOUT", syscall: "read" } }), undefined);
  assert.equal(preConnectCause({ cause: { code: "ECONNRESET", syscall: "read" } }), undefined);
  // Happy Eyeballs AggregateError: pre-connect only when EVERY attempt is pre-connect
  assert.equal(preConnectCause({ cause: { errors: [{ code: "ETIMEDOUT", syscall: "connect" }, { code: "ENETUNREACH" }] } }), "connect:ETIMEDOUT");
  assert.equal(preConnectCause({ cause: { errors: [{ code: "ECONNRESET", syscall: "read" }, { code: "ENETUNREACH" }] } }), undefined);
});

test("sendMessage retries a provably-unsent failure and delivers, instead of holding it", async (t) => {
  const api = new TelegramApi(token);
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => {
    attempts++;
    if (attempts === 1) {
      const err: any = new TypeError("fetch failed");
      err.cause = Object.assign(new Error("Client network socket disconnected before secure TLS connection was established"), { code: "ECONNRESET" });
      throw err;
    }
    return Response.json({ ok: true, result: { message_id: 77 } });
  });
  const msg = await api.sendMessage(1, "hello");
  assert.equal(msg.message_id, 77);
  assert.equal(attempts, 2, "an unsent TLS handshake failure is retried within the bounded budget");
});

test("an ambiguous post-send failure is never retried and keeps its cause detail", async (t) => {
  const api = new TelegramApi(token);
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => {
    attempts++;
    const err: any = new TypeError("fetch failed");
    err.cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
    throw err;
  });
  const err = await api.sendMessage(1, "hello").catch((e: unknown) => e);
  assert.equal(attempts, 1, "an ambiguous post-send failure is never retried");
  assert.ok(err instanceof TelegramError);
  assert.equal(err.status, "unknown");
  assert.equal(err.causeCode, "UND_ERR_SOCKET");
  assert.match(err.message, /UND_ERR_SOCKET: other side closed/);
});

test("sendMessage failing during a real TLS handshake is a plain failure (not unknown)", async () => {
  const tlsRst = createServer((c) => c.once("data", () => c.resetAndDestroy())).listen(0, "127.0.0.1");
  await new Promise((r) => tlsRst.once("listening", r));
  const api = new TelegramApi(token) as any;
  api.base = `https://127.0.0.1:${(tlsRst.address() as any).port}/bot`;
  const err = await api.call("sendMessage", { chat_id: 1, text: "x" }, { retries: 0 }).catch((e: unknown) => e);
  tlsRst.close();
  assert.ok(err instanceof TelegramError);
  assert.equal(err.status, "failed");
  assert.equal(err.causeCode, "PRE_SEND_ECONNRESET");
  assert.match(err.message, /PRE_SEND_ECONNRESET: not sent/);
});

test("gateway queues only the unsent chunks when a later chunk fails", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "carl-gw-chunks-"));
  mkdirSync(join(home, "state"));
  writeFileSync(join(home, "carl.json"), JSON.stringify({ model: "provider-a/model-1", telegram: { allowFrom: [1], homeChat: 1, stream: false } }));
  const cfg = loadConfig(home);
  const gw = new Gateway(cfg);
  const ch = new TelegramChannel(cfg, token, {} as any, new Log(undefined));
  t.after(async () => { await ch.stop(); rmSync(home, { recursive: true, force: true }); });
  gw.telegram = ch;
  const errors = t.mock.method(gw.log, "error", () => {});
  let calls = 0;
  t.mock.method(ch.api, "sendMessage", async () => {
    calls++;
    if (calls === 1) return { message_id: 1 };
    throw new TelegramError("sendMessage", 0, "network or response error: fetch failed (ECONNRESET: not sent)", undefined, "failed");
  });
  const text = "a".repeat(3_500) + "\n\n" + "b".repeat(3_500);
  const chunks = chunkMarkdown(text);
  assert.equal(chunks.length, 2, "the fixture is two Telegram chunks");
  const out = await (gw as any).sendTelegramText(1, text);
  assert.equal(errors.mock.calls[0].arguments[1]?.agent, cfg.name);
  assert.match(out, /1 part already delivered; .*queued for retry/);
  const queued = JSON.parse(readFileSync(join(home, "state", "outbox.json"), "utf8"));
  assert.equal(queued.length, 1);
  assert.deepEqual(queued[0].chunks, [chunks[1]], "the already-delivered first chunk is not queued again");
});

test("preConnectCause: a cyclic chain terminates and any ambiguous attempt keeps the aggregate unknown", () => {
  const cyclic: any = { code: "ECONNRESET", syscall: "read" };
  cyclic.errors = [cyclic];
  assert.equal(preConnectCause(cyclic), undefined, "a self-referencing errors list must not recurse forever");
  const selfCause: any = {};
  selfCause.cause = selfCause;
  assert.equal(preConnectCause(selfCause), undefined);
  // A wrapper code must never overrule one attempt that may have been sent
  assert.equal(preConnectCause({ cause: { code: "ENETUNREACH", errors: [{ code: "ECONNRESET", syscall: "read" }, { code: "ENETUNREACH" }] } }), undefined);
});
