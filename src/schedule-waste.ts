// Schedule waste: reads recorded run history and flags a schedule that keeps failing the same way, keeps spending model
// tokens on runs with nothing to show, cannot finish before its next slot, duplicates another schedule, or spends more per
// day than its useful runs justify. It only reports: a flagged schedule is never paused or removed here.
//
// History is one JSON line per run in CARL_HOME/state/schedule-runs.jsonl (bounded: the newest records are kept). Older
// runs can be derived from the gateway log, so the audit has something to read on day one. A run cut short by a restart
// is "interrupted": it is never a failure, a no-op or a cost of its own.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nextRun, parseSchedule, type Schedule } from "./cron.ts";
import type { Job } from "./scheduler.ts";

export type RunStatus = "ok" | "error" | "interrupted";
/** What a run produced: new output ("changed"), nothing or the same output again ("no-op"), or a failure. */
export type RunOutcome = "changed" | "no-op" | "failed";

export interface RunRecord {
  /** Epoch ms the run started. */
  at: number;
  /** Epoch ms the run ended, when known. */
  endedAt?: number;
  id: string;
  name?: string;
  status: RunStatus;
  /**
   * "run" (default); "overlap-skip": a slot that arrived while the previous run was still going; "gate-skip": the
   * schedule's skipUnless gate found nothing changed, so no model ran (free, never waste).
   */
  kind?: "run" | "overlap-skip" | "gate-skip" | "skipped-active-owner";
  /** Unset when the run's usefulness cannot be told (a command that succeeds quietly, a log line without output). */
  outcome?: RunOutcome;
  /** Hash of the run's output, so identical output is recognised across runs. */
  outputHash?: string;
  outputChars?: number;
  error?: string;
  /** A command job's exit code, when it failed with one. */
  exitCode?: number;
  /** POSIX signal name when a command was terminated by a signal (e.g. SIGTERM, SIGKILL). */
  signal?: string;
  /** True when a command or runner failed due to timeout. */
  timedOut?: boolean;
  /** Path to the detailed failure log file where stdout/stderr/stack were recorded. */
  errorLog?: string;
  /** Model tokens the run spent: input and output, cache reads excluded. */
  tokensIn?: number;
  tokensOut?: number;
  cost?: number;
}

/** What a job runner may return besides its text: the usage the model call reported. */
export interface RunUsage { tokensIn?: number; tokensOut?: number; cost?: number }
export type RunResult = { text: string } & RunUsage;

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** The output hash kept in history: short, stable, and never the output itself. */
export function outputHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** A failure's cause with the variable parts blanked, so repeats of the same cause group together. */
export function errorSignature(error: string | undefined, maxLength = 120): string | undefined {
  if (!error?.trim()) return undefined;
  const s = error.trim().toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}[t ][\d:.]+z?/g, "<time>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "<id>")
    .replace(/\b[0-9a-f]{8,}\b/g, "<hex>")
    .replace(/\b\d+(?:\.\d+)?\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();
  return s.slice(0, maxLength) || undefined;
}

/** A command job's exit code from its error text ("exit 3: ..."), as runCommand words it. */
export function exitCodeOf(error: string | undefined): number | undefined {
  const m = error?.match(/^exit (\d{1,3})\b/);
  return m ? Number(m[1]) : undefined;
}

/** The error text of a run a stop or restart cut short (this version's and the ones before it). */
export const INTERRUPTED_ERROR = /^(?:stopped|aborted|interrupted by (?:a )?restart\b)/i;

/** One record, validated: a damaged line is dropped (never guessed at), and a partial one keeps what it has. */
/** A record that is not a run: a passed-over slot or a gate skip. */
const isSkip = (r: RunRecord): boolean => r.kind === "overlap-skip" || r.kind === "gate-skip" || r.kind === "skipped-active-owner";

function parseRecord(raw: unknown): RunRecord | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !r.id || !isCount(r.at)) return undefined;
  const status: RunStatus = r.status === "error" || r.status === "interrupted" ? r.status : "ok";
  const rec: RunRecord = { at: r.at, id: r.id, status };
  if (typeof r.name === "string" && r.name) rec.name = r.name;
  if (r.kind === "overlap-skip" || r.kind === "gate-skip" || r.kind === "skipped-active-owner") rec.kind = r.kind;
  if (isCount(r.endedAt)) rec.endedAt = r.endedAt;
  if (r.outcome === "changed" || r.outcome === "no-op" || r.outcome === "failed") rec.outcome = r.outcome;
  if (typeof r.outputHash === "string" && /^[0-9a-f]{4,64}$/.test(r.outputHash)) rec.outputHash = r.outputHash;
  if (isCount(r.outputChars)) rec.outputChars = r.outputChars;
  if (typeof r.error === "string" && r.error) rec.error = r.error.slice(0, 500);
  if (Number.isInteger(r.exitCode) && isCount(r.exitCode)) rec.exitCode = r.exitCode;
  if (typeof r.signal === "string" && r.signal) rec.signal = r.signal.slice(0, 32);
  if (r.timedOut === true) rec.timedOut = true;
  if (typeof r.errorLog === "string" && r.errorLog) rec.errorLog = r.errorLog.slice(0, 500);
  if (isCount(r.tokensIn)) rec.tokensIn = r.tokensIn;
  if (isCount(r.tokensOut)) rec.tokensOut = r.tokensOut;
  if (isCount(r.cost)) rec.cost = r.cost;
  return rec;
}

