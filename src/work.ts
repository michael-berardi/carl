// Work module: people in a team group ask Carl to turn their requests into queued work. Off unless `work` is set in
// carl.json and a group has `work: {project}`. The agent calls work_queue; Carl runs the operator's fixed command
// (argv from carl.json, no shell) with the request as JSON on stdin. The agent cannot change what runs or where the
// work reports back: the chat comes from the conversation, the project from the group's config.
// With `work.stopCommand` the agent also gets work_stop, which halts the group's queued or running work through the operator's
// second fixed command; without it a request to stop is answered honestly (there is no tool), never by queueing more work.
import { defineTool, type ToolDefinition } from "./tool-types.ts";
import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CarlConfig } from "./config.ts";
import { readableScope } from "./group-archive.ts";
import { isSilentReply } from "./reply-text.ts";

export interface WorkRequest {
  chat: number;
  project: string;
  title: string;
  request: string;
  messageIds: number[];
  requestedBy: string;
  /** Absolute paths of files Carl saved for these messages (attachments). */
  files: string[];
}

/** Files Carl saved for the given messages: `<home>/media/<chat>-<id>-*`, regular files only, sorted by name. */
export function filesForMessages(home: string, chat: number, ids: number[]): string[] {
  const dir = join(home, "media");
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  const prefixes = ids.map((id) => `${chat}-${id}-`);
  return names
    .filter((n) => prefixes.some((p) => n.startsWith(p)))
    .sort()
    .map((n) => join(dir, n))
    .filter((f) => { try { return lstatSync(f).isFile(); } catch { return false; } });
}

export class WorkLedger {
  private readonly home: string;
  constructor(home: string) { this.home = home; }
  private file(chat: number) {
    return join(this.home, "groups", String(chat), "work.json");
  }
  /** Highest group message id already turned into queued work, if any. */
  lastQueued(chat: number): number | undefined {
    try {
      const id = JSON.parse(readFileSync(this.file(chat), "utf8"))?.lastQueuedId;
      return Number.isSafeInteger(id) ? id : undefined;
    } catch { return undefined; }
  }
  /** Jobs Carl queued for this group, oldest first: its own record of what work_queue returned. */
  jobs(chat: number): { job: string; ids: number[]; at: string }[] {
    try {
      const jobs = JSON.parse(readFileSync(this.file(chat), "utf8"))?.jobs;
      return Array.isArray(jobs) ? jobs.filter((j) => j && typeof j === "object").map((j) => ({ ...j, ids: Array.isArray(j.ids) ? j.ids : [] })) : [];
    } catch { return []; }
  }
  markQueued(chat: number, ids: number[], job: string): void {
    const f = this.file(chat);
    mkdirSync(join(this.home, "groups", String(chat)), { recursive: true, mode: 0o700 });
    let cur: { lastQueuedId?: unknown; jobs?: unknown } = {};
    try { cur = JSON.parse(readFileSync(f, "utf8")) ?? {}; } catch { /* first */ }
    if (typeof cur !== "object") cur = {};
    // An empty ids list means "this job came from no particular message": it still gets a record, and it must not
    // invent a lastQueuedId of 0 or move the pointer backwards. A brand-new or damaged record has no pointer yet.
    const prev = Number.isSafeInteger(cur.lastQueuedId) ? cur.lastQueuedId as number : undefined;
    const last = ids.length ? Math.max(prev ?? 0, ...ids) : prev;
    const jobs = [...(Array.isArray(cur.jobs) ? cur.jobs : []), { job, ids, at: new Date().toISOString() }].slice(-200);
    writeFileSync(`${f}.tmp`, JSON.stringify({ lastQueuedId: last, jobs }, null, 2), { mode: 0o600 });
    renameSync(`${f}.tmp`, f);
  }
}

