import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { POLL_FAILURES_BEFORE_RETRYING, pollBackoffMs, TelegramChannel } from "../src/channels/telegram.ts";
import { TelegramApi, TelegramError } from "../src/channels/telegram-api.ts";
import { loadConfig } from "../src/config.ts";
import { Log } from "../src/log.ts";
import { FakeTelegram } from "./fake-telegram.ts";

const token = "123456:TEST_TOKEN_abcdefghijklmnopqrstuvwxyz";
const failed = "telegram poll failed; retrying";
const recovered = "telegram poll recovered";
const fatal = "telegram token rejected; polling stopped";

function capture(t: TestContext) {
  const log = new Log();
  const events: { msg: string; [key: string]: unknown }[] = [];
  for (const level of ["info", "warn", "error"] as const) {
    t.mock.method(log, level, (msg: string, data?: Record<string, unknown>) => events.push({ msg, ...data }));
  }
  return { log, events };
}

async function setup(t: TestContext, log = new Log(), name = "test") {
  const tg = new FakeTelegram();
  tg.username = `${name}_bot`;
  await tg.start();
  const home = mkdtempSync(join(tmpdir(), "carl-tg-poll-"));
  mkdirSync(join(home, "state"));
  writeFileSync(join(home, "carl.json"), JSON.stringify({ name, telegram: { allowFrom: [1], homeChat: 1, apiBase: tg.base, stream: false }, api: { enabled: false } }));
  const ask = t.mock.fn(async () => ({ ok: true, text: "done", aborted: false, toolCalls: 0 }));
  const brain: any = { ask, whenRegistered: async () => {}, status: () => ({}), routerState: new Map(), shellSandbox: undefined };
  const channel = new TelegramChannel(loadConfig(home), token, brain, log);
  const states: string[] = [];
  channel.onStatus = (s) => states.push(s.state);
  t.after(async () => { await channel.stop(); await tg.stop(); rmSync(home, { recursive: true, force: true }); });
  return { tg, channel, states, home, ask };
}

test("one drop stays connected; the short recovery poll dispatches once and advances the offset", async (t) => {
  assert.equal(POLL_FAILURES_BEFORE_RETRYING, 2);
  const { tg, channel, states, home, ask } = await setup(t);
  const calls = t.mock.method(channel.api, "call");
  tg.dropPolls = 1;
  tg.message(1, "hello");
  await channel.start();
  await tg.waitFor(() => tg.polls >= 3 && tg.texts(1).length > 0, 15_000, "normal polling and reply");
  assert.ok(!states.includes("retrying"));
  assert.equal(channel.status.state, "connected");
  assert.deepEqual(tg.pollBodies.slice(0, 3).map(({ offset, timeout }) => [offset, timeout]), [[0, 50], [0, 1], [2, 50]]);
  const polls = calls.mock.calls.filter((c) => c.arguments[0] === "getUpdates");
  assert.deepEqual(polls.slice(0, 3).map(({ arguments: [, , opts] }) => [opts?.timeoutMs, opts?.retries]), [[65_000, 0], [15_000, 0], [65_000, 0]]);
  assert.deepEqual(JSON.parse(readFileSync(join(home, "state", "telegram-offset.json"), "utf8")), { offset: 2 });
  assert.equal(ask.mock.callCount(), 1);
});

test("two dropped polls in a row report retrying, then connected again even when idle", async (t) => {
  const { log, events } = capture(t);
  const { tg, channel, states } = await setup(t, log);
  tg.dropPolls = 2;
  await channel.start();
  await tg.waitFor(() => tg.polls >= 4, 20_000, "polling resumed after two drops");
  assert.deepEqual(states, ["connected", "retrying", "connected"]);
  assert.deepEqual(tg.pollBodies.slice(0, 4).map((p) => p.timeout), [50, 1, 1, 50]);
  assert.deepEqual(events.filter((e) => e.msg === failed).map((e) => [e.attempt, e.waitMs]), [[1, 2_000], [2, 4_000]]);
  const recovery = events.find((e) => e.msg === recovered)!;
  assert.equal(recovery.afterFailures, 2);
  assert.ok(Number(recovery.durationMs) >= 900);
  assert.ok(Number(recovery.streakMs) >= 6_800);
});

