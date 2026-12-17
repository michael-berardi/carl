import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Log } from "../src/log.ts";
import { isJobRetrying, Scheduler } from "../src/scheduler.ts";
import { formatCompatJob } from "../src/compat/ultraterm.ts";

const quiet = new Log(undefined, false);

test("manual runNow clears stale failureStreak, errorRetries, and lockRetries so recovery runs start clean", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "carl-manual-clean-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let release!: () => void;
  let started!: () => void;
  const startedP = new Promise<void>((r) => { started = r; });
  const gateP = new Promise<void>((r) => { release = r; });

  const s = new Scheduler(home, quiet, {
    prompt: async () => {
      started();
      await gateP;
      return "ok";
    },
    builtin: {},
    deliver: async () => {},
  });

  const job = s.add({ name: "describe-local", when: "@daily", prompt: "describe", deliver: "none" });
  const raw = (s as any).find(job.id);
  raw.lastStatus = "error";
  raw.lastError = "HTTP 403";
  raw.failureStreak = 3;
  raw.errorRetries = 2;
  raw.errorRetryAt = Date.now() + 60_000;
  raw.lockRetries = 1;
  raw.lockRetryAt = Date.now() + 120_000;
  (s as any).save();

  const running = s.runNow(job.id);
  await startedP;

  const mid = s.get(job.id);
  assert.equal(mid.lastStatus, "running");
  assert.equal(mid.failureStreak, undefined);
  assert.equal(mid.errorRetries, undefined);
  assert.equal(mid.errorRetryAt, undefined);
  assert.equal(mid.lockRetries, undefined);
  assert.equal(mid.lockRetryAt, undefined);
  assert.equal(mid.activeRetry, undefined);
  assert.equal(isJobRetrying(mid), false);

  const view = formatCompatJob(mid);
  assert.equal(view.state, "running");
  assert.equal(view.last_status, "running");
  assert.equal(view.retrying, false);
  assert.equal(view.retry_at, null);
  assert.equal(view.failure_streak, 0);

  release();
  await running;
  assert.equal(s.get(job.id).lastStatus, "ok");
  await s.stop("test");
});

test("automatic error retry surfaces retrying during backoff and fresh execution, then clears on healthy long-running pass", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "carl-auto-retry-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let attempt = 0;
  let releaseSecond!: () => void;
  let secondStarted!: () => void;
  const secondStartedP = new Promise<void>((r) => { secondStarted = r; });
  const secondGateP = new Promise<void>((r) => { releaseSecond = r; });

  const s = new Scheduler(home, quiet, {
    prompt: async () => {
      attempt++;
      if (attempt === 1) throw new Error("transient gateway error");
      secondStarted();
      await secondGateP;
      return "recovered";
    },
    builtin: {},
    deliver: async () => {},
    isHealthy: () => true,
  });

  const job = s.add({ name: "sync-batch", when: "@daily", prompt: "sync", deliver: "none" });
  await s.runNow(job.id, { manual: false });

  // 1. Waiting in automatic backoff: exposes retrying=true, retry_at, and preserves last_error.
  const waiting = s.get(job.id);
  assert.equal(waiting.lastStatus, "error");
  assert.equal(waiting.failureStreak, 1);
  assert.equal(typeof waiting.errorRetryAt, "number");
  assert.equal(isJobRetrying(waiting), true);

  const waitView = formatCompatJob(waiting);
  assert.equal(waitView.retrying, true);
  assert.equal(waitView.retry_at, new Date(waiting.errorRetryAt!).toISOString());
  assert.equal(waitView.failure_streak, 1);
  assert.match(waitView.last_error ?? "", /transient gateway error/);

  // Stale retryAt sitting past ACTIVE_RETRY_WINDOW_MS is no longer healthy retrying.
  const staleNow = waiting.errorRetryAt! + Scheduler.ACTIVE_RETRY_WINDOW_MS + 1;
  assert.equal(isJobRetrying(waiting, staleNow), false);
  assert.equal(formatCompatJob(waiting, staleNow).retrying, false);

  // 2. Automatic retry dispatched via tick(): freshly retrying at start, then healthy after ACTIVE_RETRY_WINDOW_MS.
  const raw = (s as any).find(job.id);
  raw.errorRetryAt = Date.now() - 10;
  raw.nextRunAt = Date.now() - 10;
  void (s as any).tick();
  await secondStartedP;

  const running = s.get(job.id);
  assert.equal(running.lastStatus, "running");
  assert.equal(running.activeRetry, true);
  assert.equal(running.failureStreak, 1);

  const freshNow = running.lastRunAt! + 60_000;
  assert.equal(isJobRetrying(running, freshNow), true);
  const freshView = formatCompatJob(running, freshNow);
  assert.equal(freshView.retrying, true);
  assert.equal(freshView.retry_at, null);
  assert.equal(freshView.failure_streak, 1);

  const longRunningNow = running.lastRunAt! + Scheduler.ACTIVE_RETRY_WINDOW_MS + 60_000;
  assert.equal(isJobRetrying(running, longRunningNow), false);
  const longView = formatCompatJob(running, longRunningNow);
  assert.equal(longView.retrying, false);
  assert.equal(longView.retry_at, null);
  assert.equal(longView.failure_streak, 0);

  releaseSecond();
  await new Promise((r) => setTimeout(r, 30));
  const done = s.get(job.id);
  assert.equal(done.lastStatus, "ok");
  assert.equal(done.activeRetry, undefined);
  assert.equal(done.failureStreak, undefined);
  await s.stop("test");
});