/** Bounded run history: one JSON line per run, trimmed to the newest records so it never grows without end. */
export class RunHistory {
  /** Kept records; older runs are dropped. */
  static readonly MAX_RECORDS = 4000;
  /** Kept bytes; a record-heavy history is trimmed by size too. */
  static readonly MAX_BYTES = 2 * 1024 * 1024;
  readonly file: string;
  private readonly maxRecords: number;
  private readonly maxBytes: number;
  /** Lines in the file as of the last count; undefined until counted (counting reads the file, so it is not done per append). */
  private lines?: number;
  constructor(home: string, opts: { maxRecords?: number; maxBytes?: number } = {}) {
    this.file = join(home, "state", "schedule-runs.jsonl");
    this.maxRecords = opts.maxRecords ?? RunHistory.MAX_RECORDS;
    this.maxBytes = opts.maxBytes ?? RunHistory.MAX_BYTES;
  }

  /** Add one run. A write failure is the caller's to report; it never fails a run. */
  append(rec: RunRecord): void {
    mkdirSync(join(this.file, ".."), { recursive: true, mode: 0o700 });
    appendFileSync(this.file, `${JSON.stringify(rec)}\n`, { mode: 0o600 });
    if (this.lines !== undefined) this.lines++;
    this.trim();
  }

  /** Records at or after `sinceMs`, oldest first. Damaged lines are skipped. */
  read(sinceMs = 0): RunRecord[] {
    let text: string;
    try { text = readFileSync(this.file, "utf8"); } catch { return []; }
    const out: RunRecord[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let raw: unknown;
      try { raw = JSON.parse(line); } catch { continue; }
      const rec = parseRecord(raw);
      if (rec && rec.at >= sinceMs) out.push(rec);
    }
    return out.sort((a, b) => a.at - b.at);
  }

  /** Keep only the newest records when the file is over its limits (atomic: a reader never sees half a file). */
  trim(): void {
    let size = 0;
    try { size = statSync(this.file).size; } catch { return; }
    if (size <= this.maxBytes && this.lines !== undefined && this.lines <= this.maxRecords) return;
    const all = readFileSync(this.file, "utf8").split("\n").filter(Boolean);
    this.lines = all.length;
    if (size <= this.maxBytes && all.length <= this.maxRecords) return;
    const lines = all.slice(-this.maxRecords);
    const kept: string[] = [];
    let bytes = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      const n = Buffer.byteLength(lines[i]) + 1;
      if (bytes + n > this.maxBytes) break;
      kept.unshift(lines[i]);
      bytes += n;
    }
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, kept.length ? `${kept.join("\n")}\n` : "", { mode: 0o600 });
    renameSync(tmp, this.file);
    this.lines = kept.length;
  }
}

/**
 * Runs derived from the gateway log, for history recorded before the run file existed. Only what the log says is kept:
 * a run cut short by a stop or restart is "interrupted"; a run with no closing line (a command job that succeeded
 * quietly) is "ok" with no outcome; a model run's outcome is known only when it finished silently.
 */
export function runsFromGatewayLog(logFile: string, sinceMs = 0): RunRecord[] {
  return runsFromGatewayLogs([logFile], sinceMs);
}

