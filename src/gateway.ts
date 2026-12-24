// The gateway process: wires config, psyche, brain, channels, API and schedules; owns status and shutdown.
import { refuseUnconfiguredChat } from "./send-target.ts";
import { execFileSync } from "node:child_process";
import type { ToolDefinition } from "./tool-types.ts";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { assistantText, Brain, listSessionFiles, transcriptEntries } from "./brain.ts";
import { chunkMarkdown } from "./channels/format.ts";
import { TelegramChannel } from "./channels/telegram.ts";
import { TelegramError, telegramErrorSummary } from "./channels/telegram-api.ts";
import { type CarlConfig, ensureHome, secret } from "./config.ts";
import { Log } from "./log.ts";
import { Asks, moduleAskTools } from "./asks.ts";
import { adoptionReport, individuationPrompt, parseIndividuation, Psyche, readJsonl } from "./psyche.ts";
import { isSilentReply } from "./reply-text.ts";
import { type Job, Scheduler } from "./scheduler.ts";
import type { RunResult } from "./schedule-waste.ts";
import { cleanEnv, operatorJobEnv, sandboxArgv } from "./sandbox.ts";
import { ApiServer, json } from "./server.ts";
import { carlTools, type FileOutput, type Outbox } from "./tools.ts";
import { GroupArchive, groupHistoryTool } from "./group-archive.ts";
import { Feedback } from "./feedback.ts";
import { CARL_CHECK, WorkLedger, workStatusCheck, workTools, type WorkRequest } from "./work.ts";
import { COMMIT, VERSION } from "./version.ts";
import { PostService } from "./post/service.ts";
import { CardDesk } from "./post/cards.ts";
import { sessionProblems } from "./post/key.ts";
import { defaultRegistry } from "./post/registry.ts";
import { realRunner } from "./post/runner.ts";
import type { UpdateControls } from "./update.ts";

export const ULTRATERM_LEARNING = "Lessons come from UltraTerm Dream and Nightmare: they read Carl's shadow and decision ledgers with every other agent's work, and approved lessons reach Carl through shared memory. Carl runs no separate individuation pass.";

export interface GatewayPlugin {
  name: string;
  start(gw: Gateway): Promise<void> | void;
  stop?(): Promise<void> | void;
}

export type SendTarget =
  | { kind: "none" }
  | { kind: "telegram"; chatId: number; threadId?: number }
  | { kind: "slack"; channel: string; thread?: string }
  | { kind: "discord"; channel: string };

/**
 * Resolve a send target: a conversation key ("telegram:dm:<id>", "telegram:group:<id>[:<thread>]",
 * "slack:<channel>[:<thread_ts>]", "slack:dm:<channel>", "discord:<channel>", "discord:dm:<channel>").
 * "home"/"none" are resolved by the caller (Gateway.send).
 */
export function parseSendTarget(target: string): SendTarget {
  if (target === "none") return { kind: "none" };
  const t = target.match(/^telegram:(dm|group):(-?\d+)(?::(\d+))?$/);
  if (t) return { kind: "telegram", chatId: Number(t[2]), threadId: t[3] !== undefined ? Number(t[3]) : undefined };
  if (target.startsWith("slack:")) {
    let tail = target.slice(6);
    let thread: string | undefined;
    if (tail.startsWith("dm:")) tail = tail.slice(3);
    else {
      const i = tail.indexOf(":");
      if (i !== -1) { thread = tail.slice(i + 1); tail = tail.slice(0, i); }
    }
    if (tail !== "home" && !/^[A-Z0-9]+$/.test(tail)) throw new Error(`bad slack target "${target}"`);
    return { kind: "slack", channel: tail, thread };
  }
  if (target.startsWith("discord:")) {
    let tail = target.slice(8);
    if (tail.startsWith("dm:")) tail = tail.slice(3);
    if (tail !== "home" && !/^\d+$/.test(tail)) throw new Error(`bad discord target "${target}"`);
    return { kind: "discord", channel: tail };
  }
  throw new Error(`bad send target "${target}"`);
}

