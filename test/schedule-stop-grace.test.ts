// A restart gives a long command schedule its own stop grace: SIGTERM at once, SIGKILL only after stopGraceSeconds.
// Without the field the old behaviour stays (2 s to finish by itself, then SIGTERM, then SIGKILL 0.5 s later).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Scheduler } from "../src/scheduler.ts";
import { shutdownHardTimeoutMs } from "../src/shutdown.ts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits until the script has installed its TERM trap (it writes `<marker>.ready` right after), so a loaded machine cannot race it. */
async function ready(marker: string): Promise<void> {
  for (const end = Date.now() + 10_000; Date.now() < end; await wait(20)) if (existsSync(`${marker}.ready`)) return;
  throw new Error("the test script never became ready");
}
const quiet = { info() {}, warn() {}, error() {}, debug() {} } as any;

function make(home: string, log = quiet) {
  return new Scheduler(home, log, {
    prompt: async () => "", builtin: {}, deliver: async () => {},
    commandSandbox: () => ({ wrap: (a: string[]) => a, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home }, cwd: home }),
  } as any);
}

/** A long-running script that traps TERM, takes 1.5 s to write the marker, then exits cleanly. */
function slowScript(home: string, marker: string): string {
  const script = join(home, "slow.sh");
  writeFileSync(script, `#!/bin/bash\ntrap 'sleep 1.5; echo done > "${marker}"; exit 0' TERM\necho ready > "${marker}.ready"\nsleep 30 &\nwait $!\n`, { mode: 0o755 });
  return script;
}

test("stopGraceSeconds lets a command schedule finish its TERM handler before SIGKILL", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-grace-"));
  const marker = join(home, "marker");
  const s = make(home);
  const job = s.add({ name: "scrape", when: "@daily", command: slowScript(home, marker), deliver: "none", stopGraceSeconds: 5 });
  const run = s.runNow(job.id);
  await ready(marker);
  const started = Date.now();
  await s.stop("SIGTERM");
  await run;
  assert.ok(existsSync(marker), "the TERM handler wrote its marker inside the 5 s grace");
  assert.ok(Date.now() - started >= 1_400, "stop waited for the handler instead of killing it");
});

test("without stopGraceSeconds the default 2 s + 0.5 s still cuts a slow TERM handler short", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-grace-"));
  const marker = join(home, "marker");
  const s = make(home);
  const job = s.add({ name: "scrape", when: "@daily", command: slowScript(home, marker), deliver: "none" });
  const run = s.runNow(job.id);
  await ready(marker);
  await s.stop("SIGTERM");
  await run;
  assert.equal(existsSync(marker), false, "SIGKILL came 0.5 s after SIGTERM, before the marker");
  assert.equal(s.get(job.id).lastStatus, "interrupted");
});

test("stopGraceSeconds is validated on a live schedules.json edit, with a warning naming the field", () => {
  const warned: Array<Record<string, unknown> | undefined> = [];
  const log = { info() {}, warn: (_m: string, data?: Record<string, unknown>) => warned.push(data), error() {}, debug() {} } as any;
  const home = mkdtempSync(join(tmpdir(), "carl-grace-"));
  const gw = make(home, log);
  const job = gw.add({ name: "j", when: "every 1h", command: "true", deliver: "none" });
  const edit = (patch: Record<string, unknown>) => {
    const f = join(home, "schedules.json");
    const d = JSON.parse(readFileSync(f, "utf8"));
    Object.assign(d.jobs.find((j: any) => j.id === job.id), patch);
    writeFileSync(f, JSON.stringify(d));
  };

  for (const bad of [601, -1, "5", null]) {
    edit({ stopGraceSeconds: bad });
    (gw as any).adoptExternal();
    assert.equal(gw.get(job.id).stopGraceSeconds, undefined, `${JSON.stringify(bad)} is rejected`);
  }
  assert.equal(warned.length, 4);
  for (const w of warned) assert.equal(w?.field, "stopGraceSeconds");

  edit({ stopGraceSeconds: 600 });
  assert.equal((gw as any).adoptExternal(), true);
  assert.equal(gw.get(job.id).stopGraceSeconds, 600);
});

