import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Scheduler, runCommand } from "../src/scheduler.ts";

type LogEntry = { level: string; msg: string; data?: Record<string, unknown> };
const entries: LogEntry[] = [];
const lines: string[] = [];
const log = {
  info: (m: string, data?: Record<string, unknown>) => { lines.push(m); entries.push({ level: "info", msg: m, data }); },
  warn: (m: string, data?: Record<string, unknown>) => { lines.push(m); entries.push({ level: "warn", msg: m, data }); },
  error: (m: string, data?: Record<string, unknown>) => { lines.push(m); entries.push({ level: "error", msg: m, data }); },
  debug: () => {},
} as any;
const runners = { prompt: async () => "", builtin: {}, deliver: async () => {} } as any;
const edit = (home: string, id: string, patch: Record<string, unknown>) => {
  const f = join(home, "schedules.json");
  const d = JSON.parse(readFileSync(f, "utf8"));
  const target = d.jobs.find((j: any) => j.id === id);
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete target[k];
    else target[k] = v;
  }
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

test("malformed operator-field edits keep the previous valid value, log a warning with field and cause, and still take a later valid fix", () => {
  entries.length = 0;
  const home = mkdtempSync(join(tmpdir(), "carl-sched-edit-"));
  const gw = new Scheduler(home, log, runners);
  const job = gw.add({ name: "nightly", when: "0 4 * * *", command: "true", deliver: "none", onlyIfOutput: true, model: "custom", timeoutMinutes: 30 });
  const initialNext = gw.get(job.id).nextRunAt;

  // Malformed edits across every operator field type
  edit(home, job.id, {
    name: "   ",
    when: "not a cron",
    deliver: "",
    prompt: 123,
    command: null,
    model: { bad: true },
    onlyIfOutput: "yes",
    unsandboxed: 1,
    timeoutMinutes: "45",
    stopGraceSeconds: 601,
    maxResumes: 51,
    waste: { progressExitCodes: ["3"] },
    skipUnless: { command: "" },
    deferUnless: { command: "true", retryMinutes: 0 },
    adaptiveQuiet: ["no"],
  });
  assert.equal((gw as any).adoptExternal(), false);

  const afterBad = gw.get(job.id);
  assert.equal(afterBad.name, "nightly");
  assert.equal(afterBad.when, "0 4 * * *");
  assert.equal(afterBad.nextRunAt, initialNext);
  assert.equal(afterBad.enabled, true);
  assert.equal(afterBad.deliver, "none");
  assert.equal(afterBad.prompt, undefined);
  assert.equal(afterBad.command, "true");
  assert.equal(afterBad.model, "custom");
  assert.equal(afterBad.onlyIfOutput, true);
  assert.equal(afterBad.unsandboxed, undefined);
  assert.equal(afterBad.timeoutMinutes, 30);
  assert.equal(afterBad.stopGraceSeconds, undefined);
  assert.equal(afterBad.maxResumes, undefined);
  assert.equal(afterBad.waste, undefined);
  assert.equal(afterBad.skipUnless, undefined);

  const warns = entries.filter((e) => e.level === "warn" && e.msg === "schedule edit in schedules.json ignored");
  assert.deepEqual(warns.map((w) => w.data?.field).sort(), [...Scheduler.OPERATOR_FIELDS].sort());
  for (const w of warns) {
    assert.equal(w.data?.id, job.id);
    assert.equal(typeof w.data?.cause, "string");
    assert.ok((w.data?.cause as string).length > 0);
  }

  // Re-reading the same malformed file does not warn again (rejected values were snapshotted)
  const warnCount = warns.length;
  assert.equal((gw as any).adoptExternal(), false);
  assert.equal(entries.filter((e) => e.level === "warn" && e.msg === "schedule edit in schedules.json ignored").length, warnCount);

  // Also reject timeoutMinutes < 1, impossible cron dates, and deleted required fields
  edit(home, job.id, { timeoutMinutes: 0, when: "0 0 31 2 *", name: undefined, deliver: undefined });
  assert.equal((gw as any).adoptExternal(), false);
  assert.equal(gw.get(job.id).timeoutMinutes, 30);
  assert.equal(gw.get(job.id).when, "0 4 * * *");
  assert.equal(gw.get(job.id).name, "nightly");
  assert.equal(gw.get(job.id).deliver, "none");

  // A later valid fix in schedules.json is taken cleanly
  edit(home, job.id, {
    name: "morning",
    when: "0 6 * * *",
    deliver: "home",
    command: "echo ok",
    model: undefined,
    onlyIfOutput: false,
    unsandboxed: true,
    timeoutMinutes: 60,
    stopGraceSeconds: 30,
    maxResumes: 10,
    waste: { progressExitCodes: [3], dailyTokens: 2_000_000 },
  });
  assert.equal((gw as any).adoptExternal(), true);
  const fixed = gw.get(job.id);
  assert.equal(fixed.name, "morning");
  assert.equal(fixed.when, "0 6 * * *");
  assert.equal(new Date(fixed.nextRunAt!).getHours(), 6);
  assert.equal(fixed.deliver, "home");
  assert.equal(fixed.command, "echo ok");
  assert.equal(fixed.model, undefined);
  assert.equal(fixed.onlyIfOutput, false);
  assert.equal(fixed.unsandboxed, true);
  assert.equal(fixed.timeoutMinutes, 60);
  assert.equal(fixed.stopGraceSeconds, 30);
  assert.equal(fixed.maxResumes, 10);
  assert.deepEqual(fixed.waste, { progressExitCodes: [3], dailyTokens: 2_000_000 });
});