export class Gateway {
  readonly log: Log;
  readonly psyche: Psyche;
  readonly brain: Brain;
  readonly scheduler: Scheduler;
  readonly post: PostService;
  private hooks?: { journal: import("./hooks.ts").HookJournal; resume: () => void };
  telegram?: TelegramChannel;
  /** Set by the update plugin: Telegram /update, its buttons and the portal all use the same actions. */
  updates?: UpdateControls;
  /** Set by the CLI: ask for a restart on installed code. It waits for running work and is deferred, never forced. */
  requestUpdateRestart?: () => boolean;
  private asks?: Asks;
  slack?: import("./channels/slack.ts").SlackChannel;
  discord?: import("./channels/discord.ts").DiscordChannel;
  api?: ApiServer;
  readonly startedAt = new Date();
  private statusTimer?: NodeJS.Timeout;
  private stopping = false;
  get isStopping(): boolean { return this.stopping; }
  private readonly plugins: GatewayPlugin[] = [];
  private readonly pidFile: string;
  exitCode = 0;
  /** Post accounts whose session command did not resolve at start (shown by `carl post status`, delivered to the home chat). */
  private postSessionProblems: string[] = [];
  private cardTimer?: NodeJS.Timeout;

  readonly cfg: CarlConfig;
  constructor(cfg: CarlConfig, opts: { verbose?: boolean; secondary?: boolean } = {}) {
    this.cfg = cfg;
    ensureHome(cfg);
    this.log = new Log(join(cfg.home, "logs", "carl.log"), opts.verbose);
    this.psyche = new Psyche(cfg.home, cfg.learning);
    this.psyche.seed();
    this.pidFile = join(cfg.home, "state", "gateway.pid");
    const outbox: Outbox = { send: (target, text, file) => this.send(target, text, file) };
    const feedback = new Feedback(cfg, this.log, (target, text) => this.send(target, text));
    this.scheduler = new Scheduler(cfg.home, this.log, {
      prompt: (job) => this.runPromptJob(job),
      builtin: { feedback: () => cfg.feedback ? feedback.tick() : Promise.resolve(""), individuation: () => this.individuate(), post: (job, o) => this.post.runScheduled(job, o) },
      // The message is the job's own words. Its internal schedule id/name is not shown to the operator
      // Failures already name the job.
      deliver: async (job, text) => {
        await this.send(job.deliver, text);
      },
      // A schedule waste blocker is an operator notice: it goes to the home chat, never to the job's own target.
      notify: async (text) => {
        await this.send("home", text);
      },
      // Health gate for automatic retry of failed schedules: wait until both this gateway and UltraBot are healthy.
      isHealthy: () => this.isHealthyForScheduleRetry(),
      // Command jobs run under the shell sandbox too: the scripts and tools they call are ones the agent can change.
      commandSandbox: () => ({ wrap: (argv) => sandboxArgv(this.brain.shellSandbox, argv), env: cleanEnv(cfg), operatorEnv: operatorJobEnv(cfg), cwd: cfg.workspace }),
    });
    this.post = new PostService({
      home: cfg.home, config: cfg.post, run: realRunner, registry: defaultRegistry(), scheduler: this.scheduler,
      notify: (m) => this.sendDirect("home", m),
      sessionProblems: () => this.postSessionProblems,
    });
    const asks = cfg.asks ? new Asks(cfg.home) : undefined;
    this.asks = asks;
    const groupTools = (): ToolDefinition[] => {
      if (!cfg.telegram.enabled || !cfg.telegram.groups.length) return [];
      const ledger = new WorkLedger(cfg.home);
      return [groupHistoryTool(new GroupArchive(cfg.home), cfg.telegram.allowFrom, (chat) => ledger.lastQueued(chat)), ...workTools(cfg, ledger, (request, cause) => this.tellWorkQueueFailure(request, cause), (dir) => this.brain.workSenderFor(dir))];
    };
    this.brain = new Brain(cfg, this.psyche, this.log, () => [...carlTools(this.psyche, this.scheduler, outbox, Object.keys(cfg.post.accounts).length ? this.post : undefined, this.brain.shellSandbox), ...moduleAskTools(cfg, asks), ...groupTools()], { shared: true, secondary: opts.secondary });
    this.brain.replyCheck = workStatusCheck(cfg);
  }

  use(plugin: GatewayPlugin): this {
    this.plugins.push(plugin);
    return this;
  }

