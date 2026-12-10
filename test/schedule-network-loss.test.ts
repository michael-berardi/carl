// A run lost to this machine's network (DNS, connection reset) is retried soon and not reported; repeated loss is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isNetworkLoss, Scheduler } from "../src/scheduler.ts";

const quiet = { info() {}, warn() {}, error() {}, debug() {} } as any;

test("isNetworkLoss names DNS and connection loss, not provider refusals or a local server", () => {
  assert.ok(isNetworkLoss("Connection error.: getaddrinfo ENOTFOUND opencode.ai"));
  assert.ok(isNetworkLoss("Claude upstream error: getaddrinfo ENOTFOUND api.anthropic.com"));
  assert.ok(isNetworkLoss("fetch failed (UND_ERR_CONNECT_TIMEOUT)"));
  assert.ok(!isNetworkLoss("429: rate limited"));
  assert.ok(!isNetworkLoss("410: model retired"));
  assert.ok(!isNetworkLoss("connect ECONNRESET 127.0.0.1:8080"));
  assert.ok(!isNetworkLoss("connect ECONNRESET ::1:8080"));
  assert.ok(!isNetworkLoss("connect ECONNRESET [::1]:8080"));
  assert.ok(!isNetworkLoss("getaddrinfo ENOTFOUND LOCALHOST"));
});

test("a schedule that loses the network is retried in minutes without a failure message, then reported after repeated loss", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-netloss-"));
  const delivered: string[] = [];
  const notified: string[] = [];
  let fail = true;
  const s = new Scheduler(home, quiet, {
    prompt: async () => { if (fail) throw new Error("Connection error.: getaddrinfo ENOTFOUND opencode.ai"); return "done"; },
    builtin: {}, deliver: async (_j: unknown, text: string) => { delivered.push(text); },
    notify: async (text: string) => { notified.push(text); },
  } as any);
  const job = s.add({ name: "queue-check", when: "every 20m", prompt: "check", deliver: "home" });
  for (let i = 1; i <= Scheduler.NET_RETRIES; i++) {
    const before = Date.now();
    await s.runNow(job.id);
    const j = s.get(job.id) as any;
    assert.equal(j.netRetries, i);
    assert.ok(j.nextRunAt - before <= Scheduler.NET_RETRY_MS + 1_000, "retried in minutes, not at the next 20-minute slot");
    assert.equal(delivered.length, 0, "a network loss is not delivered as a failure");
    assert.equal(j.lastStatus, "interrupted", "UltraTerm and the waste check do not see a failure");
    assert.equal(notified.length, 0, "no waste blocker during the quiet retries");
  }
  await s.runNow(job.id);
  assert.equal(delivered.length, 1, "repeated loss is reported");
  assert.match(delivered[0], /failed: .*ENOTFOUND/);
  fail = false;
  await s.runNow(job.id);
  assert.equal((s.get(job.id) as any).netRetries, undefined);
  assert.equal(s.get(job.id).lastStatus, "ok");
  await s.stop("test");
});

test("a command job is never retried as a network loss, and a listed progress exit code is not a failure", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-progress-"));
  const delivered: string[] = [];
  const s = new Scheduler(home, quiet, {
    prompt: async () => "", builtin: {}, deliver: async (_j: unknown, text: string) => { delivered.push(text); },
    commandSandbox: () => ({ wrap: (a: string[]) => a, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home }, cwd: home }),
  } as any);
  const net = s.add({ name: "sync", when: "@daily", command: "echo getaddrinfo ENOTFOUND example.invalid >&2; exit 1", deliver: "home" });
  await s.runNow(net.id);
  assert.equal(s.get(net.id).lastStatus, "error");
  assert.equal(delivered.length, 1, "a command's own network error is reported, not silently retried");
  const prog = s.add({ name: "describe", when: "@daily", command: "echo 142/182 written; more queued >&2; exit 3", deliver: "home" });
  (s as any).find(prog.id).waste = { progressExitCodes: [3] };
  await s.runNow(prog.id);
  assert.equal(s.get(prog.id).lastStatus, "ok");
  assert.equal(delivered.length, 1, "progress is not delivered as a failure");
  const plain = s.add({ name: "describe2", when: "@daily", command: "exit 3", deliver: "home" });
  await s.runNow(plain.id);
  assert.equal(s.get(plain.id).lastStatus, "error", "without the setting exit 3 still fails");
  await s.stop("test");
});

