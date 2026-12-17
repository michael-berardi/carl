// A prompt schedule's skipUnless gate: a free command prints a fingerprint of what the job acts on; while it is unchanged
// the model run is skipped (no tokens). A failing or silent gate never silences the job, and it still runs every maxSkipMinutes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Scheduler, isActiveOwnerSkip } from "../src/scheduler.ts";
import { analyzeWaste, RunHistory } from "../src/schedule-waste.ts";

const logs: string[] = [];
const log = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m), error: (m: string) => logs.push(m), debug() {} } as any;

function make(home: string) {
  let calls = 0;
  const s = new Scheduler(home, log, {
    prompt: async () => { calls++; return { text: "[SILENT]", tokensIn: 50_000, tokensOut: 1_000 }; }, builtin: {}, deliver: async () => {},
    commandSandbox: () => ({ wrap: (a: string[]) => a, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home }, cwd: home }),
  } as any);
  return { s, calls: () => calls };
}

test("an unchanged fingerprint skips the model run; a change, a forced run or maxSkipMinutes runs it", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-gate-"));
  const state = join(home, "state.txt");
  writeFileSync(state, "J-1 parked\n");
  const { s, calls } = make(home);
  const job = s.add({ name: "queue", when: "every 20m", prompt: "check", deliver: "none" });
  (s as any).find(job.id).skipUnless = { command: `cat ${state}` };
  await s.runNow(job.id);
  assert.equal(calls(), 1, "first run has no fingerprint to compare");
  await s.runNow(job.id);
  assert.equal(calls(), 1, "same state: skipped");
  assert.equal(s.get(job.id).lastStatus, "ok");
  writeFileSync(state, "J-1 running\n");
  await s.runNow(job.id);
  assert.equal(calls(), 2, "state changed: ran");
  await s.runNow(job.id, { force: true });
  assert.equal(calls(), 3, "an operator's forced run always runs");
  (s as any).find(job.id).gateRunAt = Date.now() - 361 * 60_000;
  await s.runNow(job.id);
  assert.equal(calls(), 4, "past maxSkipMinutes (default 360): ran");
  const hist = new RunHistory(home).read(0).filter((r) => r.id === job.id);
  assert.equal(hist.filter((r) => r.kind === "gate-skip").length, 1);
  assert.equal(hist.filter((r) => r.kind !== "gate-skip").length, 4);
  // Skips are free: they never count as runs or waste.
  const report = analyzeWaste(hist, [s.get(job.id)], { now: Date.now(), days: 7 });
  assert.equal(report.runs, 4);
});

test("a failing or silent gate never silences the job", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-gate-"));
  const { s, calls } = make(home);
  const job = s.add({ name: "queue", when: "every 20m", prompt: "check", deliver: "none" });
  (s as any).find(job.id).skipUnless = { command: "exit 7" };
  await s.runNow(job.id); await s.runNow(job.id);
  assert.equal(calls(), 2);
  assert.ok(logs.some((l) => /gate failed; running the job/.test(l)));
  (s as any).find(job.id).skipUnless = { command: "true" };
  await s.runNow(job.id); await s.runNow(job.id);
  assert.equal(calls(), 4);
  assert.ok(logs.some((l) => /gate printed nothing; running the job/.test(l)));
});

test("skipUnless is operator-set from schedules.json, validated, and its run state is never adopted from the file", () => {
  const home = mkdtempSync(join(tmpdir(), "carl-gate-"));
  const { s } = make(home);
  const job = s.add({ name: "queue", when: "every 20m", prompt: "check", deliver: "none" });
  const f = join(home, "schedules.json");
  const edit = (patch: Record<string, unknown>) => {
    const d = JSON.parse(readFileSync(f, "utf8")); Object.assign(d.jobs.find((j: any) => j.id === job.id), patch); writeFileSync(f, JSON.stringify(d));
  };
  edit({ skipUnless: { command: "cat x", maxSkipMinutes: 120 }, gateFingerprint: "forged", gateRunAt: 1 });
  (s as any).adoptExternal();
  assert.deepEqual(s.get(job.id).skipUnless, { command: "cat x", maxSkipMinutes: 120 });
  assert.equal(s.get(job.id).gateFingerprint, undefined);
  assert.equal(s.get(job.id).gateRunAt, undefined);
  edit({ skipUnless: { command: "" } });
  (s as any).adoptExternal();
  assert.equal(s.get(job.id).skipUnless?.command, "cat x", "an invalid gate is refused with a warning");
  assert.ok(logs.some((l) => /edit in schedules.json ignored/.test(l)));
});

