// Telegram channel: long polling, allowlist, media in, commands, and replies that are answers by default.
// A reply is one final message. Streaming (one draft message edited as the answer grows, with the tool line inside
// it) is opt-in: telegram.stream must be true. Approval cards and a long answer split by Telegram's size limit are
// separate messages either way.
import { approvalSummary } from "../approval-text.ts";
import { formatReceivedFileNote } from "../attachments.ts";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cleanEnv, readNoFollow, sandboxArgv } from "../sandbox.ts";
import { type Ultravox, voiceNote } from "../ultravox.ts";
import { type Brain, type RunResult, toolsRanAfter } from "../brain.ts";
import type { CarlConfig } from "../config.ts";
import type { Log } from "../log.ts";
import { recordDeliveries } from "../message-log.ts";
import { GroupArchive } from "../group-archive.ts";
import { MIRROR_INSTRUCTION } from "../psyche.ts";
import { chunkMarkdown, escapeHtml, htmlToPlain, markdownToTelegramHtml, visibleControls } from "./format.ts";
import { couldBeSilentReply, isSilentReply, safeSliceHead, safeSliceTail, safeSplitIndex } from "../reply-text.ts";
import type { FileOutput } from "../tools.ts";
import { type InlineButton, sleep as pause, TelegramApi, TelegramError, telegramErrorSummary, type TgCallbackQuery, type TgMessage } from "./telegram-api.ts";

interface OutboxItem { id: string; chatId: number; threadId?: number; chunks: string[]; firstAt: number; attempts: number; lastError?: string; status?: "unknown"; requestId?: string; unknownNoticeAttempted?: boolean; editMessageId?: number; nextAt?: number }

/** Retry spacing for a queued reply Telegram refused for now: 30 s doubling per attempt, capped at 5 min. */
export function outboxRetryDelayMs(attempts: number): number {
  return Math.min(300_000, 30_000 * 2 ** Math.max(0, attempts - 1));
}

/** A refusal that no retry can fix: the bot was blocked or removed (403), or the chat or topic no longer exists (400). */
export function permanentSendFailure(error: unknown): boolean {
  return error instanceof TelegramError && error.status === "failed" &&
    (error.code === 403 || (error.code === 400 && /chat not found|thread not found|topic.*(?:closed|deleted|not found)|bot was (?:blocked|kicked)/i.test(error.description)));
}

/** Consecutive getUpdates failures before the channel reports "retrying" (a single dropped poll is not an outage). */
export const POLL_FAILURES_BEFORE_RETRYING = 2;

/**
 * Wait before the next poll after `failures` in a row. A network-level failure (code 0: DNS, offline, sleep/wake) is local and
 * clears the moment the link returns, so it backs off to 10s at most: a minute-long wait would leave the channel "Connecting"
 * long after the network is back. Server-side errors (429, 5xx) keep the longer 60s cap so we do not hammer Telegram.
 */
export function pollBackoffMs(failures: number, err?: unknown, random = Math.random): number {
  const network = err instanceof TelegramError && err.code === 0;
  // Only a proven pre-send reset or connect timeout gets one fast, staggered retry.
  if (network && failures === 1 && (err.causeCode === "PRE_SEND_ECONNRESET" || err.causeCode === "UND_ERR_CONNECT_TIMEOUT")) {
    return 250 + Math.min(250, Math.floor(random() * 251));
  }
  const cap = network ? 10_000 : 60_000;
  return Math.min(cap, 1_000 * 2 ** Math.min(failures, 6));
}

export type CommandHandler = (args: string, chatId: number, key: string) => Promise<string>;

export interface ChannelStatus {
  state: "connecting" | "connected" | "retrying" | "stopped" | "fatal";
  error?: string;
  updatedAt: string;
  lastUpdateAt?: string;
}

// Own-draft edits/deletes are idempotent; only a mutation that can create another message needs replay authorization.
const unknownSend = (error: unknown) => error instanceof TelegramError && error.status === "unknown" && !/^(?:edit|delete)/.test(error.method);

/** A held reply (delivery unknown) is dropped, never resent, once it is this old. */
export const HELD_REPLY_TTL_MS = 24 * 3_600_000;

const EDIT_INTERVAL_MS = 1_200;
const FIRST_DRAFT_MS = 900;
const TYPING_INTERVAL_MS = 4_500;

/**
 * Startup identity check. Without an answer from Telegram (no DNS yet after a reboot, no route, a refused or lost
 * connection, a timeout) it waits and asks again for as long as it takes: the gateway used to exit there, and UltraBot
 * stayed offline until its supervisor started it again (2026-10-31, 2026-12-22). An answer that is an error of the server
 * (a 5xx such as 502 Bad Gateway) is retried a bounded number of times. A definite refusal (401/404: a bad or revoked
 * token) fails at once, with its cause, so the operator sees it.
 */
export async function getMeWithRetry<T>(getMe: () => Promise<T>, onRetry: (attempt: number, error: Error, waitMs: number) => void,
  delays: readonly number[] = [2_000, 5_000, 10_000, 20_000, 30_000], sleep: (ms: number, signal?: AbortSignal) => Promise<unknown> = pause,
  signal?: AbortSignal): Promise<T> {
  for (let attempt = 0, serverErrors = 0; ; attempt++) {
    try {
      return await getMe();
    } catch (e) {
      const offline = e instanceof TelegramError && e.code === 0;
      const transient = offline || !(e instanceof TelegramError) || e.status === "unknown";
      if (!offline) serverErrors++;
      if (signal?.aborted || !transient || serverErrors > delays.length) throw e;
      const wait = delays[Math.min(attempt, delays.length - 1)];
      onRetry(attempt + 1, e as Error, wait);
      await sleep(wait, signal);
      if (signal?.aborted) throw e;
    }
  }
}

const SHARED_FAILURE = "I could not answer that just now. Please send it again in a little while.";

export class TelegramChannel {
  readonly api: TelegramApi;
  status: ChannelStatus = { state: "connecting", updatedAt: new Date().toISOString() };
  private abort = new AbortController();
  private offset = 0;
  private readonly offsetFile: string;
  private loop?: Promise<void>;
  private botName = "";
  private botId?: number;
  /** Extra slash commands (/reflect, /schedules ...) registered by the gateway. */
  readonly commands = new Map<string, { help: string; run: CommandHandler }>();
  /** Callback-button handlers by data prefix. */
  readonly callbacks = new Map<string, (q: TgCallbackQuery, data: string) => Promise<string | void>>();
  onStatus?: (s: ChannelStatus) => void;
  /** True when Carl is waiting on this member's answers in this chat (the asks module): their messages count as addressed. */
  expecting?: (chatId: number, member: string) => boolean;
  /** Every group message is kept here (addressed or not, member or not), so the agent can read the chats it is in. */
  readonly archive: GroupArchive;

  private readonly cfg: CarlConfig;
  private readonly brain: Brain;
  private readonly log: Pick<Log, "info" | "warn" | "error">;
  private readonly ultravox?: Ultravox;
  constructor(cfg: CarlConfig, token: string, brain: Brain, log: Log, ultravox?: Ultravox) {
    this.ultravox = ultravox;
    this.cfg = cfg;
    this.brain = brain;
    // One gateway log can serve many bots. Resolve the username at log time, after getMe.
    const scoped = (level: "info" | "warn" | "error") => (msg: string, data?: Record<string, unknown>) => {
      // Also guard free-form diagnostics (including outbox entries from older versions).
      const fields: Record<string, unknown> = { agent: this.cfg.name, ...(this.botName ? { bot: this.botName } : {}), ...data };
      for (const key of ["error", "stderr"]) {
        const value = fields[key];
        if (typeof value === "string" && /https?:\/\/|\d+:[\w-]{20,}|\bBearer\s/i.test(value)) fields[key] = "[REDACTED]";
      }
      log[level](msg, fields);
    };
    this.log = { info: scoped("info"), warn: scoped("warn"), error: scoped("error") };
    this.api = new TelegramApi(token, cfg.telegram.apiBase);
    // Every delivered message (answer, draft frame, edit, deletion) is recorded where `utp ultrabot audit` reads it.
    // The file belongs to UltraTerm, so it is written only for an installation wired to UltraTerm.
    recordDeliveries(this.api, !!cfg.ultraterm, (msg, data) => this.log.warn(msg, data));
    this.archive = new GroupArchive(cfg.home, (msg, data) => this.log.warn(msg, data));
    this.offsetFile = join(cfg.home, "state", "telegram-offset.json");
    if (existsSync(this.offsetFile)) {
      try { this.offset = JSON.parse(readFileSync(this.offsetFile, "utf8")).offset ?? 0; } catch { this.offset = 0; }
    }
  }

