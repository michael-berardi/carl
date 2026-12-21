// Schedule waste: each rule flags what it should and stays quiet otherwise, a restart's cut is never waste, blockers are
// raised once per schedule and again only on a material change, and run history stays bounded.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Scheduler } from "../src/scheduler.ts";
import {
  analyzeWaste, blockerText, collectRuns, errorSignature, outputHash, RunHistory, runsFromGatewayLog, WasteJournal,
  wasteSettingsProblem, type RunRecord, type WasteFinding,
} from "../src/schedule-waste.ts";

const quiet = { info() {}, warn() {}, error() {}, debug() {} } as any;
const NOW = new Date("2026-12-07T12:00:00Z").getTime();
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CREATED = new Date(NOW - 30 * DAY).toISOString();
const job = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, when: "every 1h", enabled: true, deliver: "home", prompt: `do ${id}`, createdAt: CREATED, ...extra }) as any;
const run = (id: string, at: number, extra: Partial<RunRecord> = {}): RunRecord => ({ at, id, status: "ok", ...extra });
const report = (runs: RunRecord[], jobs: any[] = [], opts: Record<string, unknown> = {}) => analyzeWaste(runs, jobs, { now: NOW, ...opts });
const rules = (runs: RunRecord[], jobs: any[] = [], opts: Record<string, unknown> = {}) => report(runs, jobs, opts).findings.map((f) => f.rule);
/** n runs of a schedule, one per `every` ms, ending just before NOW. */
const series = (id: string, n: number, every: number, extra: (i: number) => Partial<RunRecord> = () => ({})) =>
  Array.from({ length: n }, (_, i) => run(id, NOW - (n - i) * every, { endedAt: NOW - (n - i) * every + MIN, ...extra(i) }));

test("repeat failure: the same cause up to the latest run is flagged; different causes, or a streak a success ended, are not", () => {
  const same = series("a", 3, HOUR, (i) => ({ status: "error", error: `exit 1: permission denied on try ${i}` }));
  assert.deepEqual(rules(same, [job("a")]), ["repeat-failure"]);
  const f = report(same, [job("a")]).findings[0];
  assert.match(f.evidence, /the last 3 runs failed with the same cause "exit <n>: permission denied on try <n>"/);
  assert.match(f.recommendation, /will not clear by retrying/);
  const different = [
    run("a", NOW - 3 * HOUR, { status: "error", error: "exit 1: permission denied" }),
    run("a", NOW - 2 * HOUR, { status: "error", error: "ETIMEDOUT connecting to host" }),
    run("a", NOW - HOUR, { status: "error", error: "model refused the request" }),
  ];
  assert.deepEqual(rules(different, [job("a")]), []);
  assert.deepEqual(rules([...same, run("a", NOW - MIN, { outcome: "changed" })], [job("a")]), [], "a later success ends the streak: history, not a blocker");
  assert.equal(errorSignature("exit 1: permission denied"), errorSignature("exit 2: permission denied"), "the variable part is blanked");
});

test("a run a restart cut short is never a failure, a no-op or a cost of its own", () => {
  const cut = [
    run("a", NOW - 4 * HOUR, { status: "error", error: "boom" }),
    run("a", NOW - 3 * HOUR, { status: "interrupted", error: "interrupted by restart (SIGTERM)", tokensIn: 5_000_000 }),
    run("a", NOW - 2 * HOUR, { status: "error", error: "stopped", tokensIn: 5_000_000 }), // an older version's word for it
    run("a", NOW - HOUR, { status: "error", error: "boom" }),
  ];
  const r = report(cut, [job("a")]);
  assert.deepEqual(r.findings, [], "two real failures, the cut runs neither count nor break the streak, and their tokens are not spend");
  assert.equal(r.stats.a.interrupted, 2);
  assert.equal(r.stats.a.failed, 2);
  assert.equal(r.stats.a.tokens, 0);
  // With a third real failure the streak is complete: the interrupted runs in between do not break it.
  assert.deepEqual(rules([...cut, run("a", NOW - MIN, { status: "error", error: "boom" })], [job("a")]), ["repeat-failure"]);
});