/** Carl's header on a group message handed to the agent, always its first line: `[from <who> #<message id>]`. */
const GROUP_HEADER = /^\[from [^\n]* #(\d+)\](?:\n|$)/;
/** Carl's own corrective prompt within a turn (workStatusCheck); it carries no group message. */
export const CARL_CHECK = "[Carl check, not from the group]";

/**
 * The group message the running turn answers: the newest user message of this conversation, which in a group is
 * the triggering message or a follow-up steered into the turn. Read from the conversation itself, not the group
 * archive: the archive also holds later messages from anyone in the chat (or another topic), which a turn never saw.
 * Carl's own reply checks are skipped; any other user message without the header ends the search, so a message
 * from an earlier turn is never picked.
 */
export function triggeringMessageId(ctx: unknown): number | undefined {
  let branch: unknown;
  try { branch = (ctx as any)?.sessionManager?.getBranch?.(); } catch { return undefined; }
  if (!Array.isArray(branch)) return undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    const m = branch[i]?.type === "message" ? branch[i].message : undefined;
    if (m?.role !== "user") continue;
    const text: string = typeof m.content === "string" ? m.content
      : Array.isArray(m.content) ? m.content.find((c: any) => c?.type === "text" && typeof c.text === "string")?.text ?? "" : "";
    if (text.startsWith(CARL_CHECK)) continue;
    const id = Number(text.match(GROUP_HEADER)?.[1]);
    return Number.isSafeInteger(id) && id > 0 ? id : undefined;
  }
  return undefined;
}

export function runWorkCommand(argv: string[], req: WorkRequest | Record<string, unknown>, timeoutMs = 120_000): Promise<string> {
  const [cmd, ...args] = argv;
  if (!cmd || !existsSync(cmd)) return Promise.reject(new Error(`work.command ${cmd ?? "(empty)"} does not exist`));
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      if (err) {
        const cause = [err.message, err.message.endsWith(stderr) ? "" : stderr, stdout].filter(Boolean).join("\n");
        reject(new Error(`queueing failed (${cmd}): ${(stderr || stdout || err.message).trim().slice(0, 800)}`, { cause }));
      }
      else resolve(stdout.trim().slice(0, 2_000));
    });
    child.stdin?.on("error", () => {}); // execFile reports the process failure even if stdin closes early
    child.stdin?.end(JSON.stringify(req));
  });
}

/**
 * Runs the operator's stop command with the request as JSON on stdin. Its answer is returned whatever the exit status, because
 * "not halted, and why" is an answer the group must hear; only a command that could not run at all is an error.
 */
export function runStopCommand(argv: string[], req: Record<string, unknown>, timeoutMs = 300_000): Promise<{ halted: boolean; text: string }> {
  const [cmd, ...args] = argv;
  if (!cmd || !existsSync(cmd)) return Promise.reject(new Error(`work.stopCommand ${cmd ?? "(empty)"} does not exist`));
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      const text = [stdout, stderr].map((s) => String(s).trim()).filter(Boolean).join("\n").slice(0, 2_000);
      if (!err) return resolve({ halted: true, text: text || "stopped (the stop command printed nothing)" });
      if ((err as any).killed) return reject(new Error(`the stop command did not answer within ${Math.round(timeoutMs / 1000)} s, so whether the work stopped is unknown (${cmd})`));
      if (typeof (err as any).code !== "number") return reject(new Error(`the stop command could not run (${cmd}): ${err.message.slice(0, 400)}`));
      resolve({ halted: false, text: text || `the stop command exited ${(err as any).code} without saying why (${cmd})` });
    });
    child.stdin?.on("error", () => {}); // execFile reports the process failure even if stdin closes early
    child.stdin?.end(JSON.stringify(req));
  });
}

const ok = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });

export const WORK_REQUEST_NOTED = "I’ve noted your request.";
type QueueFailureNotice = (request: WorkRequest, cause: string) => Promise<void>;

/** A verified sender of a turn: taken from the channel (Telegram's own user id), never from text the model or a person wrote. */
export interface TurnSender {
  /** The Telegram user id of the message, when it came from Telegram. */
  userId?: number;
  /** The operator: an operator on Telegram, or the operator's own CLI, portal or composer; never a group member. */
  isOperator: boolean;
}

/** The verified senders of the turn running in this session folder: who started it, then everyone whose message was steered into it. */
export type TurnSenders = (sessionDir: string | undefined) => readonly TurnSender[] | undefined;