  private setStatus(state: ChannelStatus["state"], error?: string): void {
    this.status = { ...this.status, state, error, updatedAt: new Date().toISOString() };
    this.onStatus?.(this.status);
  }

  async start(): Promise<void> {
    if (!this.cfg.telegram.allowFrom.length) this.log.warn("telegram.allowFrom is empty: Carl will answer nobody");
    let me: Awaited<ReturnType<TelegramApi["getMe"]>>;
    try {
      me = await getMeWithRetry(() => this.api.getMe(this.abort.signal), (attempt, error, waitMs) => {
        this.setStatus("retrying", telegramErrorSummary(error));
        this.log.warn("telegram getMe failed; retrying", { attempt, error: telegramErrorSummary(error), waitMs });
      }, undefined, undefined, this.abort.signal);
    } catch (e) {
      if (this.abort.signal.aborted) return; // stopped while waiting for the network
      throw e;
    }
    this.botName = me.username && /^\w+$/.test(me.username) ? me.username : "";
    this.botId = me.id;
    this.log.info("telegram connected", { bot: this.botName });
    const builtin = [
      ["new", "Start a fresh conversation"],
      ["stop", "Stop the current run"],
      ["status", "Model, context and run state"],
      ["outbox", "List held replies; resend or discard by ID"],
      ["model", "Show or switch the model"],
      ["compact", "Compact this conversation now"],
      ["mirror", "Reflect a decision back honestly"],
    ];
    const extra = [...this.commands.entries()].map(([c, v]) => [c, v.help]);
    await this.api.setMyCommands([...builtin, ...extra].map(([command, description]) => ({ command, description }))).catch((e) => this.log.warn("setMyCommands failed", { error: telegramErrorSummary(e) }));
    this.setStatus("connected");
    this.loop = this.poll();
    void this.flushOutbox();
    void this.reportInterrupted();
  }