test("normal scheduled run after exhausted error retries does not surface as retrying while running", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "carl-normal-run-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let release!: () => void;
  let started!: () => void;
  const startedP = new Promise<void>((r) => { started = r; });
  const gateP = new Promise<void>((r) => { release = r; });

  const s = new Scheduler(home, quiet, {
    prompt: async () => {
      started();
      await gateP;
      return "ok";
    },
    builtin: {},
    deliver: async () => {},
  });

  const job = s.add({ name: "daily-task", when: "@daily", prompt: "work", deliver: "none" });
  const raw = (s as any).find(job.id);
  raw.lastStatus = "error";
  raw.lastError = "exhausted failure";
  raw.failureStreak = 3;
  raw.errorRetries = Scheduler.ERROR_RETRIES;
  raw.errorRetryAt = undefined;
  raw.nextRunAt = Date.now() - 10;

  // Before next scheduled run: genuinely failed (not retrying).
  assert.equal(isJobRetrying(s.get(job.id)), false);
  assert.equal(formatCompatJob(s.get(job.id)).retrying, false);
  assert.equal(formatCompatJob(s.get(job.id)).failure_streak, 3);

  // Normal scheduled slot fires via tick(): not an automatic retry, so retrying=false and failure_streak=0 while running.
  void (s as any).tick();
  await startedP;

  const running = s.get(job.id);
  assert.equal(running.lastStatus, "running");
  assert.equal(running.activeRetry, undefined);
  assert.equal(isJobRetrying(running), false);
  const view = formatCompatJob(running);
  assert.equal(view.retrying, false);
  assert.equal(view.failure_streak, 0);

  release();
  await new Promise((r) => setTimeout(r, 30));
  await s.stop("test");
});

test("delivery error prevents retrying classification even when errorRetryAt or activeRetry is present", () => {
  const now = Date.now();
  const job = {
    id: "j-deliv",
    name: "deliver-job",
    when: "@daily",
    prompt: "work",
    deliver: "home",
    enabled: true,
    createdAt: new Date(now - 3_600_000).toISOString(),
    lastStatus: "error" as const,
    lastRunAt: now - 30_000,
    failureStreak: 2,
    errorRetryAt: now + 120_000,
    lastDeliveryError: "Telegram 502",
  };
  assert.equal(isJobRetrying(job, now), false);
  const view = formatCompatJob(job, now);
  assert.equal(view.retrying, false);
  assert.equal(view.retry_at, null);
  assert.equal(view.last_delivery_error, "Telegram 502");
});