test("a restart during a network-retry wait keeps the retry time and the resume budget", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-netloss-restart-"));
  const runners = { prompt: async () => { throw new Error("getaddrinfo ENOTFOUND opencode.ai"); }, builtin: {}, deliver: async () => {} } as any;
  const a = new Scheduler(home, quiet, runners);
  const job = a.add({ name: "queue-check", when: "every 20m", prompt: "check", deliver: "home" });
  await a.runNow(job.id);
  const before = a.get(job.id) as any;
  assert.equal(before.lastStatus, "interrupted");
  await a.stop("test");
  const b = new Scheduler(home, quiet, runners);
  const after = b.get(job.id) as any;
  assert.equal(after.nextRunAt, before.nextRunAt, "the 2-minute retry time survives the restart");
  assert.equal(after.resumeCount, undefined, "the restart resume budget is untouched");
  assert.equal(after.netRetries, 1);
  await b.stop("test");
});

test("a progress exit keeps its exit code in the run history", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-progress-code-"));
  const s = new Scheduler(home, quiet, {
    prompt: async () => "", builtin: {}, deliver: async () => {},
    commandSandbox: () => ({ wrap: (a: string[]) => a, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home }, cwd: home }),
  } as any);
  const job = s.add({ name: "describe", when: "@daily", command: "exit 3", deliver: "none" });
  (s as any).find(job.id).waste = { progressExitCodes: [3] };
  await s.runNow(job.id);
  const recs = (s as any).history.read?.() ?? [];
  const last = Array.isArray(recs) ? recs.at(-1) : undefined;
  assert.ok(last, "the run was recorded");
  assert.equal(last.exitCode, 3);
  await s.stop("test");
});

test("a restart that cuts a running network retry resumes it like any restart, and a once-job is never stranded", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-netloss-cut-"));
  let release!: () => void;
  let calls = 0;
  const runners = { prompt: () => { calls++; if (calls === 1) return Promise.reject(new Error("getaddrinfo ENOTFOUND opencode.ai")); return new Promise<string>((_r, reject) => { release = () => reject(new Error("stopped")); }); }, builtin: {}, deliver: async () => {} } as any;
  const a = new Scheduler(home, quiet, runners);
  const job = a.add({ name: "once-check", when: `once ${new Date(Date.now() + 3_600_000).toISOString()}`, prompt: "check", deliver: "none" });
  await a.runNow(job.id); // network loss: quiet retry wait
  assert.equal(typeof (a.get(job.id) as any).netRetryAt, "number");
  const running = a.runNow(job.id); // the retry starts and is still running
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((a.get(job.id) as any).netRetryAt, undefined, "a running retry is no longer waiting");
  await a.stop("SIGTERM");
  release?.();
  await running.catch(() => {});
  const b = new Scheduler(home, quiet, runners);
  const after = b.get(job.id) as any;
  assert.equal(after.netRetryAt, undefined);
  assert.equal(after.resumed, true, "the cut retry is resumed like any restart-cut run");
  assert.equal(after.plannedResumes, 1, "a SIGTERM cut is a planned stop: it spends no resume");
  assert.equal(after.resumeCount ?? 0, 0);
  assert.equal(after.enabled, true);
  assert.notEqual(after.nextRunAt, undefined, "the cut once-job is scheduled again, not stranded");
  await b.stop("test");
});