test("runCommand and command execution guard against non-numeric timeouts", async () => {
  entries.length = 0;
  const home = mkdtempSync(join(tmpdir(), "carl-sched-edit-"));
  const passthrough = { wrap: (argv: string[]) => argv, env: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin" } };
  for (const bad of ["30", NaN, Infinity, 0, -5, null, undefined]) {
    const out = await runCommand("sleep 0.05 && echo ok", bad as any, undefined, passthrough);
    assert.equal(out, "ok");
  }

  writeFileSync(join(home, "schedules.json"), JSON.stringify({
    jobs: [{ id: "j-bad-to", name: "cmd", when: "every 1h", command: "sleep 0.05 && echo safe", deliver: "none", enabled: true, createdAt: new Date().toISOString(), timeoutMinutes: "not-a-number" }],
  }));
  const gw = new Scheduler(home, log, { ...runners, commandSandbox: () => passthrough });
  await gw.runNow("j-bad-to");
  assert.equal(gw.get("j-bad-to").lastStatus, "ok");
  assert.ok(entries.some((e) => e.level === "warn" && e.msg === "schedule timeout invalid; using default" && e.data?.id === "j-bad-to"));
});

test("tick persists external edits so a restart never fires at the pre-edit time", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-sched-edit-"));
  const gw = new Scheduler(home, log, runners);
  const job = gw.add({ name: "daily", when: "0 4 * * *", command: "true", deliver: "none" });
  const preEditNext = gw.get(job.id).nextRunAt!;
  assert.equal(new Date(preEditNext).getHours(), 4);

  // Operator edits `when` in schedules.json without touching `nextRunAt`
  edit(home, job.id, { when: "0 6 * * *" });
  await (gw as any).tick();

  const onDisk = JSON.parse(readFileSync(join(home, "schedules.json"), "utf8")).jobs.find((j: any) => j.id === job.id);
  assert.equal(onDisk.when, "0 6 * * *");
  assert.equal(new Date(onDisk.nextRunAt).getHours(), 6);
  assert.notEqual(onDisk.nextRunAt, preEditNext);

  // A restarted scheduler reads the persisted post-edit nextRunAt
  const restarted = new Scheduler(home, log, runners);
  assert.equal(restarted.get(job.id).nextRunAt, onDisk.nextRunAt);
  assert.equal(new Date(restarted.get(job.id).nextRunAt!).getHours(), 6);
});