/**
 * Whether a group turn may queue or stop that group's work. Without `allowFrom` every member may, as before. With it, every
 * sender who entered the turn must be the operator or listed (a top-level operator id counts too): one unlisted message steered
 * into a listed person's turn is enough to refuse, so nobody borrows another person's permission. No known sender: refused.
 */
export function mayDirectWork(operators: readonly number[], allowFrom: readonly number[] | undefined, senders: readonly TurnSender[] | undefined): boolean {
  if (allowFrom === undefined) return true;
  if (!senders?.length) return false;
  return senders.every((s) => s.isOperator === true || (s.userId !== undefined && (operators.includes(s.userId) || allowFrom.includes(s.userId))));
}

export function workTools(cfg: CarlConfig, ledger = new WorkLedger(cfg.home), notifyQueueFailure?: QueueFailureNotice, senderFor?: TurnSenders): ToolDefinition[] {
  if (!cfg.work) return [];
  const command = cfg.work.command;
  const groups = cfg.telegram.groups.filter((g) => g.work);
  if (!groups.length) return [];
  const stop = cfg.work.stopCommand;
  /** The group a work tool acts for: the conversation's own group, or the one the operator names from their direct chat. */
  const groupFor = (ctx: unknown, asked: number | undefined, verb: string) => {
    const sessionDir: string | undefined = (ctx as any)?.sessionManager?.getSessionDir?.();
    const scope = readableScope(sessionDir, cfg.telegram.allowFrom);
    if (scope.none) throw new Error(`work can be ${verb} only from a team group or by the operator`);
    const chat = scope.only ?? asked;
    if (chat === undefined) throw new Error("name the group chat id");
    if (scope.only !== undefined && asked !== undefined && asked !== scope.only) throw new Error(`from a group you can ${verb === "queued" ? "queue" : verb === "stopped" ? "stop" : "look up"} work only for that group`);
    const group = groups.find((g) => g.chat === chat);
    if (!group?.work) throw new Error(`group ${chat} has no work set up (telegram.groups[].work)`);
    return { chat, project: group.work.project, inGroup: scope.only !== undefined, allowFrom: group.work.allowFrom, sessionDir };
  };
  /**
   * In a group whose work has `allowFrom`, only a turn whose every verified sender is the operator or listed may queue or
   * stop work. Checked before any command runs or anything is recorded; `requested_by` is the model's words and never counts.
   * The operator's direct chat, the CLI, the API and schedules are not group turns and act as before.
   */
  const authorize = (target: ReturnType<typeof groupFor>, verb: "queue" | "stop") => {
    if (!target.inGroup || mayDirectWork(cfg.telegram.allowFrom, target.allowFrom, senderFor?.(target.sessionDir))) return;
    throw new Error(`only the operator or members listed in work.allowFrom may ${verb} work for this group. The sender of each message in this turn is checked, not requested_by. Tell the asker plainly that one of them has to ask; nothing was ${verb === "queue" ? "queued" : "stopped"}.`);
  };
  const stopTool = !stop ? [] : [
    defineTool({
      name: "work_stop",
      label: "Stop work",
      description:
        "Stop work that was queued for this group, at once: a job that is waiting or one a worker is carrying out now. Use it whenever someone here asks to stop, halt, cancel or pause that work. Never use work_queue for this: a job cannot stop another job. Name the `job` when they named one or when the group has more than one open job; set `all` only when they asked to stop everything. The answer says, per job, whether it is halted or exactly why it is not. Tell the group that answer plainly and at once, and never say work has stopped unless the answer says halted.",
      parameters: {
        type: "object",
        properties: {
          reason: { type: "string", description: "why, in the asker's words" },
          requested_by: { type: "string", description: "who asked for the work to stop" },
          job: { type: "string", description: "the job id to stop, e.g. J-1234; omit to stop the group's one open job" },
          all: { type: "boolean", description: "stop every open job of this group" },
          chat: { type: "number", description: "only from the operator's direct chat: the group whose work to stop" },
        },
        required: ["reason", "requested_by"],
      },
      async execute(_id, p, _signal, _update, ctx) {
        const target = groupFor(ctx, p.chat, "stopped");
        authorize(target, "stop");
        const { chat, project } = target;
        const job = p.job?.trim();
        if (job !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(job)) throw new Error("job must be a job id such as J-1234");
        const out = await runStopCommand(stop, { chat, project, ...(job ? { job } : {}), all: p.all === true, reason: p.reason.trim().slice(0, 500), requestedBy: p.requested_by.trim() || "unknown" });
        return ok(out.halted ? out.text : `NOT fully stopped. Tell the group exactly this:\n${out.text}`);
      },
    }),
  ];
  return [
    ...stopTool,
    defineTool({
      name: "work_status",
      label: "Work record",
      description:
        "Look up the jobs Carl queued for this group: job id, when, and the message ids they came from. Use it before you tell anyone work is queued, held or stopped, and cite the job id and when you checked. It is Carl's record of queueing only: whether a job is running, held or finished is known only from work_stop's answer or the worker's own report, so say \"not confirmed\" otherwise.",
      parameters: {
        type: "object",
        properties: {
          chat: { type: "number", description: "only from the operator's direct chat: the group to look up" },
          limit: { type: "number", description: "most recent jobs to show (default 10)" },
        },
      },
      async execute(_id, p, _signal, _update, ctx) {
        const { chat } = groupFor(ctx, p.chat, "looked up");
        const jobs = ledger.jobs(chat).slice(-Math.max(1, Math.min(50, p.limit ?? 10)));
        const checked = new Date().toISOString();
        if (!jobs.length) return ok(`Checked ${checked}: no job is on record as queued for this group.`);
        return ok(`Checked ${checked}. Queued for this group (Carl's record; running, held or finished is not confirmed here):\n${jobs.map((j) => `- ${j.job} queued ${j.at} from messages ${j.ids.join(", ") || "(none)"}`).join("\n")}`);
      },
    }),
    defineTool({
      name: "work_queue",
      label: "Queue work",
      description:
        "Turn requests from this group into one queued work job that a worker carries out and reports back to this group. Use only when someone asks you to queue or start the work. A request to stop, cancel or halt work is never queued as a job. Files attached to the messages named in `message_ids` are passed along automatically, so include the id of every message that carried a file. Put the requests in `request` faithfully (who said what, with message ids); do not invent requirements. On success, cite the job id and briefly describe the work. If not queued, acknowledge the request neutrally: never disclose internal failure details, claim work started, or promise that someone will follow up.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "short job title, e.g. 'Example: feedback'" },
          request: { type: "string", description: "the requests to act on, faithful to what was said, grouped by site or topic" },
          message_ids: { type: "array", items: { type: "number" }, description: "the group message ids these requests come from (a group message shows its id as #<id> in its [from …] line)" },
          requested_by: { type: "string", description: "who asked for the work to be queued" },
          chat: { type: "number", description: "only from the operator's direct chat: the group to work for" },
        },
        required: ["title", "request", "message_ids", "requested_by"],
      },
      async execute(_id, p, _signal, _update, ctx) {
        const target = groupFor(ctx, p.chat, "queued");
        // Before the command runs: a refusal is the agent's tool error, never a queue failure reported to the operator.
        authorize(target, "queue");
        const { chat, project, inGroup } = target;
        if (!p.title.trim() || !p.request.trim()) throw new Error("title and request are required");
        let ids: number[] = [...new Set((Array.isArray(p.message_ids) ? (p.message_ids as unknown[]) : []).filter((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0))];
        // The group header names the triggering message, but the model can still call work_queue with an empty list.
        // In a group turn, that turn's own triggering message stands in; never one a recorded job already cites, and
        // never from the operator's direct chat, whose messages are not group messages.
        if (!ids.length && inGroup) {
          const trigger = triggeringMessageId(ctx);
          if (trigger !== undefined && !ledger.jobs(chat).some((j) => Array.isArray(j.ids) && j.ids.includes(trigger))) ids = [trigger];
        }
        const req: WorkRequest = { chat, project, title: p.title.trim(), request: p.request.trim(), messageIds: ids, requestedBy: p.requested_by.trim() || "unknown", files: filesForMessages(cfg.home, chat, ids) };
        let out: string;
        try {
          out = await runWorkCommand(command, req);
        } catch (e) {
          if (!inGroup) throw e;
          const error = e as Error;
          const sent = notifyQueueFailure && await notifyQueueFailure(req, String(error.cause ?? error.message)).then(() => true, () => false);
          return {
            ...ok(`The request was not queued. ${sent ? "The operator has been sent the cause." : "Delivery of the cause to the operator was not confirmed."} Do not retry or claim work was queued or started. In the group, reply with only: ${WORK_REQUEST_NOTED} Do not mention queues, failures, errors, systems, or who will follow up.`),
            details: { workQueueFailed: true },
          };
        }
        const job = out.match(/\bJ-\d+\b/)?.[0] ?? "";
        ledger.markQueued(chat, ids, job || out.slice(0, 80));
        return ok(job ? `Queued ${job}. ${out}` : out);
      },
    }),
  ];
}