test("a documented progress exit (waste.progressExitCodes) is not a failure; it is configurable, not built in", () => {
  const partial = series("a", 4, HOUR, () => ({ status: "error", error: "exit 3: 40/200 done; more rows queued for the next pass", exitCode: 3 }));
  const cmd = { command: "./batch.sh", prompt: undefined, when: "0 * * * *" };
  assert.deepEqual(rules(partial, [job("a", cmd)]), ["repeat-failure"], "without the setting exit 3 is a failure like any other");
  const r = report(partial, [job("a", { ...cmd, waste: { progressExitCodes: [3] } })]);
  assert.deepEqual(r.findings, []);
  assert.equal(r.stats.a.progress, 4);
  assert.equal(r.stats.a.failed, 0);
  // Another code is still a failure.
  const crash = series("a", 3, HOUR, () => ({ status: "error", error: "exit 1: crashed", exitCode: 1 }));
  assert.deepEqual(rules(crash, [job("a", { ...cmd, waste: { progressExitCodes: [3] } })]), ["repeat-failure"]);
});

test("repeat no-op needs spend: a model check burning tokens on nothing is flagged, a quiet free check never is", () => {
  const costly = series("a", 6, 20 * MIN, () => ({ outcome: "no-op", tokensIn: 50_000, tokensOut: 2_000 }));
  assert.ok(rules(costly, [job("a", { when: "every 20m" })]).includes("repeat-no-op"));
  const cheap = series("a", 50, 20 * MIN, () => ({ outcome: "no-op", tokensIn: 300, tokensOut: 20 }));
  assert.deepEqual(rules(cheap, [job("a", { when: "every 20m" })]), [], "a no-op that costs almost nothing is what a check is for");
  const free = series("a", 200, HOUR, () => ({ outputHash: outputHash(""), outputChars: 0 }));
  assert.deepEqual(rules(free, [job("a", { command: "sync", prompt: undefined })]), [], "a quiet command records no outcome and no spend");
  // Identical output counts as a no-op even when each run said "changed" (the first of them was new).
  const same = series("a", 7, 20 * MIN, () => ({ outcome: "changed", outputHash: outputHash("same"), outputChars: 4, tokensIn: 60_000 }));
  assert.ok(rules(same, [job("a", { when: "every 20m" })]).includes("repeat-no-op"));
});

test("overlap: real concurrency is flagged; one slow run in many is not; a large share of runs passing their slot is", () => {
  const back = [run("a", NOW - 4 * HOUR, { endedAt: NOW - 2 * HOUR }), run("a", NOW - 3 * HOUR, { endedAt: NOW - HOUR })];
  assert.deepEqual(rules(back, [job("a")]), ["overlap"]);
  // 100 twenty-minute slots, five runs of 28 minutes (each skips the slot after it): 5% of runs, not a cadence problem.
  const rare = series("a", 100, 20 * MIN, (i) => ({ endedAt: NOW - (100 - i) * 20 * MIN + (i % 20 === 0 ? 28 : 2) * MIN }))
    .filter((_, i) => i % 20 !== 1);
  assert.deepEqual(rules(rare, [job("a", { when: "every 20m" })]), []);
  // Hourly, but every other run takes 70 minutes and so skips a slot.
  const often = series("a", 8, 2 * HOUR, (i) => ({ endedAt: NOW - (8 - i) * 2 * HOUR + (i % 2 ? 70 : 10) * MIN }));
  assert.match(report(often, [job("a")]).findings.find((f) => f.rule === "overlap")?.evidence ?? "", /4 of 8 runs were still going when the next slot came/);
  // Slots skipped while a run was going (recorded by the scheduler) count the same way.
  const skips = series("a", 4, 2 * HOUR, () => ({ endedAt: undefined })).flatMap((r) => [r, run("a", r.at + 30 * MIN, { kind: "overlap-skip" })]);
  assert.deepEqual(rules(skips, [job("a")]), ["overlap"]);
});