  async start(): Promise<void> {
    this.claimPid();
    this.log.info("carl starting", { version: VERSION, commit: COMMIT, home: this.cfg.home, model: this.cfg.model, pid: process.pid });
    await this.brain.init();
    // One transcriber for every channel, so only one transcription runs at a time.
    const ultravox = this.cfg.ultravox ? new (await import("./ultravox.ts")).Ultravox(this.cfg, () => this.brain.shellSandbox) : undefined;
    if (this.cfg.telegram.enabled) {
      const token = secret(this.cfg.home, this.cfg.telegram.tokenEnv, this.cfg.envFiles);
      if (!token) throw new Error(`telegram is enabled but ${this.cfg.telegram.tokenEnv} is not set (environment or ${join(this.cfg.home, ".env")})`);
      this.telegram = new TelegramChannel(this.cfg, token, this.brain, this.log, ultravox);
      this.telegram.onStatus = () => { this.writeStatus(); if (this.telegram?.status.state === "connected") this.scheduler.onHealthy(); };
      if (this.asks) { const asks = this.asks; this.telegram.expecting = (chat, member) => asks.waitingOn(chat, member); }
      this.registerCommands(this.telegram);
      const tg = this.telegram;
      this.brain.approver = (key) => async (command, reason) => {
        const m = key.match(/^telegram:(?:dm|group):(-?\d+)/);
        if (!m) return "unattended";
        const chat = Number(m[1]);
        // Approval cards go only to the operator's own chats: a group conversation asks in the home DM.
        const target = this.cfg.telegram.allowFrom.includes(chat) || chat === this.cfg.telegram.homeChat ? chat : this.cfg.telegram.homeChat;
        if (!target) return "unattended";
        return tg.requestApproval(target, target === chat ? command : `${command}\n\n(from the group conversation ${chat})`, reason);
      };
    }
    if (this.cfg.slack.enabled) {
      const { SlackChannel } = await import("./channels/slack.ts");
      const app = secret(this.cfg.home, this.cfg.slack.appTokenEnv, this.cfg.envFiles);
      const bot = secret(this.cfg.home, this.cfg.slack.botTokenEnv, this.cfg.envFiles);
      if (!app || !bot) throw new Error(`slack is enabled but ${!app ? this.cfg.slack.appTokenEnv : this.cfg.slack.botTokenEnv} is not set`);
      this.slack = new SlackChannel(this.cfg.slack, app, bot, this.brain, this.log, join(this.cfg.home, "media"), ultravox);
    }
    if (this.cfg.discord.enabled) {
      const { DiscordChannel } = await import("./channels/discord.ts");
      const token = secret(this.cfg.home, this.cfg.discord.tokenEnv, this.cfg.envFiles);
      if (!token) throw new Error(`discord is enabled but ${this.cfg.discord.tokenEnv} is not set`);
      this.discord = new DiscordChannel(this.cfg.discord, token, this.brain, this.log, join(this.cfg.home, "media"), ultravox);
    }
    const baseApprover = this.brain.approver;
    this.brain.approver = (key) => async (command, reason) => {
      const m = key.match(/^slack:(?:dm:)?([A-Z0-9]+)(?::([\d.]+))?$/);
      if (m && this.slack) return this.slack.requestApproval(m[1], m[2], command, reason);
      const d = key.match(/^discord:(?:dm:)?(\d+)$/);
      if (d && this.discord) return this.discord.requestApproval(d[1], command, reason);
      return baseApprover(key)(command, reason);
    };
    if (this.cfg.api.enabled) {
      const key = secret(this.cfg.home, this.cfg.api.keyEnv, this.cfg.envFiles);
      if (!key) throw new Error(`api is enabled but ${this.cfg.api.keyEnv} is not set (environment or ${join(this.cfg.home, ".env")})`);
      this.api = new ApiServer(this.cfg, key, this.brain, this.log, () => this.health());
    }
    if (this.api) {
      const { mountPortal, publicAsset } = await import("./portal/api.ts");
      mountPortal(this.api, this);
      this.api.publicAsset = publicAsset;
      if (Object.keys(this.cfg.hooks).length) {
        const { mountHooks } = await import("./hooks.ts");
        this.hooks = mountHooks(this.api, this, this.cfg.hooks);
      }
    }
    const hasPostAccounts = Object.keys(this.cfg.post.accounts).length > 0;
    if (hasPostAccounts) {
      // `carl post` is a client of this route; the approval key exists only in this process (post/key.ts).
      if (this.api) {
        const { handlePost } = await import("./post/api.ts");
        this.api.route("POST", /^\/carl\/post$/, async (_q, res, _u, body) => json(res, 200, await handlePost(this.post, body ?? {})));
      } else this.log.warn("post: the API is off, so `carl post` cannot reach the gateway; enable api in carl.json");
    }
    for (const p of this.plugins) await p.start(this);
    if (this.api) await this.api.start();
    this.hooks?.resume();
    const channelStarts: Promise<void>[] = [];
    if (this.telegram) channelStarts.push(this.telegram.start());
    if (this.slack) channelStarts.push(this.slack.start());
    if (this.discord) channelStarts.push(this.discord.start());
    if (channelStarts.length) await Promise.all(channelStarts);
    if (this.stopping) return; // stopped while a channel was still waiting for the network
    if (hasPostAccounts) this.startPostDesk();
    if (this.brain.primaryUnavailable) {
      const u = this.brain.primaryUnavailable;
      // One alert per start, to the home chat; a failed send is logged by name and never stops the gateway.
      this.sendDirect("home", `Carl started on ${u.start}: carl.json names ${u.primary}, which is not in the model registry (${u.error}). Fix "model" in carl.json.`)
        .catch((e) => this.log.error("owner alert not sent", { error: (e as Error).message }));
    }
    if (this.cfg.learning === "carl") this.scheduler.ensureBuiltin("individuation", "Individuation", "40 5 * * *");
    else this.scheduler.pauseBuiltin("individuation", "learning"); // UltraTerm Dream and Nightmare own the learning loop
    if (this.cfg.feedback) this.scheduler.ensureBuiltin("feedback", "Feedback intake", `every ${this.cfg.feedback.intervalMinutes}m`, "none");
    else this.scheduler.pauseBuiltin("feedback", "config");
    this.scheduler.start();
    this.writeStatus();
    this.statusTimer = setInterval(() => this.writeStatus(), 15_000);
    this.scheduler.onHealthy();
    this.statusTimer.unref();
    this.log.info("carl ready", { telegram: this.telegram?.status.state ?? "off", api: this.api?.status.state ?? "off" });
  }

