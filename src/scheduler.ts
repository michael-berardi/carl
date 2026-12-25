// Schedules: one JSON file, a 20-second tick, one catch-up run after downtime (never a burst).
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nextRun, parseSchedule } from "./cron.ts";
import type { Log } from "./log.ts";
import { isSilentReply } from "./reply-text.ts";
import { analyzeWaste, blockerText, errorSignature, exitCodeOf, outputHash, RunHistory, WasteJournal, wasteSettingsProblem, type RunRecord, type RunResult, type RunUsage, type ScheduleWasteSettings, type WasteFinding, type WasteReport } from "./schedule-waste.ts";

export { isSilentReply };

/** An operator's "not now" check: the job runs only when `command` exits 0 (see Job.deferUnless). */
export type ScheduleDeferGate = { command: string; retryMinutes?: number; unsandboxed?: boolean };

export interface Job {
  id: string;
  name: string;
  /** "every 30m" | cron | "@daily" | "once <ISO time>" */
  when: string;
  /** Instruction for a fresh agent run. */
  prompt?: string;
  /** Shell command; its output is delivered without a model call. */
  command?: string;
  /** Built-in handler name (e.g. "individuation"). */
  builtin?: string;
  /** Set when a built-in was paused because another system owns its work (e.g. "learning"). */
  pausedBy?: string;
  /** "home" | "none" | chat id */
  deliver: string;
  enabled: boolean;
  onlyIfOutput?: boolean;
  model?: string;
  /** Command jobs: minutes before the run is killed (default 10, at most Scheduler.MAX_COMMAND_MINUTES). */
  timeoutMinutes?: number;
  /**
   * Command jobs, operator-set (the portal or schedules.json; the agent's schedule tool cannot set it): seconds a
   * restart waits after SIGTERM before SIGKILLing this job's process group (at most MAX_STOP_GRACE_SECONDS). Without
   * it, the default applies: 2 s to finish by itself, then SIGTERM, then SIGKILL 0.5 s later.
   */
  stopGraceSeconds?: number;
  /**
   * Operator-set (schedules.json; the agent's schedule tool cannot set it): how many restarts may rerun an interrupted
   * job within RESUME_WINDOW_MS before it waits for its next slot (integer 0 to MAX_RESUMES; default 1). Useful for
   * checkpointed long-running command jobs that may span multiple restarts.
   */
  maxResumes?: number;
  /**
   * Command jobs only, operator-set (the portal or schedules.json; the agent's schedule tool cannot set it): run outside
   * the shell sandbox, still with the clean environment. For an operator's own script that needs a credential store the
   * sandbox denies, such as cf's login.
   */
  unsandboxed?: boolean;
  /**
   * Operator-set (schedules.json; the agent's schedule tool cannot set it): how the waste check judges this schedule.
   * `{"off": true}` never flags it; `{"progressExitCodes": [3]}` says exit 3 means "made progress, more left" (not a
   * failure); any threshold of WasteThresholds (dailyTokens, failureStreak, ...) overrides the default for this job.
   */
  waste?: ScheduleWasteSettings;
  /**
   * Prompt jobs, operator-set (schedules.json; the agent's schedule tool cannot set it): a cheap gate that runs before the
   * model. `command` runs in the same shell sandbox as command schedules and prints a fingerprint of the state the job
   * acts on (job ids and statuses, a file's hash). When the fingerprint matches the last run's, the model run is skipped
   * (no tokens) and recorded as a skip. The job still runs at least every `maxSkipMinutes` (default 360), and runs as
   * usual when the gate fails or prints nothing, so a broken gate never silences the job.
   */
  skipUnless?: { command: string; maxSkipMinutes?: number; unsandboxed?: boolean };
  /**
   * Operator-set (schedules.json; the agent's schedule tool cannot set it): a check that runs before every run that is not
   * forced. Exit 0 runs the job; anything else (a failing, missing or slow check included) defers it by `retryMinutes`
   * (default 20) or to its next slot when that is sooner. A deferral is not a failure and delivers nothing.
   */
  deferUnless?: ScheduleDeferGate;
  /** Opaque metadata of the operator or an external tool; kept as written, never interpreted here. */
  adaptiveQuiet?: Record<string, unknown>;
  /** Run state: when a deferred job is tried again (epoch ms). */
  deferRetryAt?: number;
  /** Run state: the gate's fingerprint at the last real run, and when that run started. */
  gateFingerprint?: string;
  gateRunAt?: number;
  /**
   * Post jobs only (the post primitive, src/post): fire this draft at `when` ("once <ISO>"). Set by the post service after
   * it checks the operator's approval, never by the agent's schedule tool or the portal's generic form. The runner checks
   * the approval again when the job fires. A run that fails before any click is retried up to POST_ATTEMPTS times; a failure
   * after a click, and every refusal, is final (a click that was started is only ever looked for again, never repeated, and
   * only the operator clears it). A run before the slot, unforced, does nothing and changes no state.
   */
  post?: { draft: string; late?: "skip" | "post"; skipDryRun?: boolean };
  attempts?: number;
  /** Post jobs: a refusal that retrying cannot fix. */
  noRetry?: boolean;
  createdAt: string;
  lastRunAt?: number;
  /** "interrupted": a restart or stop cut the run short. It is not a failure; the job runs once more at the next start. */
  lastStatus?: "ok" | "error" | "running" | "interrupted";
  /** Set when the rerun of an interrupted run was scheduled; cleared when a fresh run starts or finishes. */
  resumed?: boolean;
  /** Run state: how many restart reruns have been used for the current interrupted run (bounded by maxResumes). */
  resumeCount?: number;
  /** Run state: reruns after clean, requested stops (UltraTerm relaunch, update restart). They never spend `maxResumes`;
   *  bounded by MAX_RESUMES only so a job that restarts its own gateway cannot loop. */
  plannedResumes?: number;
  /** Consecutive runs lost to this machine's network (DNS, connection refused/reset); reset by any other outcome. */
  netRetries?: number;
  /** When a network-loss retry is due (epoch ms); set only while the job waits for that retry. */
  netRetryAt?: number;
  /** Consecutive automatic recovery retries after a schedule error once UltraBot/gateway is healthy; reset on ok. */
  errorRetries?: number;
  /** When an automatic health-gated retry after an error is due (epoch ms). */
  errorRetryAt?: number;
  /** Consecutive runs skipped because another pass owned the lock; bounded for one-off / recovery retries, reset on run. */
  lockRetries?: number;
  /** When a bounded lock-skip retry is due (epoch ms); onHealthy() never bypasses this backoff. */
  lockRetryAt?: number;
  /** Consecutive failed runs; incremented on error and cleared on ok. */
  failureStreak?: number;
  /** True only while the currently running pass was dispatched as an automatic recovery retry. */
  activeRetry?: boolean;
  lastError?: string;
  /** Delivery error when the job ran but its output could not be delivered; cleared on next ok run. */
  lastDeliveryError?: string;
  nextRunAt?: number;
}

export type JobRunner = (job: Job, opts?: { force?: boolean }) => Promise<string | RunResult>;