test("overlap: historical runs from before a cron reschedule are not compared against the new same-day slot", () => {
  // Simulate a daily job moved from 04:00 to 06:00 while its last 5 runs started at 04:00 and took 356 min (ending 09:56).
  const dayStart = new Date(NOW);
  dayStart.setHours(4, 0, 0, 0);
  if (dayStart.getTime() > NOW) dayStart.setDate(dayStart.getDate() - 1);
  const oldRuns = Array.from({ length: 5 }, (_, i) => {
    const at = dayStart.getTime() - (4 - i) * 24 * HOUR;
    return run("moved", at, { endedAt: at + 356 * MIN });
  });
  assert.deepEqual(rules(oldRuns, [job("moved", { when: "0 6 * * *" })]), []);
  // A run that genuinely starts at the current 06:00 slot and runs past the next day's 06:00 slot is still flagged.
  const slotStart = new Date(dayStart);
  slotStart.setHours(6, 0, 0, 0);
  const tooLong = Array.from({ length: 3 }, (_, i) => {
    const at = slotStart.getTime() - (2 - i) * 24 * HOUR;
    return run("long", at, { endedAt: at + 25 * HOUR });
  });
  assert.deepEqual(rules(tooLong, [job("long", { when: "0 6 * * *" })]), ["overlap"]);
  // An off-slot run that exceeds the full 24h cadence is still flagged.
  const hugeOffSlot = Array.from({ length: 3 }, (_, i) => {
    const at = dayStart.getTime() - (2 - i) * 24 * HOUR;
    return run("huge", at, { endedAt: at + 25 * HOUR });
  });
  assert.deepEqual(rules(hugeOffSlot, [job("huge", { when: "0 6 * * *" })]), ["overlap"]);
});

test("duplicate work: two enabled schedules with the same command flag each other; different work does not", () => {
  const jobs = [job("a", { command: "make sync", prompt: undefined }), job("b", { command: "make  sync", prompt: undefined }), job("c", { command: "make other", prompt: undefined })];
  const found = analyzeWaste([], jobs, { now: NOW }).findings;
  assert.deepEqual(found.map((f) => f.scheduleId).sort(), ["a", "b"]);
  for (const f of found) assert.equal(f.rule, "duplicate");
  assert.deepEqual(found.find((f) => f.scheduleId === "a")?.duplicatesOf, ["b"]);
  // A disabled schedule is not running work: it is not a duplicate.
  assert.equal(analyzeWaste([], [job("a", { command: "x", prompt: undefined }), job("b", { command: "x", prompt: undefined, enabled: false })], { now: NOW }).findings.length, 0);
});

test("cost is per-day spend relative to usefulness: an expensive run every few days is fine, a heavy daily spender is not", () => {
  // 162k tokens a run, a run every 3 days: about 54k tokens a day, far below the daily floor.
  const review = [12, 9, 6, 3].map((d) => run("r", NOW - d * DAY, { tokensIn: 160_000, tokensOut: 2_000 }));
  assert.deepEqual(rules(review, [job("r", { when: "0 14 */3 * *", deliver: "none" })], { days: 14 }), []);
  // 72 runs a day at 58k tokens, usefulness not recorded: about 4.2M tokens a day.
  const heavy = series("q", 72 * 2, 20 * MIN, () => ({ tokensIn: 52_000, tokensOut: 6_000 }));
  const q = report(heavy, [job("q", { when: "every 20m", deliver: "none" })]);
  const cost = q.findings.find((f) => f.rule === "cost");
  assert.ok(cost, "flagged");
  assert.match(cost.evidence, /tokens\/day/);
  assert.match(cost.evidence, /no run records whether it was useful/);
  assert.match(cost.recommendation, /silence marker/);
  // The same spend with a useful outcome most runs is worth it.
  const busy = heavy.map((r) => ({ ...r, outcome: "changed" as const }));
  assert.ok(!rules(busy, [job("q", { when: "every 20m" })]).includes("cost"));
  // Per schedule: a higher daily floor, or the checks turned off.
  assert.ok(!rules(heavy, [job("q", { when: "every 20m", waste: { dailyTokens: 50_000_000 } })]).includes("cost"));
  const off = report(heavy, [job("q", { when: "every 20m", waste: { off: true } })]);
  assert.deepEqual(off.findings, []);
  assert.ok(off.skipped.some((s) => s.rule === "all" && /off/.test(s.reason)));
});