  async stop(reason: string): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.log.info("carl stopping", { reason });
    // One part that cannot stop must not keep the rest from it: the model and MCP processes would be left running.
    const step = async (name: string, fn: () => unknown) => {
      try { await fn(); } catch (e) { this.log.error("stopping one part failed", { part: name, error: (e as Error).message }); }
    };
    await step("api requests", () => this.api?.drain());
    await step("schedules", () => this.scheduler.stop(reason));
    await step("telegram", () => this.telegram?.stop());
    await step("slack", () => this.slack?.stop());
    await step("discord", () => this.discord?.stop());
    await step("conversations", () => this.brain.shutdown());
    await step("api", () => this.api?.stop());
    await step("hooks", () => this.hooks?.journal.close());
    for (const p of this.plugins) {
      try {
        await p.stop?.();
      } catch (e) {
        this.log.error("plugin stop failed", { plugin: p.name, error: (e as Error).message });
      }
    }
    if (this.statusTimer) clearInterval(this.statusTimer);
    if (this.cardTimer) clearInterval(this.cardTimer);
    // A gateway that never claimed the pid (it lost the race to another) must not mark the live one stopped.
    if (this.ownsPid) this.writeStatus("stopped", reason);
    try {
      if (existsSync(this.pidFile) && readFileSync(this.pidFile, "utf8").trim() === String(process.pid)) unlinkSync(this.pidFile);
    } catch {}
  }

  private claimPid(): void {
    if (existsSync(this.pidFile)) {
      const other = Number(readFileSync(this.pidFile, "utf8").trim());
      // A live pid only blocks start when it is really a Carl gateway (pids are reused after a reboot).
      if (other && other !== process.pid && alive(other) && isCarl(other)) throw new Error(`another Carl gateway (pid ${other}) is running on ${this.cfg.home}`);
    }
    writeFileSync(this.pidFile, String(process.pid), { mode: 0o600 });
    this.ownsPid = true;
  }
  private ownsPid = false;

  health(): Record<string, unknown> {
    return {
      name: this.cfg.name,
      version: VERSION,
      commit: COMMIT,
      pid: process.pid,
      startedAt: this.startedAt.toISOString(),
      model: this.cfg.model,
      activeRuns: this.brain.busyCount(),
      activeSchedules: this.scheduler.runningCount(),
      blockingSchedules: this.scheduler.blockingCount(),
      runningSchedules: this.scheduler.runningJobs(),
      conversations: this.brain.activeConversations().length,
      telegram: this.telegram?.status ?? { state: "off" },
      slack: this.slack?.status ?? { state: "off" },
      discord: this.discord?.status ?? { state: "off" },
      api: this.api ? { ...this.api.status, port: this.cfg.api.port } : { state: "off" },
    };
  }

  /** True once this gateway (and primary UltraBot when running as a secondary bot) is healthy enough to retry failed schedules. */
  isHealthyForScheduleRetry(): boolean {
    if (this.scheduler.isDraining()) return false;
    if (this.cfg.telegram.enabled && this.telegram?.status.state !== "connected") return false;
    const primaryHome = join(homedir(), ".carl");
    if (this.cfg.home !== primaryHome) {
      const primaryStatus = join(primaryHome, "state", "status.json");
      if (existsSync(primaryStatus)) {
        try {
          const st = JSON.parse(readFileSync(primaryStatus, "utf8")) as { state?: string; updatedAt?: string; telegram?: { state?: string } };
          if (st.state !== "running") return false;
          const age = st.updatedAt ? Date.now() - Date.parse(st.updatedAt) : Number.NaN;
          if (!Number.isFinite(age) || age > 120_000) return false;
          if (st.telegram?.state && st.telegram.state !== "off" && st.telegram.state !== "connected") return false;
        } catch {
          return false;
        }
      }
    }
    return true;
  }

  writeStatus(state = "running", reason?: string): void {
    const file = join(this.cfg.home, "state", "status.json");
    const body = { ...this.health(), state, reason, updatedAt: new Date().toISOString() };
    try {
      writeFileSync(`${file}.tmp`, JSON.stringify(body, null, 2), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    } catch (e) {
      this.log.error("cannot write status", { error: (e as Error).message });
    }
    try {
      this.emitStatus?.(body);
    } catch (e) {
      this.log.error("status hook failed", { error: (e as Error).message });
    }
  }
  /**
   * Posting is configured: check the session commands resolve (a delivered error and a flag in `carl post status` when not), and
   * show the operator's cards (approve, clear-pending, record-live) on their Telegram home chat. Only a button press there answers one.
   */
  private startPostDesk(): void {
    this.postSessionProblems = sessionProblems(this.cfg.post.accounts, this.brain.resolvedPrograms);
    if (this.postSessionProblems.length) {
      for (const p of this.postSessionProblems) this.log.error("post: session command does not resolve", { problem: p });
      void this.send("home", `Carl cannot post: ${this.postSessionProblems.join(" ")}`).catch((e) => this.log.warn("post session warning not delivered", { error: (e as Error).message }));
    }
    const chat = this.cfg.telegram.homeChat;
    if (!this.cfg.telegram.enabled || !chat) this.log.warn("post: no Telegram home chat; approval cards cannot be answered, so nothing can be approved");
    const desk = new CardDesk(this.post, (text) => (this.telegram && chat ? this.telegram.requestCard(chat, text, "Allow") : undefined), (m) => void this.send("home", m).catch((e) => this.log.warn("post notice not delivered", { error: (e as Error).message })));
    const pump = () => void desk.pump().catch((e) => this.log.error("post cards failed", { error: (e as Error).message }));
    this.cardTimer = setInterval(pump, 4_000);
    this.cardTimer.unref();
  }

  /** Hook for compatibility writers (UltraTerm's gateway_state.json). */
  emitStatus?: (status: Record<string, unknown>) => void;

  /** Deliver Markdown to "home", "none", a chat id, or a conversation key; optionally with a file. */
  async send(target: string, text: string, file?: FileOutput): Promise<string> {
    if (target === "none") return "Not delivered (target none).";
    const route = target.startsWith("telegram:") || target.startsWith("slack:") || target.startsWith("discord:") ? parseSendTarget(target) : undefined;
    if (route?.kind === "telegram") {
      if (!this.telegram) throw new Error("telegram is not enabled");
      const { chatId, threadId } = route;
      const refusal = refuseUnconfiguredChat(this.cfg, chatId);
      if (refusal) throw new Error(refusal);
      return file ? this.sendTelegramFile(chatId, text, file, threadId) : this.sendTelegramText(chatId, text, threadId);
    }
    if (route?.kind === "slack") {
      if (!this.slack) throw new Error("slack is not enabled");
      const n = await this.slack.send(route.channel, text, route.thread, file);
      return `Delivered to Slack (${n} message${n === 1 ? "" : "s"}).`;
    }
    if (route?.kind === "discord") {
      if (!this.discord) throw new Error("discord is not enabled");
      const n = await this.discord.deliver(route.channel, text, file);
      return `Delivered to Discord (${n} message${n === 1 ? "" : "s"}).`;
    }
    if (!this.telegram) throw new Error("no messaging channel is enabled");
    const chatId = target === "home" ? this.cfg.telegram.homeChat : Number(target);
    if (!chatId || !Number.isSafeInteger(chatId)) throw new Error(target === "home" ? "telegram.homeChat is not configured" : `bad chat id "${target}"`);
    const refusal = refuseUnconfiguredChat(this.cfg, chatId);
    if (refusal) throw new Error(refusal);
    return file ? this.sendTelegramFile(chatId, text, file) : this.sendTelegramText(chatId, text);
  }

  private async sendTelegramText(chatId: number, text: string, threadId?: number): Promise<string> {
    let chunksSent = 0;
    try {
      const sent = await this.telegram!.sendMarkdown(chatId, text, { threadId, onChunkSent: () => { chunksSent++; } });
      return `Delivered (${sent.length} message${sent.length === 1 ? "" : "s"}).`;
    } catch (e) {
      const unknown = e instanceof TelegramError && e.status === "unknown";
      this.log.error(unknown ? "outbound message outcome unknown; held for reconciliation" : "outbound message delivery failed", { agent: this.cfg.name, chatId, error: telegramErrorSummary(e), chunksSent });
      // Only what did not go out is queued: chunks Telegram already took are not sent twice.
      this.telegram!.enqueue(chatId, chunkMarkdown(text).slice(chunksSent), threadId, e);
      // Say what already went out, so a caller with a partial delivery never resends the whole text.
      const sentNote = chunksSent > 0 ? `${chunksSent} part${chunksSent === 1 ? "" : "s"} already delivered; ` : "";
      if (unknown) return `${sentNote}Telegram outcome unknown for the rest (request ${e.requestId}); held for reconciliation, not retried.`;
      const pending = this.telegram!.pendingCount();
      return pending ? `${sentNote}Telegram refused the rest for now (${(e as Error).message}); queued for retry with backoff (${pending} pending).`
        : `${sentNote}Telegram will never accept the rest (${(e as Error).message}); not queued.`;
    }
  }

  /** Files have no retry queue: a refusal throws, so the caller knows the file did not go out. */
  private async sendTelegramFile(chatId: number, text: string, file: FileOutput, threadId?: number): Promise<string> {
    const sent = await this.telegram!.sendFile(chatId, file, text, threadId);
    return `Delivered (${sent.length} message${sent.length === 1 ? "" : "s"}).`;
  }

  private async tellWorkQueueFailure(request: WorkRequest, cause: string): Promise<void> {
    const { chat, title, messageIds } = request;
    const notice = `Could not queue work from group ${chat}: ${title}\nMessage ids: ${messageIds.join(", ") || "(none)"}\n${cause}`;
    try {
      const home = this.cfg.telegram.homeChat;
      if (!this.telegram || !home || home <= 0) throw new Error("telegram.homeChat is not configured as a direct chat");
      // Like other operator notices, send directly, without reporting uncertain delivery as success.
      // Plain text preserves command diagnostics; keep every chunk below Telegram's UTF-16 limit.
      for (const chunk of notice.match(/[\s\S]{1,1900}/gu) ?? []) await this.telegram.api.sendMessage(home, chunk);
    } catch (e) {
      this.log.error("could not deliver work queue failure to the operator", { chat, error: (e as Error).message, notice });
      throw e;
    }
  }

  /** Send to Telegram now, with no retry queue: a failure throws, so the caller knows the operator was not told. */
  private async sendDirect(target: string, text: string): Promise<void> {
    if (!this.telegram) throw new Error("no messaging channel is enabled");
    const chatId = target === "home" ? this.cfg.telegram.homeChat : Number(target);
    if (!chatId || !Number.isSafeInteger(chatId)) throw new Error("telegram.homeChat is not configured");
    await this.telegram.sendMarkdown(chatId, text);
  }

  private async runPromptJob(job: Job): Promise<string | RunResult> {
    const key = `schedule:${job.id}`;
    await this.brain.reset(key); // every run starts fresh; storage sweep retains only the latest transcript per schedule
    if (job.model) await this.brain.setModel(key, job.model);
    let timedOut = false;
    const limit = setTimeout(() => { timedOut = true; void this.brain.stop(key); }, Scheduler.RUN_TIMEOUT_MS - 5_000);
    limit.unref();
    const result = await this.brain.ask(key, { text: job.prompt!, source: "schedule" }).finally(() => clearTimeout(limit));
    const usage = { tokensIn: result.usage?.input, tokensOut: result.usage?.output, cost: result.usage?.cost };
    // A failed run spent tokens too: the waste check counts them (the scheduler reads `usage` off the error).
    // A run cut at the cap says so (it was reported as a bare "stopped", which read like an operator stop).
    if (!result.ok) throw Object.assign(new Error(timedOut ? `timed out: no result within ${Scheduler.RUN_TIMEOUT_MS / 60_000} minutes (Carl's run cap); the run was stopped` : result.error ?? "stopped"), { usage });
    return { text: result.text, ...usage };
  }

  /** Daily individuation: Self against behaviour; rewrites integrated.md and reports contradictions and proposals. */
  async individuate(): Promise<string> {
    if (this.cfg.learning === "ultraterm") return ULTRATERM_LEARNING;
    const since = this.psyche.lastIndividuation();
    // Provider login/quota/model refusals are infrastructure already surfaced by doctor and the provider cards.
    // Keep them in the ledger for /shadow and UltraTerm, but never offer them to individuation as behaviour.
    const shadow = this.psyche.shadowSince(since).filter((e) => e.kind !== "provider_failed");
    const decisions = this.psyche.decisions(30);
    const sinceMs = since ? Date.parse(since) : Date.now() - 86_400_000;
    const replies: string[] = [];
    for (const s of listSessionFiles(this.cfg.home).filter((f) => f.mtime > sinceMs && !f.key.startsWith("schedule:") && f.key !== "inspect").slice(0, 12)) {
      const withheld = shadow.filter((e) => e.kind === "unverified_claim" && e.conversation === s.key && e.evidence).map((e) => e.evidence!);
      replies.push(...collectBehaviourReplies((s.file.endsWith(".json") ? transcriptEntries(s.file) : readJsonl<any>(s.file)).slice(-80), s.key, sinceMs, withheld));
    }
    if (!shadow.length && !replies.length) return "";
    const pending = this.psyche.queuedProposals().filter((q) => q.status === "pending").map((q) => q.text);
    const reply = await this.brain.oneShot(
      individuationPrompt(
        this.psyche.read("self.md"),
        this.psyche.read("integrated.md"),
        shadow,
        decisions,
        replies.slice(-30).join("\n"),
        this.psyche.procedures().filter((p) => p.status === "applied").map((p) => p.text),
        this.psyche.read("persona.md"),
        pending,
      ),
      { system: "You are Carl reflecting on your own conduct. Be exact and unsparing; cite evidence; never invent incidents." },
    );
    const parts = parseIndividuation(reply);
    // Finding nothing new is a normal night, not a failed schedule; the existing lessons stay.
    const written = this.psyche.writeIntegrated(parts.lessons);
    if (!parts.lessons) this.log.warn("individuation reply had no Lessons section; lessons left unchanged", { replyStart: reply.slice(0, 200) });
    this.log.info(written ? "individuation complete" : "individuation complete: no new lessons", { shadow: shadow.length, replies: replies.length, lessons: written });
    const adopted = this.psyche.adoptProposals(parts.proposals);
    if (adopted.applied.length || adopted.queued.length) this.log.info("individuation proposals", { applied: adopted.applied.map((p) => p.id), queued: adopted.queued.map((q) => q.id), already: adopted.already.length });
    const contradictions = parts.contradictions && !/^none( found)?\.?$/i.test(parts.contradictions.trim()) ? parts.contradictions : "";
    const actions = adoptionReport({ ...adopted, already: [] });
    if (!contradictions && !actions) return "";
    return [`Self vs. behaviour since ${since?.slice(0, 10) ?? "yesterday"} (${shadow.length} shadow entries, ${replies.length} replies).`, contradictions && `**Contradictions**\n${contradictions}`, actions].filter(Boolean).join("\n\n");
  }

  /** `/reflect revert|approve|decline <id>`, `/reflect pending`, or no argument: run the pass. */
  async reflectCommand(args: string): Promise<string> {
    const parts = args.trim().split(/\s+/).filter(Boolean);
    const [verb, id, ...rest] = parts;
    if (verb === "revert") {
      if (!id) return "Give the procedure id: /reflect revert <id>";
      const r = this.psyche.revertProcedure(id);
      return r ? `Reverted ${r.id}; it leaves the prompt for new turns and will not be adopted again automatically: ${r.text}` : `No applied procedure ${id}.`;
    }
    if (verb === "approve") {
      if (!id) return "Give the proposal id: /reflect approve <id>";
      const r = this.psyche.approveProposal(id);
      return r ? `Approved ${r.proposal.id} as standing procedure ${r.procedure.id}: ${r.procedure.text}` : `No pending proposal ${id}.`;
    }
    if (verb === "decline") {
      if (!id) return "Give the proposal id: /reflect decline <id> [reason]";
      const r = this.psyche.declineProposal(id, rest.join(" ") || undefined);
      return r ? `Declined ${r.id}; it will not be queued again automatically: ${r.text}` : `No pending proposal ${id}.`;
    }
    if (verb === "pending") {
      const q = this.psyche.queuedProposals().filter((p) => p.status === "pending");
      const applied = this.psyche.procedures().filter((p) => p.status === "applied");
      return [`Applied procedures:\n${applied.map((p) => `- ${p.id}: ${p.text}`).join("\n") || "(none)"}`, `Waiting for you:\n${q.map((p) => `- ${p.id}: ${p.text} (why: ${p.reason})`).join("\n") || "(none)"}`].join("\n\n");
    }
    return (await this.individuate()) || `Nothing to flag. Current lessons:\n\n${this.psyche.read("integrated.md").slice(0, 2_500) || "(none yet)"}`;
  }

  private registerCommands(tg: TelegramChannel): void {
    tg.commands.set("schedules", { help: "List schedules", run: async () => "```\n" + this.scheduler.describe() + "\n```" });
    tg.commands.set("reflect", {
      help: "Run the individuation pass; /reflect pending, approve <id>, decline <id>, or revert <id>",
      run: async (args) => this.reflectCommand(args ?? ""),
    });
    tg.commands.set("shadow", {
      help: "Recent shadow entries",
      run: async () => {
        const recent = this.psyche.shadowSince(undefined, 15);
        return recent.length ? recent.map((e) => `• ${e.at.slice(5, 16)} [${e.kind}] ${e.summary}`).join("\n") : "The shadow ledger is empty.";
      },
    });
  }
}