/** Reconstruct runs across rotated gateway log files (oldest first) without splitting runs across rotation boundaries. */
export function runsFromGatewayLogs(logFiles: string[], sinceMs = 0): RunRecord[] {
  const out: RunRecord[] = [];
  const open = new Map<string, RunRecord>();
  /** The last run closed per id, so a closing line that follows ("schedule failed" after "run settled") can add to it. */
  const closed = new Map<string, RunRecord>();
  let stopping = false;
  const close = (id: string, patch: Partial<RunRecord>) => {
    const rec = open.get(id);
    if (!rec) return undefined;
    open.delete(id);
    const done = { ...rec, ...patch };
    out.push(done);
    closed.set(id, done);
    return done;
  };
  const interrupt = (rec: RunRecord, at: number, error = "interrupted by restart") => {
    rec.status = "interrupted";
    delete rec.outcome;
    rec.error ??= error;
    rec.endedAt ??= at;
  };
  for (const logFile of logFiles) {
    let text: string;
    try { text = readFileSync(logFile, "utf8"); } catch { continue; }
    for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let e: Record<string, any>;
    try { e = JSON.parse(line); } catch { continue; }
    const at = Date.parse(e.at);
    if (!Number.isFinite(at)) continue;
    const id = typeof e.id === "string" ? e.id : undefined;
    if (e.msg === "carl stopping") { stopping = true; continue; }
    if (e.msg === "carl starting") {
      // A new process: what the old one left open either ended quietly (a command job) or was cut off; the lines below
      // ("interrupted by a restart: running it again") say which. Until then it is a run with no known end.
      stopping = false;
      for (const k of [...open.keys()]) close(k, {});
      continue;
    }
    if (at < sinceMs) continue;
    if (e.msg === "schedule started" && id) {
      close(id, {}); // a start with no closing line before the next one: the earlier run ended as far as the log knows
      open.set(id, { at, id, ...(typeof e.name === "string" ? { name: e.name } : {}), status: "ok" });
    } else if (e.msg === "schedule interrupted by a restart; it runs again at the next start" && id) {
      // The stopping gateway's own word on a run it cut short.
      const rec = close(id, {});
      if (rec) interrupt(rec, at);
    } else if (e.msg === "schedule interrupted by a restart: running it again" && id) {
      // A starting gateway found the job marked running. It counts only for a run the restart closed above: a run still
      // open means no gateway started since it began (an older CLI wrote this line by mistake), and it keeps running.
      const rec = closed.get(id);
      if (!open.has(id) && rec && rec.endedAt === undefined && rec.status === "ok") interrupt(rec, at);
    } else if (e.msg === "schedule failed" && id) {
      const error = typeof e.error === "string" ? e.error : undefined;
      const prior = closed.get(id);
      // A model run logs "run settled" first and "schedule failed" right after: one run, and this line has its cause.
      const rec = open.get(id)
        ? close(id, { status: "error", endedAt: at, outcome: "failed" })
        : prior && prior.status !== "ok" && prior.endedAt !== undefined && at - prior.endedAt < 60_000 ? prior : undefined;
      if (!rec) continue;
      if (error) { rec.error = error.slice(0, 500); const code = exitCodeOf(error); if (code !== undefined) rec.exitCode = code; }
      if (stopping || (error && INTERRUPTED_ERROR.test(error))) interrupt(rec, at, error);
    } else if (e.msg === "run settled" && typeof e.key === "string" && e.key.startsWith("schedule:")) {
      const sid = e.key.slice("schedule:".length);
      const usage = { ...(isCount(e.in) ? { tokensIn: e.in } : {}), ...(isCount(e.out) ? { tokensOut: e.out } : {}) };
      const rec = e.ok === false
        ? close(sid, { status: "error", endedAt: at, outcome: "failed", ...usage, ...(typeof e.error === "string" ? { error: e.error.slice(0, 500) } : {}) })
        : close(sid, { status: "ok", endedAt: at, ...(e.silent === true ? { outcome: "no-op" as const } : {}), ...usage });
      if (rec && rec.status === "error" && (stopping || (rec.error && INTERRUPTED_ERROR.test(rec.error)))) interrupt(rec, at, rec.error);
    } else if (e.msg === "schedule skipped: another run owns the lock" && id) {
      close(id, { status: "ok", endedAt: at, kind: "skipped-active-owner" });
    } else if (e.msg === "schedule finished silently" && id) {
      const rec = closed.get(id);
      if (rec && rec.status === "ok") rec.outcome = "no-op";
    }
    }
  }
  for (const id of [...open.keys()]) close(id, {});
  return out.sort((a, b) => a.at - b.at);
}

/** Log files oldest first (a rotated log before the current one). */
export function gatewayLogFiles(home: string): string[] {
  const dir = join(home, "logs");
  return [join(dir, "carl.log.1"), join(dir, "carl.log")].filter((f) => existsSync(f));
}

/** How far apart a recorded run's start and its log line's time may be and still be the same run. */
const SAME_RUN_MS = 15_000;

/** History from the file plus runs derived from the gateway log; a run in both is kept once, from the file. */
export function collectRuns(home: string, sinceMs: number, history = new RunHistory(home)): RunRecord[] {
  const recorded = history.read(sinceMs);
  const starts = new Map<string, number[]>();
  // Every recorded run that logged "schedule started" (including gate-skip and skipped-active-owner)
  // suppresses the matching gateway-log entry so a skipped run is never resurrected as a real "ok" run.
  // Only overlap-skip (which never logs "schedule started") stays excluded from dedupe starts.
  for (const rec of recorded) if (rec.kind !== "overlap-skip") starts.set(rec.id, [...(starts.get(rec.id) ?? []), rec.at]);
  const all = [...recorded];
  for (const rec of runsFromGatewayLogs(gatewayLogFiles(home), sinceMs)) {
    if ((starts.get(rec.id) ?? []).some((at) => Math.abs(at - rec.at) <= SAME_RUN_MS)) continue;
    all.push(rec);
  }
  return all.sort((a, b) => a.at - b.at);
}

export type WasteRule = "repeat-failure" | "repeat-no-op" | "overlap" | "duplicate" | "cost";

/** Thresholds; every one can be set per schedule in its `waste` object. */
export interface WasteThresholds {
  /** Failures in a row with the same cause, up to the latest run (default 3). */
  failureStreak: number;
  /** No-op runs in a row, up to the latest run (default 6)... */
  noopStreak: number;
  /** ...that together spent at least this many tokens (default 200000) or costPerUseful in cost: a no-op that costs nothing is not waste. */
  noopTokens: number;
  /** Below this many tokens per day a schedule's spend is never a blocker (default 1000000). */
  dailyTokens: number;
  /** Above the daily floor, tokens per useful run that make it wasteful (default 250000). */
  tokensPerUseful: number;
  /** The same two for reported cost, in the provider's currency (defaults 2 per day, 0.5 per useful run). */
  dailyCost: number;
  costPerUseful: number;
  /** Runs still going when their next slot came (default 3)... */
  overlapMin: number;
  /** ...and at least this share of the runs (default 0.25): one slow run is not a cadence problem. */
  overlapShare: number;
}