test("waste settings are validated; an unusable object is ignored with the reason stated", () => {
  assert.equal(wasteSettingsProblem(undefined), undefined);
  assert.equal(wasteSettingsProblem({ off: true, progressExitCodes: [3, 4], dailyTokens: 2e6, overlapShare: 0.5 }), undefined);
  assert.match(wasteSettingsProblem("loud") ?? "", /must be an object/);
  assert.match(wasteSettingsProblem({ progressExitCodes: [0] }) ?? "", /progressExitCodes/);
  assert.match(wasteSettingsProblem({ dailyTokens: -1 }) ?? "", /dailyTokens must be a positive number/);
  assert.match(wasteSettingsProblem({ overlapShare: 2 }) ?? "", /up to 1/);
  assert.match(wasteSettingsProblem({ loud: 1 }) ?? "", /unknown setting "loud"/);
  const r = report([run("a", NOW - HOUR)], [job("a", { waste: { off: "yes" } })]);
  assert.ok(r.skipped.some((s) => s.scheduleId === "a" && /"waste" settings are ignored/.test(s.reason)));
});

test("a blocker is one message per schedule: each finding's evidence and fix, and that nothing was changed", () => {
  const runs = series("a", 3, HOUR, () => ({ status: "error", error: "disk full" }));
  const found = report(runs, [job("a"), job("b", { prompt: "do a" }), job("c", { prompt: "do a" })]).findings;
  const text = blockerText(found.filter((f) => f.scheduleId === "a"));
  assert.match(text, /Schedule blocker: a/);
  assert.match(text, /\[repeat-failure\]/);
  assert.match(text, /Recommended:/);
  assert.match(text, /Nothing was paused or removed/);
});

test("the journal raises a finding once, stays quiet while it holds, and raises again only on a material change", () => {
  const home = mkdtempSync(join(tmpdir(), "carl-waste-"));
  const journal = new WasteJournal(home);
  const f: WasteFinding = { scheduleId: "a", rule: "cost", key: "a|cost", level: 4, evidence: "", recommendation: "" };
  assert.equal(journal.fresh([f], { now: NOW }).length, 1);
  assert.equal(journal.fresh([f], { now: NOW + HOUR }).length, 0, "the same finding is not raised again");
  assert.equal(journal.fresh([{ ...f, level: 6 }], { now: NOW + 30 * DAY }).length, 0, "time alone, or a small change, is not new evidence");
  assert.equal(journal.fresh([{ ...f, level: 8 }], { now: NOW + 31 * DAY }).length, 1, "spend per day doubled: raised again");
  // A different cause under the same rule is a new finding.
  const g = { ...f, rule: "repeat-failure" as const, key: "a|repeat-failure|x", level: 1 };
  assert.equal(journal.fresh([f, g], { now: NOW + 31 * DAY }).length, 1);
  // Gone for a week, it is forgotten; coming back later, it is raised again.
  assert.equal(journal.fresh([], { now: NOW + 40 * DAY }).length, 0);
  assert.deepEqual(journal.read(), {});
  assert.equal(journal.fresh([g], { now: NOW + 41 * DAY }).length, 1);
});

