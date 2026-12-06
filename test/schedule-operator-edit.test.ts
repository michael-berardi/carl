import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Scheduler } from "../src/scheduler.ts";

const lines: string[] = [];
const log = { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m), error: (m: string) => lines.push(m), debug: () => {} } as any;
const runners = { prompt: async () => "", builtin: {}, deliver: async () => {} } as any;
const edit = (home: string, id: string, patch: Record<string, unknown>) => {
  const f = join(home, "schedules.json");
  const d = JSON.parse(readFileSync(f, "utf8"));
  Object.assign(d.jobs.find((j: any) => j.id === id), patch);
  writeFileSync(f, JSON.stringify(d));
};

test("an operator's edit to a job's timeout in schedules.json survives the running gateway's next save", () => {
  const home = mkdtempSync(join(tmpdir(), "carl-sched-edit-"));
  const gw = new Scheduler(home, log, runners);
  const job = gw.add({ name: "long", when: "0 4 * * *", command: "true", deliver: "none", timeoutMinutes: 320 });
  edit(home, job.id, { timeoutMinutes: 330, unsandboxed: true });
  gw.add({ name: "other", when: "every 1h", prompt: "x", deliver: "none" }); // any save
  const onDisk = JSON.parse(readFileSync(join(home, "schedules.json"), "utf8")).jobs.find((j: any) => j.id === job.id);
  assert.equal(onDisk.timeoutMinutes, 330);
  assert.equal(onDisk.unsandboxed, true);
  assert.equal(gw.get(job.id).timeoutMinutes, 330);
  assert.ok(lines.some((l) => /taking the new definition/.test(l)));
});

test("a changed `when` recomputes the next run; run state in the file is never adopted", () => {
  const home = mkdtempSync(join(tmpdir(), "carl-sched-edit-"));
  const gw = new Scheduler(home, log, runners);
  const job = gw.add({ name: "j", when: "0 4 * * *", command: "true", deliver: "none" });
  edit(home, job.id, { when: "0 5 * * *", lastStatus: "error", lastError: "forged" });
  (gw as any).adoptExternal();
  const j = gw.get(job.id);
  assert.equal(j.when, "0 5 * * *");
  assert.equal(new Date(j.nextRunAt!).getMinutes(), 0);
  assert.equal(j.lastStatus, undefined);
  assert.equal(j.lastError, undefined);
});

test("the gateway's own later change is not undone by an older outside edit", () => {
  const home = mkdtempSync(join(tmpdir(), "carl-sched-edit-"));
  const gw = new Scheduler(home, log, runners);
  const job = gw.add({ name: "j", when: "every 1h", command: "true", deliver: "none", timeoutMinutes: 20 });
  edit(home, job.id, { timeoutMinutes: 30 });
  (gw as any).adoptExternal();
  (gw as any).find(job.id).timeoutMinutes = 40; (gw as any).save();
  assert.equal(JSON.parse(readFileSync(join(home, "schedules.json"), "utf8")).jobs[0].timeoutMinutes, 40);
});

test("command jobs may run up to 12 hours; a larger timeout is clamped with a warning", () => {
  assert.equal(Scheduler.MAX_COMMAND_MINUTES, 720);
  const src = readFileSync(new URL("../src/scheduler.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /,\s*240\)\s*\*\s*60_000/, "no silent 240-minute cap");
  assert.match(src, /schedule timeout clamped/);
});