export const WASTE_DEFAULTS: WasteThresholds = {
  failureStreak: 3, noopStreak: 6, noopTokens: 200_000, dailyTokens: 1_000_000, tokensPerUseful: 250_000,
  dailyCost: 2, costPerUseful: 0.5, overlapMin: 3, overlapShare: 0.25,
};

/** A schedule's own `waste` settings in schedules.json (operator-set; the agent's schedule tool cannot set them). */
export type ScheduleWasteSettings = Partial<WasteThresholds> & {
  /** Never flag this schedule (its runs are still recorded). */
  off?: boolean;
  /** Exit codes that mean the run made progress and stopped on purpose with more left: not a failure. */
  progressExitCodes?: number[];
};

const THRESHOLD_KEYS = Object.keys(WASTE_DEFAULTS) as (keyof WasteThresholds)[];

/** Why a `waste` value is unusable, or undefined when it is fine (absent counts as fine). */
export function wasteSettingsProblem(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return 'must be an object, e.g. {"off": true} or {"progressExitCodes": [3]}';
  for (const [k, v] of Object.entries(value)) {
    if (k === "off") { if (typeof v !== "boolean") return "off must be true or false"; continue; }
    if (k === "progressExitCodes") {
      if (!Array.isArray(v) || v.some((c) => !Number.isInteger(c) || c < 1 || c > 255)) return "progressExitCodes must be a list of exit codes from 1 to 255";
      continue;
    }
    if (!(THRESHOLD_KEYS as string[]).includes(k)) return `unknown setting "${k}" (known: off, progressExitCodes, ${THRESHOLD_KEYS.join(", ")})`;
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || (k === "overlapShare" && v > 1)) return `${k} must be a positive number${k === "overlapShare" ? " up to 1" : ""}`;
  }
  return undefined;
}

export interface WasteOptions extends Partial<WasteThresholds> {
  /** Lookback window in days (default 7). */
  days?: number;
  now?: number;
  /** When the history starts (default: the earliest run given); spend per day is never counted from before it. */
  coverageStart?: number;
}

export interface WasteFinding {
  scheduleId: string;
  name?: string;
  rule: WasteRule;
  /** What was seen: run counts, timestamps, tokens or cost. */
  evidence: string;
  /** The concrete thing to do about it. */
  recommendation: string;
  /** Stable while the cause stays the same: the dedupe key for raising it once. */
  key: string;
  /** How bad it is, on the rule's own scale: the finding is raised again only when this at least doubles. */
  level: number;
  duplicatesOf?: string[];
  tokens?: number;
  cost?: number;
}

/** A rule that could not judge a schedule, and why (missing data is stated, never silently ignored). */
export interface WasteSkipped { scheduleId: string; rule: WasteRule | "all"; reason: string }

/** What the window holds for one schedule, for the audit. */
export interface ScheduleStats {
  runs: number; ok: number; failed: number; interrupted: number; progress: number; changed: number; noop: number;
  tokens: number; cost: number; spanDays: number; tokensPerDay: number; runsPerDay: number;
}

export interface WasteReport {
  windowDays: number;
  since: number;
  now: number;
  schedules: number;
  runs: number;
  findings: WasteFinding[];
  skipped: WasteSkipped[];
  stats: Record<string, ScheduleStats>;
  /** Ids with runs in the window that no current schedule has (removed or renamed): not judged. */
  ignored: { id: string; runs: number }[];
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/:\d{2}\.\d{3}Z$/, "Z");
const day = 86_400_000;
const fmt = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : String(Math.round(n)));

/** The interval a job's timing means, in ms (undefined for a one-off or an unreadable timing). */
export function cadenceMs(job: Job, now = Date.now()): number | undefined {
  if (/^once\s/i.test(job.when)) return undefined;
  try {
    const s = parseSchedule(job.when);
    if (s.kind === "every") return s.ms;
    const a = nextRun(s, now);
    return nextRun(s, a) - a;
  } catch { return undefined; }
}

/** What a schedule does, for spotting two schedules doing the same work. */
export function workSignature(job: Job): string {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  if (job.command) return `command:${norm(job.command)}`;
  if (job.builtin) return `builtin:${job.builtin}`;
  if (job.prompt) return `prompt:${norm(job.prompt)}`;
  return `none:${job.id}`;
}

/** A schedule's settings, validated: an unusable `waste` object is ignored (and said so by the caller). */
function settingsOf(job: Job | undefined): ScheduleWasteSettings {
  const w = (job as { waste?: unknown } | undefined)?.waste;
  return w !== undefined && !wasteSettingsProblem(w) ? (w as ScheduleWasteSettings) : {};
}

/** A run as the rules see it: a restart's cut and a documented progress exit are not failures. */
function normalise(rec: RunRecord, progress: Set<number>): RunRecord & { progress?: boolean } {
  if (rec.status === "interrupted" || (rec.status === "error" && rec.error && INTERRUPTED_ERROR.test(rec.error))) {
    return { ...rec, status: "interrupted", outcome: undefined };
  }
  const code = rec.exitCode ?? exitCodeOf(rec.error);
  if ((rec.status === "error" || rec.status === "ok") && code !== undefined && progress.has(code)) return { ...rec, status: "ok", outcome: "changed", progress: true };
  return rec;
}