test("run history is bounded: the newest records are kept, by count and by size", () => {
  const home = mkdtempSync(join(tmpdir(), "carl-waste-"));
  const history = new RunHistory(home, { maxRecords: 10 });
  for (let i = 0; i < 25; i++) history.append(run("a", NOW - (25 - i) * MIN, { outcome: "no-op" }));
  const kept = history.read();
  assert.equal(kept.length, 10);
  assert.equal(kept[kept.length - 1].at, NOW - MIN, "the newest run is still there");
  assert.equal(readFileSync(history.file, "utf8").trim().split("\n").length, 10, "the file itself holds only the kept records");
  // A second instance (the gateway after a restart) keeps the bound without having counted the file itself.
  const again = new RunHistory(home, { maxRecords: 10 });
  for (let i = 0; i < 5; i++) again.append(run("a", NOW + i, {}));
  assert.equal(again.read().length, 10);
  const small = new RunHistory(mkdtempSync(join(tmpdir(), "carl-waste-")), { maxRecords: 1000, maxBytes: 400 });
  small.append(run("b", NOW, { error: "x".repeat(300) }));
  small.append(run("b", NOW + 1, { error: "y".repeat(300) }));
  assert.ok(readFileSync(small.file, "utf8").length <= 400);
  assert.match(readFileSync(small.file, "utf8"), /"y/, "the newest record survives the size trim");
});

test("damaged history lines are skipped, not guessed at", () => {
  const home = mkdtempSync(join(tmpdir(), "carl-waste-"));
  const history = new RunHistory(home);
  history.append(run("seed", NOW));
  writeFileSync(history.file, `${JSON.stringify(run("a", NOW))}\nnot json\n{"id":"b"}\n`);
  assert.deepEqual(history.read().map((r) => r.id), ["a"]);
});

const logLine = (o: Record<string, unknown>) => {
  const { at, ...rest } = o;
  return JSON.stringify({ at: new Date(at as number).toISOString(), ...rest });
};

test("runs are derived from the gateway log: tokens, a failure's cause, silence, and a restart's cut", () => {
  const home = mkdtempSync(join(tmpdir(), "carl-waste-"));
  const log = join(home, "carl.log");
  const t = NOW - 10 * HOUR;
  writeFileSync(log, [
    logLine({ at: t, msg: "carl starting" }),
    logLine({ at: t + MIN, msg: "schedule started", id: "a", name: "A" }),
    logLine({ at: t + 2 * MIN, msg: "run settled", key: "schedule:a", ok: true, in: 900, out: 120, cached: 10 }),
    // A model failure: the brain settles first, the scheduler logs the cause right after.
    logLine({ at: t + HOUR, msg: "schedule started", id: "a", name: "A" }),
    logLine({ at: t + HOUR + MIN, msg: "run settled", key: "schedule:a", ok: false, in: 500, out: 0 }),
    logLine({ at: t + HOUR + MIN + 5, msg: "schedule failed", id: "a", error: "410: model deprecated" }),
    logLine({ at: t + 2 * HOUR, msg: "schedule started", id: "a", name: "A" }),
    logLine({ at: t + 2 * HOUR + MIN, msg: "run settled", key: "schedule:a", ok: true, silent: true, in: 300, out: 5 }),
    // A command job cut by a restart: the stopping gateway says so.
    logLine({ at: t + 3 * HOUR, msg: "schedule started", id: "c", name: "C" }),
    // A model run cut by a restart in an older version: "stopped" while stopping.
    logLine({ at: t + 4 * HOUR - MIN, msg: "schedule started", id: "a", name: "A" }),
    logLine({ at: t + 4 * HOUR, msg: "carl stopping", reason: "SIGTERM" }),
    logLine({ at: t + 4 * HOUR + 5, msg: "schedule interrupted by a restart; it runs again at the next start", id: "c" }),
    logLine({ at: t + 4 * HOUR + 10, msg: "schedule failed", id: "a", error: "stopped" }),
    logLine({ at: t + 4 * HOUR + MIN, msg: "carl starting" }),
    // A command job left open by a hard kill; the starting gateway finds it marked running.
    logLine({ at: t + 5 * HOUR, msg: "schedule started", id: "d", name: "D" }),
    logLine({ at: t + 6 * HOUR, msg: "carl starting" }),
    logLine({ at: t + 6 * HOUR + 5, msg: "schedule interrupted by a restart: running it again", id: "d" }),
    // An older CLI wrote "running it again" for a job the gateway was still running: no restart, so not a cut.
    logLine({ at: t + 7 * HOUR, msg: "schedule started", id: "e", name: "E" }),
    logLine({ at: t + 7 * HOUR + 5 * MIN, msg: "schedule interrupted by a restart: running it again", id: "e" }),
    logLine({ at: t + 9 * HOUR, msg: "schedule failed", id: "e", error: "command timed out after 7200s" }),
  ].join("\n") + "\n");
  const runs = runsFromGatewayLog(log, NOW - DAY);
  const a = runs.filter((r) => r.id === "a");
  assert.equal(a.length, 4);
  assert.equal(a[0].tokensIn, 900);
  assert.equal(a[0].outcome, undefined, "a reply's usefulness is not in the log");
  assert.equal(a[1].status, "error");
  assert.equal(a[1].error, "410: model deprecated", "the cause from the line after the settle");
  assert.equal(a[2].outcome, "no-op", "a silent run did nothing");
  assert.equal(a[3].status, "interrupted");
  assert.equal(runs.find((r) => r.id === "c")?.status, "interrupted");
  assert.equal(runs.find((r) => r.id === "d")?.status, "interrupted");
  const e = runs.find((r) => r.id === "e");
  assert.equal(e?.status, "error", "the real timeout is kept");
  assert.match(e?.error ?? "", /timed out/);
});

test("the audit reads the run file and the log, and a run in both is counted once", () => {
  const home = mkdtempSync(join(tmpdir(), "carl-waste-"));
  new RunHistory(home).append(run("a", NOW - HOUR, { endedAt: NOW - HOUR + MIN, outcome: "changed", tokensIn: 10 }));
  mkdirSync(join(home, "logs"));
  writeFileSync(join(home, "logs", "carl.log"), [
    logLine({ at: NOW - 2 * HOUR, msg: "schedule started", id: "a" }),
    logLine({ at: NOW - HOUR + 40, msg: "schedule started", id: "a" }), // the same run as the recorded one
  ].join("\n") + "\n");
  const runs = collectRuns(home, NOW - DAY);
  assert.deepEqual(runs.map((r) => r.at), [NOW - 2 * HOUR, NOW - HOUR]);
  assert.equal(runs[1].tokensIn, 10, "the recorded run wins");
});

function scheduler(home: string, runner: () => Promise<any>, raised: string[] = []) {
  return new Scheduler(home, quiet, {
    prompt: runner, builtin: {}, deliver: async () => {},
    notify: async (text: string) => { raised.push(text); },
    commandSandbox: () => ({ wrap: (a: string[]) => a, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home }, cwd: home }),
  } as any);
}

