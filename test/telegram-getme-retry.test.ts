import assert from "node:assert/strict";
import { test } from "node:test";
import { getMeWithRetry } from "../src/channels/telegram.ts";
import { createServer } from "node:http";
import { TelegramApi, TelegramError } from "../src/channels/telegram-api.ts";

const noSleep = async () => {};

test("a transient getMe failure (502) is retried and startup continues", async () => {
  let calls = 0; const retries: number[] = [];
  const me = await getMeWithRetry(async () => {
    calls++;
    if (calls < 3) throw new TelegramError("getMe", 502, "Bad Gateway");
    return { id: 1, username: "ExampleBot" };
  }, (attempt) => retries.push(attempt), [1, 1, 1], noSleep);
  assert.deepEqual(me, { id: 1, username: "ExampleBot" });
  assert.deepEqual(retries, [1, 2]);
});

test("a network error is retried too", async () => {
  let calls = 0;
  await getMeWithRetry(async () => { if (calls++ === 0) throw new TelegramError("getMe", 0, "network or response error"); return {}; }, () => {}, [1], noSleep);
  assert.equal(calls, 2);
});

test("a rejected token (401) fails at once with its cause", async () => {
  let calls = 0;
  await assert.rejects(getMeWithRetry(async () => { calls++; throw new TelegramError("getMe", 401, "Unauthorized"); }, () => {}, [1, 1], noSleep),
    /getMe failed \(401\): Unauthorized/);
  assert.equal(calls, 1);
});

test("retries are bounded: the last transient error is reported", async () => {
  let calls = 0;
  await assert.rejects(getMeWithRetry(async () => { calls++; throw new TelegramError("getMe", 502, "Bad Gateway"); }, () => {}, [1, 1], noSleep),
    /getMe failed \(502\): Bad Gateway/);
  assert.equal(calls, 3);
});

const offline = () => new TelegramError("getMe", 0, "network or response error: fetch failed (ENOTFOUND: not sent)", undefined, "failed", "ENOTFOUND");

test("no network yet (DNS after a reboot): it waits for as long as it takes, past the list of delays", async () => {
  let calls = 0; const waits: number[] = [];
  const me = await getMeWithRetry(async () => { if (++calls <= 40) throw offline(); return { id: 1 }; }, (_attempt, _error, wait) => waits.push(wait), [1, 2, 3], noSleep);
  assert.deepEqual(me, { id: 1 });
  assert.equal(calls, 41);
  assert.deepEqual([waits[0], waits[2], waits[39]], [1, 3, 3], "the last delay repeats");
});

test("time without a network does not use up the retries for server errors", async () => {
  let calls = 0;
  await getMeWithRetry(async () => { calls++; if (calls <= 5) throw offline(); if (calls <= 7) throw new TelegramError("getMe", 502, "Bad Gateway"); return {}; }, () => {}, [1, 1], noSleep);
  assert.equal(calls, 8);
});

test("a stop ends the wait at once", async () => {
  const stop = new AbortController(); let calls = 0;
  const waiting = getMeWithRetry(async () => { calls++; throw offline(); }, () => setImmediate(() => stop.abort()), [60_000], undefined, stop.signal);
  await assert.rejects(waiting, /ENOTFOUND/);
  assert.equal(calls, 1);
});

/** An API that answers every request with this status and a page of HTML, as a proxy in front of Telegram may. */
async function htmlApi(status: number, then?: () => unknown) {
  let calls = 0;
  const server = createServer((_req, res) => {
    const ok = calls++ > 0 && then;
    res.writeHead(ok ? 200 : status, { "content-type": ok ? "application/json" : "text/html" });
    res.end(ok ? JSON.stringify({ ok: true, result: then() }) : "<html><body>error</body></html>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const api = new TelegramApi(`123456:${"x".repeat(35)}`, `http://127.0.0.1:${(server.address() as { port: number }).port}`);
  return { api, calls: () => calls, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

for (const status of [401, 404]) test(`a token refused with HTTP ${status} and no JSON fails at once with its cause`, async () => {
  const t = await htmlApi(status);
  try {
    await assert.rejects(getMeWithRetry(() => t.api.getMe(), () => {}, [1, 1], noSleep), new RegExp(`getMe failed \\(${status}\\): the token was refused`));
    assert.equal(t.calls(), 1);
  } finally { await t.close(); }
});

test("a 502 page without JSON is asked again", async () => {
  const t = await htmlApi(502, () => ({ id: 1 }));
  try {
    assert.deepEqual(await getMeWithRetry(() => t.api.getMe(), () => {}, [1], noSleep), { id: 1 });
    assert.equal(t.calls(), 2);
  } finally { await t.close(); }
});
