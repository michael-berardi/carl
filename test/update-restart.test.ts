// Regression: a restart for an installed update waits for running work, and past the wait limit it is DEFERRED, never forced.
// Eight auto-update restarts in six hours used to kill active runs; a SIGUSR2 restart must never kill a turn or a schedule.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createUpdateRestart } from "../src/update-restart.ts";

interface HarnessOptions { chats?: number; schedules?: number; maxWaitMs?: number }

function harness(opts: HarnessOptions = {}) {
  let now = 1_000_000;
  const work = { chats: opts.chats ?? 0, schedules: opts.schedules ?? 0 };
  const logs: { level: string; msg: string; data?: Record<string, unknown> }[] = [];
  const events: string[] = [];
  let poll: (() => void | Promise<void>) | undefined;
  const controller = createUpdateRestart({
    log: {
      info: (msg, data) => logs.push({ level: "info", msg, data }),
      warn: (msg, data) => logs.push({ level: "warn", msg, data }),
    },
    busy: () => ({ ...work }),
    drain: () => { events.push("drain"); },
    undrain: () => { events.push("undrain"); },
    restart: () => { events.push("restart"); },
    now: () => now,
    maxWaitMs: opts.maxWaitMs ?? 60_000,
    pollMs: 5,
    setInterval: (fn) => { poll = fn; return "handle"; },
    clearInterval: () => { poll = undefined; },
  });
  return {
    controller, work, logs, events,
    advance: (ms: number) => { now += ms; },
    async poll() { assert.ok(poll, "no poll is armed"); await poll!(); },
    pollArmed: () => poll !== undefined,
  };
}

test("a restart waits for a running turn, then goes ahead once it finishes", async () => {
  const h = harness();
  assert.equal(h.controller.request(), true);
  assert.equal(h.controller.pending(), true);
  assert.deepEqual(h.events, ["drain"]);
  h.work.chats = 1;
  await h.poll();
  assert.deepEqual(h.events, ["drain"], "nothing restarts while a turn runs");
  assert.equal(h.controller.pending(), true);
  h.work.chats = 0;
  await h.poll();
  assert.deepEqual(h.events, ["drain", "restart"]);
  assert.equal(h.controller.pending(), false);
});

test("a running schedule also holds the restart", async () => {
  const h = harness();
  h.controller.request();
  h.work.schedules = 2;
  await h.poll();
  assert.ok(!h.events.includes("restart"));
  h.work.schedules = 0;
  await h.poll();
  assert.ok(h.events.includes("restart"));
});

test("past the wait limit the restart is deferred, not forced: active work is never killed", async () => {
  const h = harness({ maxWaitMs: 60_000 });
  h.controller.request();
  h.work.chats = 1;
  h.work.schedules = 1;
  h.advance(60_001);
  await h.poll();
  assert.ok(!h.events.includes("restart"), "the wait expiring must never restart (and so kill) active work");
  assert.equal(h.controller.pending(), false, "the restart is dropped");
  assert.ok(h.events.includes("undrain"), "the draining flag is cleared so the gateway keeps working normally");
  assert.equal(h.pollArmed(), false);
  const warn = h.logs.find((l) => l.level === "warn");
  assert.equal(warn?.msg, "update restart deferred: active work still running");
  assert.deepEqual({ chats: warn?.data?.chats, schedules: warn?.data?.schedules }, { chats: 1, schedules: 1 });
});

test("a deferred restart can be requested again and goes ahead once the work is done", async () => {
  const h = harness({ maxWaitMs: 1_000 });
  h.controller.request();
  h.work.chats = 1;
  h.advance(1_001);
  await h.poll();
  assert.ok(!h.events.includes("restart"));
  h.work.chats = 0;
  assert.equal(h.controller.request(), true, "a later idle tick re-triggers the restart");
  await h.poll();
  assert.ok(h.events.includes("restart"));
});

test("a second request while one is waiting is ignored, and cancel clears the drain", async () => {
  const h = harness();
  assert.equal(h.controller.request(), true);
  assert.equal(h.controller.request(), false);
  h.controller.cancel();
  assert.equal(h.controller.pending(), false);
  assert.deepEqual(h.events, ["drain", "undrain"]);
  await assert.rejects(async () => h.poll(), /no poll is armed/);
});