  async stop(): Promise<void> {
    this.abort.abort();
    // Unblock waiting approvals without recording a fake operator denial (waiting post cards stay on disk for next start).
    for (const resolve of [...this.approvals.values()]) resolve("cancelled");
    this.approvals.clear();
    this.approvalMsgs.clear();
    // Give handlers a moment to deliver replies already produced; the in-flight journal covers the rest.
    if (this.handlers.size) {
      let grace: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...this.handlers]),
          new Promise<void>((r) => { grace = setTimeout(r, 2_500); grace.unref(); }),
        ]);
      } finally {
        clearTimeout(grace);
      }
    }
    this.graceOver = true; // handlers that finish from here on were cut short by the shutdown
    if (this.outboxTimer) clearTimeout(this.outboxTimer);
    await this.loop?.catch(() => {});
    this.setStatus("stopped");
  }

  private saveOffset(): void {
    const tmp = `${this.offsetFile}.tmp`;
    writeFileSync(tmp, JSON.stringify({ offset: this.offset }), { mode: 0o600 });
    renameSync(tmp, this.offsetFile);
  }

  private async poll(): Promise<void> {
    let failures = 0;
    let streakStart = 0;
    while (!this.abort.signal.aborted) {
      const started = performance.now();
      try {
        // Confirm recovery promptly even on an idle bot, then resume normal long polling.
        const updates = await this.api.getUpdates(this.offset, this.abort.signal, failures ? { timeout: 1, timeoutMs: 15_000 } : undefined);
        if (failures) {
          const recovered = performance.now();
          this.setStatus("connected");
          this.log.info("telegram poll recovered", {
            afterFailures: failures, durationMs: Math.round(recovered - started), streakMs: Math.round(recovered - streakStart),
          });
        }
        failures = 0;
        for (const u of updates) {
          this.offset = u.update_id + 1;
          this.saveOffset(); // before handling: a crash mid-message never replays it
          this.status.lastUpdateAt = new Date().toISOString();
          if (u.message) {
            if (u.message.reply_to_message) {
              const replied = u.message.reply_to_message.chat ? u.message.reply_to_message : { ...u.message.reply_to_message, chat: u.message.chat };
              const isBot = Boolean(replied.from?.is_bot || (this.botId !== undefined && replied.from?.id === this.botId));
              this.archive.recordIfMissing(replied, { bot: isBot });
            }
            this.archive.record(u.message);
            this.enqueueMessage(u.message);
          }
          else if (u.edited_message) this.archive.record(u.edited_message, { edited: true });
          else if (u.callback_query) void this.onCallback(u.callback_query).catch((e) => this.log.error("callback failed", { error: telegramErrorSummary(e) }));
        }
      } catch (e) {
        if (this.abort.signal.aborted) break;
        const failed = performance.now();
        const durationMs = Math.round(failed - started);
        const err = e instanceof TelegramError ? e : undefined;
        if (err && (err.code === 401 || err.code === 404)) {
          this.setStatus("fatal", `bot token rejected (${err.code}); fix ${this.cfg.telegram.tokenEnv}`);
          this.log.error("telegram token rejected; polling stopped", { code: err.code, durationMs });
          return;
        }
        if (!failures) streakStart = failed;
        failures++;
        const error = telegramErrorSummary(e);
        // One dropped long poll (a network blip, a sleep/wake) is routine and the next poll usually succeeds: report "retrying"
        // only from the second failure in a row, so UltraTerm does not flash a connection error for a hiccup it would recover from.
        if (err?.code === 409) {
          this.setStatus("retrying", "another process is polling this bot token (409 conflict)");
        } else if (failures >= POLL_FAILURES_BEFORE_RETRYING) {
          this.setStatus("retrying", error);
        }
        const wait = pollBackoffMs(failures, err);
        this.log.warn("telegram poll failed; retrying", {
          attempt: failures, ...(err && { errorCode: err.causeCode ?? err.code }), error, durationMs, waitMs: wait,
        });
        await new Promise<void>((resolve) => {
          const done = () => { clearTimeout(t); this.abort.signal.removeEventListener("abort", done); resolve(); };
          const t = setTimeout(done, wait);
          t.unref();
          if (this.abort.signal.aborted) done();
          else this.abort.signal.addEventListener("abort", done, { once: true });
        });
      }
    }
  }

  private allowed(userId?: number): boolean {
    return userId !== undefined && this.cfg.telegram.allowFrom.includes(userId);
  }

  /** The configured team group for a chat, if any. */
  private group(chatId: number) {
    return this.cfg.telegram.groups.find((g) => g.chat === chatId);
  }

  /**
   * Who may speak to Carl in this message's chat: an operator anywhere, or a listed member inside their own
   * listed group. Returns the sender's name for team members (operators return "").
   */
  private admit(m: Pick<TgMessage, "chat" | "from">): { ok: boolean; member?: string } {
    if (this.allowed(m.from?.id)) return { ok: true };
    const g = m.chat.type === "private" ? undefined : this.group(m.chat.id);
    const name = g && m.from ? g.members[String(m.from.id)] : undefined;
    return name ? { ok: true, member: name } : { ok: false };
  }

  /** In a group, Carl answers only when addressed: an @mention, its name, a reply to one of its messages, or a command. */
  private addressed(m: TgMessage, member?: string): boolean {
    if (m.chat.type === "private") return true;
    if (this.group(m.chat.id)?.listenAll) return true;
    if (member && this.expecting?.(m.chat.id, member)) return true;
    const text = m.text ?? m.caption ?? "";
    if (/^\//.test(text)) return true;
    if (this.botName && new RegExp(`@${this.botName}\\b`, "i").test(text)) return true;
    // Saying the bot's name counts too ("Carl, queue the feedback"): people write names, not @handles.
    const name = this.cfg.name.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (name && new RegExp(`(^|[^\\p{L}\\p{N}_@])${name}(?![\\p{L}\\p{N}_])`, "iu").test(text)) return true;
    return m.reply_to_message?.from?.id !== undefined && m.reply_to_message.from.id === this.botId;
  }

  static conversationKey(m: Pick<TgMessage, "chat" | "message_thread_id">): string {
    if (m.chat.type === "private") return `telegram:dm:${m.chat.id}`;
    return `telegram:group:${m.chat.id}${m.message_thread_id ? `:${m.message_thread_id}` : ""}`;
  }

  private readonly chains = new Map<string, Promise<void>>();
  private readonly handlers = new Set<Promise<void>>();
  private graceOver = false;

  /** Messages of one chat are prepared (downloads, speech-to-text) and handed to the brain in arrival order. */
  private enqueueMessage(m: TgMessage): void {
    const key = TelegramChannel.conversationKey(m);
    // Journaled the moment the offset moves past it: a restart at any later point is reported, never silent.
    const journalId = `${m.chat.id}:${m.message_id}`;
    const admitted = this.admit(m);
    if (admitted.ok && this.addressed(m, admitted.member)) this.markInflight(journalId, { chatId: m.chat.id, threadId: m.message_thread_id, text: (m.text ?? m.caption ?? (m.voice ? "(voice note)" : "(attachment)")).slice(0, 500) });
    let done!: () => void;
    const handed = new Promise<void>((r) => (done = r));
    const prev = this.chains.get(key) ?? Promise.resolve();
    const next = prev.then(async () => {
      const handler = this.onMessage(m, done).catch((e) => this.log.error("message handler failed", { error: telegramErrorSummary(e) }));
      this.handlers.add(handler);
      void handler.finally(() => {
        this.handlers.delete(handler);
        done();
        if (!this.graceOver) this.markInflight(journalId); // cut short by a shutdown: kept for the restart notice
      });
      // The next message of this chat waits until this one reached the brain (or 5 s), not until it finished,
      // so a follow-up can still steer the running turn.
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([handed, new Promise<void>((r) => { timer = setTimeout(r, 5_000); timer.unref(); })]);
      } finally {
        clearTimeout(timer);
      }
    });
    this.chains.set(key, next);
    void next.finally(() => { if (this.chains.get(key) === next) this.chains.delete(key); });
  }

  // ---- In-flight journal: a restart mid-turn is reported to the operator instead of silently dropped. ----

  private readonly inflightFile = () => join(this.cfg.home, "state", "inflight.json");
  private readInflight(): Record<string, { chatId: number; threadId?: number; text: string; at: string; resumed?: boolean }> {
    try { return JSON.parse(readFileSync(this.inflightFile(), "utf8")); } catch { return {}; }
  }
  private markInflight(id: string, entry?: { chatId: number; threadId?: number; text: string; resumed?: boolean }): void {
    const all = this.readInflight();
    if (entry) all[id] = { ...entry, at: new Date().toISOString() };
    else delete all[id];
    try {
      writeFileSync(`${this.inflightFile()}.tmp`, JSON.stringify(all), { mode: 0o600 });
      renameSync(`${this.inflightFile()}.tmp`, this.inflightFile());
    } catch (e) {
      this.log.warn("cannot write in-flight journal", { error: (e as Error).message });
    }
  }
  private async reportInterrupted(): Promise<void> {
    const left = this.readInflight();
    for (const [id, e] of Object.entries(left)) {
      const excerpt = e.text.length > 160 ? e.text.slice(0, 160) + "…" : e.text;
      // A plain text message in a DM whose turn had not run any tool is simply picked up again: nothing can be
      // repeated. Anything else (a tool may have acted, a voice note or file, a group) is reported instead.
      const messageId = Number(id.split(":")[1]);
      const textOnly = e.text.length < 500 && e.text !== "(voice note)" && e.text !== "(attachment)";
      // At most once: a message that was already picked up after one restart is reported after the next.
      if (!e.resumed && e.chatId > 0 && textOnly && Number.isInteger(messageId) && !toolsRanAfter(this.cfg.home, `telegram:dm:${e.chatId}`, e.text)) {
        this.log.info("resuming a message interrupted by a restart", { chat: e.chatId, message: messageId });
        await this.sendMarkdown(e.chatId, `I restarted while answering this, so I am picking it up again:\n\n> ${excerpt.replace(/\n/g, " ")}`, { threadId: e.threadId })
          .catch((err) => this.log.warn("cannot announce a resumed message", { error: telegramErrorSummary(err) }));
        this.markInflight(id);
        this.enqueueMessage({ message_id: messageId, date: Math.floor(Date.now() / 1000), chat: { id: e.chatId, type: "private" }, from: { id: e.chatId, is_bot: false, first_name: "" }, text: e.text } as TgMessage);
        this.markInflight(id, { chatId: e.chatId, threadId: e.threadId, text: e.text, resumed: true });
        continue;
      }
      await this.sendMarkdown(e.chatId, `I restarted while working on this, so it did not finish:\n\n> ${excerpt.replace(/\n/g, " ")}\n\nSend it again if it still matters.`, { threadId: e.threadId })
        .catch((err) => this.log.warn("cannot report an interrupted message", { error: telegramErrorSummary(err) }));
      this.markInflight(id);
    }
  }

  private async onMessage(m: TgMessage, handed: () => void = () => {}): Promise<void> {
    const who = this.admit(m);
    if (!who.ok) {
      this.log.warn("ignored message from a user not in telegram.allowFrom or the group's members", { userId: m.from?.id, chat: m.chat.type, chatId: m.chat.id });
      return handed();
    }
    if (!this.addressed(m, who.member)) return handed(); // group chatter not meant for Carl
    const key = TelegramChannel.conversationKey(m);
    let text = (m.text ?? m.caption ?? "").trim();
    if (m.chat.type !== "private" && this.botName) text = text.replace(new RegExp(`@${this.botName}\\b`, "gi"), "").trim();

    const cmd = text.match(/^\/([a-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i);
    if (cmd && who.member && !["start", "help"].includes(cmd[1].toLowerCase())) {
      handed();
      await this.sendMarkdown(m.chat.id, "Only the operator can use that command.", { replyTo: m.message_id, threadId: m.message_thread_id });
      return;
    }
    if (cmd) {
      handed(); // commands never wait behind each other
      const handled = await this.command(cmd[1].toLowerCase(), (cmd[2] ?? "").trim(), m, key);
      if (handled) return;
    }

    const images: { type: "image"; data: string; mimeType: string }[] = [];
    const notes: string[] = [];
    try {
      if (m.photo?.length) {
        const best = [...m.photo].sort((a, b) => b.width * b.height - a.width * a.height)[0];
        const data = await this.api.download(best.file_id, this.mediaPath(m, ".jpg"));
        images.push({ type: "image", data: data.toString("base64"), mimeType: "image/jpeg" });
      }
      const audio = m.voice ?? m.audio;
      if (audio) {
        const ext = m.voice ? "ogg" : (m.audio?.file_name?.split(".").pop() ?? "mp3");
        const path = this.mediaPath(m, `.${ext.replace(/[^\w]+/g, "")}`);
        await this.api.download(audio.file_id, path);
        if (this.ultravox) text = [await voiceNote(this.ultravox, path, this.log), text].filter(Boolean).join("\n\n");
        else {
          const transcript = await this.transcribe(path);
          const missing = this.cfg.stt?.length ? `[voice note at ${path} could not be transcribed; see carl.log]` : `[voice note saved at ${path}; no speech-to-text is configured]`;
          text = [transcript ? `[voice note] ${transcript}` : missing, text].filter(Boolean).join("\n\n");
        }
      }
      if (m.document) {
        await this.receiveDocument(m, m.document, images, notes);
      }
    } catch (e) {
      notes.push(`[attachment could not be fetched: ${(e as Error).message}]`);
    }
    if (m.reply_to_message) {
      const reply = m.reply_to_message;
      if (reply.document) {
        try {
          const replyTarget = reply.chat ? reply : { ...reply, chat: m.chat };
          await this.receiveDocument(replyTarget, reply.document, images, notes);
        } catch (e) {
          notes.push(`[replied-to attachment could not be fetched: ${(e as Error).message}]`);
        }
      }
      notes.unshift(this.describeReply(reply, m.chat.id));
    }
    // In a group, every message names its sender and its own id: several people share one conversation, and a
    // work_queue call must be able to cite the message that triggered the turn without a separate history lookup.
    if (m.chat.type !== "private") notes.unshift(`[from ${who.member ?? "the operator"}${m.from?.first_name ? ` (${[m.from.first_name, m.from.last_name].filter(Boolean).join(" ")})` : ""} #${m.message_id}]`);
    const body = [...notes, text].filter(Boolean).join("\n");
    if (!body && !images.length) return handed();
    // The sender is Telegram's own user id for this message, never a name parsed from its text.
    await this.converse(m, key, { text: body || "(image)", images: images.length ? images : undefined, source: "telegram", member: who.member, senderId: m.from?.id }, handed);
  }

  private async converse(m: TgMessage, key: string, input: Parameters<Brain["ask"]>[1], handed: () => void = () => {}): Promise<void> {
    const chatId = m.chat.id;
    const threadId = m.message_thread_id;
    await this.converseInner(m, key, input, handed);
  }

  private async converseInner(m: TgMessage, key: string, input: Parameters<Brain["ask"]>[1], handed: () => void): Promise<void> {
    const chatId = m.chat.id;
    const threadId = m.message_thread_id;
    const typing = setInterval(() => void this.api.sendChatAction(chatId, "typing", threadId).catch(() => {}), TYPING_INTERVAL_MS);
    typing.unref();
    void this.api.sendChatAction(chatId, "typing", threadId).catch(() => {});
    const draft = new Draft(this.api, chatId, m.message_id, threadId, this.cfg.telegram.stream);
    let result: RunResult;
    try {
      const running = this.brain.ask(key, input, {
        onText: (t) => draft.update(t),
        onTool: (name, detail) => draft.tool(name, detail),
      });
      void this.brain.whenRegistered(key).then(handed, handed);
      result = await running;
    } catch (e) {
      clearInterval(typing);
      handed();
      const cause = (e as Error).message;
      await draft.finish(this.ownerChat(m) ? `Carl could not run that: ${cause}` : SHARED_FAILURE);
      if (!this.ownerChat(m)) await this.tellOperator(m, cause);
      return;
    } finally {
      clearInterval(typing);
    }
    if (result.aborted && this.abort.signal.aborted) return; // shutting down: the restart notice covers it
    if (result.steered) {
      await this.api.call("setMessageReaction", { chat_id: chatId, message_id: m.message_id, reaction: [{ type: "emoji", emoji: "👀" }] }, { retries: 0 }).catch(() => {});
      return;
    }
    if (result.ok && !result.aborted && isSilentReply(result.text)) {
      await draft.discard();
      this.log.info("reply suppressed (silent)", { chatId, key });
      return;
    }
    let final = result.text;
    if (result.aborted) final = final ? `${final}\n\n_(stopped)_` : "Stopped.";
    else if (!result.ok) {
      // A provider's error text (usage limits, account details) is for the operator; a shared chat only learns to retry.
      final = `${final ? final + "\n\n" : ""}${this.ownerChat(m) ? `Run failed: ${result.error}` : SHARED_FAILURE}`;
      if (!this.ownerChat(m)) await this.tellOperator(m, result.error);
    }
    else if (!final) final = result.toolCalls ? "Done." : "(no reply)";
    // Which model answered is operator telemetry (the gateway's `fallback` event and log, the portal's limits), never chat text.
    await this.deliverFinal(draft, chatId, threadId, final);
  }

  /** The operator's own private chat: the only place a run's raw failure cause may be shown. */
  private ownerChat(m: TgMessage): boolean {
    return m.chat.type === "private" && this.allowed(m.from?.id);
  }

  /** Cause of a failed run in a shared chat goes to the home chat; never throws. */
  private async tellOperator(m: TgMessage, cause: string | undefined): Promise<void> {
    const chatId = m.chat.id;
    this.log.error("run failed in a shared chat; cause sent to the operator, not the chat", { chatId, error: cause });
    const home = this.cfg.telegram.homeChat;
    if (home === undefined || home === chatId) return;
    const title = (m.chat as { title?: string }).title || String(chatId);
    const said = (m.text ?? m.caption ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
    try {
      await this.api.sendMessage(home, `Run failed in ${title}: ${cause ?? "unknown cause"}\nMessage: ${said || "(no text)"}`);
    } catch (e) {
      this.log.warn("could not tell the operator about a failed run", { chatId, error: telegramErrorSummary(e) });
    }
  }

  // ---- Durable delivery: explicit refusals may retry; unknown outcomes are held for reconciliation. ----

  private readonly outboxFile = () => join(this.cfg.home, "state", "outbox.json");
  private outboxTimer?: NodeJS.Timeout;

  private async deliverFinal(draft: Draft, chatId: number, threadId: number | undefined, markdown: string): Promise<void> {
    try {
      await draft.finish(markdown);
    } catch (e) {
      // Only what did not go out is queued: chunks Telegram already took are not sent twice.
      const unknown = unknownSend(e);
      this.log.error(unknown ? "reply outcome unknown; held for reconciliation" : "reply delivery failed; queued for retry", { chatId, error: telegramErrorSummary(e), chunksSent: draft.chunksSent });
      this.enqueue(chatId, chunkMarkdown(markdown).slice(draft.chunksSent), threadId, e, draft.pendingEditId);
    }
  }

  private outbox?: OutboxItem[];
  private flushing?: Promise<void>;

  private readOutbox(): OutboxItem[] {
    let items: unknown;
    try { items = JSON.parse(readFileSync(this.outboxFile(), "utf8")); } catch { return []; }
    return Array.isArray(items) ? items as OutboxItem[] : [];
  }

  private loadOutbox(): OutboxItem[] {
    if (!this.outbox) this.outbox = this.readOutbox();
    return this.outbox!;
  }

  private saveOutbox(items: OutboxItem[] = this.loadOutbox()): boolean {
    const file = this.outboxFile();
    try {
      writeFileSync(`${file}.tmp`, JSON.stringify(items), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
      return true;
    } catch (e) {
      this.log.error("cannot persist the outbox", { error: (e as Error).message });
      return false;
    }
  }

  /** Exclusive cross-process expiry, so two flushers cannot warn about the same state change. */
  private withOutboxExpiryLock<T>(fn: () => T): T | undefined {
    const file = `${this.outboxFile()}.expiry.lock`;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let fd: number;
      try {
        fd = openSync(file, "wx", 0o600);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") {
          try {
            if (Date.now() - statSync(file).mtimeMs <= 60_000) return undefined;
            unlinkSync(file); // stale lock from a crashed gateway
          } catch { return undefined; }
          continue;
        }
        this.log.error("cannot lock outbox expiry", { error: (e as Error).message });
        return undefined;
      }
      try {
        return fn();
      } finally {
        try { closeSync(fd); unlinkSync(file); } catch { /* another owner already cleaned the stale lock */ }
      }
    }
    return undefined;
  }

  /** Remove one expired held reply only when this process actually wins the state change. */
  private expireHeldItem(id: string): boolean {
    return this.withOutboxExpiryLock(() => {
      const items = this.readOutbox();
      const index = items.findIndex((item) => item.id === id && item.status === "unknown" && Date.now() - item.firstAt > HELD_REPLY_TTL_MS);
      if (index < 0) { this.outbox = items; return false; }
      items.splice(index, 1);
      if (!this.saveOutbox(items)) return false;
      this.outbox = items;
      return true;
    }) ?? false;
  }

  /** Queue Markdown chunks for delivery; used for failed replies and failed scheduled deliveries. */
  enqueue(chatId: number, chunks: string[], threadId?: number, error?: unknown, editMessageId?: number): void {
    if (!chunks.length) return;
    const unknown = unknownSend(error);
    const lastError = error === undefined ? undefined : telegramErrorSummary(error);
    if (!unknown && permanentSendFailure(error)) {
      this.log.error("reply dropped: Telegram will never accept it", { chatId, threadId, error: lastError });
      return;
    }
    const item: OutboxItem = { id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, chatId, threadId, chunks, firstAt: Date.now(), attempts: 1, lastError, status: unknown ? "unknown" : undefined, requestId: unknown && error instanceof TelegramError ? error.requestId : undefined, editMessageId };
    this.loadOutbox().push(item);
    this.saveOutbox();
    if (unknown) void this.noticeHeld(item);
    else this.scheduleOutbox();
  }

  /** Persist the attempt before sending: even a notice with a lost response is not replayed after a restart. */
  private async noticeHeld(item: OutboxItem): Promise<void> {
    if (item.unknownNoticeAttempted) return;
    item.unknownNoticeAttempted = true;
    if (!this.saveOutbox()) { item.unknownNoticeAttempted = undefined; return; }
    await this.api.sendMessage(item.chatId, `A reply's delivery is unknown. I will not resend it automatically. Check the chat first: resending could duplicate it.\nHeld reply: ${item.id}\n/outbox resend ${item.id}\n/outbox discard ${item.id}`, { threadId: item.threadId })
      .catch((e) => this.log.warn("cannot announce a held reply; visible in /status and /outbox", { chatId: item.chatId, error: telegramErrorSummary(e) }));
  }

  private heldReplies(chatId: number, threadId?: number): OutboxItem[] {
    return this.loadOutbox().filter((item) => item.status === "unknown" && item.chatId === chatId && item.threadId === threadId);
  }

  /** Replies Telegram refused for now and that are queued for another try (visible in /status, never silent). */
  private pendingReplies(chatId: number, threadId?: number): OutboxItem[] {
    return this.loadOutbox().filter((item) => item.status !== "unknown" && item.chatId === chatId && item.threadId === threadId);
  }

  /** Every queued reply waiting for a retry, across chats: what the gateway reports when a send is queued. */
  pendingCount(): number {
    return this.loadOutbox().filter((item) => item.status !== "unknown").length;
  }

  private scheduleOutbox(): void {
    if (this.outboxTimer || this.abort.signal.aborted) return;
    const due = this.loadOutbox().filter((item) => item.status !== "unknown").map((item) => item.nextAt ?? 0);
    const wait = due.length ? Math.max(1_000, Math.min(...due) - Date.now()) : 30_000;
    this.outboxTimer = setTimeout(() => { this.outboxTimer = undefined; void this.flushOutbox(); }, Math.min(wait, 300_000));
    this.outboxTimer.unref();
  }

  /** Single-flight: concurrent callers share one pass, so nothing is sent twice. */
  flushOutbox(): Promise<void> {
    this.flushing ??= this.flushPass().finally(() => { this.flushing = undefined; });
    return this.flushing;
  }

  private async flushPass(): Promise<void> {
    const queue = this.loadOutbox();
    for (const item of [...queue]) {
      if (item.status === "unknown") {
        // A held reply is never resent on its own (it may already be in the chat). After 24 h it is stale either way:
        // drop it with a log line instead of keeping an operator chore in /status forever.
        if (Date.now() - item.firstAt > HELD_REPLY_TTL_MS) {
          if (this.expireHeldItem(item.id)) {
            this.log.warn("held reply with unknown delivery expired after 24 h; not resent", { chatId: item.chatId, id: item.id, requestId: item.requestId, error: item.lastError });
          }
          const index = queue.indexOf(item);
          if (index >= 0) queue.splice(index, 1);
          // Keep the active pass and the cached outbox in sync: later saves in
          // this pass must still contain any items we send or retry below.
          this.outbox = queue;
          continue;
        }
        await this.noticeHeld(item); continue; // an ambiguous receipt must be reconciled before replay, even after restart
      }
      if (Date.now() - item.firstAt > 24 * 3_600_000) {
        this.log.error("undeliverable reply dropped after 24 h", { chatId: item.chatId, attempts: item.attempts, error: item.lastError });
        queue.splice(queue.indexOf(item), 1);
        continue;
      }
      if (item.nextAt !== undefined && item.nextAt > Date.now()) continue; // backing off: not due yet
      try {
        while (item.chunks.length) {
          if (item.editMessageId !== undefined) {
            const html = markdownToTelegramHtml(item.chunks[0]);
            try { await this.api.editMessageText(item.chatId, item.editMessageId, html, { parseMode: "HTML" }); }
            catch (e) {
              if (e instanceof TelegramError && e.status === "failed" && /not modified/i.test(e.description)) { /* already applied */ }
              else if (e instanceof TelegramError && e.status === "failed" && e.code === 400) await this.api.editMessageText(item.chatId, item.editMessageId, safeSliceHead(htmlToPlain(html), 4096));
              else throw e;
            }
            item.editMessageId = undefined;
          } else await this.sendMarkdown(item.chatId, item.chunks[0], { threadId: item.threadId });
          item.chunks.shift(); // persisted below, so a crash resends at most this one chunk
          this.saveOutbox();
        }
        queue.splice(queue.indexOf(item), 1);
        this.log.info("queued reply delivered", { chatId: item.chatId, attempts: item.attempts + 1 });
      } catch (e) {
        item.attempts++;
        item.lastError = telegramErrorSummary(e);
        if (permanentSendFailure(e)) {
          this.log.error("queued reply dropped: Telegram will never accept it", { chatId: item.chatId, attempts: item.attempts, error: item.lastError });
          queue.splice(queue.indexOf(item), 1);
          continue;
        }
        item.nextAt = Date.now() + outboxRetryDelayMs(item.attempts);
        if (unknownSend(e) && e instanceof TelegramError) {
          item.status = "unknown";
          item.requestId = e.requestId;
          this.log.error("queued reply outcome unknown; held for reconciliation", { chatId: item.chatId, requestId: e.requestId });
          this.saveOutbox();
          await this.noticeHeld(item);
        }
      }
    }
    this.saveOutbox();
    if (queue.some((item) => item.status !== "unknown")) this.scheduleOutbox();
  }

  private async command(name: string, args: string, m: TgMessage, key: string): Promise<boolean> {
    const reply = (t: string) => this.sendMarkdown(m.chat.id, t, { replyTo: m.message_id, threadId: m.message_thread_id });
    switch (name) {
      case "start":
      case "help": {
        const extra = [...this.commands.entries()].map(([c, v]) => `/${c} ${v.help}`).join("\n");
        await reply(`${this.cfg.name} is listening.\n/new fresh conversation\n/stop stop the run\n/status state\n/outbox [resend|discard] <id>\n/model [provider/model]\n/compact\n/mirror <decision or dilemma>${extra ? "\n" + extra : ""}`);
        return true;
      }
      case "new":
      case "reset":
        await this.brain.reset(key);
        await reply("Fresh conversation.");
        return true;
      case "stop":
        await reply((await this.brain.stop(key)) ? "Stopping." : "Nothing is running.");
        return true;
      case "status": {
        const s = await this.brain.status(key);
        const held = this.heldReplies(m.chat.id, m.message_thread_id);
        const pending = this.pendingReplies(m.chat.id, m.message_thread_id);
        await reply("```\n" + JSON.stringify(s, null, 1).slice(0, 3_000) + "\n```\n" + `${held.length} replies with unknown delivery${held.length ? `: ${held.slice(0, 10).map((item) => item.id).join(", ")}\n/outbox lists all; check the chat before resend/discard.` : "."}` +
          (pending.length ? `\n${pending.length} replies queued for retry (last error: ${pending.at(-1)!.lastError ?? "unknown"}).` : ""));
        return true;
      }
      case "outbox": {
        const [action, id, ...extra] = args.split(/\s+/);
        if (!args || action === "list") {
          const held = this.heldReplies(m.chat.id, m.message_thread_id);
          await reply(held.length ? `Replies with unknown delivery (resending may duplicate):\n${held.map((item) => `${item.id}: /outbox resend ${item.id} or /outbox discard ${item.id}`).join("\n")}` : "No replies with unknown delivery in this chat/topic.");
          return true;
        }
        if (!["resend", "discard"].includes(action) || !id || extra.length) {
          await reply("Use /outbox, /outbox resend <id>, or /outbox discard <id>. Check the chat first: resending may duplicate a delivered reply.");
          return true;
        }
        // Wait for a current pass before authorizing replay; commands cannot race a send already in flight.
        await this.flushing;
        const item = this.heldReplies(m.chat.id, m.message_thread_id).find((entry) => entry.id === id);
        if (!item) { await reply("No held reply with that ID in this chat/topic."); return true; }
        if (action === "discard") {
          this.loadOutbox().splice(this.loadOutbox().indexOf(item), 1);
          this.saveOutbox();
          await reply(`Discarded held reply ${id}; nothing was resent.`);
        } else {
          item.status = undefined;
          item.unknownNoticeAttempted = undefined;
          item.firstAt = Date.now(); // explicit replay gets a fresh bounded retry window, even after a long hold
          item.attempts = 0;
          this.saveOutbox(); // explicit authorization survives restart before the retry
          await this.flushOutbox();
          await reply(item.status === "unknown" ? `Reply ${id} is held again: delivery is unknown.` : this.loadOutbox().includes(item) ? `Reply ${id} is queued for retry.` : item.chunks.length ? `Reply ${id} was dropped as undeliverable; it was not resent.` : `Resent held reply ${id}.`);
        }
        return true;
      }
      case "model":
        if (!args) {
          const s = await this.brain.status(key);
          await reply(`Model: ${s.model ?? this.cfg.model}\nSwitch: /model provider/model`);
        } else {
          await reply(await this.brain.setModel(key, args).catch((e) => `Not switched: ${(e as Error).message}`));
        }
        return true;
      case "compact":
        await reply(await this.brain.compact(key));
        return true;
      case "mirror":
        if (!args) {
          await reply("Tell me the decision or dilemma: /mirror <text>");
          return true;
        }
        await this.converse(m, key, { text: args, preface: MIRROR_INSTRUCTION, source: "telegram", senderId: m.from?.id });
        return true;
    }
    const extra = this.commands.get(name);
    if (extra) {
      await reply(await extra.run(args, m.chat.id, key).catch((e) => `/${name} failed: ${(e as Error).message}`));
      return true;
    }
    return false; // unknown /command: treat as ordinary text for the agent
  }

  private async onCallback(q: TgCallbackQuery): Promise<void> {
    if (!this.allowed(q.from.id)) {
      await this.api.answerCallbackQuery(q.id, "Not allowed").catch(() => {});
      return;
    }
    const data = q.data ?? "";
    const prefix = data.split(":")[0];
    const handler = this.callbacks.get(prefix);
    if (!handler) {
      await this.api.answerCallbackQuery(q.id, "This button is no longer handled").catch(() => {});
      return;
    }
    const note = await handler(q, data).catch((e) => `Failed: ${(e as Error).message}`);
    await this.api.answerCallbackQuery(q.id, typeof note === "string" ? note.slice(0, 190) : undefined).catch(() => {});
  }

  private async receiveDocument(
    target: TgMessage,
    doc: NonNullable<TgMessage["document"]>,
    images: { type: "image"; data: string; mimeType: string }[],
    notes: string[],
  ): Promise<void> {
    const name = (doc.file_name ?? "file").replace(/[^\w.-]+/g, "_");
    const path = this.mediaPath(target, `-${name}`);
    const data = await this.api.download(doc.file_id, path);
    if (doc.mime_type?.startsWith("image/")) {
      images.push({ type: "image", data: data.toString("base64"), mimeType: doc.mime_type });
    } else {
      notes.push(await formatReceivedFileNote(path, doc.mime_type));
    }
  }

  private describeReplySender(reply: TgMessage, chatId: number): string {
    if (this.botId !== undefined && reply.from?.id === this.botId) return "you (this bot)";
    const memberName = reply.from ? this.group(chatId)?.members[String(reply.from.id)] : undefined;
    if (memberName) return memberName;
    if (reply.from) {
      const full = [reply.from.first_name, reply.from.last_name].filter(Boolean).join(" ").trim();
      if (full) return full;
      if (reply.from.username) return `@${reply.from.username}`;
      return `user ${reply.from.id}`;
    }
    return "unknown";
  }

  private describeReply(reply: TgMessage, chatId: number): string {
    const sender = this.describeReplySender(reply, chatId);
    const media: string[] = [];
    if (reply.document) {
      const name = reply.document.file_name || "file";
      const mime = reply.document.mime_type ? ` (${reply.document.mime_type})` : "";
      media.push(`document: ${name}${mime}`);
    }
    if (reply.photo?.length) media.push("photo");
    if (reply.voice) media.push("voice");
    if (reply.audio) {
      const name = reply.audio.file_name ? `: ${reply.audio.file_name}` : "";
      const mime = reply.audio.mime_type ? ` (${reply.audio.mime_type})` : "";
      media.push(`audio${name}${mime}`);
    }
    const meta = `[replying to #${reply.message_id} from ${sender}${media.length ? `; ${media.join(", ")}` : ""}]`;
    const excerpt = (reply.text ?? reply.caption ?? "").slice(0, 400);
    return excerpt ? `${meta} [replying to: "${excerpt}"]` : meta;
  }

  /** A fresh, unguessable name in the media folder (the agent can write there, so names are never reused). */
  private mediaPath(m: TgMessage, suffix: string): string {
    const dir = join(this.cfg.home, "media");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return join(dir, `${m.chat.id}-${m.message_id}-${randomBytes(4).toString("hex")}${suffix}`);
  }

  private transcribe(path: string): Promise<string> {
    const cmd = this.cfg.stt;
    if (!cmd?.length) return Promise.resolve("");
    // "{file}" is the audio; "{output}" (optional) is a file the command writes the transcript to, else stdout.
    const outFile = `${path}.txt`;
    const args = cmd.map((a) => a.replace("{file}", path).replace("{output}", outFile));
    if (!cmd.some((a) => a.includes("{file}"))) args.push(path);
    const usesOutput = cmd.some((a) => a.includes("{output}"));
    // Speech-to-text runs inside the shell sandbox: the agent can change its scripts or models, so it gets no more power.
    const argv = sandboxArgv(this.brain.shellSandbox, args);
    return new Promise((resolve) => {
      // UltraTerm's ultrabot-stt keeps its lock in ~/.ultraterm, which the sandbox closes: it gets one in Carl's temp.
      const env = { ...cleanEnv(this.cfg), ...(this.cfg.ultraterm ? { ULTRABOT_STT_LOCK: join(this.cfg.home, "spill", "tmp", "ultrabot-stt.lock") } : {}) };
      let child;
      try {
        child = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "pipe", "pipe"], env });
      } catch (e) {
        this.log.error("speech-to-text failed to start", { error: (e as Error).message });
        return resolve("");
      }
      let out = "";
      let err = "";
      const MAX_OUT = 512 * 1024;
      const MAX_ERR = 64 * 1024;
      child.stdout.on("data", (b) => { if (out.length < MAX_OUT) out += String(b).slice(0, MAX_OUT - out.length); });
      child.stderr.on("data", (b) => { if (err.length < MAX_ERR) err += String(b).slice(0, MAX_ERR - err.length); });
      let killTimer: NodeJS.Timeout | undefined;
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        killTimer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 5_000);
        killTimer.unref();
      }, 120_000);
      timer.unref();
      const clearTimers = () => { clearTimeout(timer); if (killTimer) clearTimeout(killTimer); };
      child.on("error", (e) => { clearTimers(); this.log.error("speech-to-text failed to start", { error: e.message }); resolve(""); });
      child.on("close", (code) => {
        clearTimers();
        if (code !== 0) this.log.error("speech-to-text failed", { code, stderr: err.slice(-300) });
        if (code !== 0) return resolve("");
        if (usesOutput) {
          try { return resolve(readNoFollow(outFile).trim()); } catch (e) { this.log.error("speech-to-text wrote no transcript", { error: (e as Error).message }); return resolve(""); }
        }
        resolve(out.trim());
      });
    });
  }

  private readonly approvals = new Map<string, (answer: "approved" | "denied" | "cancelled", by?: string) => void>();
  /** The message each post card's buttons are on: a press must come from that message. */
  private readonly approvalMsgs = new Map<string, number>();

  /** Ask the operator to approve a dangerous command with buttons. Fails closed after 5 minutes. */
  async requestApproval(chatId: number, command: string, reason: string): Promise<"approved" | "denied" | "timeout"> {
    const id = randomBytes(6).toString("hex");
    if (!this.callbacks.has("ca")) await this.requestApprovalSetup();
    // Shown exactly, escaped, with invisible and direction-changing characters made visible; never truncated:
    // a command too long to read in chat is not approvable in chat.
    const visible = visibleControls(command);
    // One plain sentence first; the exact call follows in a collapsed quote, still complete and never truncated.
    const html = `<b>Approve?</b> ${escapeHtml(approvalSummary(command, reason, this.cfg.name))}\n<blockquote expandable><pre>${escapeHtml(visible)}</pre></blockquote>`;
    if (html.length > 4_000) {
      await this.api.sendMessage(chatId, `Refused without asking: a ${reason} request of ${command.length} characters is too long to review here.`).catch(() => {});
      return "denied";
    }
    const msg = await this.api.sendMessage(chatId, html, { parseMode: "HTML", buttons: [[{ text: "Run once", callback_data: `ca:${id}:yes` }, { text: "Deny", callback_data: `ca:${id}:no` }]] });
    this.approvalMsgs.set(id, msg.message_id);
    const answer = await new Promise<"approved" | "denied" | "timeout" | "cancelled">((resolve) => {
      const timer = setTimeout(() => { this.approvals.delete(id); this.approvalMsgs.delete(id); resolve("timeout"); }, 300_000);
      timer.unref();
      this.approvals.set(id, (a) => { clearTimeout(timer); this.approvals.delete(id); this.approvalMsgs.delete(id); resolve(a); });
    });
    if (answer === "cancelled") return "denied"; // shutdown: fail closed without posting a fake operator denial
    const mark = answer === "approved" ? "✅ approved" : answer === "denied" ? "⛔ denied" : "⌛ expired (not run)";
    await this.api.call("editMessageReplyMarkup", { chat_id: chatId, message_id: msg.message_id, reply_markup: { inline_keyboard: [] } }, { retries: 0 }).catch(() => {});
    await this.api.sendMessage(chatId, mark, { replyTo: msg.message_id, silent: true }).catch(() => {});
    return answer;
  }

  /**
   * An operator card for the post primitive: the exact text, shown escaped with invisible characters made visible and never
   * truncated, with Allow / Deny buttons. Only an allowed user's button press answers it (onCallback checks); it waits up to
   * 6 hours and then expires unanswered.
   */
  private cardSends: Promise<void> = Promise.resolve();

  async requestCard(chatId: number, text: string, yes: string): Promise<{ answer: "approved" | "denied" | "timeout" | "cancelled"; by?: string }> {
    const id = randomBytes(6).toString("hex");
    if (!this.callbacks.has("ca")) await this.requestApprovalSetup();
    // Never collapsed and never dropped: the whole card is shown, in as many messages as it takes, buttons on the last.
    // One card at a time, so the pieces of two cards never interleave; every piece carries the card id.
    const pieces = splitCard(visibleControls(text), 3000);
    const turn = this.cardSends.then(async () => {
      let msg: TgMessage | undefined;
      for (let i = 0; i < pieces.length; i++) {
        const last = i === pieces.length - 1;
        const html = `<b>Post approval ${id}${pieces.length > 1 ? ` (${i + 1}/${pieces.length})` : ""}</b>\n<pre>${escapeHtml(pieces[i])}</pre>`;
        msg = await this.api.sendMessage(chatId, html, { parseMode: "HTML", ...(last ? { buttons: [[{ text: yes, callback_data: `ca:${id}:yes` }, { text: "Deny", callback_data: `ca:${id}:no` }]] } : {}) });
      }
      return msg!;
    });
    this.cardSends = turn.then(() => undefined, () => undefined);
    const buttonMsg = await turn;
    this.approvalMsgs.set(id, buttonMsg.message_id);
    const result = await new Promise<{ answer: "approved" | "denied" | "timeout" | "cancelled"; by?: string }>((resolve) => {
      const timer = setTimeout(() => { this.approvals.delete(id); this.approvalMsgs.delete(id); resolve({ answer: "timeout" }); }, 6 * 3600_000);
      timer.unref();
      this.approvals.set(id, (a, by) => { clearTimeout(timer); this.approvals.delete(id); this.approvalMsgs.delete(id); resolve({ answer: a, by }); });
    });
    if (result.answer === "cancelled") return result; // shutdown: leave card untouched so the next start shows it again
    const mark = result.answer === "approved" ? "✅ allowed" : result.answer === "denied" ? "⛔ denied" : "⌛ expired (nothing done)";
    await this.api.call("editMessageReplyMarkup", { chat_id: chatId, message_id: buttonMsg.message_id, reply_markup: { inline_keyboard: [] } }, { retries: 0 }).catch(() => {});
    await this.api.sendMessage(chatId, mark, { replyTo: buttonMsg.message_id, silent: true }).catch(() => {});
    return result;
  }

  private async requestApprovalSetup(): Promise<void> {
    this.callbacks.set("ca", async (q, data) => {
      const [, reqId, choice] = data.split(":");
      const resolve = this.approvals.get(reqId);
      if (!resolve) return "This approval has expired.";
      const bound = this.approvalMsgs.get(reqId);
      if (bound !== undefined && q.message?.message_id !== bound) return "This button is not on that card.";
      resolve(choice === "yes" ? "approved" : "denied", String(q.from.id));
      return choice === "yes" ? "Allowed" : "Denied";
    });
  }

  /**
   * Send a file: photos (png/jpg/jpeg/webp/gif) go as sendPhoto, falling back to sendDocument when Telegram refuses the
   * photo; everything else is a document. The caption is plain text; one over Telegram's 1024 limit goes as a normal
   * message just before the file instead.
   */
  async sendFile(chatId: number, file: FileOutput, caption?: string, threadId?: number): Promise<TgMessage[]> {
    const sent: TgMessage[] = [];
    let cap = caption?.trim() || undefined;
    if (cap && cap.length > 1024) {
      sent.push(...(await this.sendMarkdown(chatId, cap, { threadId })));
      cap = undefined;
    }
    const ext = file.name.toLowerCase().split(".").pop() ?? "";
    const document = () => this.api.sendDocument(chatId, file.name, file.data, cap, threadId);
    if (["png", "jpg", "jpeg", "webp", "gif"].includes(ext)) {
      try {
        sent.push(await this.api.sendPhoto(chatId, file.name, file.data, cap, threadId));
      } catch (e) {
        if (!(e instanceof TelegramError) || e.status !== "failed") throw e;
        this.log.info("Telegram refused the photo; sending it as a document", { error: telegramErrorSummary(e) });
        sent.push(await document());
      }
    } else sent.push(await document());
    return sent;
  }

  /** Send Markdown as Telegram HTML, chunked; falls back to plain text when Telegram rejects the HTML. */
  async sendMarkdown(chatId: number, md: string, o: { replyTo?: number; threadId?: number; buttons?: InlineButton[][]; silent?: boolean; onChunkSent?: () => void } = {}): Promise<TgMessage[]> {
    const sent: TgMessage[] = [];
    const chunks = chunkMarkdown(md);
    for (let i = 0; i < chunks.length; i++) {
      const last = i === chunks.length - 1;
      const html = markdownToTelegramHtml(chunks[i]);
      const opts = { replyTo: i === 0 ? o.replyTo : undefined, threadId: o.threadId, buttons: last ? o.buttons : undefined, silent: o.silent };
      try {
        sent.push(await this.api.sendMessage(chatId, html, { ...opts, parseMode: "HTML" }));
      } catch (e) {
        if (!(e instanceof TelegramError) || e.code !== 400 || e.status !== "failed") throw e;
        sent.push(await this.api.sendMessage(chatId, safeSliceHead(htmlToPlain(html), 4096), opts));
      }
      o.onChunkSent?.();
    }
    return sent;
  }
}

