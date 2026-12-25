// Deferral: a schedule's deferUnless check and a command's exit 75 say "not now". Neither is a failure and neither is
// delivered; the job is tried again later, and a restart keeps that wait.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Scheduler } from "../src/scheduler.ts";
import { analyzeWaste, collectRuns } from "../src/schedule-waste.ts";

type Entry = { msg: string; data?: Record<string, any> };
const MIN = 60_000;

function make(home = mkdtempSync(join(tmpdir(), "carl-defer-"))) {
  const entries: Entry[] = [];
  const sent: string[] = [];
  const add = (msg: string, data?: Record<string, any>) => entries.push({ msg, data });
  const s = new Scheduler(home, { info: add, warn: add, error: add, debug() {} } as any, {
    prompt: async () => "", builtin: {}, deliver: async (_j: unknown, t: string) => { sent.push(t); },
    commandSandbox: () => ({ wrap: (a: string[]) => a, env: { PATH: "/usr/bin:/bin", HOME: home }, cwd: home }),
  } as any);
  return { s, home, sent, entries, ran: () => existsSync(join(home, "ran")) };
}
const live = (s: Scheduler, id: string) => (s as any).find(id);
const near = (at: number | undefined, minutes: number) => assert.ok(at !== undefined && Math.abs(at - Date.now() - minutes * MIN) < 10_000, `${at}`);
const tick = async (s: Scheduler) => {
  await (s as any).tick();
  for (let i = 0; i < 500 && ((s as any).probing.size || s.runningCount()); i++) await new Promise((r) => setTimeout(r, 10));
};

test("a deferring check leaves the last result alone and delivers nothing; exit 0 runs the job", async () => {
  const { s, sent, entries, ran } = make();
  const job = s.add({ name: "j", when: "@daily", command: "touch ran", deliver: "home" });
  Object.assign(live(s, job.id), { deferUnless: { command: "exit 75", retryMinutes: 1 }, lastStatus: "error", lastError: "old", failureStreak: 2, lastRunAt: 5, resumeCount: 1 });
  await s.runNow(job.id);
  const j = s.get(job.id);
  assert.equal(ran(), false);
  assert.deepEqual([j.lastStatus, j.lastError, j.failureStreak, j.lastRunAt, j.resumeCount], ["error", "old", 2, 5, 1]);
  near(j.deferRetryAt, 1);
  assert.equal(j.nextRunAt, j.deferRetryAt);
  assert.deepEqual(sent, []);
  assert.equal(entries.find((e) => e.msg === "schedule deferred by gate")?.data?.source, "manual");
  assert.ok(!entries.some((e) => e.msg === "schedule started"));

  live(s, job.id).deferUnless = { command: "true" };
  live(s, job.id).nextRunAt = Date.now() - 1;
  await tick(s);
  assert.equal(ran(), true);
  assert.equal(s.get(job.id).deferRetryAt, undefined);
  assert.equal(entries.find((e) => e.msg === "schedule started")?.data?.source, "defer-retry");
});

test("a broken check fails closed; only force bypasses it", async () => {
  const { s, sent, entries, ran } = make();
  const job = s.add({ name: "j", when: "@daily", command: "touch ran", deliver: "home" });
  for (const command of ["exit 1", "no-such-command-here", ""]) {
    live(s, job.id).deferUnless = { command };
    await s.runNow(job.id);
    assert.equal(ran(), false);
    assert.equal(s.get(job.id).lastStatus, undefined);
    assert.ok(s.get(job.id).deferRetryAt! <= Date.now() + 20 * MIN);
  }
  assert.deepEqual(sent, []);
  await s.runNow(job.id, { force: true, source: "portal" });
  assert.equal(ran(), true);
  assert.equal(s.get(job.id).deferRetryAt, undefined);
  assert.equal(entries.find((e) => e.msg === "schedule started")?.data?.source, "portal");
});

test("a command exiting 75 defers without a failure, a delivery or waste, also for a one-off", async () => {
  for (const when of ["@daily", `once ${new Date(Date.now() - MIN).toISOString()}`]) {
    const { s, home, sent } = make();
    const job = s.add({ name: "j", when, command: "exit 75", deliver: "home" });
    for (let i = 0; i < 4; i++) await s.runNow(job.id);
    const j = s.get(job.id);
    assert.deepEqual([j.lastStatus, j.lastError, j.failureStreak, j.errorRetries, j.enabled], ["ok", undefined, undefined, undefined, true]);
    assert.ok(j.deferRetryAt! > Date.now() && j.deferRetryAt! <= Date.now() + 20 * MIN);
    assert.equal(j.nextRunAt, j.deferRetryAt);
    assert.deepEqual(sent, []);
    const runs = collectRuns(home, 0);
    assert.ok(runs.every((r) => r.status === "ok" && r.kind === "gate-skip"));
    assert.equal(analyzeWaste(runs, [j], { now: Date.now(), days: 1 }).findings.length, 0);
  }
});

test("exit 75 keeps an earlier failure on record without adding to it", async () => {
  const { s, sent } = make();
  const job = s.add({ name: "j", when: "@daily", command: "exit 75", deliver: "home" });
  Object.assign(live(s, job.id), { lastStatus: "error", lastError: "old", failureStreak: 2, errorRetryAt: Date.now(), errorRetries: 1 });
  await s.runNow(job.id, { manual: false });
  const j = s.get(job.id);
  assert.deepEqual([j.lastStatus, j.lastError, j.failureStreak, j.errorRetries, j.errorRetryAt], ["error", "old", 2, undefined, undefined]);
  assert.deepEqual(sent, []);
});