test("the scheduler records every run, raises one blocker for a costly no-op streak, and keeps the schedule", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-waste-"));
  const raised: string[] = [];
  const s = scheduler(home, async () => ({ text: "[SILENT]", tokensIn: 60_000, tokensOut: 500 }), raised);
  const j = s.add({ name: "check", when: "every 1h", prompt: "check", deliver: "none" });
  for (let i = 0; i < 5; i++) await s.runNow(j.id);
  assert.equal(raised.length, 0, "five no-ops are not yet a streak");
  await s.runNow(j.id);
  assert.equal(raised.length, 1, "the sixth costly no-op raises the blocker once");
  assert.match(raised[0], /repeat-no-op/);
  await s.runNow(j.id);
  assert.equal(raised.length, 1, "a seventh no-op does not spam the operator");
  assert.equal(s.get(j.id).enabled, true, "a flagged schedule is never paused or removed");
  const history = new RunHistory(home).read();
  assert.equal(history.length, 7);
  assert.equal(history[0].outcome, "no-op");
  assert.equal(history[0].tokensIn, 60_000);
  assert.equal(history[0].outputHash, outputHash("[SILENT]"));
});

test("the scheduler records a change, a failure's cause with its spend, and a quiet command's unknown outcome", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-waste-"));
  let fail = false;
  const raised: string[] = [];
  const s = scheduler(home, async () => {
    if (fail) throw Object.assign(new Error("boom 42"), { usage: { tokensIn: 700, tokensOut: 3 } });
    return "did the work";
  }, raised);
  const j = s.add({ name: "work", when: "every 1h", prompt: "work", deliver: "home" });
  await s.runNow(j.id);
  fail = true;
  await s.runNow(j.id);
  const c = s.add({ name: "sync", when: "every 1h", command: "true", deliver: "home", onlyIfOutput: true });
  for (let i = 0; i < 8; i++) await s.runNow(c.id);
  const history = new RunHistory(home).read();
  const [first, second] = history.filter((r) => r.id === j.id);
  assert.equal(first.outcome, "changed");
  assert.equal(second.status, "error");
  assert.equal(second.outcome, "failed");
  assert.match(second.error ?? "", /boom 42/);
  assert.equal(second.tokensIn, 700, "a failed model run's tokens are recorded");
  const quietRuns = history.filter((r) => r.id === c.id);
  assert.equal(quietRuns.length, 8);
  assert.ok(quietRuns.every((r) => r.outcome === undefined), "a command that succeeds quietly may have done its work");
  assert.deepEqual(raised, [], "nothing here is waste");
});