/** When a session entry was written (ms); 0 when it carries no time. */
export function entryTime(entry: any): number {
  const m = entry?.message?.timestamp;
  if (typeof m === "number") return m;
  const t = Date.parse(entry?.timestamp ?? "");
  return Number.isFinite(t) ? t : 0;
}

function userMessageText(m: any): string {
  if (!m) return "";
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content.filter((c: any) => c?.type === "text" && typeof c.text === "string").map((c: any) => c.text).join(" ");
  }
  return "";
}

function isToolUseMessage(m: any): boolean {
  if (!m) return false;
  if (m.stopReason === "toolUse") return true;
  return Array.isArray(m.content) && m.content.some((c: any) => c?.type === "toolCall");
}

function isCarlCheckEntry(entry: any): boolean {
  return entry?.type === "message" && entry.message?.role === "user" && userMessageText(entry.message).trimStart().startsWith(CARL_CHECK);
}

/**
 * Extract only delivered assistant replies since `sinceMs`, paired with the triggering user prompt when present.
 * Skips intermediate tool-call narration (`toolUse`), drafts intercepted before delivery by a `[Carl check]` retry,
 * and replies withheld by the send-time check (already recorded in the shadow ledger).
 */
export function collectBehaviourReplies(entries: any[], key: string, sinceMs: number, withheldEvidence: string[] = []): string[] {
  const out: string[] = [];
  const withheldNorm = withheldEvidence.map((w) => w.replace(/\s+/g, " ").trim().slice(0, 120)).filter(Boolean);
  let lastUser: string | undefined;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry?.type !== "message") continue;
    const role = entry.message?.role;
    if (role === "user") {
      if (!isCarlCheckEntry(entry)) {
        const u = userMessageText(entry.message).replace(/\s+/g, " ").trim();
        if (u) lastUser = u;
      }
      continue;
    }
    if (role !== "assistant") continue;
    if (isToolUseMessage(entry.message)) continue;
    if (entry.message?.stopReason === "error" || entry.message?.stopReason === "aborted") { lastUser = undefined; continue; }
    // Look ahead to the next message entry: if Carl's own reply check intervened, this draft was never sent.
    let intercepted = false;
    for (let j = i + 1; j < entries.length; j++) {
      if (entries[j]?.type !== "message") continue;
      intercepted = isCarlCheckEntry(entries[j]);
      break;
    }
    if (intercepted) continue;
    const at = entryTime(entry);
    if (at <= sinceMs) { lastUser = undefined; continue; }
    const t = assistantText(entry.message).replace(/\s+/g, " ").trim();
    if (!t || isSilentReply(t)) { lastUser = undefined; continue; }
    // A reply that still failed the reply check was withheld and replaced with the neutral fallback; shadow already holds it.
    if (withheldNorm.some((w) => t.startsWith(w) || w.startsWith(t.slice(0, 120)))) { lastUser = undefined; continue; }
    if (lastUser) {
      const ts = new Date(at).toISOString().slice(0, 16).replace("T", " ") + "Z";
      out.push(`- [${key} ${ts}] to: "${lastUser.slice(0, 160)}" -> ${t.slice(0, 350)}`);
    } else {
      out.push(`- [${key}] ${t.slice(0, 400)}`);
    }
    lastUser = undefined;
  }
  return out;
}

function isCarl(pid: number): boolean {
  try {
    const cmd = execFileSync("/bin/ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 5_000 });
    return /carl|main\.[tj]s gateway/.test(cmd);
  } catch {
    return true; // cannot tell: be safe and treat it as running
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