export class Scheduler {
  private jobs: Job[] = [];
  private timer?: NodeJS.Timeout;
  private readonly running = new Set<string>();
  /** Jobs running now. Every run is added when it starts and removed in its finally block. */
  runningCount(): number { return this.running.size; }
  /** Running jobs that cannot safely be paused and resumed across an update restart (e.g. scheduled social posts). */
  blockingCount(): number {
    let n = 0;
    for (const id of this.running) {
      const job = this.jobs.find((j) => j.id === id);
      if (job?.post) n++;
    }
    return n;
  }
  /** Snapshot of currently running scheduled jobs (for status.json and UI visibility). */
  runningJobs(): { id: string; name: string; kind: "command" | "prompt" | "builtin" | "post"; startedAt?: number }[] {
    const out: { id: string; name: string; kind: "command" | "prompt" | "builtin" | "post"; startedAt?: number }[] = [];
    for (const id of this.running) {
      const job = this.jobs.find((j) => j.id === id);
      if (!job) continue;
      const kind = job.post ? "post" : job.command ? "command" : job.builtin ? "builtin" : "prompt";
      out.push({ id: job.id, name: job.name, kind, startedAt: job.lastRunAt });
    }
    return out;
  }
  /** Set while a restart for an update waits for running jobs: due jobs are not started, so the wait ends. Due slots
   *  stay due (nextRunAt is untouched) and run right after the restart. */
  private draining = false;
  drain(): void { this.draining = true; }
  /** A restart for an update was deferred (work was still running): due jobs run normally again. */
  undrain(): void { this.draining = false; }
  isDraining(): boolean { return this.draining; }
  /** Process groups of running command jobs, killed on stop. */
  readonly children = new Set<number>();
  /** Agent and built-in runs are cut off after this long. */
  static readonly RUN_TIMEOUT_MS = 30 * 60_000;
  /** An interrupted run is rerun at the next start only if it began within this long. */
  static readonly RESUME_WINDOW_MS = 12 * 3_600_000;
  /** On stop, running command jobs get this long to finish by themselves, then SIGTERM, then SIGKILL after TERM_WAIT_MS. */
  static readonly STOP_GRACE_MS = 2_000;
  static readonly TERM_WAIT_MS = 500;
  /** Longest per-job stop grace an operator may set (10 min). */
  static readonly MAX_STOP_GRACE_SECONDS = 600;
  /** Highest per-job restart-resume budget an operator may set. */
  static readonly MAX_RESUMES = 50;
  /** A `skipUnless` gate must answer within this long; a slower gate runs the job. */
  static readonly GATE_TIMEOUT_MS = 60_000;
  /** Without its own maxSkipMinutes, a gated job still runs at least this often. */
  static readonly GATE_MAX_SKIP_MINUTES = 360;
  /** Per process group: the job that started it and the shutdown grace it asked for (ms; undefined keeps the default). */
  private readonly childGrace = new Map<number, { id: string; name: string; graceMs?: number }>();
  /** Jobs whose process group received SIGTERM/SIGKILL during stop(); even a clean exit 0 from a checkpoint handler still resumes. */
  private readonly signaledOnStop = new Set<string>();
  /** Jobs whose next start is a restart rerun scheduled by `load()` (so `run()` keeps their resumeCount). */
  private readonly pendingResume = new Set<string>();
  private stopping = false;
  /** Jobs whose deferUnless check is in flight: not running yet (a stop leaves their state alone), never started twice. */
  private readonly probing = new Set<string>();
  /** Probing jobs a forced run has since taken over: their check's answer is dropped. */
  private readonly superseded = new Set<string>();
  private stopSignal = "restart";
  static readonly POST_ATTEMPTS = 5;
  /** Longest a command job may run (12 h); a larger timeoutMinutes is clamped and logged, never silently cut. */
  static readonly MAX_COMMAND_MINUTES = 720;
  /** Definition fields an operator edits in schedules.json; the running gateway takes them from the file (never run state, approvals or post fields). */
  static readonly OPERATOR_FIELDS = ["name", "when", "prompt", "command", "deliver", "onlyIfOutput", "model", "timeoutMinutes", "stopGraceSeconds", "maxResumes", "unsandboxed", "waste", "skipUnless", "deferUnless", "adaptiveQuiet"] as const;
  /** Every Job field this release reads or writes. Others in schedules.json belong to a newer release or the operator and are preserved. */
  static readonly KNOWN_FIELDS: ReadonlySet<string> = new Set([...Scheduler.OPERATOR_FIELDS, "id", "builtin", "pausedBy", "enabled", "post", "attempts",
    "noRetry", "createdAt", "lastRunAt", "lastStatus", "resumed", "resumeCount", "plannedResumes", "netRetries", "netRetryAt", "errorRetries", "errorRetryAt", "lockRetries", "lockRetryAt", "failureStreak", "activeRetry", "lastError", "lastDeliveryError", "nextRunAt", "gateFingerprint", "gateRunAt", "deferRetryAt"]);
  /** A command job exiting with this code (EX_TEMPFAIL) asks to be run again later: a deferral, not a failure. */
  static readonly DEFER_EXIT_CODE = 75;
  static readonly DEFAULT_DEFER_RETRY_MINUTES = 20;
  /** A `deferUnless` check must answer within this long; a slower one defers the job. */
  static readonly DEFER_PROBE_TIMEOUT_MS = 15_000;
  static readonly POST_RETRY_MS = 60_000;
  /** A run lost to the network is retried this soon, up to NET_RETRIES times in a row, before it is reported as failed. */
  static readonly NET_RETRY_MS = 2 * 60_000;
  static readonly NET_RETRIES = 3;
  /** A failed schedule automatically retries once UltraBot/gateway is healthy, bounded to ERROR_RETRIES attempts. */
  static readonly ERROR_RETRY_MS = 5 * 60_000;
  static readonly ERROR_RETRIES = 2;
  /** A one-off or error-retry run skipped because another pass held its lock retries boundedly instead of being lost. */
  static readonly LOCK_RETRY_MS = 10 * 60_000;
  static readonly LOCK_RETRIES = 6;
  /** Re-check cadence while a failed schedule waits for UltraBot/gateway health to recover. */
  static readonly HEALTH_WAIT_MS = 60_000;
  /** How long an automatic retry stays flagged as "retrying" once running cleanly; past this window it is a healthy running pass. */
  static readonly ACTIVE_RETRY_WINDOW_MS = 10 * 60_000;
  /** Job ids that were in schedules.json when this instance last read or wrote it. A file without one of them means another process removed it; a file with an id not here means another process added it. */
  private persisted = new Set<string>();
  /** Ids this instance removed (never adopted back from a stale read). */
  private readonly removedHere = new Set<string>();
  /** Ids this instance added. A passive instance (the CLI) writes only these from memory and keeps the file's version of every other job. */
  private readonly owned = new Set<string>();
  private readonly passive: boolean;
  /** Per job id, each operator field's JSON as this instance last read or wrote it; a file value that differs is an outside edit. */
  private seen = new Map<string, Record<string, string>>();
  private snapshotJob(j: Job): Record<string, string> {
    return Object.fromEntries(Scheduler.OPERATOR_FIELDS.map((k) => [k, JSON.stringify(j[k]) ?? ""]));
  }
  private snapshot(jobs: Job[]): void {
    this.seen = new Map(jobs.map((j) => [j.id, this.snapshotJob(j)]));
  }
  private readonly file: string;
  private readonly errorLogFile: string;
  static readonly ERROR_LOG_MAX_BYTES = 5 * 1024 * 1024;
  /** Recorded run history and the blockers already raised from it (never the schedules themselves). */
  private readonly history: RunHistory;
  private readonly wasteJournal: WasteJournal;
  private wasteBusy = false;

