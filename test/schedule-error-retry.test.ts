import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Log } from "../src/log.ts";
import { Scheduler } from "../src/scheduler.ts";

const quiet = new Log(undefined, false);

test("failed schedule waits while unhealthy, retries automatically once healthy, and clears error state on recovery", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-err-retry-"));
  let healthy = false;
  let shouldFail = true;
  let runs = 0;
  const s = new Scheduler(home, quiet, {
    prompt: async () => {
      runs++;
      if (shouldFail) throw new Error("transient outage");
      return "recovered";
    },
    builtin: {},
    deliver: async () => {},
    isHealthy: () => healthy,
  });

  const job = s.add({ name: "daily-job", when: "@daily", prompt: "do work", deliver: "home" });
  const before = Date.now();
  await s.runNow(job.id);
  let state = s.get(job.id);
  assert.equal(state.lastStatus, "error");
  assert.equal(state.errorRetries, 1);
  assert.ok(typeof state.errorRetryAt === "number");
  assert.ok(state.nextRunAt! - before <= Scheduler.ERROR_RETRY_MS + 1_000, "retry scheduled in minutes, not 24h later");

  // Force retry time due while still unhealthy: tick defers without burning a run.
  (s as any).find(job.id).nextRunAt = Date.now() - 10;
  (s as any).find(job.id).errorRetryAt = Date.now() - 10;
  await (s as any).tick();
  assert.equal(runs, 1, "must not run retry while UltraBot/gateway is unhealthy");
  assert.equal(s.get(job.id).errorRetries, 1, "unhealthy deferral does not burn retry budget");

  // Now healthy state is established and the underlying issue is fixed: onHealthy() wakes and runs it.
  healthy = true;
  shouldFail = false;
  s.onHealthy();
  await new Promise((r) => setTimeout(r, 50));
  state = s.get(job.id);
  assert.equal(runs, 2);
  assert.equal(state.lastStatus, "ok");
  assert.equal(state.errorRetries, undefined);
  assert.equal(state.errorRetryAt, undefined);
  assert.equal(state.lastError, undefined);
  await s.stop("test");
});

test("failed schedule retries are bounded by ERROR_RETRIES", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-err-bound-"));
  const s = new Scheduler(home, quiet, {
    prompt: async () => { throw new Error("permanent failure"); },
    builtin: {},
    deliver: async () => {},
    isHealthy: () => true,
  });
  const job = s.add({ name: "daily-broken", when: "@daily", prompt: "fail", deliver: "home" });
  for (let i = 1; i <= Scheduler.ERROR_RETRIES; i++) {
    await s.runNow(job.id, { manual: false });
    assert.equal(s.get(job.id).errorRetries, i);
    assert.ok(typeof s.get(job.id).errorRetryAt === "number");
  }
  // One more failure exhausts the retry budget and falls back to the normal daily cadence.
  const before = Date.now();
  await s.runNow(job.id, { manual: false });
  const state = s.get(job.id);
  assert.equal(state.errorRetries, Scheduler.ERROR_RETRIES);
  assert.equal(state.errorRetryAt, undefined);
  assert.ok(state.nextRunAt! - before > Scheduler.ERROR_RETRY_MS * 3, "falls back to next normal cron slot");
  await s.stop("test");
});

/** Runs one command schedule as: first run, then automatic retries, with the given outputs. */
async function deliveries(errors: (string | undefined)[], onlyIfOutput = true) {
  const home = mkdtempSync(join(tmpdir(), "carl-err-say-"));
  const sent: string[] = [];
  let run = 0;
  const s = new Scheduler(home, quiet, {
    prompt: async () => { const e = errors[run++]; if (e) throw new Error(e); return ""; },
    builtin: {}, deliver: async (_job, text) => { sent.push(text); }, isHealthy: () => true,
  });
  const job = s.add({ name: "release", when: "@daily", prompt: "x", deliver: "home", onlyIfOutput });
  for (let i = 0; i < errors.length; i++) await s.runNow(job.id, { manual: false });
  await s.stop("test");
  return sent;
}

test("an automatic retry that fails for the same cause is not reported again; a new cause is", async () => {
  const shared = "[queue] Acquired build lock for 'site'. Running the deploy command of this project now, which takes a while on this machine.";
  assert.deepEqual(await deliveries([`${shared} refused: cache set, pid=32093`, `${shared} refused: cache set, pid=34515`]),
    [`Schedule "release" failed: ${shared} refused: cache set, pid=32093`]);
  assert.equal((await deliveries([`${shared} refused: cache set`, `${shared} refused: no login`])).length, 2, "a cause that differs only at the end is new");
});

test("a retry that works closes the reported failure with one line, and an ordinary quiet run stays quiet", async () => {
  assert.deepEqual(await deliveries(["boom", undefined, undefined]), ['Schedule "release" failed: boom', 'Schedule "release" worked on its automatic retry.']);
  assert.deepEqual(await deliveries([undefined]), []);
});