test("a restart keeps a pending deferral, and an interrupted job is checked before it resumes", async () => {
  const a = make();
  const waiting = a.s.add({ name: "w", when: "@daily", command: "exit 75", deliver: "home" });
  await a.s.runNow(waiting.id);
  const at = a.s.get(waiting.id).deferRetryAt;
  assert.equal(make(a.home).s.get(waiting.id).nextRunAt, at);

  const file = join(a.home, "schedules.json");
  writeFileSync(file, JSON.stringify({ jobs: [{ id: "j-cut", name: "cut", when: "@daily", command: "touch ran", deliver: "none", enabled: true,
    createdAt: new Date().toISOString(), lastRunAt: Date.now(), lastStatus: "running", deferUnless: { command: "test -e go" } }] }));
  const b = make(a.home);
  await tick(b.s);
  assert.equal(b.ran(), false);
  assert.equal(b.s.get("j-cut").lastStatus, "interrupted");
  assert.equal(b.s.get("j-cut").resumeCount, 1);

  // Restarted while deferred: the wait and the spent resume budget both stay.
  const c = make(a.home);
  assert.equal(c.s.get("j-cut").nextRunAt, b.s.get("j-cut").deferRetryAt);
  writeFileSync(join(a.home, "go"), "");
  live(c.s, "j-cut").nextRunAt = Date.now() - 1;
  await tick(c.s);
  assert.equal(c.ran(), true);
  assert.equal(c.s.get("j-cut").lastStatus, "ok");
});

test("a stop during the check leaves the job as it was", async () => {
  const { s, ran } = make();
  const job = s.add({ name: "j", when: "@daily", command: "touch ran", deliver: "home" });
  live(s, job.id).deferUnless = { command: "sleep 30" };
  const run = s.runNow(job.id);
  await s.stop("SIGTERM", 100);
  await run;
  const j = s.get(job.id);
  assert.equal(ran(), false);
  assert.deepEqual([j.lastStatus, j.deferRetryAt, j.nextRunAt], [undefined, undefined, job.nextRunAt]);
});

test("an outside edit keeps deferRetryAt, takes deferUnless and accepts adaptiveQuiet as a known field", async () => {
  const { s, home, entries } = make();
  const job = s.add({ name: "j", when: "@daily", command: "exit 75", deliver: "none" });
  await s.runNow(job.id);
  const at = s.get(job.id).deferRetryAt;
  const file = join(home, "schedules.json");
  const data = JSON.parse(readFileSync(file, "utf8"));
  Object.assign(data.jobs[0], { adaptiveQuiet: { quiet: true }, deferUnless: { command: "true", retryMinutes: 5 } });
  writeFileSync(file, JSON.stringify(data));
  assert.equal((s as any).adoptExternal(), true);
  const j = s.get(job.id);
  assert.equal(j.deferRetryAt, at);
  assert.deepEqual([j.adaptiveQuiet, j.deferUnless], [{ quiet: true }, { command: "true", retryMinutes: 5 }]);
  assert.ok(!entries.some((e) => /does not know/.test(e.msg)));
});

test("pausing a job while its check is in flight leaves it paused, unrun and undeferred", async () => {
  for (const command of ["sleep 0.3", "sleep 0.3; exit 75"]) {
    const { s, ran, entries } = make();
    const job = s.add({ name: "j", when: "@daily", command: "touch ran", deliver: "home" });
    const due = Date.now() - 1;
    Object.assign(live(s, job.id), { deferUnless: { command }, nextRunAt: due });
    await (s as any).tick();
    assert.ok((s as any).probing.has(job.id));
    s.setEnabled(job.id, false);
    for (let i = 0; i < 500 && (s as any).probing.size; i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setImmediate(r));
    const j = s.get(job.id);
    assert.equal(ran(), false);
    assert.deepEqual([j.enabled, j.deferRetryAt, j.nextRunAt, j.lastStatus], [false, undefined, due, undefined]);
    assert.ok(!entries.some((e) => e.msg === "schedule started" || e.msg === "schedule deferred by gate"));
  }
});

test("a forced run during a slow check runs once; the check's answer starts and defers nothing", async () => {
  for (const [command, forced] of [["sleep 0.5", "echo x >> ran"], ["sleep 0.5; exit 75", "echo x >> ran"], ["sleep 0.2", "echo x >> ran; sleep 0.6"]]) {
    const { s, home, entries } = make();
    const job = s.add({ name: "j", when: "@daily", command: forced!, deliver: "none" });
    live(s, job.id).deferUnless = { command };
    const probed = s.runNow(job.id, { manual: false });
    assert.ok((s as any).probing.has(job.id));
    await s.runNow(job.id, { force: true, source: "portal" });
    await probed;
    assert.equal(readFileSync(join(home, "ran"), "utf8"), "x\n");
    assert.equal(s.get(job.id).deferRetryAt, undefined);
    assert.equal(entries.filter((e) => e.msg === "schedule started").length, 1);
    assert.ok(!entries.some((e) => e.msg === "schedule deferred by gate"));
    assert.equal((s as any).superseded.size, 0);
  }
});