test("active-owner lock skip records skipped-active-owner and does not clear an existing failure streak", async (t) => {
  assert.equal(isActiveOwnerSkip("Descriptions skipped: another run (pid 48504) is still going."), true);
  assert.equal(isActiveOwnerSkip("SKIPPED_ACTIVE_OWNER: pid 48504"), true);
  assert.equal(isActiveOwnerSkip("Descriptions done: 347 ok"), false);
  assert.equal(isActiveOwnerSkip("Line 1\nDescriptions skipped: another run (pid 48504) is still going."), false);

  const dir = mkdtempSync(join(tmpdir(), "carl-lock-skip-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = { info() {}, warn() {}, error() {}, debug() {} } as any;
  const s = new Scheduler(dir, log, {
    prompt: async () => "",
    deliver: async () => {},
    builtin: {},
    commandSandbox: () => ({ wrap: (argv: string[]) => argv, env: process.env as Record<string, string>, cwd: dir }),
  });
  const job = s.add({
    name: "describe-pm",
    when: "every 6h",
    command: `printf 'Descriptions skipped: another run (pid 99999) is still going.\n'`,
    deliver: "none",
  });
  // Simulate a prior real failure streak
  job.lastStatus = "error";
  job.lastError = "HTTP 403 subscription ended";
  job.failureStreak = 3;
  (s as any).save();

  await s.runNow(job.id);
  const after = s.list().find((j) => j.id === job.id)!;
  assert.equal(after.lastStatus, "error");
  assert.equal(after.failureStreak, 3);
  assert.equal(after.lastError, "HTTP 403 subscription ended");

  const hist = readFileSync(join(dir, "state", "schedule-runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(hist[hist.length - 1].kind, "skipped-active-owner");
});

test("active-owner lock skip rejects ordinary output, preserves delivery errors, suppresses delivery, and keeps one-off & retry jobs alive", async (t) => {
  assert.equal(isActiveOwnerSkip("347 records written, 2 skipped: another run failed."), false);
  assert.equal(isActiveOwnerSkip("Scraper skipped: another run is starting up and holds the lock."), true);
  assert.equal(isActiveOwnerSkip("Photo render skipped: another run took the lock first."), true);
  assert.equal(isActiveOwnerSkip("Descriptions skipped: another run (pid 48504) is still going."), true);
  assert.equal(isActiveOwnerSkip("SKIPPED_ACTIVE_OWNER: pid 48504"), true);

  const dir = mkdtempSync(join(tmpdir(), "carl-lock-skip-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = { info() {}, warn() {}, error() {}, debug() {} } as any;
  const delivered: string[] = [];
  const runners = {
    prompt: async () => "",
    builtin: {},
    deliver: async (_job: any, text: string) => { delivered.push(text); },
    commandSandbox: () => ({ wrap: (argv: string[]) => argv, env: process.env as Record<string, string>, cwd: dir }),
  };
  const s = new Scheduler(dir, log, runners);

  // 1. One-off job skipped on lock stays enabled with a bounded nextRunAt retry and delivers nothing
  const once = s.add({
    name: "once-lock",
    when: `once ${new Date(Date.now() + 60_000).toISOString()}`,
    command: `printf 'Descriptions skipped: another run (pid 12345) is still going.\n'`,
    deliver: "operator",
  });
  await s.runNow(once.id);
  const onceAfter = s.list().find((j) => j.id === once.id)!;
  assert.equal(onceAfter.enabled, true, "one-off job must not be disabled by a lock skip");
  assert.equal(typeof onceAfter.nextRunAt, "number", "one-off job must schedule a bounded lock retry");
  assert.equal(onceAfter.lockRetries, 1);
  assert.equal(delivered.length, 0, "lock-skip output must never be delivered to chat");

  // 2. Prior error-retry job skipped on lock preserves errorRetryAt, failureStreak, and lastDeliveryError
  const retry = s.add({
    name: "retry-lock",
    when: "every 6h",
    command: `printf 'SKIPPED_ACTIVE_OWNER: pid 48504\n'`,
    deliver: "operator",
  });
  const jobsFile = join(dir, "schedules.json");
  const raw = JSON.parse(readFileSync(jobsFile, "utf8"));
  const list = Array.isArray(raw) ? raw : raw.jobs;
  const target = list.find((j: any) => j.id === retry.id);
  target.lastStatus = "ok";
  target.lastDeliveryError = "telegram 502";
  target.lastError = "ran, but delivery failed: telegram 502";
  target.failureStreak = 2;
  target.errorRetries = 1;
  target.errorRetryAt = Date.now() - 1000;
  writeFileSync(jobsFile, JSON.stringify(raw, null, 2));

  const s2 = new Scheduler(dir, log, runners);
  await s2.runNow(retry.id, { manual: false });
  const retryAfter = s2.list().find((j) => j.id === retry.id)!;
  assert.equal(retryAfter.lastDeliveryError, "telegram 502", "prior delivery error must survive lock skip");
  assert.equal(retryAfter.failureStreak, 2, "prior failure streak must survive lock skip");
  assert.equal(typeof retryAfter.lockRetryAt, "number", "pending lock retry backoff must be recorded in lockRetryAt");
  assert.equal(retryAfter.errorRetryAt, undefined, "lock retry must not reuse errorRetryAt where onHealthy() would bypass backoff");
  const beforeHealthy = retryAfter.nextRunAt;
  s2.onHealthy();
  assert.equal(s2.list().find((j) => j.id === retry.id)!.nextRunAt, beforeHealthy, "onHealthy() must not bypass lock backoff");
  // Second consecutive lock skip must keep lockRetryAt (not lose recovery backoff)
  await s2.runNow(retry.id, { manual: false });
  const retrySecond = s2.list().find((j) => j.id === retry.id)!;
  assert.equal(retrySecond.lockRetries, 2, "second consecutive lock skip increments lockRetries");
  assert.equal(typeof retrySecond.lockRetryAt, "number", "second consecutive lock skip preserves lockRetryAt");
  assert.equal(delivered.length, 0);
});

test("waste accounting ignores lock-skipped runs from both history and gateway log so failure streaks stay intact", async (t) => {
  const { collectRuns, analyzeWaste, RunHistory } = await import("../src/schedule-waste.ts");
  const { mkdirSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "carl-waste-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "logs"), { recursive: true });
  const now = Date.now();
  const history = new RunHistory(dir);
  history.append({ at: now - 300_000, endedAt: now - 299_000, id: "j1", name: "job1", status: "error", outcome: "failed", error: "exit 4" });
  history.append({ at: now - 200_000, endedAt: now - 199_000, id: "j1", name: "job1", status: "error", outcome: "failed", error: "exit 4" });
  history.append({ at: now - 100_000, endedAt: now - 99_000, id: "j1", name: "job1", status: "error", outcome: "failed", error: "exit 4" });
  const skipAt = now - 30_000;
  history.append({ at: skipAt, endedAt: skipAt + 500, id: "j1", name: "job1", status: "ok", kind: "skipped-active-owner" });
  writeFileSync(join(dir, "logs", "carl.log"), [
    JSON.stringify({ at: new Date(skipAt).toISOString(), msg: "schedule started", id: "j1", name: "job1" }),
    JSON.stringify({ at: new Date(skipAt + 500).toISOString(), msg: "schedule skipped: another run owns the lock", id: "j1", name: "job1" }),
  ].join("\n") + "\n");

  const runs = collectRuns(dir, now - 600_000, history);
  assert.equal(runs.filter((r) => !r.kind || r.kind === "run").length, 3, "lock skip must never resurrect as a 4th ok run");
  const report = analyzeWaste(runs, [{ id: "j1", name: "job1", when: "every 1h", command: "true", deliver: "none", enabled: true, createdAt: new Date(now - 900_000).toISOString() }], { now });
  assert.ok(report.findings.some((f) => f.rule === "repeat-failure"), "3 failures followed by a lock skip must still trigger repeat-failure");
});


test("isActiveOwnerSkip rejects CR, exhausted lockRetries stays stopped across restart, genuine error resets lockRetries, and rotated logs preserve lock-skip", async (t) => {
  assert.equal(isActiveOwnerSkip("SKIPPED_ACTIVE_OWNER\rfoo"), false, "embedded CR must be rejected");
  assert.equal(isActiveOwnerSkip("SKIPPED_ACTIVE_OWNER\r"), false, "trailing CR must be rejected");
  assert.equal(isActiveOwnerSkip("\rSKIPPED_ACTIVE_OWNER"), false, "leading CR must be rejected");
  const { collectRuns, analyzeWaste, RunHistory } = await import("../src/schedule-waste.ts");
  const { mkdirSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "carl-lock-rot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "logs"), { recursive: true });
  const now = Date.now();
  const history = new RunHistory(dir);
  history.append({ at: now - 300_000, endedAt: now - 299_000, id: "j1", name: "job1", status: "error", outcome: "failed", error: "exit 4" });
  history.append({ at: now - 200_000, endedAt: now - 199_000, id: "j1", name: "job1", status: "error", outcome: "failed", error: "exit 4" });
  history.append({ at: now - 100_000, endedAt: now - 99_000, id: "j1", name: "job1", status: "error", outcome: "failed", error: "exit 4" });
  const skipAt = now - 30_000;
  writeFileSync(join(dir, "logs", "carl.log.1"), JSON.stringify({ at: new Date(skipAt).toISOString(), msg: "schedule started", id: "j1", name: "job1" }) + "\n");
  writeFileSync(join(dir, "logs", "carl.log"), JSON.stringify({ at: new Date(skipAt + 500).toISOString(), msg: "schedule skipped: another run owns the lock", id: "j1", name: "job1" }) + "\n");

  const runs = collectRuns(dir, now - 600_000, history);
  assert.equal(runs.filter((r) => !r.kind || r.kind === "run").length, 3, "rotated-log lock skip must not resurrect as an ok run");
  const report = analyzeWaste(runs, [{ id: "j1", name: "job1", when: "every 1h", command: "true", deliver: "none", enabled: true, createdAt: new Date(now - 900_000).toISOString() }], { now });
  assert.ok(report.findings.some((f) => f.rule === "repeat-failure"));

  const log = { info() {}, warn() {}, error() {}, debug() {} } as any;
  const runners = { prompt: async () => "", deliver: async () => {}, builtin: {}, commandSandbox: () => ({ wrap: (argv: string[]) => argv, env: process.env as Record<string, string>, cwd: dir }) };
  const s = new Scheduler(dir, log, runners);
  const j = s.add({ name: "exhausted-lock", when: "every 6h", command: "exit 1", deliver: "none" });
  const jf = join(dir, "schedules.json");
  const raw = JSON.parse(readFileSync(jf, "utf8"));
  const list = Array.isArray(raw) ? raw : raw.jobs;
  const item = list.find((x: any) => x.id === j.id);
  item.lastStatus = "error";
  item.lastRunAt = now - 60_000;
  item.failureStreak = 2;
  item.errorRetries = 1;
  item.lockRetries = Scheduler.LOCK_RETRIES;
  delete item.errorRetryAt;
  writeFileSync(jf, JSON.stringify(raw, null, 2));
  const restarted = new Scheduler(dir, log, runners);
  const afterRestart = restarted.list().find((x) => x.id === j.id)!;
  assert.equal(afterRestart.errorRetryAt, undefined, "exhausted lockRetries must not requeue errorRetryAt on restart");

  await restarted.runNow(j.id);
  const afterFail = restarted.list().find((x) => x.id === j.id)!;
  assert.equal(afterFail.lockRetries, undefined, "genuine failure must reset lockRetries");
});