/** Each run's outcome in order: identical output to the last run with output is a no-op even when the run said "changed". */
function outcomeSeries(list: RunRecord[]): (RunOutcome | undefined)[] {
  const out: (RunOutcome | undefined)[] = [];
  let lastHash: string | undefined;
  for (const rec of list) {
    if (rec.status === "interrupted") { out.push(undefined); continue; }
    if (rec.status === "error" || rec.outcome === "failed") out.push("failed");
    else if (rec.outcome === "no-op") out.push("no-op");
    else if (rec.outputHash && rec.outputChars && lastHash === rec.outputHash) out.push("no-op");
    else out.push(rec.outcome);
    if (rec.outputHash && rec.outputChars) lastHash = rec.outputHash;
  }
  return out;
}

const spent = (r: RunRecord) => (r.tokensIn ?? 0) + (r.tokensOut ?? 0);

/** Flags wasteful schedules from recorded runs. Pure: it reads runs and job definitions, and changes nothing. */
export function analyzeWaste(runs: RunRecord[], jobs: Job[], opts: WasteOptions = {}): WasteReport {
  const now = opts.now ?? Date.now();
  const windowDays = opts.days ?? 7;
  const since = now - windowDays * day;
  const base: WasteThresholds = { ...WASTE_DEFAULTS };
  for (const k of THRESHOLD_KEYS) if (typeof opts[k] === "number") base[k] = opts[k]!;
  const inWindow = runs.filter((r) => r.at >= since && r.at <= now);
  const coverageStart = Math.max(since, opts.coverageStart ?? (inWindow.length ? inWindow[0].at : now));
  const byId = new Map<string, RunRecord[]>();
  for (const r of inWindow) byId.set(r.id, [...(byId.get(r.id) ?? []), r]);
  const jobById = new Map(jobs.map((j) => [j.id, j]));
  const findings: WasteFinding[] = [];
  const skipped: WasteSkipped[] = [];
  const ignored: { id: string; runs: number }[] = [];
  const stats: Record<string, ScheduleStats> = {};

  for (const [id, all] of byId) {
    all.sort((a, b) => a.at - b.at);
    const job = jobById.get(id);
    // History outlives a schedule: a removed one is not judged, and not raised as a blocker either.
    if (!job && jobs.length) { ignored.push({ id, runs: all.filter((r) => !isSkip(r)).length }); continue; }
    const name = job?.name ?? all.find((r) => r.name)?.name;
    const raw = (job as { waste?: unknown } | undefined)?.waste;
    const problem = wasteSettingsProblem(raw);
    if (problem) skipped.push({ scheduleId: id, rule: "all", reason: `its "waste" settings are ignored: ${problem}` });
    const own = settingsOf(job);
    const o: WasteThresholds = { ...base };
    for (const k of THRESHOLD_KEYS) if (typeof own[k] === "number") o[k] = own[k]!;
    const progress = new Set(own.progressExitCodes ?? []);
    const skips = all.filter((r) => r.kind === "overlap-skip");
    const list = all.filter((r) => !isSkip(r)).map((r) => normalise(r, progress));
    const outcomes = outcomeSeries(list);
    // A run a restart cut short is not the schedule's waste: it is left out of the spend as well as the streaks.
    const counted = list.filter((r) => r.status !== "interrupted");
    const withSpend = counted.filter((r) => r.tokensIn !== undefined || r.tokensOut !== undefined || r.cost !== undefined);
    const tokens = counted.reduce((n, r) => n + spent(r), 0);
    const cost = counted.reduce((n, r) => n + (r.cost ?? 0), 0);
    const created = job?.createdAt ? Date.parse(job.createdAt) : NaN;
    const spanDays = Math.max(1, (now - Math.max(coverageStart, Number.isFinite(created) ? created : 0, since)) / day);
    stats[id] = {
      runs: list.length,
      ok: list.filter((r) => r.status === "ok" && !r.progress).length,
      failed: outcomes.filter((x) => x === "failed").length,
      interrupted: list.filter((r) => r.status === "interrupted").length,
      progress: list.filter((r) => r.progress).length,
      changed: outcomes.filter((x) => x === "changed").length,
      noop: outcomes.filter((x) => x === "no-op").length,
      tokens, cost, spanDays,
      tokensPerDay: tokens / spanDays,
      runsPerDay: list.length / spanDays,
    };
    if (own.off) { skipped.push({ scheduleId: id, rule: "all", reason: 'waste checks are off for it ("waste": {"off": true})' }); continue; }
    if (job && (job.post || /^once\s/i.test(job.when))) { skipped.push({ scheduleId: id, rule: "all", reason: "a one-off schedule does not repeat" }); continue; }
    const judged = list.map((r, i) => ({ r, outcome: outcomes[i] })).filter((x) => x.r.status !== "interrupted");

    // (a) the same failure again and again, up to now: retrying a broken job only burns runs. A streak that a later
    // success ended is history, not a blocker.
    const failures = judged.filter((x) => x.outcome === "failed");
    if (failures.length) {
      let streak = 0, sig: string | undefined, first = 0, last = 0, tok = 0;
      for (let i = judged.length - 1; i >= 0 && judged[i].outcome === "failed"; i--) {
        const s = errorSignature(judged[i].r.error);
        if (!s || (sig !== undefined && s !== sig)) break;
        sig = s; streak++; first = judged[i].r.at; last ||= judged[i].r.at; tok += spent(judged[i].r);
      }
      if (sig && streak >= o.failureStreak) {
        findings.push({
          scheduleId: id, name, rule: "repeat-failure", key: `${id}|repeat-failure|${outputHash(sig)}`, level: 1,
          evidence: `the last ${streak} runs failed with the same cause "${sig}" (${iso(first)} to ${iso(last)})${tok ? `, ${fmt(tok)} tokens spent` : ""}`,
          recommendation: `Fix the cause, or pause it until it is fixed: "${sig}" will not clear by retrying.${judged[judged.length - 1].r.exitCode !== undefined ? ` If exit ${judged[judged.length - 1].r.exitCode} means the run made progress and stopped on purpose, list it in the schedule's "waste": {"progressExitCodes": [...]}.` : ""}`,
        });
      } else if (failures.some((x) => !x.r.error)) {
        skipped.push({ scheduleId: id, rule: "repeat-failure", reason: `${failures.filter((x) => !x.r.error).length} failed run(s) record no error text` });
      }
    }

    // (b) model runs with nothing to show, up to now. Only spend makes a no-op waste: a quiet check that costs
    // nothing is what a check is for.
    if (!withSpend.length) {
      if (job?.prompt) skipped.push({ scheduleId: id, rule: "repeat-no-op", reason: "its runs record no tokens or cost" });
    } else {
      let streak = 0, tok = 0, money = 0, first = 0, last = 0;
      for (let i = judged.length - 1; i >= 0 && judged[i].outcome === "no-op"; i--) {
        streak++; tok += spent(judged[i].r); money += judged[i].r.cost ?? 0; first = judged[i].r.at; last ||= judged[i].r.at;
      }
      if (streak >= o.noopStreak && (tok >= o.noopTokens || money >= o.costPerUseful)) {
        findings.push({
          scheduleId: id, name, rule: "repeat-no-op", key: `${id}|repeat-no-op`, level: 1, tokens: tok, cost: money,
          evidence: `the last ${streak} runs had nothing to show (${iso(first)} to ${iso(last)}) and spent ${fmt(tok)} tokens${money ? `, ${money.toFixed(2)} cost` : ""}`,
          recommendation: "Lower the cadence to how often there is something to do, or trigger it on the event it waits for; a check that keeps finding nothing can run far less often.",
        });
      } else if (!judged.some((x) => x.outcome === "changed" || x.outcome === "no-op")) {
        skipped.push({ scheduleId: id, rule: "repeat-no-op", reason: "its runs record no outcome (the gateway log has none for a model run that replied)" });
      }
    }

    // (c) runs that cannot finish before the next slot: real overlap (a run started before the previous one ended),
    // or a large share of runs still going when their next slot came (that slot is skipped).
    let concurrent = 0, firstOverlap: number | undefined;
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1];
      if (prev.endedAt !== undefined && list[i].at < prev.endedAt - 1_000) { concurrent++; firstOverlap ??= list[i].at; }
    }
    let schedule: ReturnType<typeof parseSchedule> | undefined;
    try { if (job && !/^once\s/i.test(job.when)) schedule = parseSchedule(job.when); } catch { /* an unreadable timing has no slots */ }
    const long = new Set<number>();
    let longest = 0;
    const SLOT_MATCH_MS = 15 * 60_000;
    const isNearScheduleSlot = (sched: Schedule, at: number): boolean => {
      if (sched.kind === "every") return true;
      try {
        let slot = nextRun(sched, at - SLOT_MATCH_MS - 1_000);
        for (let step = 0; step < 4 && slot <= at + 5_000; step++) {
          if (at - slot <= SLOT_MATCH_MS && slot - at <= 5_000) return true;
          slot = nextRun(sched, slot);
        }
      } catch { /* never fires */ }
      return false;
    };
    list.forEach((r, i) => {
      const end = r.endedAt;
      if (end !== undefined && r.status !== "interrupted" && schedule) {
        try {
          const nextSlot = nextRun(schedule, r.at);
          if (nextSlot < end) {
            const slotAfter = nextRun(schedule, nextSlot);
            const slotGap = slotAfter - nextSlot;
            // Historical runs from an earlier schedule (e.g. 0 4 * * * moved to 0 6 * * *) do not start near a
            // slot of the current cron expression; only flag them if they exceed a full slot cadence.
            if (end - r.at >= slotGap || isNearScheduleSlot(schedule, r.at)) {
              long.add(i);
              longest = Math.max(longest, end - r.at);
            }
          }
        } catch { /* never fires */ }
      }
      const until = end ?? list[i + 1]?.at ?? now;
      if (skips.some((s) => s.at >= r.at && s.at <= until)) long.add(i);
    });
    const share = list.length ? long.size / list.length : 0;
    if (concurrent > 0 || (long.size >= o.overlapMin && share >= o.overlapShare)) {
      const parts = [
        ...(long.size ? [`${long.size} of ${list.length} runs were still going when the next slot came (${Math.round(share * 100)}%${longest ? `, longest ${Math.round(longest / 60_000)} min` : ""}), so that slot was skipped`] : []),
        ...(concurrent ? [`${concurrent} run(s) started before the previous one ended, first at ${iso(firstOverlap!)}`] : []),
      ];
      findings.push({
        scheduleId: id, name, rule: "overlap", key: `${id}|overlap`, level: Math.max(share, concurrent ? 1 : 0),
        evidence: `${job ? `timing ${job.when}; ` : ""}${parts.join("; ")}`,
        recommendation: "Lower the cadence or cut the run's work: a schedule that cannot finish before its next slot only queues pressure.",
      });
    }

    // (d) spend per day against what it achieves. Below the daily floor spend is never a blocker; above it, the spend
    // has to show useful runs (or it is flagged with its usefulness unknown, so the operator can confirm it).
    if (withSpend.length) {
      const perDay = tokens / spanDays, costPerDay = cost / spanDays;
      const useful = stats[id].changed; // a documented progress exit counts as useful (normalise made it "changed")
      const known = judged.filter((x) => x.outcome === "changed" || x.outcome === "no-op").length;
      const unknown = known < Math.max(1, judged.length / 2);
      const perUseful = useful ? tokens / useful : Infinity, costPerUseful = useful ? cost / useful : Infinity;
      const overTokens = perDay >= o.dailyTokens && (unknown || perUseful >= o.tokensPerUseful);
      const overCost = cost > 0 && costPerDay >= o.dailyCost && (unknown || costPerUseful >= o.costPerUseful);
      if (overTokens || overCost) {
        const sorted = withSpend.map(spent).sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
        const runsPerDay = list.length / spanDays;
        findings.push({
          scheduleId: id, name, rule: "cost", key: `${id}|cost`, level: overTokens ? perDay / o.dailyTokens : costPerDay / o.dailyCost, tokens, cost,
          evidence: `${fmt(perDay)} tokens/day${cost > 0 ? ` (${costPerDay.toFixed(2)} cost/day)` : ""}: ${fmt(tokens)} tokens over ${counted.length} runs in ${spanDays.toFixed(1)} days, ${runsPerDay.toFixed(1)} runs/day at a median ${fmt(median)} tokens each; ${unknown ? "no run records whether it was useful" : `${useful} useful run(s)${useful ? `, ${fmt(perUseful)} tokens each` : ""}`} (floor ${fmt(o.dailyTokens)}/day${unknown ? "" : `, ${fmt(o.tokensPerUseful)} per useful run`})`,
          recommendation: `Lower the cadence toward how often a run is useful${!unknown && useful ? ` (about ${(useful / spanDays).toFixed(1)}/day against ${runsPerDay.toFixed(1)} runs/day)` : ""}, use a cheaper model or a shorter prompt, or give it a "skipUnless" gate (a free command printing a fingerprint of what it acts on) so unchanged runs skip the model.${unknown ? " Have it reply with a silence marker such as [SILENT] when a run changes nothing, so its useful runs can be counted." : ""} If the spend is worth it, raise its "waste": {"dailyTokens": ...}.`,
        });
      }
    } else if (job?.prompt) {
      skipped.push({ scheduleId: id, rule: "cost", reason: "its runs record no tokens or cost" });
    }
  }

  // (e) duplication: two enabled schedules doing the same work.
  const bySignature = new Map<string, Job[]>();
  for (const job of jobs) {
    if (!job.enabled || job.post || settingsOf(job).off) continue;
    const sig = workSignature(job);
    bySignature.set(sig, [...(bySignature.get(sig) ?? []), job]);
  }
  for (const [sig, group] of bySignature) {
    if (group.length < 2) continue;
    for (const job of group) {
      const others = group.filter((j) => j.id !== job.id);
      findings.push({
        scheduleId: job.id, name: job.name, rule: "duplicate", key: `${job.id}|duplicate|${outputHash(sig)}`, level: 1,
        duplicatesOf: others.map((j) => j.id),
        evidence: `same work as ${others.map((j) => `${j.id} (${j.name}, ${j.when})`).join(", ")}; this one runs ${job.when}`,
        recommendation: "Merge them into one schedule (one timing can list several hours), or change one so it does something different.",
      });
    }
  }

  findings.sort((a, b) => a.scheduleId.localeCompare(b.scheduleId) || a.rule.localeCompare(b.rule));
  return { windowDays, since, now, schedules: jobs.length, runs: inWindow.filter((r) => !isSkip(r)).length, findings, skipped, stats, ignored };
}