  private readonly log: Log;
  private readonly runners: {
    prompt: JobRunner; builtin: Record<string, JobRunner>; deliver: (job: Job, text: string) => Promise<void>;
    /** How a waste blocker reaches the operator (the home chat); without it blockers only reach the log. */
    notify?: (text: string) => Promise<void>;
    /** Returns true once UltraBot/gateway is healthy enough to retry failed schedules. */
    isHealthy?: () => boolean;
    commandSandbox?: () => CommandSandbox;
  };
  constructor(home: string, log: Log, runners: {
    prompt: JobRunner; builtin: Record<string, JobRunner>; deliver: (job: Job, text: string) => Promise<void>;
    notify?: (text: string) => Promise<void>;
    isHealthy?: () => boolean;
    /** How command jobs run: wrap the argv (the shell sandbox) and the environment they get. */
    commandSandbox?: () => CommandSandbox;
  }, opts: { passive?: boolean } = {}) {
    this.passive = !!opts.passive;
    this.log = log;
    this.runners = runners;
    this.file = join(home, "schedules.json");
    this.errorLogFile = join(home, "logs", "schedule-errors.log");
    this.history = new RunHistory(home);
    this.wasteJournal = new WasteJournal(home);
    this.load();
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8"));
      this.jobs = Array.isArray(raw.jobs) ? raw.jobs : [];
      this.persisted = new Set(this.jobs.map((j) => j.id));
      this.snapshot(this.jobs);
    } catch (e) {
      throw new Error(`${this.file} is not valid JSON: ${(e as Error).message}`);
    }
    if (this.passive) return; // the CLI reads; it must not mark the gateway's running jobs interrupted or rewrite their timing
    for (const job of this.jobs) {
      const wasRunning = job.lastStatus === "running";
      if (wasRunning || job.lastStatus !== "running") job.activeRetry = undefined;
      // A scheduled post keeps its own retry rules (a click that started is never repeated); it waits for its retry slot.
      const interrupted = wasRunning && !!job.post;
      if (interrupted) {
        job.lastStatus = "error";
        job.lastError = "interrupted by a restart";
      }
      let rerun = false;
      // A quiet network retry waiting for its slot is not a restart's cut: it keeps its retry time and resume budget.
      const netRetryWait = !wasRunning && job.enabled && job.lastStatus === "interrupted" && typeof job.netRetryAt === "number";
      // A deferred job waiting for its next try keeps that time; a deferred rerun keeps its resume budget too.
      const deferRetryWait = !wasRunning && job.enabled && typeof job.deferRetryAt === "number";
      if (deferRetryWait && !job.post && job.lastStatus === "interrupted" && typeof job.netRetryAt !== "number") this.pendingResume.add(job.id);
      if (!job.post && !netRetryWait && !deferRetryWait && (wasRunning || job.lastStatus === "interrupted")) {
        // A restart (or a hard kill) is not the job's failure: rerun now while within RESUME_WINDOW_MS and below the
        // job's resume budget (default 1; operator-set `maxResumes` up to MAX_RESUMES for checkpointed long jobs).
        // Once exhausted, keep `resumeCount` and `resumed` intact instead of clearing them, so a subsequent restart
        // never toggles an exhausted job back to running. The job's own lock files still decide whether it may start.
        job.lastStatus = "interrupted";
        job.lastError ||= "interrupted by restart";
        const limit = typeof job.maxResumes === "number" && Number.isInteger(job.maxResumes) && job.maxResumes >= 0
          ? Math.min(job.maxResumes, Scheduler.MAX_RESUMES)
          : 1;
        const used = typeof job.resumeCount === "number" && Number.isInteger(job.resumeCount) && job.resumeCount >= 0
          ? job.resumeCount
          : (job.resumed ? 1 : 0);
        const withinWindow = Date.now() - (job.lastRunAt ?? 0) < Scheduler.RESUME_WINDOW_MS;
        // A clean stop the gateway was asked for (UltraTerm quitting or relaunching, an update restart, an operator's
        // Ctrl-C) is not the job's doing, so it never spends the job's resume budget (2026-12-10: nine UltraTerm restarts
        // used all five of a 5-hour job's resumes). Only a crash (the run was still "running": no clean stop recorded) or a
        // gateway that stopped on its own error counts. Planned reruns are still bounded by MAX_RESUMES, so a job that
        // itself triggers restarts cannot loop forever.
        const planned = !wasRunning && Scheduler.plannedStop(job.lastError);
        const plannedUsed = typeof job.plannedResumes === "number" && Number.isInteger(job.plannedResumes) && job.plannedResumes >= 0
          ? job.plannedResumes
          : 0;
        rerun = job.enabled && withinWindow && (planned ? plannedUsed < Scheduler.MAX_RESUMES : used < limit);
        if (rerun) {
          // resumeCount is always written: `resumed` alone reads as one resume used (older files), which a planned rerun is not.
          if (planned) { job.plannedResumes = plannedUsed + 1; job.resumeCount = used; }
          else job.resumeCount = used + 1;
          job.resumed = true;
          this.pendingResume.add(job.id);
          this.log.info("schedule interrupted by a restart: running it again", { id: job.id, name: job.name, ...(planned ? { planned: true } : { resume: `${used + 1}/${limit}` }) });
        } else if (used > 0) {
          job.resumeCount = used;
          job.resumed = true;
        }
      }
      // On startup, a recently failed schedule keeps/queues a health-gated recovery retry so it runs automatically once healthy.
      const lockRetryWait = !wasRunning && !rerun && !netRetryWait && job.enabled && typeof job.lockRetryAt === "number";
      const errorRetryWait = !wasRunning && !rerun && !netRetryWait && !lockRetryWait && !job.post && !job.builtin && !job.noRetry
        && job.enabled && job.lastStatus === "error"
        && (job.errorRetries ?? 0) < Scheduler.ERROR_RETRIES
        && (job.lockRetries ?? 0) < Scheduler.LOCK_RETRIES
        && (typeof job.errorRetryAt === "number" || (typeof job.lastRunAt === "number" && Date.now() - job.lastRunAt < Scheduler.RESUME_WINDOW_MS));
      if (errorRetryWait && typeof job.errorRetryAt !== "number") {
        job.errorRetryAt = Date.now() + 30_000;
      }
      try {
        if (rerun) job.nextRunAt = Date.now();
        else if (deferRetryWait) job.nextRunAt = job.deferRetryAt;
        // An interrupted run waits for its next slot instead of firing again the moment Carl starts.
        else if (netRetryWait) job.nextRunAt = job.netRetryAt;
        else if (lockRetryWait) job.nextRunAt = job.lockRetryAt;
        else if (errorRetryWait && typeof job.errorRetryAt === "number") {
          const normal = job.nextRunAt ?? this.next(job, Date.now());
          job.nextRunAt = normal !== undefined ? Math.min(normal, job.errorRetryAt) : job.errorRetryAt;
          job.errorRetryAt = job.nextRunAt;
        }
        else if (job.nextRunAt === undefined || interrupted || job.lastStatus === "interrupted") job.nextRunAt = this.next(job, Date.now());
      } catch (e) {
        job.enabled = false;
        job.lastError = (e as Error).message;
        this.log.error("schedule disabled: bad timing", { id: job.id, error: job.lastError });
      }
    }
  }

  private fileJobs(): Job[] | undefined {
    if (!existsSync(this.file)) return undefined;
    try { const raw = JSON.parse(readFileSync(this.file, "utf8")); return Array.isArray(raw.jobs) ? raw.jobs : []; } catch { return undefined; }
  }

  private validateOperatorField(job: Job, field: (typeof Scheduler.OPERATOR_FIELDS)[number], value: unknown): { ok: true; nextRunAt?: number } | { ok: false; cause: string } {
    switch (field) {
      case "name":
      case "deliver":
        return typeof value === "string" && value.trim().length > 0 ? { ok: true } : { ok: false, cause: "must be a non-empty string" };
      case "when": {
        if (typeof value !== "string" || !value.trim()) return { ok: false, cause: "must be a non-empty string" };
        try { return { ok: true, nextRunAt: this.next({ ...job, when: value }, Date.now()) }; }
        catch (e) { return { ok: false, cause: (e as Error).message }; }
      }
      case "prompt":
      case "command":
      case "model":
        return value === undefined || typeof value === "string" ? { ok: true } : { ok: false, cause: "must be a string" };
      case "onlyIfOutput":
      case "unsandboxed":
        return value === undefined || typeof value === "boolean" ? { ok: true } : { ok: false, cause: "must be a boolean" };
      case "timeoutMinutes":
        return value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 1)
          ? { ok: true }
          : { ok: false, cause: "must be a finite number >= 1" };
      case "stopGraceSeconds":
        return value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Scheduler.MAX_STOP_GRACE_SECONDS)
          ? { ok: true }
          : { ok: false, cause: `must be a finite number between 0 and ${Scheduler.MAX_STOP_GRACE_SECONDS}` };
      case "maxResumes":
        return value === undefined || (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= Scheduler.MAX_RESUMES)
          ? { ok: true }
          : { ok: false, cause: `must be an integer between 0 and ${Scheduler.MAX_RESUMES}` };
      case "skipUnless": {
        if (value === undefined) return { ok: true };
        const v = value as Record<string, unknown>;
        if (!v || typeof v !== "object" || Array.isArray(v)) return { ok: false, cause: "must be an object {command, maxSkipMinutes?, unsandboxed?}" };
        if (typeof v.command !== "string" || !v.command.trim()) return { ok: false, cause: "command must be a non-empty string" };
        if (v.maxSkipMinutes !== undefined && !(typeof v.maxSkipMinutes === "number" && Number.isFinite(v.maxSkipMinutes) && v.maxSkipMinutes >= 1)) return { ok: false, cause: "maxSkipMinutes must be a finite number >= 1" };
        if (v.unsandboxed !== undefined && typeof v.unsandboxed !== "boolean") return { ok: false, cause: "unsandboxed must be a boolean" };
        const extra = Object.keys(v).filter((k) => !["command", "maxSkipMinutes", "unsandboxed"].includes(k));
        return extra.length ? { ok: false, cause: `unknown keys: ${extra.join(", ")}` } : { ok: true };
      }
      case "deferUnless": {
        if (value === undefined) return { ok: true };
        const v = value as Record<string, unknown>;
        if (!v || typeof v !== "object" || Array.isArray(v)) return { ok: false, cause: "must be an object {command, retryMinutes?, unsandboxed?}" };
        if (typeof v.command !== "string" || !v.command.trim()) return { ok: false, cause: "command must be a non-empty string" };
        if (v.retryMinutes !== undefined && !(typeof v.retryMinutes === "number" && Number.isFinite(v.retryMinutes) && v.retryMinutes >= 1 && v.retryMinutes <= 720)) return { ok: false, cause: "retryMinutes must be a number from 1 to 720" };
        if (v.unsandboxed !== undefined && typeof v.unsandboxed !== "boolean") return { ok: false, cause: "unsandboxed must be a boolean" };
        const extra = Object.keys(v).filter((k) => !["command", "retryMinutes", "unsandboxed"].includes(k));
        return extra.length ? { ok: false, cause: `unknown keys: ${extra.join(", ")}` } : { ok: true };
      }
      case "adaptiveQuiet":
        return value === undefined || (!!value && typeof value === "object" && !Array.isArray(value)) ? { ok: true } : { ok: false, cause: "must be an object" };
      case "waste": {
        const problem = wasteSettingsProblem(value);
        return problem ? { ok: false, cause: problem } : { ok: true };
      }
    }
  }

  /** Fold in what other processes did to schedules.json since we last looked: jobs they added are adopted, jobs they removed are dropped. Returns true when any in-memory job changed. */
  private adoptExternal(): boolean {
    const file = this.fileJobs();
    if (!file) return false;
    let mutated = false;
    const inFile = new Map(file.map((j) => [j.id, j]));
    const kept: Job[] = [];
    for (const j of this.jobs) {
      if (this.persisted.has(j.id) && !inFile.has(j.id)) {
        this.seen.delete(j.id);
        this.persisted.delete(j.id);
        mutated = true;
      } else {
        kept.push(j);
      }
    }
    this.jobs = kept;
    for (const job of file) {
      if (this.persisted.has(job.id) || this.removedHere.has(job.id) || this.jobs.some((j) => j.id === job.id)) continue;
      if (!this.passive) { try { job.nextRunAt ??= this.next(job, Date.now()); } catch { continue; } }
      this.jobs.push(job);
      this.persisted.add(job.id); // it is in the file: a later removal by another process must be noticed, not undone
      mutated = true;
    }
    if (this.passive) { this.jobs = this.jobs.map((j) => (this.owned.has(j.id) ? j : (inFile.get(j.id) ?? j))); return mutated; }
    // An operator's edit to an existing job's definition (a longer timeout, a new command) is taken, not overwritten by the next save.
    for (const job of this.jobs) {
      const f = inFile.get(job.id);
      if (!f || job.post || f.post) continue;
      // A field this release does not know (one a newer Carl or the operator added) is kept, never erased by our save
      // (2026-12-07: a 0.25.6 gateway dropped the `stopGraceSeconds` added for 0.25.7 before it restarted onto 0.25.7).
      // The file is the only authority for them, so they mirror it exactly (added, changed or removed outside).
      for (const k of new Set([...Object.keys(f), ...Object.keys(job)])) {
        if (Scheduler.KNOWN_FIELDS.has(k) || JSON.stringify((f as any)[k]) === JSON.stringify((job as any)[k])) continue;
        if (k in f) (job as any)[k] = (f as any)[k]; else delete (job as any)[k];
        mutated = true;
        this.log.info("schedule field this release does not know: kept as in schedules.json", { id: job.id, field: k });
      }
      const changed: string[] = [];
      let whenChanged = false;
      let nextRunAt: number | undefined;
      const last = this.seen.get(job.id);
      for (const k of Scheduler.OPERATOR_FIELDS) {
        const v = JSON.stringify(f[k]) ?? "";
        if (v === (JSON.stringify(job[k]) ?? "") || !last || v === last[k]) continue; // unchanged outside, or our own pending change
        const check = this.validateOperatorField(job, k, f[k]);
        if (!check.ok) {
          this.log.warn("schedule edit in schedules.json ignored", { id: job.id, field: k, cause: check.cause });
          continue;
        }
        if (f[k] === undefined) delete job[k]; else (job as any)[k] = f[k];
        if (k === "when") { whenChanged = true; nextRunAt = check.nextRunAt; }
        changed.push(k);
      }
      this.seen.set(job.id, this.snapshotJob(f));
      if (!changed.length) continue;
      if (whenChanged) { job.nextRunAt = nextRunAt; delete job.deferRetryAt; }
      mutated = true;
      this.log.info("schedule edited in schedules.json: taking the new definition", { id: job.id, fields: changed.join(",") });
    }
    return mutated;
  }

  private static readonly lockWaitBuf = new Int32Array(new SharedArrayBuffer(4));

  /** Hold schedules.json's lock around a read-merge-write (the CLI and the gateway both write it). */
  private withFileLock<T>(fn: () => T): T {
    const lock = `${this.file}.lock`;
    for (let waited = 0; ; waited += 20) {
      try { writeFileSync(lock, `${process.pid}\n`, { flag: "wx", mode: 0o600 }); break; } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        let age = 0;
        try { age = Date.now() - statSync(lock).mtimeMs; } catch { continue; }
        if (age > 15_000) { rmSync(lock, { force: true }); continue; }
        if (waited > 10_000) throw new Error(`${this.file} is locked by another process (${lock})`);
        Atomics.wait(Scheduler.lockWaitBuf, 0, 0, 20);
      }
    }
    try { return fn(); } finally { rmSync(lock, { force: true }); }
  }

  private save(): void {
    this.withFileLock(() => {
      this.adoptExternal();
      const tmp = `${this.file}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify({ jobs: this.jobs }, null, 2) + "\n", { mode: 0o600 });
      renameSync(tmp, this.file);
      this.persisted = new Set(this.jobs.map((j) => j.id));
      this.snapshot(this.jobs);
    });
  }

  private next(job: Job, after: number): number | undefined {
    const once = job.when.match(/^once\s+(.+)$/i);
    if (once) {
      const at = Date.parse(once[1]);
      if (Number.isNaN(at)) throw new Error(`schedule "${job.when}": bad time`);
      if (job.post && job.lastRunAt && job.lastStatus !== "ok" && !job.noRetry && (job.attempts ?? 0) < Scheduler.POST_ATTEMPTS) return after + Scheduler.POST_RETRY_MS;
      return job.lastRunAt ? undefined : at;
    }
    return nextRun(parseSchedule(job.when), after, job.lastRunAt);
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), 20_000);
    this.timer.unref();
    void this.tick();
  }

  /** Longest shutdown grace (ms) requested by any currently running command job, or 0 when none set stopGraceSeconds. */
  maxStopGraceMs(): number {
    let max = 0;
    for (const pid of this.children) {
      const grace = this.childGrace.get(pid)?.graceMs ?? 0;
      if (grace > max) max = grace;
    }
    return max;
  }

  /**
   * Stop ticking and wind down running jobs without failing them. Each command job's process group gets SIGTERM when
   * its own grace says so, then SIGKILL: a job with `stopGraceSeconds` is told at once and has that long to exit; one
   * without keeps the default (`graceMs` to finish by itself, then SIGTERM, then TERM_WAIT_MS more). The groups run
   * side by side, so the total wait is the longest grace, never their sum. Any job still running afterwards is recorded
   * as interrupted (saved now, because the process exits right after) and runs once more at the next start.
   */
  async stop(reason = "restart", graceMs = Scheduler.STOP_GRACE_MS): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.stopping = true;
    this.stopSignal = reason;
    const started = Date.now();
    // One plan per process group: when to send SIGTERM and when to give up and SIGKILL.
    const plans = new Map<number, { termAt: number; killAt: number; id?: string; name?: string; graceMs?: number }>();
    for (const pid of this.children) {
      const meta = this.childGrace.get(pid);
      const own = meta?.graceMs;
      plans.set(pid, own !== undefined
        ? { termAt: started, killAt: started + own, ...meta }
        : { termAt: started + graceMs, killAt: started + graceMs + Scheduler.TERM_WAIT_MS, ...meta });
    }
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const termed = new Set<number>();
    const killed = new Map<number, { id?: string; name?: string; graceMs?: number }>();
    while (this.children.size) {
      const now = Date.now();
      let waiting = false;
      for (const pid of [...this.children]) {
        const plan = plans.get(pid);
        if (!plan) { // a group started after the plan was made: stop it now
          try { process.kill(-pid, "SIGKILL"); killed.set(pid, {}); } catch {}
          continue;
        }
        if (now >= plan.termAt && !termed.has(pid)) { if (plan.id) this.signaledOnStop.add(plan.id); try { process.kill(-pid, "SIGTERM"); } catch {} termed.add(pid); }
        if (now >= plan.killAt) {
          if (!killed.has(pid)) { if (plan.id) this.signaledOnStop.add(plan.id); try { process.kill(-pid, "SIGKILL"); killed.set(pid, plan); } catch {} }
          continue;
        }
        waiting = true;
      }
      if (!waiting) {
        // every remaining group has been SIGKILLed: give the exits a moment to land, then stop waiting
        for (const end = Date.now() + 500; this.children.size && Date.now() < end;) await sleep(25);
        break;
      }
      await sleep(25);
    }
    for (const plan of killed.values()) {
      const grace = plan.graceMs !== undefined ? `${plan.graceMs / 1000}s` : `${(Scheduler.STOP_GRACE_MS + Scheduler.TERM_WAIT_MS) / 1000}s (default)`;
      this.log.warn("schedule did not exit in its stop grace; killed", { id: plan.id, name: plan.name, grace });
    }
    this.children.clear();
    this.childGrace.clear();
    let changed = false;
    for (const job of this.jobs) {
      if (!this.running.has(job.id) || job.post) continue;
      this.markInterrupted(job);
      changed = true;
    }
    if (changed) { try { this.save(); } catch (e) { this.log.error("cannot save schedules", { error: (e as Error).message }); } }
  }

  /** Stop reasons that are a clean stop someone asked for (a signal or an update restart), not a crash or the gateway's
   *  own failure. `markInterrupted` records the reason as `interrupted by restart (<reason>)`. */
  static readonly PLANNED_STOPS: ReadonlySet<string> = new Set(["SIGTERM", "SIGINT", "SIGHUP", "restart for an update"]);
  static plannedStop(lastError: string | undefined): boolean {
    const m = /^interrupted by restart \((.+)\)$/.exec(lastError ?? "");
    return !!m && Scheduler.PLANNED_STOPS.has(m[1]!);
  }

  private markInterrupted(job: Job): void {
    job.netRetryAt = undefined; // a restart's cut, not a network-retry wait
    job.lastStatus = "interrupted";
    job.lastError = `interrupted by restart (${this.stopSignal})`;
  }

  /** Make sure a built-in job exists; the operator may edit its timing or pause it afterwards. */
  ensureBuiltin(builtin: string, name: string, when: string, deliver = "home"): void {
    const existing = this.jobs.find((j) => j.builtin === builtin);
    if (existing) {
      // Turned back on after another system owned it; an operator's own pause stays.
      let changed = false;
      if (builtin === "feedback" && existing.when !== when) { existing.when = when; existing.nextRunAt = this.next(existing, Date.now()); changed = true; }
      if (existing.pausedBy === "learning" || (builtin === "feedback" && existing.pausedBy === "config")) {
        existing.enabled = true;
        delete existing.pausedBy;
        existing.nextRunAt = this.next(existing, Date.now()); // not a run missed while paused
        changed = true;
      }
      if (changed) this.save();
      return;
    }
    this.add({ name, when, builtin, deliver });
  }

  /** Pause a built-in job while another system owns that work; its schedule and edits are kept. */
  pauseBuiltin(builtin: string, by: string): void {
    let changed = false;
    for (const j of this.jobs) {
      if (j.builtin !== builtin || !j.enabled) continue;
      // A paused job's last failure is no longer actionable; UltraTerm would keep showing it as a failed schedule.
      j.enabled = false; j.pausedBy = by; delete j.lastError; delete j.lastDeliveryError; delete j.failureStreak; delete j.lastStatus; delete j.netRetries; delete j.netRetryAt; delete j.errorRetries; delete j.errorRetryAt; delete j.lockRetries; delete j.lockRetryAt; delete j.activeRetry; delete j.deferRetryAt; changed = true;
    }
    if (changed) this.save();
  }

  add(spec: { name: string; when: string; prompt?: string; command?: string; builtin?: string; post?: Job["post"]; deliver: string; onlyIfOutput?: boolean; model?: string; timeoutMinutes?: number; stopGraceSeconds?: number; maxResumes?: number }): Job {
    if (!spec.name?.trim()) throw Object.assign(new Error("a schedule needs a name"), { status: 400 });
    if (!spec.prompt && !spec.command && !spec.builtin && !spec.post) throw Object.assign(new Error("a schedule needs a prompt or a command"), { status: 400 });
    if (spec.post && !/^once\s/i.test(spec.when)) throw Object.assign(new Error('a post schedule fires once: when is "once <ISO time>"'), { status: 400 });
    const job: Job = { id: `j-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, enabled: true, createdAt: new Date().toISOString(), ...spec, ...(spec.post ? { builtin: "post" } : {}) };
    try {
      job.nextRunAt = this.next(job, Date.now());
    } catch (e) {
      throw Object.assign(new Error((e as Error).message), { status: 400 });
    }
    this.owned.add(job.id);
    this.jobs.push(job);
    this.save();
    return job;
  }

  remove(id: string): boolean {
    const before = this.jobs.length;
    this.removedHere.add(id);
    this.jobs = this.jobs.filter((j) => j.id !== id);
    this.save();
    return this.jobs.length < before;
  }

  /** A fresh approval of a draft ends any earlier `--skip-dry-run` on its scheduled posts. */
  clearSkipDryRun(draft: string): void {
    let changed = false;
    for (const j of this.jobs) if (j.post?.draft === draft && j.post.skipDryRun) { j.post = { draft: j.post.draft, ...(j.post.late ? { late: j.post.late } : {}) }; this.owned.add(j.id); changed = true; }
    if (changed) this.save();
  }

  setEnabled(id: string, enabled: boolean): void {
    const job = this.find(id);
    job.enabled = enabled;
    delete job.pausedBy; // the operator decides from here
    job.netRetries = undefined; // a pause or resume starts the retry budgets over
    job.netRetryAt = undefined;
    job.errorRetries = undefined;
    job.errorRetryAt = undefined;
    job.lockRetries = undefined;
    job.lockRetryAt = undefined;
    job.activeRetry = undefined;
    job.deferRetryAt = undefined;
    if (enabled) job.nextRunAt = this.next(job, Date.now());
    this.save();
  }

  list(): Job[] {
    return this.jobs.map((j) => ({ ...j }));
  }

  describe(): string {
    if (!this.jobs.length) return "No schedules.";
    return this.jobs
      .map((j) => `${j.id} ${j.enabled ? "on " : "off"} ${j.name} [${j.when}] ${j.prompt ? "agent" : j.command ? "command" : j.post ? "post" : j.builtin ?? ""}` +
        ` next=${j.nextRunAt ? new Date(j.nextRunAt).toISOString().slice(0, 16) : "-"} last=${j.lastStatus ?? "-"}${j.lastError ? ` (${j.lastError.slice(0, 80)})` : ""}`)
      .join("\n");
  }

  get(id: string): Job {
    return { ...this.find(id) };
  }

  private find(id: string): Job {
    const job = this.jobs.find((j) => j.id === id || j.name === id);
    if (!job) throw Object.assign(new Error(`no schedule ${id}`), { status: 404 });
    return job;
  }

  /**
   * Run a job now. `force` (the operator's portal, never the agent) lets a post job run before its slot.
   * Manual runs (`manual`, default true) start clean by clearing stale failureStreak / errorRetries / lockRetries.
   */
  async runNow(id: string, opts: { force?: boolean; manual?: boolean; source?: string } = {}): Promise<void> {
    await this.execute(this.find(id), { force: opts.force, manual: opts.manual ?? true, source: opts.source ?? "manual" });
  }

  /** Called when the gateway/UltraBot transitions to healthy: wakes any failed schedule waiting on health. */
  onHealthy(): void {
    if (this.passive || this.stopping || this.draining) return;
    if (this.runners.isHealthy && !this.runners.isHealthy()) return;
    const now = Date.now();
    let changed = false;
    for (const job of this.jobs) {
      if (!job.enabled || job.lastStatus !== "error" || typeof job.errorRetryAt !== "number") continue;
      if (this.running.has(job.id)) continue;
      if (job.errorRetryAt > now) {
        job.errorRetryAt = now;
        job.nextRunAt = now;
        changed = true;
      }
    }
    if (changed) {
      try { this.save(); } catch (e) { this.log.error("cannot save schedules", { error: (e as Error).message }); }
      void this.tick();
    }
  }

  private async tick(): Promise<void> {
    let moved = false;
    try { moved = this.adoptExternal(); } catch (e) { this.log.error("cannot read schedules.json", { error: (e as Error).message }); }
    const now = Date.now();
    for (const job of this.jobs) {
      if (!job.enabled || job.nextRunAt === undefined || job.nextRunAt > now) continue;
      if (this.draining && !this.running.has(job.id)) continue; // a pending update restart: start nothing new
      if (this.probing.has(job.id)) continue; // its deferUnless check is still answering
      if (typeof job.errorRetryAt === "number" && !this.running.has(job.id) && this.runners.isHealthy && !this.runners.isHealthy()) {
        // Hold automatic recovery retries until UltraBot/gateway is healthy, without burning retry attempts.
        const withinWindow = typeof job.lastRunAt !== "number" || now - job.lastRunAt < Scheduler.RESUME_WINDOW_MS;
        if (withinWindow) {
          job.errorRetryAt = now + Scheduler.HEALTH_WAIT_MS;
          job.nextRunAt = job.errorRetryAt;
        } else {
          job.errorRetryAt = undefined;
          try { job.nextRunAt = this.next(job, now); } catch { /* recomputed later */ }
        }
        moved = true;
        continue;
      }
      if (this.running.has(job.id)) {
        if (job.post) continue; // a post keeps its slot: its retry rules read it
        // The interval passed while the run was still going: recorded so the audit can see it.
        this.recordOverlapSkip(job, now);
        // A run that outlasts its interval passes its next slot. That slot is skipped (a job never runs twice at once), so
        // the next run is the following slot, not a time in the past: UltraTerm reads a past slot as a dead scheduler.
        // Only a live scheduler moves it, so a scheduler that really stopped still shows as overdue.
        try { job.nextRunAt = this.next(job, now); moved = true; } catch { /* recomputed when the run ends */ }
        continue;
      }
      const source = typeof job.deferRetryAt === "number" ? "defer-retry"
        : this.pendingResume.has(job.id) ? "resume"
        : typeof job.netRetryAt === "number" ? "net-retry"
        : typeof job.errorRetryAt === "number" ? "error-retry"
        : typeof job.lockRetryAt === "number" ? "lock-retry"
        : "tick";
      void this.execute(job, { source });
    }
    if (moved) { try { this.save(); } catch (e) { this.log.error("cannot save schedules", { error: (e as Error).message }); } }
  }

  private async execute(job: Job, opts: { force?: boolean; manual?: boolean; source?: string } = {}): Promise<void> {
    const force = !!opts.force;
    const manual = !!opts.manual;
    const source = opts.source ?? "tick";
    // A forced run skips the check, so it does not wait for one already in flight either.
    if (this.running.has(job.id) || (this.probing.has(job.id) && !force)) return;
    if (this.draining && !force) { this.log.info("schedule held: a restart for an update is pending", { id: job.id, name: job.name }); return; }
    if (job.post) {
      // The CLI may have removed or rescheduled this job since the last tick: look before a post can go out.
      try { this.adoptExternal(); } catch {}
      if (!this.jobs.includes(job)) return;
    }
    // A post job asked to run before its slot without force (the UltraTerm Run button, say) does nothing: no attempt is used, no state changes.
    if (job.post && !force) {
      const slot = Date.parse(job.when.replace(/^once\s+/i, ""));
      if (!Number.isNaN(slot) && Date.now() < slot) { this.log.info("post job not run: its slot has not arrived", { id: job.id }); return; }
    }
    // Before any run state changes: a deferred run must leave the last result, retry budgets and last run time as they were.
    // Jobs without a check never await here, so they are marked running at once.
    if (job.deferUnless && !force && !(await this.passesDeferGate(job, source, manual))) return;
    if (this.probing.has(job.id)) this.superseded.add(job.id);
    this.signaledOnStop.delete(job.id);
    this.running.add(job.id);
    const startedAt = Date.now();
    let usage: RunUsage = {};
    // A runner may report the usage of its model call along with its text; the text is what the job delivers.
    const settle = (value: string | RunResult): string => {
      if (typeof value === "string") return value;
      usage = { ...(value.tokensIn !== undefined ? { tokensIn: value.tokensIn } : {}), ...(value.tokensOut !== undefined ? { tokensOut: value.tokensOut } : {}), ...(value.cost !== undefined ? { cost: value.cost } : {}) };
      return value.text;
    };
    let output = "";
    let skipped = false;
    let skippedActiveOwner = false;
    let deferred = false;
    let netRetryAt: number | undefined;
    let errorRetryAt: number | undefined;
    let lockRetryAt: number | undefined;
    let progressCode: number | undefined;
    let failureExitCode: number | undefined;
    let failureSignal: string | undefined;
    let failureTimedOut = false;
    let failureErrorLog: string | undefined;
    const prevStatus = job.lastStatus;
    const prevError = job.lastError;
    const prevDeliveryError = job.lastDeliveryError;
    const prevFailureStreak = job.failureStreak;
    const wasErrorRetry = !manual && typeof job.errorRetryAt === "number";
    const wasLockRetry = !manual && typeof job.lockRetryAt === "number";
    const wasFailureRecovery = prevStatus === "error" || (prevFailureStreak ?? 0) > 0;
    try {
      const isResume = this.pendingResume.delete(job.id);
      if (!job.post && !isResume) {
        job.resumed = undefined;
        job.resumeCount = undefined;
        job.plannedResumes = undefined;
      }
      job.netRetryAt = undefined; // this run is the retry (or a normal run): no longer waiting
      job.errorRetryAt = undefined;
      job.lockRetryAt = undefined;
      job.deferRetryAt = undefined;
      if (manual && !job.post) {
        // An operator-triggered recovery run starts clean instead of inheriting stale failure/retry counters.
        job.failureStreak = undefined;
        job.errorRetries = undefined;
        job.lockRetries = undefined;
        job.activeRetry = undefined;
      } else {
        job.activeRetry = (wasErrorRetry || (wasLockRetry && wasFailureRecovery)) ? true : undefined;
      }
      job.lastStatus = "running";
      // A new run supersedes the last one's note: a stale "interrupted by restart" must not read as a failure while it runs.
      if (!job.post) { job.lastError = undefined; job.lastDeliveryError = undefined; }
      job.lastRunAt = Date.now();
      // The slot this run took is used up: the next run is the following slot, from the moment it starts. Left on the
      // started slot, a long run (a 55-minute render) showed its own start time as a missed run ("1 schedule overdue")
      // in UltraTerm for as long as it ran. A post job keeps its slot: its retry rules read it.
      if (!job.post) { try { job.nextRunAt = this.next(job, job.lastRunAt); } catch { /* recomputed when the run ends */ } }
      if (job.post) job.attempts = (job.attempts ?? 0) + 1;
      this.save();
      this.log.info("schedule started", { id: job.id, name: job.name, source });
      const timed = <T>(p: Promise<T>) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        return Promise.race([
          p,
          new Promise<T>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`no result after ${Scheduler.RUN_TIMEOUT_MS / 60_000} minutes`)), Scheduler.RUN_TIMEOUT_MS);
            timer.unref();
          }),
        ]).finally(() => {
          if (timer !== undefined) clearTimeout(timer);
        });
      };
      if (job.builtin) {
        const run = this.runners.builtin[job.builtin];
        if (!run) throw new Error(`unknown built-in job "${job.builtin}"`);
        output = settle(await timed(run(job, { force })));
      } else if (job.command) {
        const sandbox = this.runners.commandSandbox?.();
        const rawTimeout = job.timeoutMinutes;
        const validTimeout = typeof rawTimeout === "number" && Number.isFinite(rawTimeout) ? rawTimeout : 10;
        const minutes = Math.min(Math.max(validTimeout, 1), Scheduler.MAX_COMMAND_MINUTES);
        if (rawTimeout !== undefined && (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout))) {
          this.log.warn("schedule timeout invalid; using default", { id: job.id, asked: rawTimeout, applied: minutes });
        } else if (validTimeout > Scheduler.MAX_COMMAND_MINUTES) {
          this.log.warn("schedule timeout clamped", { id: job.id, asked: rawTimeout, applied: minutes });
        }
        const rawGrace = job.stopGraceSeconds;
        const stopGraceMs = typeof rawGrace === "number" && Number.isFinite(rawGrace) && rawGrace >= 0
          ? Math.min(rawGrace, Scheduler.MAX_STOP_GRACE_SECONDS) * 1000
          : undefined;
        if (rawGrace !== undefined && (typeof rawGrace !== "number" || !Number.isFinite(rawGrace) || rawGrace < 0)) {
          this.log.warn("schedule stop grace invalid; using default", { id: job.id, asked: rawGrace });
        } else if (rawGrace !== undefined && rawGrace > Scheduler.MAX_STOP_GRACE_SECONDS) {
          this.log.warn("schedule stop grace clamped", { id: job.id, asked: rawGrace, applied: Scheduler.MAX_STOP_GRACE_SECONDS });
        }
        output = await runCommand(job.command, minutes * 60_000, this.children,
          sandbox && job.unsandboxed === true ? outsideSandbox(sandbox) : sandbox,
          (pid) => this.childGrace.set(pid, { id: job.id, name: job.name, graceMs: stopGraceMs }));
      } else if (job.prompt) {
        const gate = force ? undefined : await this.checkGate(job);
        if (gate?.skip) {
          skipped = true;
          output = "";
        } else {
          output = settle(await timed(this.runners.prompt(job)));
          if (gate?.fingerprint !== undefined) { job.gateFingerprint = gate.fingerprint; job.gateRunAt = startedAt; }
        }
      } else {
        throw new Error("job has neither prompt, command nor builtin");
      }
      if (this.stopping && !job.post && this.signaledOnStop.has(job.id)) {
        // A checkpointed command job handled SIGTERM cleanly and exited 0 during a planned stop:
        // record it as interrupted so it resumes automatically when the new gateway starts.
        this.markInterrupted(job);
        output = "";
        this.log.info("schedule paused for restart; it resumes at the next start", { id: job.id, name: job.name });
      } else if (job.command && isActiveOwnerSkip(output)) {
        // Mutual exclusion skipped this run because another pass still owns the lock: record separately,
        // suppress chat delivery, never erase prior failure or delivery errors, and keep one-off / recovery
        // retries alive with a bounded lock retry instead of silently dropping them.
        skippedActiveOwner = true;
        output = "";
        if (prevStatus === "error" || (prevFailureStreak ?? 0) > 0 || prevError || prevDeliveryError) {
          job.lastStatus = prevStatus === "error" ? "error" : "ok";
          job.lastError = prevError;
          job.lastDeliveryError = prevDeliveryError;
          job.failureStreak = prevFailureStreak;
        } else {
          job.lastStatus = "ok";
        }
        if ((wasErrorRetry || wasLockRetry || /^once\s/i.test(job.when)) && (job.lockRetries ?? 0) < Scheduler.LOCK_RETRIES) {
          job.lockRetries = (job.lockRetries ?? 0) + 1;
          lockRetryAt = Date.now() + Scheduler.LOCK_RETRY_MS;
        }
        job.netRetries = undefined;
        job.resumed = undefined;
        job.resumeCount = undefined;
        job.plannedResumes = undefined;
        this.log.info("schedule skipped: another run owns the lock", { id: job.id, name: job.name, ...(lockRetryAt ? { lockRetry: `${job.lockRetries}/${Scheduler.LOCK_RETRIES}` } : {}) });
      } else {
        job.lastStatus = "ok";
        job.lastError = undefined;
        job.lastDeliveryError = undefined;
        job.failureStreak = undefined;
        job.netRetries = undefined;
        job.errorRetries = undefined;
        job.errorRetryAt = undefined;
        job.lockRetries = undefined;
    job.lockRetryAt = undefined;
        job.resumed = undefined;
        job.resumeCount = undefined;
        job.plannedResumes = undefined;
        if (wasErrorRetry) this.log.info("schedule recovered after automatic retry", { id: job.id, name: job.name });
      }
    } catch (e) {
      // A failed model run still spent tokens; its runner attaches the usage to the error.
      const spent = (e as { usage?: unknown }).usage;
      if (spent && typeof spent === "object") settle({ text: "", ...(spent as RunUsage) });
      if (this.stopping && !job.post) {
        // The gateway is shutting down: this run was cut short, it did not fail. No failure is delivered.
        this.markInterrupted(job);
        output = "";
        this.log.info("schedule interrupted by a restart; it runs again at the next start", { id: job.id, name: job.name });
      } else if (!job.post && !job.command && isNetworkLoss((e as Error).message) && (job.netRetries ?? 0) < Scheduler.NET_RETRIES) {
        job.lockRetries = undefined;
    job.lockRetryAt = undefined;
        // This machine lost the network (every remote model fails alike, so the fallback chain cannot help): not a failure
        // of the job. It is recorded as interrupted (not a failure for UltraTerm or the waste check), retried soon, and
        // nothing is delivered; only repeated loss is reported. Command jobs are excluded: their output is arbitrary text.
        job.netRetries = (job.netRetries ?? 0) + 1;
        job.lastStatus = "interrupted";
        job.lastError = `network unavailable; retrying shortly (${job.netRetries}/${Scheduler.NET_RETRIES}): ${(e as Error).message.slice(0, 300)}`;
        netRetryAt = Date.now() + Scheduler.NET_RETRY_MS;
        job.netRetryAt = netRetryAt;
        output = "";
        this.log.warn("schedule lost the network; retrying soon", { id: job.id, name: job.name, attempt: job.netRetries, error: (e as Error).message.slice(0, 200) });
      } else if (!job.post && job.command && exitCodeOf((e as Error).message) === Scheduler.DEFER_EXIT_CODE) {
        // The command stopped itself to yield: not a failure, nothing delivered, tried again later. An earlier failure
        // stays on record until a run really succeeds.
        deferred = true;
        output = "";
        if (prevStatus === "error" || (prevFailureStreak ?? 0) > 0 || prevError || prevDeliveryError) {
          job.lastStatus = prevStatus === "error" ? "error" : "ok";
          job.lastError = prevError;
          job.lastDeliveryError = prevDeliveryError;
          job.failureStreak = prevFailureStreak;
        } else {
          job.lastStatus = "ok";
          job.lastError = undefined;
        }
        job.resumed = undefined;
        job.resumeCount = undefined;
        job.plannedResumes = undefined;
        job.netRetries = undefined;
        job.errorRetries = undefined;
        job.errorRetryAt = undefined;
        job.lockRetries = undefined;
        job.lockRetryAt = undefined;
        this.scheduleDefer(job, Date.now());
        this.log.info("schedule deferred (exit 75)", { id: job.id, name: job.name, retryAt: new Date(job.deferRetryAt!).toISOString() });
      } else if (job.command && progressExit(job, (e as Error).message)) {
        job.lockRetries = undefined;
    job.lockRetryAt = undefined;
        // The operator listed this exit code as "made progress, more left" (waste.progressExitCodes): not a failure.
        job.netRetries = undefined;
        job.errorRetries = undefined;
        job.errorRetryAt = undefined;
        job.failureStreak = undefined;
        job.lastDeliveryError = undefined;
        job.lastStatus = "ok";
        job.lastError = undefined;
        job.resumed = undefined;
        job.resumeCount = undefined;
        job.plannedResumes = undefined;
        progressCode = exitCodeOf((e as Error).message);
        output = "";
        this.log.info("schedule made progress and stopped on purpose", { id: job.id, name: job.name, exitCode: progressCode });
      } else {
        job.netRetries = undefined;
        job.lockRetries = undefined;
    job.lockRetryAt = undefined;
        job.lastStatus = "error";
        job.failureStreak = (job.failureStreak ?? 0) + 1;
        const durationMs = Math.max(0, Date.now() - startedAt);
        const kind = job.post ? "post" : job.builtin ? "builtin" : job.command ? "command" : "prompt";
        const errMsg = formatFailureMessage(e);
        job.lastError = errMsg.slice(0, 500);
        job.resumed = undefined;
        job.resumeCount = undefined;
        job.plannedResumes = undefined;
        if (e instanceof CommandFailureError) {
          failureExitCode = e.exitCode;
          failureSignal = e.signal;
          failureTimedOut = e.timedOut;
        } else {
          failureExitCode = job.command ? exitCodeOf(job.lastError) : undefined;
          failureTimedOut = /\btimed out\b|\bno result after\b/i.test(job.lastError);
        }
        failureErrorLog = this.logScheduleFailure(job, {
          kind,
          phase: "run",
          startedAt,
          durationMs,
          error: e,
          message: errMsg,
          exitCode: failureExitCode,
          signal: failureSignal,
          timedOut: failureTimedOut,
        });
        if (job.post && (e as { final?: boolean }).final) job.noRetry = true;
        if (!job.post && !job.builtin && !job.noRetry && (job.errorRetries ?? 0) < Scheduler.ERROR_RETRIES) {
          job.errorRetries = (job.errorRetries ?? 0) + 1;
          errorRetryAt = Date.now() + Scheduler.ERROR_RETRY_MS * job.errorRetries;
          this.log.info("schedule failed; queued automatic retry once healthy", { id: job.id, name: job.name, attempt: job.errorRetries, maxAttempts: Scheduler.ERROR_RETRIES });
        }
        // Housekeeping built-ins (not scheduled posts, whose failure the operator must see): a failure stays in the log, lastStatus and lastError for status, /schedules
        // and doctor, but it is never pushed into the operator's chat. A built-in's successful output is unchanged.
        // An automatic retry that fails for the same cause has nothing new to say: the first run already reported it.
        const known = wasErrorRetry && errorSignature(prevError, 500) === errorSignature(job.lastError, 500);
        output = (job.builtin && !job.post) || known ? "" : `Schedule "${job.name}" failed: ${job.lastError}`;
        this.log.error("schedule failed", {
          id: job.id,
          name: job.name,
          kind,
          durationMs,
          failureStreak: job.failureStreak,
          ...(failureExitCode !== undefined ? { exitCode: failureExitCode } : {}),
          ...(failureSignal ? { signal: failureSignal } : {}),
          ...(failureTimedOut ? { timedOut: true } : {}),
          error: job.lastError,
          ...(failureErrorLog ? { errorLog: failureErrorLog } : {}),
        });
      }
    } finally {
      job.activeRetry = undefined;
      this.running.delete(job.id);
      for (const pid of this.childGrace.keys()) if (!this.children.has(pid)) this.childGrace.delete(pid);
      try {
        job.nextRunAt = this.next(job, Date.now());
      } catch {
        job.nextRunAt = undefined;
      }
      if (netRetryAt !== undefined && (job.nextRunAt === undefined || netRetryAt < job.nextRunAt)) job.nextRunAt = netRetryAt;
      if (netRetryAt !== undefined) job.netRetryAt = job.nextRunAt; // the wait ends at whichever came first
      if (lockRetryAt !== undefined && (job.nextRunAt === undefined || lockRetryAt < job.nextRunAt)) job.nextRunAt = lockRetryAt;
      if (lockRetryAt !== undefined) job.lockRetryAt = job.nextRunAt;
      if (errorRetryAt !== undefined && (job.nextRunAt === undefined || errorRetryAt < job.nextRunAt)) job.nextRunAt = errorRetryAt;
      if (errorRetryAt !== undefined) job.errorRetryAt = job.nextRunAt;
      if (deferred) job.nextRunAt = job.deferRetryAt;
      if (/^once\s/i.test(job.when) && job.nextRunAt === undefined && job.lastStatus !== "interrupted") job.enabled = false;
      if (job.post && job.lastStatus === "error" && job.nextRunAt !== undefined) output += ` It will retry in ${Scheduler.POST_RETRY_MS / 60_000} min, resuming from the profile check; a part already live is not posted again.`;
      try { this.save(); } catch (e) { this.log.error("cannot save schedules", { error: (e as Error).message }); }
    }
    // A run that answered only with a silence marker ("[SILENT]", "NO_REPLY", "HEARTBEAT_OK", optionally with trailing
    // punctuation) has nothing to say: it is never delivered, whether or not the job set onlyIfOutput.
    const silent = isSilentReply(output);
    const skip = job.deliver === "none" || silent || (job.onlyIfOutput && job.lastStatus === "ok" && !output.trim());
    if (silent && job.lastStatus === "ok") this.log.info("schedule finished silently", { id: job.id, name: job.name });
    // The failure was reported, so a retry that works and has nothing to say itself still closes it.
    const recovered = wasErrorRetry && job.lastStatus === "ok" && !job.builtin && !skipped && !skippedActiveOwner && !deferred && job.deliver !== "none"
      && (skip || !output.trim());
    const message = recovered ? `Schedule "${job.name}" worked on its automatic retry.` : skip ? "" : output;
    if (message.trim()) {
      await this.runners.deliver(job, message).catch((e) => {
        const deliveryMsg = formatFailureMessage(e);
        job.lastDeliveryError = deliveryMsg.slice(0, 500);
        job.lastError = `ran, but delivery failed: ${deliveryMsg}`.slice(0, 500);
        const kind = job.post ? "post" : job.builtin ? "builtin" : job.command ? "command" : "prompt";
        const errorLog = this.logScheduleFailure(job, {
          kind,
          phase: "delivery",
          startedAt,
          durationMs: Math.max(0, Date.now() - startedAt),
          error: e,
          message: job.lastError,
        });
        this.log.error("schedule delivery failed", {
          id: job.id,
          name: job.name,
          kind,
          error: deliveryMsg,
          ...(errorLog ? { errorLog } : {}),
        });
        try { this.save(); } catch {}
      });
    }
    // A yield (exit 75) is recorded as a gate skip: never a failure or waste, and it claims the run's log line.
    if (skipped || deferred) { this.recordGateSkip(job, startedAt); return; }
    if (skippedActiveOwner) { this.recordActiveOwnerSkip(job, startedAt); return; }
    this.recordRun(job, {
      startedAt,
      output,
      usage,
      progressCode,
      exitCode: failureExitCode,
      signal: failureSignal,
      timedOut: failureTimedOut || undefined,
      errorLog: failureErrorLog,
    }); // on success `output` is the run's own text (a failure is not hashed)
    // Cheap (reads the bounded history, no model call): a schedule that keeps wasting runs is raised as a blocker, once.
    // Not while stopping: a run a restart cut short says nothing about its schedule, and the process is about to exit.
    if (!this.stopping) this.checkWaste();
  }

  /** Persist full diagnostic details of every failed schedule run or delivery so failures can always be debugged with their cause. */
  private logScheduleFailure(job: Job, info: {
    kind: string;
    phase: "run" | "delivery";
    startedAt: number;
    durationMs: number;
    error: unknown;
    message: string;
    exitCode?: number;
    signal?: string;
    timedOut?: boolean;
  }): string | undefined {
    try {
      mkdirSync(join(this.errorLogFile, ".."), { recursive: true, mode: 0o700 });
      if ((statSync(this.errorLogFile, { throwIfNoEntry: false })?.size ?? 0) > Scheduler.ERROR_LOG_MAX_BYTES) {
        renameSync(this.errorLogFile, `${this.errorLogFile}.1`);
      }
      const now = new Date();
      const stamp = `${now.toISOString().slice(0, 10)} ${now.toISOString().slice(11, 19)},${String(now.getUTCMilliseconds()).padStart(3, "0")}`;
      const lines: string[] = [
        `${stamp} ERROR [schedule:${job.id}] ${job.name} (${info.kind}, ${info.phase}): ${info.message.replace(/\s+/g, " ").trim()}`,
        `  when: ${job.when} | duration_ms: ${info.durationMs} | failure_streak: ${job.failureStreak ?? 0}`,
      ];
      if (info.exitCode !== undefined || info.signal || info.timedOut) {
        const parts: string[] = [];
        if (info.exitCode !== undefined) parts.push(`exit_code: ${info.exitCode}`);
        if (info.signal) parts.push(`signal: ${info.signal}`);
        if (info.timedOut) parts.push("timed_out: true");
        lines.push(`  ${parts.join(" | ")}`);
      }
      if (job.command) lines.push(`  command: ${job.command.replace(/\s+/g, " ").trim().slice(0, 500)}`);
      if (info.error instanceof CommandFailureError) {
        const stderr = info.error.stderr.trim();
        const stdout = info.error.stdout.trim();
        if (stderr) {
          lines.push("  stderr:");
          for (const l of stderr.slice(-16_000).split(/\r?\n/)) lines.push(`    ${l}`);
        }
        if (stdout) {
          lines.push("  stdout:");
          for (const l of stdout.slice(-8_000).split(/\r?\n/)) lines.push(`    ${l}`);
        }
        if (!stderr && !stdout) lines.push("  output: (none)");
      } else if (info.error instanceof Error && info.error.stack) {
        lines.push("  stack:");
        for (const l of info.error.stack.slice(0, 4_000).split(/\r?\n/)) lines.push(`    ${l}`);
      }
      appendFileSync(this.errorLogFile, `${lines.join("\n")}\n`, { mode: 0o600 });
      return this.errorLogFile;
    } catch (e) {
      this.log.warn("cannot write schedule failure log", { id: job.id, error: (e as Error).message });
      return undefined;
    }
  }

  /** One history record per finished run: status, outcome, output hash, exit code and usage, never the output itself. */
  private recordRun(job: Job, o: {
    startedAt: number;
    output: string;
    usage: RunUsage;
    progressCode?: number;
    exitCode?: number;
    signal?: string;
    timedOut?: boolean;
    errorLog?: string;
  }): void {
    try {
      const status = job.lastStatus === "error" ? "error" : job.lastStatus === "interrupted" ? "interrupted" : "ok";
      const text = o.output.trim();
      // A model run that replied with nothing (or a silence marker) did nothing worth saying. A command or built-in that
      // succeeds quietly may still have done its work (a sync prints only on failure): its usefulness is unknown. So is a
      // reply delivered nowhere (deliver "none"): nobody reads it, the job's value is in what its tools did.
      const outcome: RunRecord["outcome"] = o.progressCode !== undefined ? "changed"
        : status === "error" ? "failed"
        : status === "interrupted" ? undefined
        : isSilentReply(text) ? "no-op"
        : !text ? (job.prompt && !job.builtin && !job.command ? "no-op" : undefined)
        : job.deliver === "none" ? undefined
        : "changed";
      const error = status !== "ok" ? job.lastError : undefined;
      const exitCode = o.progressCode ?? o.exitCode ?? (job.command && status === "error" ? exitCodeOf(error) : undefined);
      const rec: RunRecord = {
        at: o.startedAt, endedAt: Date.now(), id: job.id, name: job.name, status,
        ...(outcome ? { outcome } : {}),
        ...(status === "ok" ? { outputHash: outputHash(text), outputChars: text.length } : {}),
        ...(error ? { error } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(status === "error" && o.signal ? { signal: o.signal } : {}),
        ...(status === "error" && o.timedOut ? { timedOut: true } : {}),
        ...(status === "error" && o.errorLog ? { errorLog: o.errorLog } : {}),
        ...(o.usage.tokensIn !== undefined ? { tokensIn: o.usage.tokensIn } : {}),
        ...(o.usage.tokensOut !== undefined ? { tokensOut: o.usage.tokensOut } : {}),
        ...(o.usage.cost !== undefined ? { cost: o.usage.cost } : {}),
      };
      this.history.append(rec);
    } catch (e) {
      this.log.warn("cannot record schedule run history", { id: job.id, error: (e as Error).message });
    }
  }

  /** Sets when a deferred job is tried again: after its retry delay, or at its next slot when that is sooner. */
  private scheduleDefer(job: Job, now: number): void {
    const asked = job.deferUnless?.retryMinutes;
    const minutes = typeof asked === "number" && Number.isFinite(asked) ? asked : Scheduler.DEFAULT_DEFER_RETRY_MINUTES;
    let at = now + Math.round(Math.min(Math.max(minutes, 1), 720) * 60_000);
    try {
      const slot = this.next(job, now);
      if (slot !== undefined && slot > now && slot < at) at = slot; // a passed one-off time is not a slot
    } catch { /* bad timing: the retry delay alone applies */ }
    job.deferRetryAt = at;
    job.nextRunAt = at;
  }

  /**
   * The schedule's `deferUnless` check: true lets the run start. Fails closed: any other exit, a timeout or a check that
   * cannot start defers the job and changes nothing but its next try.
   */
  private async passesDeferGate(job: Job, source: string, manual: boolean): Promise<boolean> {
    const gate = job.deferUnless!;
    let detail: string | undefined;
    this.probing.add(job.id);
    try {
      if (typeof gate.command !== "string" || !gate.command.trim()) throw new Error("deferUnless.command must be a non-empty string");
      const sandbox = this.runners.commandSandbox?.();
      await runCommand(gate.command, Scheduler.DEFER_PROBE_TIMEOUT_MS, this.children,
        sandbox && gate.unsandboxed === true ? outsideSandbox(sandbox) : sandbox);
    } catch (e) {
      detail = (e as Error).message.slice(0, 300);
    } finally {
      this.probing.delete(job.id);
    }
    const takenOver = this.superseded.delete(job.id);
    // Stopped, draining or removed while the check ran: the job stays due as it was.
    if (this.stopping || this.draining || !this.jobs.includes(job)) return false;
    // A forced run took over, or the schedule was paused meanwhile (a manual run still goes): change nothing.
    if (takenOver || this.running.has(job.id) || (!job.enabled && !manual)) return false;
    if (detail === undefined) { job.deferRetryAt = undefined; return true; }
    this.scheduleDefer(job, Date.now());
    this.log.info("schedule deferred by gate", { id: job.id, name: job.name, source, retryAt: new Date(job.deferRetryAt!).toISOString(), detail });
    try { this.save(); } catch (e) { this.log.error("cannot save schedules", { error: (e as Error).message }); }
    return false;
  }

  /**
   * The schedule's `skipUnless` gate: skip when the fingerprint is unchanged since the last real run and that run is
   * younger than maxSkipMinutes. A gate that fails, times out or prints nothing never skips (logged with its cause).
   */
  private async checkGate(job: Job): Promise<{ skip: boolean; fingerprint?: string } | undefined> {
    const gate = job.skipUnless;
    if (!gate || typeof gate.command !== "string" || !gate.command.trim()) return undefined;
    const sandbox = this.runners.commandSandbox?.();
    let printed: string;
    try {
      printed = await runCommand(gate.command, Scheduler.GATE_TIMEOUT_MS, this.children,
        sandbox && gate.unsandboxed === true ? outsideSandbox(sandbox) : sandbox);
    } catch (e) {
      this.log.warn("schedule gate failed; running the job", { id: job.id, error: (e as Error).message.slice(0, 300) });
      return undefined;
    }
    if (!printed.trim()) {
      this.log.warn("schedule gate printed nothing; running the job", { id: job.id });
      return undefined;
    }
    const fingerprint = outputHash(printed.trim());
    const maxMs = (typeof gate.maxSkipMinutes === "number" && Number.isFinite(gate.maxSkipMinutes) && gate.maxSkipMinutes >= 1 ? gate.maxSkipMinutes : Scheduler.GATE_MAX_SKIP_MINUTES) * 60_000;
    const fresh = job.gateRunAt !== undefined && Date.now() - job.gateRunAt < maxMs;
    const skip = fresh && job.gateFingerprint === fingerprint;
    if (skip) this.log.info("schedule skipped: nothing changed since its last run", { id: job.id, name: job.name });
    return { skip, fingerprint };
  }

  private recordGateSkip(job: Job, at: number): void {
    try {
      this.history.append({ at, endedAt: Date.now(), id: job.id, name: job.name, status: "ok", kind: "gate-skip" });
    } catch (e) {
      this.log.warn("cannot record schedule run history", { id: job.id, error: (e as Error).message });
    }
  }

  /** A command exited 0 because another active pass already held its lock: no new work ran. */
  private recordActiveOwnerSkip(job: Job, at: number): void {
    try {
      this.history.append({ at, endedAt: Date.now(), id: job.id, name: job.name, status: "ok", kind: "skipped-active-owner" });
    } catch (e) {
      this.log.warn("cannot record schedule run history", { id: job.id, error: (e as Error).message });
    }
  }

  /** A slot that arrived while the previous run was still going: the schedule runs faster than its work finishes. */
  private recordOverlapSkip(job: Job, at: number): void {
    try {
      this.history.append({ at, id: job.id, name: job.name, status: "ok", kind: "overlap-skip" });
    } catch (e) {
      this.log.warn("cannot record schedule run history", { id: job.id, error: (e as Error).message });
    }
  }

  /**
   * Flags wasteful schedules from the recorded history and raises each new finding as a blocker: one message per
   * schedule in the home chat (runners.notify) and a log line. A finding already raised stays quiet until it materially
   * changes (WasteJournal). It never pauses or removes a schedule: the blocker carries a recommendation.
   */
  checkWaste(opts: { days?: number; now?: number } = {}): WasteReport | undefined {
    if (this.passive || this.wasteBusy) return undefined;
    this.wasteBusy = true;
    try {
      const now = opts.now ?? Date.now();
      const days = opts.days ?? 7;
      const runs = this.history.read(now - days * 86_400_000);
      const report = analyzeWaste(runs, this.jobs, { ...opts, now, days });
      const bySchedule = new Map<string, WasteFinding[]>();
      for (const f of this.wasteJournal.fresh(report.findings, { now })) bySchedule.set(f.scheduleId, [...(bySchedule.get(f.scheduleId) ?? []), f]);
      for (const [id, found] of bySchedule) {
        this.log.warn("schedule waste blocker", { id, rules: found.map((f) => f.rule).join(","), evidence: found.map((f) => f.evidence).join(" | ") });
        // A Telegram hiccup is queued and retried by the outbox; a rejection here is a setup problem (no home chat), so
        // the blocker stays in the log rather than being raised again after every run.
        this.runners.notify?.(blockerText(found)).catch((e) => this.log.warn("schedule waste blocker not delivered", { id, error: (e as Error).message }));
      }
      return report;
    } catch (e) {
      this.log.warn("schedule waste check failed", { error: (e as Error).message });
      return undefined;
    } finally {
      this.wasteBusy = false;
    }
  }
}