test("adoptExternal snapshots only reconciled jobs so skipped post rows keep their previous snapshot", () => {
  const home = mkdtempSync(join(tmpdir(), "carl-sched-edit-"));
  const gw = new Scheduler(home, log, runners);
  const normal = gw.add({ name: "normal", when: "0 4 * * *", command: "true", deliver: "none", timeoutMinutes: 10 });
  const postJob = gw.add({ name: "post-1", when: "once 2099-01-01T00:00:00Z", post: { draft: "d1" }, deliver: "none" });
  const forged = gw.add({ name: "forged-target", when: "0 5 * * *", command: "true", deliver: "none" });

  const postSnapBefore = { ...(gw as any).seen.get(postJob.id) };
  const forgedSnapBefore = { ...(gw as any).seen.get(forged.id) };

  // Edit the normal job, tamper with the post job, forge `post` onto `forged`, and append an invalid unadopted row
  const f = join(home, "schedules.json");
  const d = JSON.parse(readFileSync(f, "utf8"));
  d.jobs.find((j: any) => j.id === normal.id).timeoutMinutes = 25;
  Object.assign(d.jobs.find((j: any) => j.id === postJob.id), { name: "tampered-post", when: "once 2099-02-02T00:00:00Z" });
  Object.assign(d.jobs.find((j: any) => j.id === forged.id), { name: "hijacked", post: { draft: "evil" } });
  d.jobs.push({ id: "j-unadopted", name: "bad-new", when: "not a cron", command: "true", deliver: "none", enabled: true, createdAt: new Date().toISOString() });
  writeFileSync(f, JSON.stringify(d));

  assert.equal((gw as any).adoptExternal(), true);
  assert.equal(gw.get(normal.id).timeoutMinutes, 25);
  assert.equal(gw.get(postJob.id).name, "post-1");
  assert.equal(gw.get(forged.id).name, "forged-target");
  assert.deepEqual((gw as any).seen.get(postJob.id), postSnapBefore);
  assert.deepEqual((gw as any).seen.get(forged.id), forgedSnapBefore);
  assert.equal((gw as any).seen.has("j-unadopted"), false);
});

test("a field this release does not know survives the gateway's saves and follows the file (2026-12-07: stopGraceSeconds lost)", () => {
  const home = mkdtempSync(join(tmpdir(), "carl-sched-edit-"));
  const gw = new Scheduler(home, log, runners);
  const job = gw.add({ name: "scrape", when: "0 4 * * *", command: "true", deliver: "none" });
  edit(home, job.id, { futureGrace: 120 });
  gw.add({ name: "other", when: "every 1h", prompt: "x", deliver: "none" }); // any save
  const read = () => JSON.parse(readFileSync(join(home, "schedules.json"), "utf8")).jobs.find((j: any) => j.id === job.id);
  assert.equal(read().futureGrace, 120);
  edit(home, job.id, { futureGrace: 60 });
  gw.add({ name: "third", when: "every 2h", prompt: "x", deliver: "none" });
  assert.equal(read().futureGrace, 60);
  edit(home, job.id, { futureGrace: undefined });
  gw.add({ name: "fourth", when: "every 3h", prompt: "x", deliver: "none" });
  assert.equal("futureGrace" in read(), false);
  // Run state is still never adopted from the file.
  edit(home, job.id, { lastStatus: "error" });
  (gw as any).adoptExternal();
  assert.equal(gw.get(job.id).lastStatus, undefined);
});

test("KNOWN_FIELDS lists every Job field, so no field of ours is ever treated as foreign", () => {
  const src = readFileSync(new URL("../src/scheduler.ts", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("export interface Job {"));
  const fields = [...body.slice(0, body.indexOf("\n}\n")).matchAll(/^  ([a-zA-Z]+)\??:/gm)].map((m) => m[1]);
  assert.ok(fields.length > 20);
  for (const f of fields) assert.ok(Scheduler.KNOWN_FIELDS.has(f), f);
});