test("maxStopGraceMs tracks active stopGraceSeconds and shutdownHardTimeoutMs extends the gateway exit ceiling", async () => {
  assert.equal(shutdownHardTimeoutMs(0), 8_000, "idle/default stays at 8 s");
  assert.equal(shutdownHardTimeoutMs(2_000), 8_000, "short grace stays at 8 s floor");
  assert.equal(shutdownHardTimeoutMs(120_000), 125_000, "120 s stopGraceSeconds extends hard exit past the grace");

  const home = mkdtempSync(join(tmpdir(), "carl-grace-"));
  const marker = join(home, "marker");
  const s = make(home);
  assert.equal(s.maxStopGraceMs(), 0);
  const job = s.add({ name: "scrape", when: "@daily", command: slowScript(home, marker), deliver: "none", stopGraceSeconds: 15 });
  const run = s.runNow(job.id);
  await ready(marker);
  assert.equal(s.maxStopGraceMs(), 15_000);
  assert.equal(shutdownHardTimeoutMs(s.maxStopGraceMs()), 20_000);
  await s.stop("SIGTERM");
  await run;
  assert.equal(s.maxStopGraceMs(), 0);
});

test("a pending update restart holds new scheduled runs so the gateway can go idle; due slots stay due", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-drain-"));
  let runs = 0;
  const s = new Scheduler(home, quiet, {
    prompt: async () => { runs++; return ""; }, builtin: {}, deliver: async () => {},
    commandSandbox: () => ({ wrap: (a: string[]) => a, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home }, cwd: home }),
  } as any);
  const job = s.add({ name: "queue-check", when: "@daily", prompt: "check", deliver: "none" });
  s.drain();
  assert.equal(s.isDraining(), true);
  const due = Date.now() - 1_000;
  (s as any).find(job.id).nextRunAt = due;
  await (s as any).tick();
  await wait(50);
  assert.equal(runs, 0, "nothing new started while the restart is pending");
  assert.equal(s.runningCount(), 0);
  assert.equal(s.get(job.id).nextRunAt, due, "the slot stays due and runs after the restart");
  await s.runNow(job.id);
  assert.equal(runs, 0, "an unforced run is held while draining");
  await s.runNow(job.id, { force: true });
  assert.equal(runs, 1, "the operator's forced run still goes through");
  // A deferred restart clears the hold: due jobs run normally again.
  s.undrain();
  assert.equal(s.isDraining(), false);
  (s as any).find(job.id).nextRunAt = Date.now() - 1_000;
  await (s as any).tick();
  await wait(50);
  assert.equal(runs, 2, "after a deferred restart the due job runs again");
  await s.stop("test");
});

test("a checkpointed command schedule that exits 0 on SIGTERM during an update restart is marked interrupted and resumed on next start", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-update-resume-"));
  const marker = join(home, "marker");
  const s1 = make(home);
  const job = s1.add({ name: "scrape", when: "@daily", command: slowScript(home, marker), deliver: "none", stopGraceSeconds: 5 });
  const run = s1.runNow(job.id);
  await ready(marker);
  assert.equal(s1.runningCount(), 1);
  assert.equal(s1.blockingCount(), 0, "command schedules are resumable and do not block updates");
  assert.equal(s1.runningJobs()[0]?.name, "scrape");

  await s1.stop("restart for an update");
  await run;
  assert.ok(existsSync(marker), "TERM handler wrote its checkpoint before exiting 0");
  const saved = s1.get(job.id);
  assert.equal(saved.lastStatus, "interrupted", "clean exit 0 after SIGTERM during stop must still be marked interrupted");
  assert.equal(Scheduler.plannedStop(saved.lastError), true, "recorded as a planned update restart");

  // Next gateway startup automatically resumes the paused schedule without spending maxResumes.
  const s2 = make(home);
  const resumed = s2.get(job.id);
  assert.equal(resumed.plannedResumes, 1, "planned resume counter incremented");
  assert.equal(resumed.resumeCount, 0, "crash resume budget untouched");
  assert.ok(resumed.nextRunAt !== undefined && resumed.nextRunAt <= Date.now() + 1_000, "resumed immediately on startup");
});