const POSIX_EXIT_SIGNALS: Record<number, string> = {
  129: "SIGHUP",
  130: "SIGINT",
  131: "SIGQUIT",
  134: "SIGABRT",
  137: "SIGKILL",
  139: "SIGSEGV",
  141: "SIGPIPE",
  143: "SIGTERM",
};

/** POSIX signal name for shell exit codes 128+N (e.g. 143 -> SIGTERM), or undefined. */
export function signalNameForExit(code: number | undefined): string | undefined {
  return typeof code === "number" ? POSIX_EXIT_SIGNALS[code] : undefined;
}

/** Always returns a non-empty cause string for any thrown value. */
export function formatFailureMessage(error: unknown): string {
  if (error instanceof Error) {
    const msg = error.message.trim();
    if (msg) return msg;
    return error.name ? `${error.name} (no error message reported)` : "unknown schedule error (no message reported)";
  }
  const text = String(error ?? "").trim();
  return text || "unknown schedule error (no message reported)";
}

/**
 * Extract a concise, high-signal failure summary from captured stderr/stdout.
 * Prefers stderr over stdout and always preserves the final non-empty error line intact (so tracebacks
 * never cut off right before the actual exception like FileNotFoundError).
 */
export function summarizeFailureOutput(stderr: string, stdout: string, maxChars = 360): string {
  const source = stderr.trim() || stdout.trim();
  if (!source) return "";
  const lines = source.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
  if (!lines.length) return "";
  const tail = lines.slice(-6);
  const joined = tail.join("\n");
  if (joined.length <= maxChars) return joined;
  const last = tail[tail.length - 1]!.trim();
  if (last.length >= maxChars) return last.slice(0, maxChars);
  const kept = [last];
  let budget = maxChars - last.length;
  for (let i = tail.length - 2; i >= 0; i--) {
    const line = tail[i]!.trim();
    if (line.length + 1 <= budget) {
      kept.unshift(line);
      budget -= line.length + 1;
    } else {
      break;
    }
  }
  return kept.join("\n");
}