test("a run a restart cuts short is recorded as interrupted, and no blocker is raised while stopping", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-waste-"));
  const raised: string[] = [];
  let release: (v: any) => void = () => {};
  const s = scheduler(home, () => new Promise((_, reject) => { release = () => reject(new Error("stopped")); }), raised);
  // Three earlier failures with one cause: a fourth would complete a streak if a restart's cut counted.
  const j = s.add({ name: "slow", when: "every 1h", prompt: "slow", deliver: "none" });
  const history = new RunHistory(home);
  for (let i = 3; i > 0; i--) history.append(run(j.id, Date.now() - i * HOUR, { endedAt: Date.now() - i * HOUR + MIN, status: "error", outcome: "failed", error: "stopped" }));
  const running = s.runNow(j.id);
  await new Promise((r) => setTimeout(r, 20));
  const stopping = s.stop("SIGTERM");
  release(undefined);
  await running;
  await stopping;
  const last = history.read().at(-1)!;
  assert.equal(last.status, "interrupted");
  assert.deepEqual(raised, []);
  assert.equal(analyzeWaste(history.read(), [s.get(j.id)]).findings.length, 0, "the old 'stopped' failures are restart cuts too");
});

test("the passive CLI scheduler records nothing", () => {
  const home = mkdtempSync(join(tmpdir(), "carl-waste-"));
  const s = new Scheduler(home, quiet, { prompt: async () => "", builtin: {}, deliver: async () => {} } as any, { passive: true });
  assert.equal(s.checkWaste(), undefined);
  assert.equal(existsSync(new RunHistory(home).file), false);
});

test("an overlap skip is recorded when a slot passes during a run", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-waste-"));
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  const s = new Scheduler(home, quiet, { prompt: async () => { await gate; return "done"; }, builtin: {}, deliver: async () => {} } as any);
  const j = s.add({ name: "slow", when: "every 1h", prompt: "slow", deliver: "none" });
  const running = s.runNow(j.id);
  await new Promise((r) => setTimeout(r, 20));
  const target = s.get(j.id);
  target.nextRunAt = Date.now() - 1; // its slot arrives while it is still running
  (s as any).jobs = (s as any).jobs.map((x: any) => (x.id === j.id ? { ...target } : x));
  await (s as any).tick();
  release();
  await running;
  assert.ok(new RunHistory(home).read().some((r) => r.kind === "overlap-skip"), "the skipped slot is in the history");
});