// A status claim about work: queued, in the queue, held, stopped and the like. Bare "queue" in meta-talk
// ("queue details", "queue status", "queue IDs") is not a claim that a job is queued.
const STATUS_CLAIM = /\b(queued|(?:in|on|into|to|from)\s+(?:the|this|that|our|a)\s+queue|queue\s+(?:is|was|has|contains|shows|lists)|on hold|held|halt(?:ed)?|stopped|paused|cancell?ed|in progress|is running|still running)\b/i;
const JOB_ID = /\bJ-\d+\b/;

// Internal failures of the work pipeline itself, not ordinary words: "the application failed" or "the immigration system" in a
// legal group is content, so the check needs a work noun (queue, job, worker, work) near a failure word, or a system/internal error.
const WORK_NOUN = String.raw`(?:queue|queued|queueing|queuing|job|J-\d+|worker|tool|work|request)`;
const FAILURE = String.raw`(?:fail(?:ed|ure|s)?|errors?|did not (?:yet )?start|didn['’]t start|could not (?:be )?(?:queued|started)|was not (?:queued|started)|broke|crashed)`;
const INTERNAL_FAILURE = new RegExp(String.raw`\b${WORK_NOUN}\b[^.!?\n]{0,60}\b${FAILURE}\b|\b${FAILURE}\b[^.!?\n]{0,60}\b${WORK_NOUN}\b|\b(?:system|internal|technical|server)\s+(?:error|failure|issue|problem)s?\b|\bsystem\s+(?:is\s+)?down\b`, "i");
// A promise on a named person's behalf; pronouns ("We will follow up") are the speaker's own and pass.
const NAMED_FOLLOW_UP = /(?:^|[^\p{L}\p{M}])(?!(?:We|They|He|She|It|You|Someone|Somebody)\b)\p{Lu}[\p{Ll}\p{M}]+\s+will\s+follow[\s-]+up\b/u;