test("only a proven pre-send reset or connect timeout gets one jittered retry", () => {
  const network = (causeCode?: string) => new TelegramError("getUpdates", 0, "network", undefined, undefined, causeCode);
  for (const code of ["PRE_SEND_ECONNRESET", "UND_ERR_CONNECT_TIMEOUT"]) {
    const err = network(code);
    assert.deepEqual([0, 0.5, 0.9999, 1].map((n) => pollBackoffMs(1, err, () => n)), [250, 375, 500, 500]);
    assert.deepEqual([2, 3, 4, 5, 20].map((n) => pollBackoffMs(n, err)), [4_000, 8_000, 10_000, 10_000, 10_000]);
  }
  for (const code of [undefined, "ENOTFOUND", "TIMEOUT", "ECONNRESET", "UND_ERR_SOCKET", "ENETUNREACH"]) {
    assert.equal(pollBackoffMs(1, network(code)), 2_000);
    assert.equal(pollBackoffMs(20, network(code)), 10_000);
  }
  for (const err of [new Error("PRE_SEND_ECONNRESET"), ...[409, 429, 502].map((code) => new TelegramError("getUpdates", code, "server"))]) {
    assert.deepEqual([1, 2, 3, 4, 5, 6, 20].map((n) => pollBackoffMs(n, err)), [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
  }
});

test("two bots sharing a log identify failures, recovery and fatal rejection without leaking transport details", async (t) => {
  const { log, events } = capture(t);
  const bots = await Promise.all([setup(t, log, "first"), setup(t, log, "second")]);
  const counts = [0, 0];
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (!url.endsWith("/getUpdates")) return fetch(url, init);
    const i = bots.findIndex(({ tg }) => url.startsWith(tg.base + "/"));
    const unsafe = `${url} ${token} private-body ${init.body}`;
    if (++counts[i] === 1) throw new TypeError(unsafe, { cause: Object.assign(new Error(unsafe), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
    if (counts[i] === 2) return Response.json({ ok: true, result: [] });
    return Response.json({ ok: false, description: unsafe }, { status: i === 0 ? 401 : 404 });
  });
  await Promise.all(bots.map(({ channel }) => channel.start()));
  await bots[0].tg.waitFor(() => bots.every(({ channel }) => channel.status.state === "fatal"), 5_000, "fatal status on both bots");
  assert.deepEqual(counts, [3, 3]);
  assert.doesNotMatch(JSON.stringify(events), /https?:|TEST_TOKEN|private-body|allowed_updates/);
  for (const [i, { tg, states }] of bots.entries()) {
    assert.deepEqual(states, ["connected", "connected", "fatal"]);
    const agent = i === 0 ? "first" : "second";
    const rows = events.filter((e) => e.agent === agent);
    assert.deepEqual(rows.map((e) => e.msg), ["telegram connected", failed, recovered, fatal]);
    assert.ok(rows.every((e) => e.bot === tg.username));
    const [, failure, recovery, stop] = rows;
    assert.equal(typeof failure.error, "string");
    assert.equal(failure.attempt, 1);
    assert.equal(failure.errorCode, "UND_ERR_CONNECT_TIMEOUT");
    assert.ok(typeof failure.waitMs === "number" && failure.waitMs >= 250 && failure.waitMs <= 500);
    assert.equal(recovery.afterFailures, 1);
    assert.ok(typeof recovery.streakMs === "number" && recovery.streakMs >= failure.waitMs - 5);
    assert.equal(stop.code, i === 0 ? 401 : 404);
    for (const e of [failure, recovery, stop]) assert.ok(typeof e.durationMs === "number" && e.durationMs >= 0);
  }
});

test("startup retries identify the agent before getMe resolves; delivery logs then identify both", async (t) => {
  const { log, events } = capture(t);
  const { channel, tg } = await setup(t, log);
  const getMe = channel.api.getMe.bind(channel.api);
  let calls = 0;
  t.mock.method(channel.api, "getMe", async () => {
    if (++calls === 1) throw new Error(`private-body ${token}`);
    return getMe();
  });
  await channel.start();
  channel.enqueue(1, ["private-body"], undefined, new TelegramError("sendMessage", 403, `private-body ${token}`));
  const retry = events.find((e) => e.msg === "telegram getMe failed; retrying")!;
  assert.equal(retry.agent, "test");
  assert.ok(!("bot" in retry));
  const drop = events.find((e) => e.msg === "reply dropped: Telegram will never accept it")!;
  assert.equal(drop.agent, "test");
  assert.equal(drop.bot, tg.username);
  assert.doesNotMatch(JSON.stringify(events), /TEST_TOKEN|private-body/);
});

test("409 immediately reports retrying and shutdown interrupts backoff", async (t) => {
  const { log, events } = capture(t);
  const { channel, tg } = await setup(t, log);
  t.mock.method(channel.api, "getUpdates", async () => { throw new TelegramError("getUpdates", 409, "conflict"); });
  await channel.start();
  await tg.waitFor(() => channel.status.state === "retrying", 3_000, "conflict");
  assert.match(channel.status.error!, /409/);
  const start = performance.now();
  await channel.stop();
  assert.ok(performance.now() - start < 1_000);
  assert.deepEqual(events.filter((e) => e.msg === failed).map((e) => [e.errorCode, e.waitMs]), [[409, 2_000]]);
});

test("shutdown aborts an outstanding poll without a retry warning", async (t) => {
  const { log, events } = capture(t);
  const { channel, tg } = await setup(t, log);
  await channel.start();
  await tg.waitFor(() => tg.polls > 0, 3_000, "long poll");
  const start = performance.now();
  await channel.stop();
  assert.ok(performance.now() - start < 1_000);
  assert.equal(channel.status.state, "stopped");
  assert.ok(!events.some((e) => e.msg === failed));
});

test("a request timeout is distinct from a caller abort, including a caller's own timeout", async (t) => {
  const { channel } = await setup(t);
  const poll = (signal: AbortSignal, timeoutMs: number) => channel.api.getUpdates(0, signal, { timeoutMs });
  await assert.rejects(poll(new AbortController().signal, 50), { causeCode: "TIMEOUT", code: 0, status: "unknown" });
  await assert.rejects(poll(AbortSignal.timeout(50), 5_000), { causeCode: "ABORTED", code: 0, status: "unknown" });
  await assert.rejects(poll(AbortSignal.abort(), 5_000), { causeCode: "ABORTED", code: 0, status: "failed" });
});

test("getUpdates makes one network or 502 attempt, with bounded explicit 429 retries", async (t) => {
  const api = new TelegramApi(token);
  for (const code of [0, 502, 429]) {
    let requests = 0;
    t.mock.method(globalThis, "fetch", async () => {
      requests++;
      if (!code) throw new Error("private-body", { cause: { code: "ENOTFOUND" } });
      return Response.json({ ok: false, error_code: code, parameters: { retry_after: 0 } }, { status: code });
    });
    await assert.rejects(api.getUpdates(0, new AbortController().signal), (err) => {
      assert.ok(err instanceof TelegramError && err.code === code && err.requestId);
      if (!code) assert.equal(err.causeCode, "ENOTFOUND");
      assert.doesNotMatch(err.message, /private-body/);
      return true;
    });
    assert.equal(requests, code === 429 ? 3 : 1);
  }
});
