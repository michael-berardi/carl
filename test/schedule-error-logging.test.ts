import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Log } from "../src/log.ts";
import { Scheduler, summarizeFailureOutput, signalNameForExit, formatFailureMessage } from "../src/scheduler.ts";

const sandbox = () => ({ wrap: (argv: string[]) => argv, env: { ...process.env } as Record<string, string> });

test("summarizeFailureOutput prefers stderr over stdout and preserves final traceback error line intact", () => {
  const stderr = [
    "Traceback (most recent call last):",
    '  File "/usr/lib/python/subprocess.py", line 1000, in run',
    "    with Popen(*popenargs, **kwargs) as process:",
    '  File "/usr/lib/python/subprocess.py", line 2156, in _execute_child',
    "    raise child_exception_type(errno_num, err_msg, err_filename)",
    "FileNotFoundError: [Errno 2] No such file or directory: '/missing/helper'",
  ].join("\n");
  const out = summarizeFailureOutput(stderr, "ordinary stdout report line", 140);
  assert.match(out, /FileNotFoundError: \[Errno 2\] No such file or directory: '\/missing\/helper'/);
  assert.doesNotMatch(out, /ordinary stdout/);
});

test("signalNameForExit decodes POSIX signal exit codes", () => {
  assert.equal(signalNameForExit(143), "SIGTERM");
  assert.equal(signalNameForExit(137), "SIGKILL");
  assert.equal(signalNameForExit(130), "SIGINT");
  assert.equal(signalNameForExit(1), undefined);
});

test("formatFailureMessage never returns an empty string", () => {
  assert.ok(formatFailureMessage(new Error("")).length > 0);
  assert.ok(formatFailureMessage("").length > 0);
  assert.ok(formatFailureMessage(null).length > 0);
});

test("failed command schedule logs exit code, POSIX signal, stderr, stdout, and cause to schedule-errors.log, carl.log, and schedule-runs.jsonl", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-err-log-"));
  const logged: { level: string; msg: string; data?: Record<string, unknown> }[] = [];
  const log = {
    info: (msg: string, data?: Record<string, unknown>) => logged.push({ level: "info", msg, data }),
    warn: (msg: string, data?: Record<string, unknown>) => logged.push({ level: "warn", msg, data }),
    error: (msg: string, data?: Record<string, unknown>) => logged.push({ level: "error", msg, data }),
    debug: () => {},
  } as unknown as Log;

  const s = new Scheduler(home, log, {
    prompt: async () => "",
    builtin: {},
    deliver: async () => {},
    commandSandbox: sandbox,
  });

  const job = s.add({
    name: "failing-sync",
    when: "@daily",
    command: "echo 'stdout progress line'; echo 'fatal: remote endpoint refused connection' >&2; exit 143",
    deliver: "home",
  });
  await s.runNow(job.id);

  const state = s.get(job.id);
  assert.equal(state.lastStatus, "error");
  assert.equal(state.failureStreak, 1);
  assert.match(state.lastError ?? "", /^exit 143 \(SIGTERM\): fatal: remote endpoint refused connection/);

  const errLogPath = join(home, "logs", "schedule-errors.log");
  assert.equal(existsSync(errLogPath), true, "dedicated schedule-errors.log must be written");
  const errLog = readFileSync(errLogPath, "utf8");
  assert.match(errLog, /ERROR \[schedule:/);
  assert.match(errLog, /failing-sync \(command, run\)/);
  assert.match(errLog, /exit_code: 143 \| signal: SIGTERM/);
  assert.match(errLog, /fatal: remote endpoint refused connection/);
  assert.match(errLog, /stdout progress line/);

  const errEvent = logged.find((l) => l.level === "error" && l.msg === "schedule failed");
  assert.ok(errEvent, "structured schedule failed log event emitted");
  assert.equal(errEvent.data?.name, "failing-sync");
  assert.equal(errEvent.data?.exitCode, 143);
  assert.equal(errEvent.data?.signal, "SIGTERM");
  assert.equal(errEvent.data?.errorLog, errLogPath);

  const runs = readFileSync(join(home, "state", "schedule-runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, "error");
  assert.equal(runs[0].exitCode, 143);
  assert.equal(runs[0].signal, "SIGTERM");
  assert.equal(runs[0].errorLog, errLogPath);

  // Second consecutive scheduled failure increments failureStreak.
  await s.runNow(job.id, { manual: false });
  assert.equal(s.get(job.id).failureStreak, 2);
  await s.stop("test");
});

test("silent non-zero command and empty-message prompt error still produce non-empty errors and log entries", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-err-empty-"));
  const s = new Scheduler(home, new Log(undefined, false), {
    prompt: async () => { throw new Error(""); },
    builtin: {},
    deliver: async () => {},
    commandSandbox: sandbox,
  });

  const cmdJob = s.add({ name: "silent-fail", when: "@daily", command: "exit 2", deliver: "home" });
  await s.runNow(cmdJob.id);
  assert.equal(s.get(cmdJob.id).lastStatus, "error");
  assert.equal(s.get(cmdJob.id).lastError, "exit 2: no output");

  const promptJob = s.add({ name: "empty-err-prompt", when: "@daily", prompt: "go", deliver: "home" });
  await s.runNow(promptJob.id);
  assert.equal(s.get(promptJob.id).lastStatus, "error");
  assert.ok((s.get(promptJob.id).lastError ?? "").length > 0, "empty Error message must still record a cause");

  const errLog = readFileSync(join(home, "logs", "schedule-errors.log"), "utf8");
  assert.match(errLog, /silent-fail/);
  assert.match(errLog, /empty-err-prompt/);
  await s.stop("test");
});

test("delivery failure sets lastDeliveryError and logs to schedule-errors.log", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-err-deliver-"));
  const s = new Scheduler(home, new Log(undefined, false), {
    prompt: async () => "report ready",
    builtin: {},
    deliver: async () => { throw new Error("telegram 502 bad gateway"); },
  });

  const job = s.add({ name: "deliver-fail", when: "@daily", prompt: "go", deliver: "home" });
  await s.runNow(job.id);
  assert.equal(s.get(job.id).lastDeliveryError, "telegram 502 bad gateway");
  assert.match(s.get(job.id).lastError ?? "", /delivery failed: telegram 502 bad gateway/);
  const errLog = readFileSync(join(home, "logs", "schedule-errors.log"), "utf8");
  assert.match(errLog, /deliver-fail \(prompt, delivery\)/);
  assert.match(errLog, /telegram 502 bad gateway/);
  await s.stop("test");
});