/** One message that shows the reply as it streams, then becomes (the first chunk of) the final reply. */
class Draft {
  private messageId?: number;
  private shown = "";
  private pending = "";
  private toolLine = "";
  private lastEdit = 0;
  private timer?: NodeJS.Timeout;
  private readonly started = Date.now();
  private chain: Promise<unknown> = Promise.resolve();
  private finished = false;
  private unknownError?: TelegramError;
  /** Final-reply chunks Telegram accepted (for partial-failure recovery). */
  chunksSent = 0;
  /** If an idempotent final edit needs a durable retry, preserve its own-draft target instead of creating a copy. */
  pendingEditId?: number;

  private readonly api: TelegramApi;
  private readonly chatId: number;
  private readonly replyTo: number;
  private readonly threadId: number | undefined;
  private readonly stream: boolean;
  constructor(api: TelegramApi, chatId: number, replyTo: number, threadId: number | undefined, stream: boolean) {
    this.api = api;
    this.chatId = chatId;
    this.replyTo = replyTo;
    this.threadId = threadId;
    this.stream = stream;
  }

  update(text: string): void {
    this.pending = text;
    this.toolLine = "";
    this.schedule();
  }

  tool(name: string, detail: string): void {
    this.toolLine = `⚙ ${name}${detail ? ": " + detail : ""}`;
    this.schedule();
  }