export class CommandFailureError extends Error {
  readonly exitCode?: number;
  readonly signal?: string;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
  constructor(message: string, details: { exitCode?: number; signal?: string; timedOut?: boolean; durationMs: number; stdout: string; stderr: string }) {
    super(message);
    this.name = "CommandFailureError";
    this.exitCode = details.exitCode;
    this.signal = details.signal;
    this.timedOut = !!details.timedOut;
    this.durationMs = details.durationMs;
    this.stdout = details.stdout;
    this.stderr = details.stderr;
  }
}

/** How a command schedule runs: inside the agent's shell sandbox, or (`operatorEnv`) outside it when the operator said so. */
export interface CommandSandbox { wrap: (argv: string[]) => string[]; env: Record<string, string>; operatorEnv?: Record<string, string>; cwd?: string }
const outsideSandbox = (s: CommandSandbox): CommandSandbox => ({ ...s, wrap: (argv) => argv, env: s.operatorEnv ?? s.env });

export function runCommand(command: string, timeoutMs: number, groups?: Set<number>, sandbox?: { wrap: (argv: string[]) => string[]; env: Record<string, string>; cwd?: string }, onSpawn?: (pid: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!sandbox) return reject(new Error("command schedules run only in the gateway, where they run inside the shell sandbox"));
    const ms = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10 * 60_000;
    const startedAt = Date.now();
    const argv = sandbox.wrap(["/bin/bash", "-lc", command]);
    const child = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "pipe", "pipe"], detached: true, env: sandbox.env, cwd: sandbox.cwd });
    if (child.pid) { groups?.add(child.pid); onSpawn?.(child.pid); }
    child.on("exit", () => child.pid && groups?.delete(child.pid));
    let combined = "";
    let stdout = "";
    let stderr = "";
    const capCombined = (text: string) => { if (combined.length < 200_000) combined += text; };
    const capStdout = (text: string) => { if (stdout.length < 200_000) stdout += text; capCombined(text); };
    const capStderr = (text: string) => { if (stderr.length < 200_000) stderr += text; capCombined(text); };
    // Decoded as a stream: a letter or emoji cut in two between reads must not reach the operator as replacement chars.
    child.stdout.setEncoding("utf8").on("data", capStdout);
    child.stderr.setEncoding("utf8").on("data", capStderr);
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { process.kill(-child.pid!, "SIGTERM"); } catch {}
      killTimer = setTimeout(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch {} }, 5_000);
      killTimer.unref();
      const tail = summarizeFailureOutput(stderr, stdout, 300);
      reject(new CommandFailureError(`command timed out after ${ms / 1000}s${tail ? `: ${tail}` : ""}`, {
        timedOut: true,
        signal: "SIGTERM",
        durationMs: Math.max(0, Date.now() - startedAt),
        stdout,
        stderr,
      }));
    }, ms);
    timer.unref();
    const clearTimers = () => { clearTimeout(timer); if (killTimer) clearTimeout(killTimer); };
    child.on("error", (e) => {
      clearTimers();
      if (settled) return;
      settled = true;
      reject(e);
    });
    child.on("close", (code, signal) => {
      clearTimers();
      if (settled) return;
      settled = true;
      if (code === 0) resolve(combined.replace(/^[ \t\n]+|[ \t\n]+$/g, ""));
      else {
        const inferredSignal = signal ?? (typeof code === "number" ? signalNameForExit(code) : undefined);
        const head = code === null
          ? `killed by signal ${signal ?? "unknown"}`
          : `exit ${code}${inferredSignal ? ` (${inferredSignal})` : ""}`;
        const summary = summarizeFailureOutput(stderr, stdout, 360);
        const message = `${head}${summary ? `: ${summary}` : ": no output"}`;
        reject(new CommandFailureError(message, {
          exitCode: code ?? undefined,
          signal: inferredSignal,
          durationMs: Math.max(0, Date.now() - startedAt),
          stdout,
          stderr,
        }));
      }
    });
  });
}