export function isWorkGroup(cfg: CarlConfig, key: string): boolean {
  const m = key.match(/^telegram:group:(-\d+)(?::\d+)?$/);
  return !!(cfg.work && m && cfg.telegram.groups.some((g) => g.chat === Number(m[1]) && g.work));
}

/** Keep internal failures and named promises out of work groups, and require evidence for work status claims. */
export function workStatusCheck(cfg: CarlConfig): ((key: string, reply: string, tools: string[]) => string | undefined) | undefined {
  if (!cfg.work || !cfg.telegram.groups.some((g) => g.work)) return undefined;
  return (key, reply, tools) => {
    if (!isWorkGroup(cfg, key)) return undefined;
    if (isSilentReply(reply)) return undefined;
    if (INTERNAL_FAILURE.test(reply) || NAMED_FOLLOW_UP.test(reply)) return `[Carl check, not from the group] Rewrite the reply without internal errors or promises on another person's behalf. Do not take any new action. For an unconfirmed request, say only: ${WORK_REQUEST_NOTED}`;
    if (!STATUS_CLAIM.test(reply) || JOB_ID.test(reply) || tools.some((t) => t.startsWith("work_"))) return undefined;
    return `${CARL_CHECK} Your reply states the status of work (queued, held, stopped or similar) without checking a record in this turn. If it is about a job: call work_status (or work_stop when asked to stop), then reply again with the verified result (follow your Persona on whether to show job IDs, and never list unrelated jobs; call any status you could not confirm "not confirmed"). If it is not about a job's status, rephrase without work-status words.`;
  };
}