  private render(): string {
    const body = this.pending.length > 3_500 ? "…" + safeSliceTail(this.pending, 3_500) : this.pending;
    return [body, this.toolLine].filter(Boolean).join("\n\n");
  }

  private schedule(): void {
    if (!this.stream || this.finished || this.timer) return;
    const since = Date.now() - this.started;
    const wait = Math.max(since < FIRST_DRAFT_MS ? FIRST_DRAFT_MS - since : 0, EDIT_INTERVAL_MS - (Date.now() - this.lastEdit), 0);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.chain = this.chain.then(() => this.flush()).catch((e) => {
        if (unknownSend(e) && e instanceof TelegramError) this.unknownError = e;
      });
    }, wait);
  }

  private async flush(): Promise<void> {
    if (this.unknownError) throw this.unknownError;
    if (this.finished) return;
    if (!this.toolLine && couldBeSilentReply(this.pending)) return;
    const text = this.render();
    if (!text.trim() || text === this.shown) return;
    this.lastEdit = Date.now();
    // Drafts are plain text: half-written Markdown would fail Telegram's HTML parser mid-stream.
    if (this.messageId === undefined) {
      const m = await this.api.sendMessage(this.chatId, text, { replyTo: this.replyTo, threadId: this.threadId, silent: true });
      this.messageId = m.message_id;
    } else {
      await this.api.editMessageText(this.chatId, this.messageId, text).catch((e) => {
        if (!(e instanceof TelegramError && e.status === "failed" && /not modified/i.test(e.description))) throw e;
      });
    }
    this.shown = text;
  }

  /** End without sending a reply; if a streaming draft was already posted (e.g. a tool line), delete it cleanly. */
  async discard(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.chain.catch(() => {});
    this.finished = true;
    if (this.messageId !== undefined) {
      await this.api.deleteMessage(this.chatId, this.messageId).catch(() => {});
      this.messageId = undefined;
    }
  }

  async finish(markdown: string): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.chain.catch(() => {});
    this.finished = true;
    if (this.unknownError) throw this.unknownError;
    // Telegram does not notify on edits. After a long run, replace the silent draft so the reply pings.
    if (this.messageId !== undefined && Date.now() - this.started > 15_000) {
      await this.api.deleteMessage(this.chatId, this.messageId).catch(() => {}); // best-effort own-draft cleanup, not an unknown final send
      this.messageId = undefined;
    }
    const chunks = chunkMarkdown(markdown);
    for (let i = 0; i < chunks.length; i++) {
      const html = markdownToTelegramHtml(chunks[i]);
      const editable = i === 0 && this.messageId !== undefined;
      this.pendingEditId = editable ? this.messageId : undefined;
      const send = async (text: string, parseMode?: "HTML") => {
        if (!editable) return this.api.sendMessage(this.chatId, text, { parseMode, replyTo: i === 0 ? this.replyTo : undefined, threadId: this.threadId });
        try { return await this.api.editMessageText(this.chatId, this.messageId!, text, { parseMode }); }
        catch (e) {
          if (!(e instanceof TelegramError) || e.status !== "unknown") throw e;
          // One bounded retry is safe only for the same text on our own known draft ID.
          return this.api.editMessageText(this.chatId, this.messageId!, text, { parseMode });
        }
      };
      try {
        await send(html, "HTML");
      } catch (e) {
        if (e instanceof TelegramError && e.status === "failed" && /not modified/i.test(e.description)) { this.pendingEditId = undefined; this.chunksSent++; continue; }
        if (!(e instanceof TelegramError) || e.code !== 400 || e.status !== "failed") throw e;
        await send(safeSliceHead(htmlToPlain(html), 4096));
      }
      this.pendingEditId = undefined;
      this.chunksSent++;
    }
  }
}

/** Split a card's text into pieces of at most `max` characters, on blank lines or line ends where it can (a single longer line is cut). */
export function splitCard(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n\n", max);
    if (cut < max / 2) cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = safeSplitIndex(rest, max, 1);
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  out.push(rest);
  return out;
}
