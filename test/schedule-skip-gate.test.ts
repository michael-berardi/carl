// A prompt schedule's skipUnless gate: a free command prints a fingerprint of what the job acts on; while it is unchanged
// the model run is skipped (no tokens). A failing or silent gate never silences the job, and it still runs every maxSkipMinutes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Scheduler } from "../src/scheduler.ts";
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