/** One blocker message per schedule: what was seen, what to do, and that nothing was changed. */
export function blockerText(findings: WasteFinding[]): string {
  const f = findings[0];
  const lines = [`**Schedule blocker: ${f.name ?? f.scheduleId}** (${f.scheduleId})`];
  for (const x of findings) lines.push(`[${x.rule}] ${x.evidence}`, `Recommended: ${x.recommendation}`);
  lines.push(`Nothing was paused or removed: it keeps running until you decide. \`carl schedules audit\` shows every schedule.`);
  return lines.join("\n");
}

interface JournalEntry { at: number; level: number; seen: number }

/**
 * Remembers which blockers were raised, so a finding is raised once and again only when it materially changes: a new
 * cause is a new key, and a level at least twice the one raised (spend per day doubled, say) raises it again. A finding
 * that has been gone for `clearAfterDays` is forgotten, so it is raised again if it comes back later.
 */
export class WasteJournal {
  /** Entry count limit: the oldest entries are dropped. */
  static readonly MAX_ENTRIES = 500;
  static readonly SEEN_WRITE_MS = 3_600_000;
  readonly file: string;
  constructor(home: string) {
    this.file = join(home, "state", "schedule-waste.json");
  }
  read(): Record<string, JournalEntry> {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8"));
      const raised = raw?.raised;
      if (!raised || typeof raised !== "object") return {};
      const out: Record<string, JournalEntry> = {};
      for (const [k, v] of Object.entries(raised as Record<string, any>)) {
        if (isCount(v?.at)) out[k] = { at: v.at, level: isCount(v.level) ? v.level : 1, seen: isCount(v.seen) ? v.seen : v.at };
      }
      return out;
    } catch { return {}; }
  }
  private write(raised: Record<string, JournalEntry>): void {
    const entries = Object.entries(raised).sort((a, b) => a[1].seen - b[1].seen).slice(-WasteJournal.MAX_ENTRIES);
    mkdirSync(join(this.file, ".."), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify({ raised: Object.fromEntries(entries) }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
  }
  /** Findings to raise now; they are recorded as raised. */
  fresh(findings: WasteFinding[], opts: { now?: number; clearAfterDays?: number } = {}): WasteFinding[] {
    const now = opts.now ?? Date.now();
    const clearAfter = (opts.clearAfterDays ?? 7) * day;
    const raised = this.read();
    let dirty = false;
    const out: WasteFinding[] = [];
    const present = new Set<string>();
    for (const f of findings) {
      present.add(f.key);
      const e = raised[f.key];
      if (!e || f.level >= e.level * 2) {
        raised[f.key] = { at: now, level: f.level, seen: now };
        out.push(f);
        dirty = true;
      } else if (now - e.seen >= WasteJournal.SEEN_WRITE_MS) {
        e.seen = now;
        dirty = true;
      }
    }
    for (const [k, e] of Object.entries(raised)) {
      if (!present.has(k) && now - e.seen >= clearAfter) { delete raised[k]; dirty = true; }
    }
    if (dirty) this.write(raised);
    return out;
  }
}

const VERDICT: Record<WasteRule, "WASTEFUL" | "UNNECESSARY"> = {
  "repeat-failure": "WASTEFUL",
  "repeat-no-op": "WASTEFUL",
  overlap: "WASTEFUL",
  cost: "WASTEFUL",
  duplicate: "UNNECESSARY",
};

export interface AuditRow {
  id: string; name: string; when: string; verdict: "OK" | "WASTEFUL" | "UNNECESSARY";
  stats?: ScheduleStats; findings: WasteFinding[]; findingsText: string[];
}

/** One row per known schedule (findings fold into their schedule's verdict). */
export function auditRows(report: WasteReport, jobs: Job[]): AuditRow[] {
  const known = new Map(jobs.map((j) => [j.id, j]));
  for (const f of report.findings) if (!known.has(f.scheduleId)) known.set(f.scheduleId, { id: f.scheduleId, name: f.name ?? f.scheduleId, when: "?" } as Job);
  return [...known.values()].map((j) => {
    const findings = report.findings.filter((f) => f.scheduleId === j.id);
    const verdict: AuditRow["verdict"] = !findings.length ? "OK" : findings.every((f) => VERDICT[f.rule] === "UNNECESSARY") ? "UNNECESSARY" : "WASTEFUL";
    return {
      id: j.id, name: j.name ?? j.id, when: j.when, verdict, stats: report.stats[j.id], findings,
      findingsText: findings.map((f) => `${f.rule}: ${f.evidence} -> ${f.recommendation}`),
    };
  }).sort((a, b) => (a.verdict === "OK" ? 1 : 0) - (b.verdict === "OK" ? 1 : 0) || a.id.localeCompare(b.id));
}

/** A plain-text audit for the terminal. */
export function formatWasteReport(report: WasteReport, jobs: Job[]): string {
  const rows = auditRows(report, jobs);
  const out = [`Schedule waste audit: last ${report.windowDays} day(s) (since ${iso(report.since)}), ${report.schedules} schedule(s), ${report.runs} run(s)`];
  for (const row of rows) {
    const s = row.stats;
    const summary = s
      ? `${s.runs} runs: ${s.ok} ok, ${s.failed} failed, ${s.interrupted} interrupted (restart or network)${s.progress ? `, ${s.progress} progress exits` : ""}${s.tokens ? `; ${fmt(s.tokens)} tokens (${fmt(s.tokensPerDay)}/day)` : ""}`
      : "no runs in the window";
    out.push(`${row.verdict.padEnd(11)} ${row.id}  ${row.name}  [${row.when}]  ${summary}`);
    for (const f of row.findings) out.push(`            ${f.rule}: ${f.evidence}`, `            fix: ${f.recommendation}`);
  }
  const skipped = new Map<string, string[]>();
  for (const s of report.skipped) skipped.set(s.scheduleId, [...(skipped.get(s.scheduleId) ?? []), `${s.rule} (${s.reason})`]);
  if (skipped.size) {
    out.push("", "Not checked:");
    for (const [id, reasons] of skipped) out.push(`  ${id}: ${reasons.join(", ")}`);
  }
  if (report.ignored.length) out.push("", "Runs with no current schedule (not judged):", ...report.ignored.map((i) => `  ${i.id}: ${i.runs} run(s)`));
  return out.join("\n");
}