/** The failure says this machine could not reach the network (DNS lookup, refused/reset/unreachable connection), not
 *  that a provider refused the work. Loopback refusals are a local server being down and are handled by the router. */
const NETWORK_LOSS = /\b(?:ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN|ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)\b|getaddrinfo/;
const LOOPBACK = /(?:^|[^\w.])(?:127\.\d+\.\d+\.\d+|localhost)(?![\w.])|(?:^|[^\w:])\[?::1\]?(?=$|[^\w:]|:\d)/i;
export function isNetworkLoss(message: string | undefined): boolean {
  return typeof message === "string" && NETWORK_LOSS.test(message) && !LOOPBACK.test(message);
}

/** A command job's exit code that its schedule lists in waste.progressExitCodes ("made progress, more left"). */
function progressExit(job: Job, message: string): boolean {
  const code = exitCodeOf(message);
  return code !== undefined && Array.isArray(job.waste?.progressExitCodes) && job.waste!.progressExitCodes!.includes(code);
}

/** Exact single-line lock-holder skip protocol from a mutual-exclusion wrapper (never matches ordinary output). */
const ACTIVE_OWNER_SKIP_RE = /^(?:SKIPPED_ACTIVE_OWNER(?:\s*[:(][^\n]*)?|(?:[A-Za-z][A-Za-z0-9 _-]{0,30}\s+)?skipped:\s+another\s+run\s+(?:\(pid\s+\d+\)\s+is\s+still\s+(?:going|running)|is\s+(?:starting\s+up\s+and\s+holds|taking\s+over)\s+the\s+lock|took\s+the\s+lock\s+first)\.?)$/i;
export function isActiveOwnerSkip(output: string): boolean {
  const raw = String(output ?? "");
  if (raw.includes("\r")) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\n")) return false;
  return ACTIVE_OWNER_SKIP_RE.test(trimmed);
}

/**
 * Whether a schedule is genuinely in an automatic retry state: either waiting in error/lock backoff
 * or freshly running an automatic retry pass (never a manual run, normal scheduled run, or healthy
 * long-running pass past ACTIVE_RETRY_WINDOW_MS).
 */
export function isJobRetrying(job: Job, now = Date.now()): boolean {
  if (!job.enabled || job.lastDeliveryError) return false;
  if (job.lastStatus === "running") {
    if (!job.activeRetry) return false;
    if (typeof job.lastRunAt === "number" && now - job.lastRunAt >= Scheduler.ACTIVE_RETRY_WINDOW_MS) return false;
    return (job.failureStreak ?? 0) > 0;
  }
  if (job.lastStatus === "error") {
    const retryAt = typeof job.errorRetryAt === "number"
      ? job.errorRetryAt
      : (typeof job.lockRetryAt === "number" ? job.lockRetryAt : undefined);
    if (retryAt === undefined) return false;
    return now - retryAt <= Scheduler.ACTIVE_RETRY_WINDOW_MS;
  }
  return false;
}
