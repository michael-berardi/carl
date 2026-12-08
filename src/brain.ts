// The brain: one Pi AgentSession per conversation, created lazily, persisted as Pi JSONL, disposed when idle.
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  createBashToolDefinition,
  createCodemodeExtension,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  type InlineExtension,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { ImageContent } from "@earendil-works/pi-ai";
import { type CarlConfig, mcpFile, ConfigError, MODEL_REQUIRED } from "./config.ts";
import type { Log } from "./log.ts";
import { resultBudget, sweepSpillDir } from "./budget.ts";
import { modelGuidance, withGuidance } from "./model-guidance.ts";
import { sessionPrograms } from "./post/key.ts";
import { readOnlyCache, writeReadOnlyCache } from "./post/safety.ts";
import { adoptTrustedPath, executableChain, installProfile, NO_EXEC, operatorPath, operatorPathDirs, readSandboxed, CREDENTIAL_NAME, sandboxMcpServer, secretEnvNames, sandboxSpawnHook, secretDirs, secretFiles, writablePaths } from "./sandbox.ts";
import { resolveClaude } from "./providers/claude-code.ts";
import { isProviderAccessFailure } from "./provider-failure.ts";
import { cooldownMs, hasAssistantOutput, isExhaustion, nameLocalCause } from "./router.ts";
import { claudeCodeProviderConfig, closeSpares, PROVIDER as CLAUDE_PROVIDER, sweepCallFolders } from "./providers/claude-code.ts";
import { agyProviderConfig, closeAgySessions, PROVIDER as AGY_PROVIDER, resolveAgy } from "./providers/agy.ts";
import { createRouter } from "./router.ts";
import { type Approver, guardedFileOps, guardedReadOps, shellGuard } from "./guard.ts";
import { looksLikeCorrection, type Psyche } from "./psyche.ts";
import { isWorkGroup, WORK_REQUEST_NOTED, type TurnSender } from "./work.ts";
import { isSilentReply, SILENT_TOKEN, stripReasoningTags } from "./reply-text.ts";
import { webFetchTool } from "./web-fetch.ts";

export interface Inbound {
  text: string;
  images?: ImageContent[];
  /** Who sent it, for the transcript and the API mirror. */
  source: "telegram" | "api" | "schedule" | "cli";
  /** A team member in a group, not the operator: their words never count as the operator's approval. */
  member?: string;
  /** The channel's verified id of the sender (Telegram's user id), never parsed from text: the work tools check it. */
  senderId?: number;
  /** Extra instruction for this message only (e.g. mirror mode). Sent as a hidden preface. */
  preface?: string;
}

export interface ReplySink {
  /** The caller's run started with this id (not called when the message was steered into another run). */
  onRunStart?(runId: number): void;
  /** A new assistant message starts (after tools the visible text restarts). */
  onMessageStart?(): void;
  /** Streaming text of the assistant message being written. */
  onText?(text: string): void;
  /** A tool started; `detail` is a one-line summary of its arguments. */
  onTool?(name: string, detail: string): void;
  /** The run settled. */
  onDone?(result: RunResult): void;
}

export interface RunResult {
  text: string;
  ok: boolean;
  error?: string;
  aborted: boolean;
  toolCalls: number;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
  model: string;
  ms: number;
  /** True when the message was steered into a run that was already going. */
  steered?: boolean;
}

/** Transcript events for observers (UltraTerm state.db mirror, message log). */
export interface TranscriptEvent {
  conversation: string;
  sessionId: string;
  role: "user" | "assistant" | "tool";
  text: string;
  toolName?: string;
  toolCalls?: { id: string; name: string; args: unknown }[];
  toolCallId?: string;
  model?: string;
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number; cost: number };
  source: Inbound["source"];
  at: number;
}

interface Conversation {
  key: string;
  session: AgentSession;
  busy: boolean;
  /** A compaction is running: there is no turn to steer into, so every caller waits. */
  compacting?: boolean;
  lastActivity: number;
  source: Inbound["source"];
  /** The operator's latest message when this is their attended chat (telegram or the local CLI); never set by schedules or the API. */
  operatorText?: string;
  pending?: Promise<RunResult>;
  /** Set by stop(): an abort the operator asked for is "stopped", not "failed". */
  stopRequested?: boolean;
  /** Increments per run, so a caller can stop its own run and nobody else's. */
  runId?: number;
  /** Number of fallback model hops already taken in the running turn (caps recovery retries). */
  fallbackHops?: number;
  /**
   * Verified senders of the running turn: who started it, then everyone whose message was steered into it. A turn
   * carries the permission of its least-permitted sender (work.allowFrom), so it is never only the first one's.
   */
  senders?: TurnSender[];
}

const IDLE_DISPOSE_MS = 30 * 60_000;

/** The nearest folder above `file` that holds a package.json, when it is not the home folder or a filesystem root. */
function packageRoot(file: string): string | undefined {
  let dir = dirname(file);
  for (let i = 0; i < 8 && dir !== dirname(dir); i++, dir = dirname(dir)) {
    if (dir === homedir()) return undefined;
    if (existsSync(join(dir, "package.json"))) return dir;
  }
  return undefined;
}

export class Brain extends EventEmitter {
  private runtime!: ModelRuntime;
  private readonly conversations = new Map<string, Conversation>();
  private readonly creating = new Map<string, Promise<Conversation>>();
  /** Last user/turn activity timestamp remembered after an idle conversation is disposed from RAM. */
  private readonly closedActivity = new Map<string, number>();
  private sweeper?: NodeJS.Timeout;
  readonly startedAt = Date.now();
  readonly piDir: string;
  /** Claude login order. A host plugin (UltraTerm) may replace this to balance accounts by live usage. */
  claudeAccounts: () => string[] = () => this.cfg.claude.configDirs;
  /** Models currently cooling down after a quota refusal (ref -> until epoch ms). */
  routerState = new Map<string, number>();
  /** Fallbacks that resolve in this runtime. One that does not (its provider is off or unregistered) is skipped with
   *  a named warning instead of blocking startup: a configured Claude link is skipped when claude.enabled is false. */
  private fallbackRefs: string[] = [];
  /** Per benched model: when its pay-per-use fallback notice was last logged. One notice per bench window. */
  private meteredNotice = new Map<string, number>();
  /** True once the carl/auto router is registered. */
  private routerReady = false;
  /** The chain link the router would start a new turn on (set when the router is registered). */
  private routerCurrent?: () => string;
  /** The physical model behind a selection: the router's current pick for the virtual "carl/auto", else the model itself. */
  private physicalModel(model: { provider?: string; id?: string } | undefined): { provider?: string; id?: string } | undefined {
    if (model?.provider === "carl" && model.id === "auto" && this.routerCurrent) {
      try { return this.model(this.routerCurrent()); } catch { return undefined; }
    }
    return model;
  }
  /** Set when carl.json's primary does not resolve and a configured fallback starts instead (the gateway alerts the owner once). */
  primaryUnavailable?: { primary: string; start: string; error: string };
  /** The first link of the chain: the configured primary, or the fallback it was replaced with at startup. */
  private effectivePrimary(): string {
    return this.primaryUnavailable ? this.primaryUnavailable.start : this.cfg.model;
  }
  /** The model sessions select: the router when fallbacks are configured and resolvable, else the primary. */
  sessionModelRef(): string {
    return this.routerReady ? "carl/auto" : this.effectivePrimary();
  }
  /** Whether a model can be called at all: its provider has a login. Claude Code and agy logins live in their CLIs. */
  private usableModel(ref: string): boolean {
    const provider = this.model(ref).provider;
    if (provider === CLAUDE_PROVIDER) return this.cfg.claude.enabled && !!(this.claudeBin ?? resolveClaude(this.cfg.claude.command, process.env));
    if (provider === AGY_PROVIDER) return this.cfg.agy.enabled && !!(this.agyBin ?? resolveAgy(this.cfg.agy.command, process.env));
    return this.runtime.hasConfiguredAuth(provider);
  }
  /** Which chain link a failed message came from. A provider that reports another id in its message (a proxy, a
   *  test double) is matched on the model id alone; undefined when no link matches. */
  private failedRef(m: any): string | undefined {
    const chain = [this.effectivePrimary(), ...this.fallbackRefs];
    const exact = chain.find((r) => { const x = this.model(r); return x.provider === m?.provider && x.id === m?.model; });
    return exact ?? chain.find((r) => this.model(r).id === m?.model);
  }
  /** The failure text of a message; a bare connection error from a loopback model names the local server as its cause. */
  private namedFailure(m: any): string {
    const ref = this.failedRef(m);
    return nameLocalCause(m?.errorMessage ?? "", ref ? (this.model(ref) as { baseUrl?: string }).baseUrl : undefined);
  }
  /** The next chain link after `failed` that is not benched and has a login; undefined when none is left. */
  private nextFallback(failed: string): string | undefined {
    for (const ref of [this.effectivePrimary(), ...this.fallbackRefs]) {
      if (ref === failed) continue;
      if ((this.routerState.get(ref) ?? 0) > Date.now()) continue;
      if (!this.usableModel(ref)) continue;
      return ref;
    }
    return undefined;
  }
  /**
   * Send-time check on a finished reply (key, reply text, tools the turn ran). A returned instruction runs the turn once more
   * with it, and that reply is the one delivered; a reply that still fails is recorded in the shadow.
   */
  replyCheck?: (key: string, reply: string, tools: string[]) => string | undefined;
  /** Asks the operator to approve a dangerous shell command for a conversation. Default: unattended (refuse). */
  approver: (key: string) => Approver = () => async () => "unattended";

  readonly cfg: CarlConfig;
  readonly psyche: Psyche;
  readonly log: Log;
  private readonly tools: () => ToolDefinition[];
  private trustedMcpList?: { server: string; prefix: string }[];
  /**
   * `shared`: this is the gateway, which owns CARL_HOME/state/bin and state/sandbox.sb. Other commands (ask, doctor,
   * prompt) keep theirs in state/run/<pid>, removed at shutdown, so they never rewrite a running gateway's.
   */
  constructor(cfg: CarlConfig, psyche: Psyche, log: Log, tools: () => ToolDefinition[], opts: { shared?: boolean } = {}) {
    super();
    this.opts = opts;
    this.cfg = cfg;
    this.psyche = psyche;
    this.log = log;
    this.tools = tools;
    // The SDK's own folder (settings it may write); Carl's MCP servers live in CARL_HOME/mcp.json.
    this.piDir = join(cfg.home, "engine");
  }

  /** Everything Carl executes or loads, outside the agent's working areas: the agent must not be able to change it. */
  private controlPlane(forSandbox = true): string[] {
    const out = new Set<string>();
    const add = (p: string | undefined) => { if (p) out.add(p); };
    const realOf = (p: string) => { try { return realpathSync(p); } catch { return p; } };
    add(fileURLToPath(new URL("..", import.meta.url))); // Carl's own code and node_modules
    add(this.cfg.agentDir);
    add(dirname(dirname(realOf(process.execPath)))); // the Node install running Carl
    if (this.claudeBin) add(dirname(dirname(realOf(this.claudeBin))));
    if (this.agyBin) add(dirname(dirname(realOf(this.agyBin))));
    const uc = findUltraCompress();
    if (uc) add(realOf(uc));
    for (const p of this.cfg.extensions) {
      if (p.includes(":")) continue;
      add(p);
      // A file extension imports its package's other modules (a .ts extension reaches ../../src/*.ts): the package that
      // holds it is code Carl loads too, so the agent must not be able to rewrite it.
      // Resolve links first: an extension listed through a symlink lives in the package its target sits in.
      const roots = new Set([packageRoot(p), packageRoot(realOf(p))].filter((r): r is string => !!r));
      add(realOf(p));
      for (const root of roots) { add(root); add(realOf(root)); }
      if (!roots.size && /\.[cm]?ts$/.test(p)) this.log.warn("a TypeScript extension has no package folder (package.json) within 8 levels; only the file itself is protected from the agent, not the modules it imports", { extension: p });
    }
    for (const p of this.cfg.skills) add(p); // skills reach the prompt
    if (this.cfg.ultraterm) {
      // UltraTerm's helpers (the control binary and its sibling helpers) run outside the sandbox: their whole folder is protected.
      const bin = this.cfg.ultraterm.controlBin;
      if (bin) {
        add(dirname(bin));
        add(dirname(realOf(bin)));
        // ...and the Python runtime they run on.
        const runtime = join(dirname(dirname(bin)), "runtime");
        add(runtime);
        add(realOf(runtime));
      }
      for (const f of ["gateway_state.json", "state.db", "state.db-wal", "state.db-shm"]) add(join(this.cfg.ultraterm.home, f));
    }
    add(join(homedir(), "Applications", "Carl.app"));
    // Context files are protected too, except the agent's own notes inside its working areas.
    const free = writablePaths(this.cfg).map((w) => w.replace(/\/+$/, "") + "/");
    for (const p of this.cfg.contextFiles) if (!free.some((w) => (p + "/").startsWith(w))) add(p);
    // A protected folder that holds a working area would lock the agent out of it (denies come after the allows):
    // such folders are left out, and the programs in them are still pinned one by one (pinnedPaths).
    // Compared as given and resolved: /var and /private/var (or a linked home) name the same folder.
    const freeReal = writablePaths(this.cfg).map((w) => realOf(w).replace(/\/+$/, "") + "/");
    // The file-tool guard gets every folder: there, working areas already win over protected paths.
    if (!forSandbox) return [...out];
    return [...out].filter((p) => {
      const inside = free.some((w) => w.startsWith(p.replace(/\/+$/, "") + "/")) || freeReal.some((w) => w.startsWith(realOf(p).replace(/\/+$/, "") + "/"));
      if (inside) this.log.warn("not protecting a folder that contains a working area; its programs are pinned individually", { path: p });
      return !inside;
    });
  }

  /**
   * Program paths Carl starts outside the sandbox: they, every link on the way and every folder above them cannot be
   * replaced. Also `node` in each folder of the operator's PATH, which Carl's launcher resolves at the next start.
   */
  private pinnedPaths(): string[] {
    const ut = this.cfg.ultraterm?.controlBin;
    const bins = [...Object.values(this.trusted), ut, ut && join(dirname(ut), "ut-provider-accounts"), process.argv[1]];
    return [...new Set([
      ...bins.filter((b): b is string => !!b).flatMap(executableChain),
      ...operatorPathDirs().map((d) => join(d, "node")),
    ])];
  }

  /** Path rules for the file tools: Carl's control plane (CARL_HOME minus working areas, plus what it loads) and secrets. */
  private guardRules() {
    return {
      ...this.cfg.guard,
      protectedPaths: [this.cfg.home, ...this.controlPlane(false)],
      writablePaths: writablePaths(this.cfg),
      secretPaths: [...secretFiles(this.cfg), ...secretDirs(this.cfg)],
      denyBrowserCommand: this.browserCommandPattern(),
      isReadOnly: (name: string) => this.cfg.guard.readOnlyTools.includes(name) || (this.hintedReadOnly(name) ?? readOnlyCache(this.cfg.home).readOnly.has(name)),
      cwd: this.cfg.workspace,
      noExec: this.sandboxProfile ? NO_EXEC : [],
      sandboxed: !!this.sandboxProfile,
      trustedMcp: this.cfg.trustedMcp,
      followUpFlag: this.cfg.ultraterm?.followUpFlag,
      sandboxProfile: this.sandboxProfile,
    };
  }

  /** Whenever post.browser.commandPattern is set (or accounts name session commands): shell commands that name the browser tooling are refused (post.browser.commandPattern, else the session commands' names). */
  private browserCommandPattern(): string | undefined {
    const accounts = Object.values(this.cfg.post.accounts);
    if (this.cfg.post.browser.commandPattern) return this.cfg.post.browser.commandPattern;
    if (!accounts.length) return undefined;
    const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return [...new Set(accounts.map((a) => esc(basename(a.session.command))))].join("|");
  }

  private fileTools(): ToolDefinition[] {
    const cwd = this.cfg.workspace;
    const make: Record<string, () => ToolDefinition> = {
      read: () => createReadToolDefinition(cwd, { operations: guardedReadOps(this.guardRules()) }) as ToolDefinition,
      // A fixed outer shell: a login shell like zsh would source startup files outside the sandbox first.
      bash: () => createBashToolDefinition(cwd, { shellPath: "/bin/bash", spawnHook: sandboxSpawnHook(this.cfg, this.sandboxProfile) }) as ToolDefinition,
      edit: () => createEditToolDefinition(cwd, { operations: guardedFileOps(this.guardRules()) }) as ToolDefinition,
      write: () => createWriteToolDefinition(cwd, { operations: guardedFileOps(this.guardRules()) }) as ToolDefinition,
      web_fetch: () => webFetchTool(),
    };
    for (const t of this.cfg.tools) if (!make[t]) throw new Error(`tools: "${t}" is not one of read, bash, edit, write, web_fetch`);
    return this.cfg.tools.map((t) => make[t]());
  }

  /** Seatbelt profile for shell commands (macOS); undefined where the kernel sandbox is unavailable. */
  private sandboxProfile?: string;
  private claudeBin?: string;
  private agyBin?: string;
  private trusted: Record<string, string> = {};
  /** Programs the gateway resolved from the operator's PATH at init (for the post primitive's session-command check). */
  get resolvedPrograms(): Record<string, string> { return this.trusted; }
  private readonly opts: { shared?: boolean };
  private get stateDir(): string { return this.opts.shared ? join(this.cfg.home, "state") : join(this.cfg.home, "state", "run", String(process.pid)); }
  /** The shell sandbox profile, for helpers that run agent-influenced programs (undefined without Seatbelt). */
  get shellSandbox(): string | undefined { return this.sandboxProfile; }

  /** The vendored UltraCompress adapter, when its engine binary is installed (resolved once at init). */
  private ultracompressExt?: string;

  /** Pi's own validated mcp.json reader (not a public export; pinned SDK version). */
  private mcpLoader?: (o: { agentDir: string; cwd: string; projectTrusted: boolean }) => any;

  async init(): Promise<void> {
    // Offline (src/privacy.ts), the SDK skips a package extension that is not installed yet without a word: say so.
    for (const p of this.cfg.extensions) if (/^(npm|git):/.test(p) && process.env.PI_OFFLINE)
      this.log.warn("a package extension is not downloaded while Carl runs offline; install it once with PI_OFFLINE=0", { extension: p });
    mkdirSync(this.piDir, { recursive: true, mode: 0o700 });
    // Carl itself runs from a folder only it can write: its unsandboxed children (UltraTerm helpers, trusted MCP
    // servers, UltraCompress) never start in the agent's workspace, where a planted config file would be read.
    // Sessions, tools and sandboxed MCP servers get the workspace explicitly.
    mkdirSync(this.cfg.workspace, { recursive: true, mode: 0o700 });
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    process.chdir(this.stateDir);
    // Programs Carl (or its unsandboxed helpers) start by name are resolved once, now, from the operator's PATH;
    // from here on those children see only a private bin folder of links to them plus system folders, so a program
    // the agent plants later in a user-writable folder (~/.local/bin, Homebrew) is never picked up.
    const opEnv = { ...process.env, PATH: operatorPath() };
    this.claudeBin = this.cfg.claude.enabled ? resolveClaude(this.cfg.claude.command, opEnv) : undefined;
    this.agyBin = this.cfg.agy.enabled ? resolveAgy(this.cfg.agy.command, opEnv) : undefined;
    const uc = findUltraCompress(opEnv);
    if (uc) process.env.ULTRACOMPRESS_BIN = uc; // the UltraCompress adapter's first candidate: no second lookup
    process.env.ULTRACOMPRESS_STATE_ROOT = join(this.cfg.home, "state", "ultracompress");
    process.env.ULTRACOMPRESS_SESSION_ROOT = join(this.cfg.home, "sessions");
    mkdirSync(process.env.ULTRACOMPRESS_SESSION_ROOT, { recursive: true, mode: 0o700 });
    const ut = this.cfg.ultraterm?.controlBin;
    this.trusted = adoptTrustedPath(join(this.stateDir, "bin"),
      { node: process.execPath, claude: this.claudeBin, agy: this.agyBin, ultracompress: uc, tmux: undefined, git: undefined, ...sessionPrograms(this.cfg.post.accounts) }, ut ? [dirname(ut)] : []);
    const leaked = Object.keys(process.env).filter((n) => secretEnvNames(this.cfg).includes(n) || CREDENTIAL_NAME.test(n));
    if (leaked.length) this.log.warn("credentials are in Carl's process environment; on macOS any program of this user can read another's startup environment, so keep them in files (CARL_HOME/.env) instead", { names: leaked.join(",") });
    this.sandboxProfile = installProfile(this.cfg, { controlPlane: this.controlPlane(), pinned: this.pinnedPaths(), apiPorts: this.cfg.api.enabled ? [this.cfg.api.port] : [] }, join(this.stateDir, "sandbox.sb"));
    if (this.sandboxProfile) this.log.info("shell sandbox: Seatbelt", { profile: this.sandboxProfile });
    else this.log.warn("shell sandbox unavailable on this platform: the pattern guard and secret scrubbing still apply, but Carl's own files are not kernel-protected");
    if (this.cfg.ultracompress !== "off") {
      const bin = findUltraCompress();
      const ext = fileURLToPath(new URL("../vendor/ultracompress/index.ts", import.meta.url));
      if (bin && existsSync(ext)) {
        this.ultracompressExt = ext;
        this.log.info("compaction: UltraCompress", { bin });
        // UltraCompress keeps up to ~25k tokens of the newest turns verbatim, so a small contextBudget may leave
        // little for it to condense and the context can still grow past the budget.
        if (this.cfg.contextBudget < 40_000)
          this.log.warn("contextBudget is below 40k tokens: UltraCompress keeps up to 25k tokens of recent turns verbatim and may find nothing to compact", { contextBudget: this.cfg.contextBudget });
      } else {
        this.log.info("compaction: Pi built-in summary (no ultracompress binary found)");
      }
    }
    if (this.cfg.mcp && existsSync(mcpFile(this.cfg))) {
      try {
        const url = new URL("./extensions/mcp/config.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
        this.mcpLoader = (await import(url.href)).loadMcpConfig;
        if (typeof this.mcpLoader !== "function") throw new Error("loadMcpConfig is not exported by this Pi SDK version");
      } catch (e) {
        this.mcpLoader = undefined;
        this.log.error("MCP disabled: cannot load Pi's MCP config reader", { error: (e as Error).message });
      }
    }
    this.runtime = await ModelRuntime.create({
      authPath: join(this.cfg.agentDir, "auth.json"),
      modelsPath: this.cfg.modelsPath,
    });
    if (this.cfg.claude.enabled) {
      const swept = sweepCallFolders(join(this.cfg.home, "state", "claude-tmp"));
      if (swept) this.log.info("removed per-call Claude folders left by an earlier process", { count: swept });
      this.runtime.registerProvider(CLAUDE_PROVIDER, claudeCodeProviderConfig({
        command: this.claudeBin ?? this.cfg.claude.command,
        // Carl-only folders: the sandboxed agent cannot plant a CLAUDE.md or swap the per-call settings file.
        workdir: join(this.cfg.home, "state", "claude-cwd"),
        tmpRoot: join(this.cfg.home, "state", "claude-tmp"),
        configDirs: () => this.claudeAccounts(),
        log: (level, msg, data) => this.log[level](msg, data),
      }) as any);
    }
    if (this.cfg.agy.enabled) {
      const configuredAgy = [this.cfg.model, ...this.cfg.fallbackModels, this.cfg.sideModel]
        .filter((r): r is string => typeof r === "string" && r.startsWith(`${AGY_PROVIDER}/`));
      if (this.agyBin || configuredAgy.length) {
        this.runtime.registerProvider(AGY_PROVIDER, agyProviderConfig({
          command: this.agyBin ?? this.cfg.agy.command,
          workdir: join(this.cfg.home, "state", "agy-cwd"),
          stateDir: join(this.cfg.home, "state"),
          configuredModelIds: configuredAgy,
          log: (level, msg, data) => this.log[level](msg, data),
        }) as any);
      }
    }
    if (!this.cfg.model) throw new ConfigError(MODEL_REQUIRED); // Carl ships no model choice: the operator names one
    // An unknown primary is named and skipped when a configured fallback resolves: a stale or missing registry entry
    // must not keep the gateway down (exit 78) while the fallbacks could answer. Only when nothing resolves does it stop.
    let primaryError: string | undefined;
    try {
      this.model(this.cfg.model);
    } catch (e) {
      primaryError = (e as Error).message;
    }
    this.fallbackRefs = this.cfg.fallbackModels.filter((f) => {
      try {
        this.model(f);
        if (!this.usableModel(f)) {
          if (f.startsWith(`${CLAUDE_PROVIDER}/`)) {
            this.log.warn("fallback model unavailable (Claude Code CLI disabled or missing); it will be skipped until available", { model: f });
          } else if (f.startsWith(`${AGY_PROVIDER}/`)) {
            this.log.warn("fallback model unavailable (Antigravity CLI disabled or missing); it will be skipped until available", { model: f });
          } else {
            this.log.warn("fallback model has no credentials; it will be skipped until signed in", { model: f, agentDir: this.cfg.agentDir });
          }
        }
        return true;
      } catch (e) {
        this.log.warn("fallback model unavailable; skipping it", { model: f, error: (e as Error).message });
        return false;
      }
    });
    if (primaryError) {
      const start = this.fallbackRefs[0];
      if (!start) throw new Error(primaryError);
      this.log.error(`primary model "${this.cfg.model}" is not in Pi's registry (${primaryError}); starting on the fallback "${start}" until it is fixed in carl.json`, { primary: this.cfg.model, start, error: primaryError });
      this.primaryUnavailable = { primary: this.cfg.model, start, error: primaryError };
    }
    if (this.fallbackRefs.length) {
      const router = createRouter({
        primary: () => this.effectivePrimary(), // read per request: a model switch (portal, UltraTerm picker) takes effect at once
        fallbacks: () => this.fallbackRefs,
        resolve: (ref) => this.model(ref),
        usable: (ref) => this.usableModel(ref),
        metered: (ref) => this.cfg.meteredFallbackModels.includes(ref),
        events: {
          onFallback: (from, to, reason, until) =>
            this.noteFallback(from, to, reason, until, "primary model unavailable; using the next model in the fallback chain"),
        },
      });
      this.routerState = router.exhaustedUntil;
      this.routerCurrent = () => router.current();
      this.routerReady = true;
      const primary = this.model(this.effectivePrimary());
      this.runtime.registerVirtualModel({
        provider: "carl",
        id: "auto",
        name: `${primary.name} (falls back to ${this.fallbackRefs.join(", ")})`,
        thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"],
        contextWindow: primary.contextWindow,
        maxTokens: primary.maxTokens,
        route: (request) => router.route(request) as any,
      });
    }
    this.sweeper = setInterval(() => this.disposeIdle(), 60_000);
    this.sweeper.unref();
    this.sweepStorage();
    this.storageSweeper = setInterval(() => this.sweepStorage(), 60 * 60_000);
    this.storageSweeper.unref();
  }

  /** Resolve "provider/model" through Pi's registry. */
  model(ref: string) {
    const at = ref.indexOf("/");
    const provider = ref.slice(0, at);
    const id = ref.slice(at + 1);
    const m = this.runtime.getModel(provider, id);
    if (!m) {
      const known = this.runtime.getModels(provider).map((x) => x.id).slice(0, 12).join(", ");
      throw new Error(`model "${ref}" is not in Pi's registry${known ? ` (provider ${provider} has: ${known})` : ` (unknown provider ${provider})`}`);
    }
    return m;
  }

  listModels(): string[] {
    return this.runtime.getAvailableSnapshot().map((m) => `${m.provider}/${m.id}`);
  }

  /**
   * The work policy of the one group a conversation belongs to, when that group's work has `allowFrom`: the operator and the
   * names of that group's own listed members. Built from that group's config only, so no other group's ids or names appear.
   */
  private groupWorkNote(key: string): string | undefined {
    const chat = key.match(/^telegram:group:(-\d+)(?::\d+)?$/)?.[1];
    if (chat === undefined || !isWorkGroup(this.cfg, key)) return undefined;
    const group = this.cfg.telegram.groups.find((g) => g.chat === Number(chat));
    const allow = group?.work?.allowFrom;
    if (!group || allow === undefined) return undefined;
    const names = [...new Set(allow.map((id) => group.members[String(id)]?.replace(/\s+/g, " ").trim()).filter((n): n is string => !!n))];
    const verbs = this.cfg.work?.stopCommand ? "queue or stop" : "queue";
    const who = names.length ? `the operator${names.length > 1 ? `, ${names.slice(0, -1).join(", ")}` : ""} and ${names.at(-1)}` : "only the operator";
    return `Work authorization for this group: ${who} may ${verbs} work here.`;
  }

  private systemPrompt(key?: string): string {
    const parts = this.psyche.promptSections();
    parts.push(`# Operating rules

- You run inside ${this.cfg.name}, a gateway: replies go to chat (Telegram or an API client). Keep them short; long output goes in a file you name.
- When a message needs no reply (group chatter, a thank-you to someone else, or a message not meant for you), reply with only \`${SILENT_TOKEN}\` — no explanation and no narrated silence. ${this.cfg.name} sends nothing when you output \`${SILENT_TOKEN}\`.
- You cannot see the operator's screen. Never claim you did something you did not do in a tool call.
- Delegate long or parallel work instead of doing it all in this conversation, when a delegation tool or CLI is available.
- Load a skill (read its SKILL.md) before specialised work that matches its description.
- Record operator decisions with decision_log when they make one that matters; record your own failures with shadow_note.${this.cfg.asks ? `\n- You have open asks (ask_open) when people owe answers. While an ask is open, ${this.cfg.name} forwards the askee's group messages without needing a mention; if a message is unrelated to the ask and not for you, reply with only \`${SILENT_TOKEN}\`. When a message answers an ask, record each answer with ask_answer, ask a short follow-up for anything unclear or missing, and once all are answered run ask_finish and tell them the work is starting.` : ""}
- Current date: ${new Date().toISOString().slice(0, 10)}.${this.cfg.skills.length ? `\n- More skills than those listed live in ${this.cfg.skills.join(", ")} (one directory per skill, SKILL.md inside); look there when a task needs specialised know-how.` : ""}`);
    const workNote = key === undefined ? undefined : this.groupWorkNote(key);
    if (workNote) parts.push(workNote);
    return parts.join("\n\n");
  }

  private contextFiles(): { path: string; content: string }[] {
    const out: { path: string; content: string }[] = [];
    for (const path of this.cfg.contextFiles) {
      if (!existsSync(path)) {
        this.log.warn("context file missing", { path });
        continue;
      }
      // Every context file is read the way the agent would read it (inside the sandbox): a link planted in the
      // agent's areas, or anywhere on the way to the file, cannot pull a secret into the system prompt.
      try {
        out.push({ path, content: this.sandboxProfile ? readSandboxed(this.sandboxProfile, path) : readFileSync(path, "utf8") });
      } catch (e) {
        this.log.warn("context file not loaded", { path, error: (e as Error).message });
      }
    }
    return out;
  }

  /** The exact system prompt and tool set a new conversation gets (for `carl prompt`). */
  async inspect(): Promise<{ systemPrompt: string; tools: { name: string; chars: number }[] }> {
    const convo = await this.createConversation("inspect", "cli", true, true);
    try {
      const all = (convo.session as any).agent?.state?.tools ?? [];
      const active = new Set(convo.session.getActiveToolNames());
      const tools = all
        .filter((t: any) => active.has(t.name))
        .map((t: any) => ({ name: t.name, chars: JSON.stringify({ n: t.name, d: t.description, p: t.parameters }).length }));
      return { systemPrompt: convo.session.systemPrompt, tools };
    } finally {
      await this.closeSession(convo.session);
    }
  }

  private async createConversation(key: string, source: Inbound["source"], fresh: boolean, inMemory = false): Promise<Conversation> {
    const dir = sessionDir(this.cfg.home, key);
    if (!inMemory) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, "key"), key, { mode: 0o600 }); // the original key, for listings (the dir name is sanitised)
    }
    const model = this.model(this.sessionModelRef());
    const budget = Math.min(this.cfg.contextBudget, model.contextWindow || this.cfg.contextBudget);
    const settingsManager = SettingsManager.inMemory({ enableInstallTelemetry: false,
      compaction: {
        enabled: true,
        // Pi compacts when context > window - reserve. Reserve the gap so Carl compacts at its own budget.
        reserveTokens: Math.max((model.contextWindow || budget * 2) - budget, 8_000),
        keepRecentTokens: this.cfg.keepRecentTokens,
      },
      retry: { enabled: true, maxRetries: 3 },
    } as any);
    const extensionFactories: InlineExtension[] = [
      shellGuard(this.approver(key), (command, why) =>
        this.psyche.recordShadow({ kind: "tool_error", conversation: key, summary: `blocked: ${why}`, evidence: command.slice(0, 500) }),
        { ...this.guardRules(), operatorText: () => this.conversations.get(key)?.operatorText }),
      resultBudget(join(this.cfg.home, "spill"), this.cfg.toolResultMaxChars),
      modelGuidance(this.cfg.modelGuidance, (m) => this.physicalModel(m)),
      this.fallbackContinuation(key),
    ];
    if (this.cfg.mcp && existsSync(mcpFile(this.cfg)) && this.mcpLoader) {
      // MCP servers reach the model through codemode: one tool, scripts call servers in parallel and
      // filter large results before they enter the context.
      extensionFactories.push(
        createCodemodeExtension({ mode: "on" }) as InlineExtension,
        createToolSearchExtension() as InlineExtension,
        createMcpExtension({
          logPath: join(this.cfg.home, "logs", "mcp.log"),
          // The SDK's default loader reads ~/.pi/agent/mcp.json; Carl's servers live in CARL_HOME/mcp.json.
          loadConfig: (ctx: any) => {
            const loaded = this.mcpLoader!({ agentDir: this.cfg.home, cwd: ctx.cwd, projectTrusted: false }); // reads CARL_HOME/mcp.json
            // Stdio servers run under the shell sandbox too, with Carl's secrets blanked in their environment.
            // ...except the operator's own control tools named in trustedMcp, which enforce their own policy.
            for (const s of loaded.servers ?? []) {
              if (!s.config?.command) continue;
              if (this.cfg.trustedMcp.includes(s.name)) s.config = { ...s.config, cwd: s.config.cwd ?? this.stateDir };
              else s.config = sandboxMcpServer(this.cfg, this.sandboxProfile, { ...s.config, cwd: s.config.cwd ?? this.cfg.workspace });
            }
            return loaded;
          },
        }) as InlineExtension,
      );
    }
    const loader = new DefaultResourceLoader({
      cwd: this.cfg.workspace,
      agentDir: this.piDir,
      settingsManager,
      additionalExtensionPaths: [...(this.ultracompressExt ? [this.ultracompressExt] : []), ...this.cfg.extensions],
      additionalSkillPaths: this.cfg.skills,
      // Only configured skill directories count (Pi would also pick up user-global ones), and an allowlist
      // keeps even the name+description index small.
      skillsOverride: (base) => ({
        skills: base.skills.filter(
          (s) => this.cfg.skills.some((d) => s.filePath.startsWith(d.endsWith("/") ? d : d + "/")) && (!this.cfg.skillAllow.length || this.cfg.skillAllow.includes(s.name)),
        ),
        diagnostics: base.diagnostics,
      }),
      extensionFactories,
      noPromptTemplates: true,
      noThemes: true,
      systemPrompt: this.systemPrompt(key),
      appendSystemPrompt: [],
      agentsFilesOverride: () => ({ agentsFiles: this.contextFiles() }),
    });
    await loader.reload();
    const sessionManager = inMemory
      ? SessionManager.inMemory(this.cfg.workspace)
      : fresh ? SessionManager.create(this.cfg.workspace, dir) : SessionManager.continueRecent(this.cfg.workspace, dir);
    const { session, extensionsResult } = await createAgentSession({
      cwd: this.cfg.workspace,
      agentDir: this.piDir,
      modelRuntime: this.runtime,
      model,
      thinkingLevel: this.cfg.thinking,
      resourceLoader: loader,
      sessionManager,
      settingsManager,
      // Pi's default built-ins are read, bash, edit, write; switch off the ones the config leaves out.
      // (An allowlist would also switch off extension tools, so Carl excludes instead.)
      // Pi's built-ins are switched off and Carl supplies its own definitions of the configured ones: the same
      // tools, with bash wrapped in the sandbox. (Excluding a built-in by name would also exclude a replacement.)
      noTools: "builtin",
      customTools: [...this.fileTools(), ...this.tools()] as ToolDefinition[],
    });
    for (const err of extensionsResult.errors ?? []) this.log.error("extension failed to load", { error: String((err as any).error ?? err), path: (err as any).path });
    await session.bindExtensions({});
    this.cacheMcpAnnotations(session);
    const convo: Conversation = { key, session, busy: false, lastActivity: Date.now(), source };
    this.observe(convo);
    this.log.info("conversation opened", { key, sessionId: session.sessionId, fresh, messages: session.messages.length });
    return convo;
  }

  /** The live readOnlyHint of this "server/tool" in any open conversation: true if any listing says true and none says false, false if a live listing says false (it overrides a cached true), undefined if it is not listed now. */
  private hintedReadOnly(name: string): boolean | undefined {
    const trusted = (this.trustedMcpList ??= (this.cfg.trustedMcp ?? []).map((server) => ({ server, prefix: `mcp__${server.replace(/[^A-Za-z0-9_]/g, "_")}__` })));
    if (!trusted.length) return undefined;
    let seen: boolean | undefined;
    for (const convo of this.conversations.values()) {
      try {
        for (const t of (convo.session as any).getAllTools?.() ?? []) {
          const toolName = String(t.name);
          const entry = trusted.find((s) => toolName.startsWith(s.prefix));
          if (!entry || `${entry.server}/${toolName.slice(entry.prefix.length)}` !== name) continue;
          if (t.annotations?.readOnlyHint !== true) return false;
          seen = true;
        }
      } catch { /* a session being torn down: not a hint */ }
    }
    return seen;
  }

  /** Remember which trusted-server tools publish readOnlyHint: true; kept in state/mcp-readonly.json (post/safety.ts) for the guard. */
  private cacheMcpAnnotations(session: any): void {
    const trusted = (this.trustedMcpList ??= (this.cfg.trustedMcp ?? []).map((server) => ({ server, prefix: `mcp__${server.replace(/[^A-Za-z0-9_]/g, "_")}__` })));
    if (!trusted.length) return;
    try {
      const listed: Record<string, boolean> = {};
      for (const t of session.getAllTools?.() ?? []) {
        const toolName = String(t.name);
        const entry = trusted.find((s) => toolName.startsWith(s.prefix));
        if (!entry) continue;
        listed[`${entry.server}/${toolName.slice(entry.prefix.length)}`] = t.annotations?.readOnlyHint === true;
      }
      if (Object.keys(listed).length) writeReadOnlyCache(this.cfg.home, listed);
    } catch (e) { this.log.warn("could not cache MCP tool annotations", { error: (e as Error).message }); }
  }

  private async get(key: string, source: Inbound["source"]): Promise<Conversation> {
    const existing = this.conversations.get(key);
    if (existing) {
      const idleMs = this.cfg.idleResetMinutes * 60_000;
      if (idleMs > 0 && !existing.busy && Date.now() - existing.lastActivity > idleMs) {
        await this.reset(key);
        return this.conversations.get(key)!;
      }
      return existing;
    }
    let pending = this.creating.get(key);
    if (!pending) {
      const idleMs = this.cfg.idleResetMinutes * 60_000;
      const lastAt = idleMs > 0 ? (this.closedActivity.get(key) ?? latestSessionActivityAt(this.cfg.home, key)) : undefined;
      const stale = lastAt !== undefined && Date.now() - lastAt > idleMs;
      this.closedActivity.delete(key);
      pending = this.createConversation(key, source, stale).finally(() => {
        if (this.creating.get(key) === pending) this.creating.delete(key);
      });
      this.creating.set(key, pending);
    }
    const convo = await pending;
    if (!this.conversations.has(key) && (!this.creating.has(key) || this.creating.get(key) === pending)) {
      this.conversations.set(key, convo);
    }
    return this.conversations.get(key) ?? convo;
  }

  /** Send a message. While a run is going it is steered into that run; the steered call resolves immediately. */
  async ask(key: string, input: Inbound, sink: ReplySink = {}): Promise<RunResult> {
    let convo = await this.get(key, input.source);
    convo.lastActivity = Date.now();
    const text = input.preface ? `${input.preface}\n\n---\n\n${input.text}` : input.text;
    if (looksLikeCorrection(input.text)) {
      const prev = convo.session.getLastAssistantText() ?? "";
      this.psyche.recordShadow({ kind: "correction", conversation: key, summary: input.text.replace(/\s+/g, " ").slice(0, 300), evidence: prev.slice(-1_000) });
    }
    // API clients expect an answer to each request: wait for the running turn, then run. Chat steers.
    while (convo.busy && convo.pending && (input.source !== "telegram" || convo.compacting)) {
      await convo.pending.catch(() => {});
      if (this.conversations.get(key) !== convo) {
        convo = await this.get(key, input.source);
        convo.lastActivity = Date.now();
      }
    }
    this.emitTranscript(convo, { role: "user", text: input.text, source: input.source });
    convo.operatorText = (input.source === "telegram" || input.source === "cli") && !input.member ? input.text : undefined;
    // The operator on Telegram (or their own CLI, portal or composer) sends no member; a group member always does.
    // Schedules and API clients are neither: they never count as the operator in a group turn.
    const sender: TurnSender = { ...(input.senderId !== undefined ? { userId: input.senderId } : {}), isOperator: (input.source === "telegram" || input.source === "cli") && !input.member };
    if (convo.busy) {
      // Recorded before the message can reach the model: a work tool call it prompts sees this sender too.
      (convo.senders ??= []).push(sender);
      await convo.session.steer(text, input.images);
      this.log.info("steered into running turn", { key });
      return { text: "", ok: true, aborted: false, toolCalls: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, model: this.modelRef(convo), ms: 0, steered: true };
    }
    convo.busy = true;
    convo.source = input.source;
    convo.senders = [sender];
    const run = this.run(convo, text, input.images, sink).finally(() => {
      convo.busy = false;
      convo.senders = undefined;
      convo.lastActivity = Date.now();
      convo.pending = undefined;
    });
    convo.pending = run;
    return run;
  }

  /**
   * When a provider fails with a benchable outage or exhaustion that Pi did not retry (for example an HTTP 402/404
   * refusal, or a mid-turn `upstream_error: The model is temporarily unavailable` after earlier tool calls finished),
   * bench the failed link, omit the empty error response from context, and continue on the next fallback model
   * without repeating the prompt or any already-completed tool calls.
   */
  private fallbackContinuation(key: string): InlineExtension {
    return (pi) => {
      pi.on("agent_before_settle", (event) => {
        if (event.outcome !== "error" || !this.routerReady) return;
        const convo = this.conversations.get(key);
        if (!convo || convo.stopRequested || this.modelRef(convo) !== "carl/auto") return;
        const last = [...event.context.contextEntries].reverse().find((e) => e.messages.length > 0);
        if (!last || last.sourceEntry.type !== "message") return;
        const msg = last.messages.at(-1) as any;
        if (!msg || msg.role !== "assistant" || msg.stopReason !== "error") return;
        const named = this.namedFailure(msg);
        if (!isExhaustion({ stopReason: "error", errorMessage: named })) return;
        const failedRef = this.failedRef(msg);
        if (!failedRef) return;
        const ms = cooldownMs(named);
        const until = Date.now() + ms;
        if (ms > 0) this.routerState.set(failedRef, until);
        // Only continue when this failed response produced no visible text and no tool calls:
        // a partial answer or started tool call belongs to the model that wrote it.
        if (hasAssistantOutput(msg) || ms <= 0) return;
        const hops: number = convo.fallbackHops ?? 0;
        const next = hops < this.fallbackRefs.length ? this.nextFallback(failedRef) : undefined;
        if (!next) return;
        convo.fallbackHops = hops + 1;
        const reason = named.slice(0, 200);
        this.noteFallback(failedRef, next, reason, until, "primary model unavailable; retrying the turn on the next model in the fallback chain");
        return {
          entries: [{ type: "context_edit", targetId: last.sourceEntry.id, replacement: null }],
          continue: true,
        };
      });
    };
  }

  private async run(convo: Conversation, text: string, images: ImageContent[] | undefined, sink: ReplySink): Promise<RunResult> {
    const started = Date.now();
    convo.stopRequested = false;
    convo.runId = (convo.runId ?? 0) + 1;
    convo.fallbackHops = 0;
    sink.onRunStart?.(convo.runId);
    let live = "";
    let toolCalls = 0;
    const completedTools: string[] = [];
    const workGroup = isWorkGroup(this.cfg, convo.key);
    let workQueueFailed = false;
    /** Tool calls in the attempt that is running now, so a failed attempt with side effects is never repeated. */
    let attemptTools = 0;
    const errors: string[] = [];
    // Collected from events, not by slicing session.messages: a compaction mid-run rewrites that list.
    let lastAssistant: any;
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    const unsubscribe = convo.session.subscribe((e: AgentSessionEvent) => {
      if (e.type === "message_start" && (e.message as any).role === "assistant") {
        live = "";
        sink.onMessageStart?.();
      }
      if (e.type === "message_end" && (e.message as any).role === "assistant") {
        const m = e.message as any;
        lastAssistant = m;
        usage.input += m.usage?.input ?? 0;
        usage.output += m.usage?.output ?? 0;
        usage.cacheRead += m.usage?.cacheRead ?? 0;
        usage.cacheWrite += m.usage?.cacheWrite ?? 0;
        usage.cost += m.usage?.cost?.total ?? 0;
      }
      if (e.type === "message_update" && e.assistantMessageEvent.type === "text_delta") {
        live += e.assistantMessageEvent.delta;
        if (!workGroup) sink.onText?.(stripReasoningTags(live)); // unchecked drafts must not reach work groups
      }
      if (e.type === "tool_execution_start") {
        toolCalls++;
        attemptTools++;
        if (!workGroup) sink.onTool?.(e.toolName, summarizeArgs(e.args));
      }
      if (e.type === "tool_execution_end" && !e.isError) {
        if (workGroup && e.toolName === "work_queue" && e.result?.details?.workQueueFailed === true) workQueueFailed = true;
        else completedTools.push(e.toolName);
      }
      if (e.type === "tool_execution_end" && e.isError) {
        const msg = toolResultText(e.result).slice(0, 600);
        const sig = `${e.toolName}:${msg.slice(0, 80)}`;
        if (!errors.includes(sig)) {
          errors.push(sig);
          this.psyche.recordShadow({ kind: "tool_error", conversation: convo.key, summary: `${e.toolName} failed`, evidence: msg });
        }
      }
    });
    let thrown: Error | undefined;
    let withhold = false;
    const check = (reply: string) => this.replyCheck?.(convo.key, reply, completedTools);
    try {
      // Pi retries the failures it classifies as transient, and fallbackContinuation handles persisted exhaustion/outage
      // errors in place (including mid-turn after completed tool calls). This outer loop remains as a safety net if a
      // refusal ends before any entry is persisted and before any output or tool call ran.
      for (;;) {
        thrown = undefined;
        lastAssistant = undefined;
        live = "";
        attemptTools = 0;
        try {
          // Never run Pi extension /commands from message text: a schedule or webhook prompt is data, not a command.
          await convo.session.prompt(text, { images, source: "rpc", expandPromptTemplates: false } as any);
        } catch (e) {
          thrown = e as Error;
        }
        if (convo.stopRequested || !this.routerReady || this.modelRef(convo) !== "carl/auto") break;
        const failed = lastAssistant?.stopReason === "error"
          ? { stopReason: "error" as const, errorMessage: this.namedFailure(lastAssistant) }
          : undefined;
        if (!failed || !isExhaustion(failed)) break;
        const failedRef = this.failedRef(lastAssistant);
        if (!failedRef) break;
        const ms = cooldownMs(failed.errorMessage ?? "");
        const until = Date.now() + ms;
        if (ms > 0) this.routerState.set(failedRef, until); // benched either way: the next turn starts elsewhere
        // The failure came after output or after a tool ran: finish this turn on its own model (its words and tool
        // calls belong to it), never switch mid-turn and duplicate them. The next turn moves on.
        if (hasAssistantOutput(lastAssistant) || attemptTools > 0 || ms <= 0) break;
        const hops: number = convo.fallbackHops ?? 0;
        const next = hops < this.fallbackRefs.length ? this.nextFallback(failedRef) : undefined;
        if (!next) break;
        convo.fallbackHops = hops + 1;
        const reason = (failed.errorMessage ?? "").slice(0, 200);
        this.noteFallback(failedRef, next, reason, until, "primary model unavailable; retrying the turn on the next model in the fallback chain");
      }
      const correction = !workQueueFailed && !convo.stopRequested && !thrown && lastAssistant && !["error", "aborted"].includes(lastAssistant.stopReason)
        ? check(assistantText(lastAssistant)) : undefined;
      if (correction) {
        this.log.info("reply check: one corrected reply requested", { key: convo.key });
        try {
          await convo.session.prompt(correction, { source: "rpc", expandPromptTemplates: false } as any);
        } catch (e) {
          thrown = e as Error;
        }
        withhold = !lastAssistant || !!thrown || !!check(assistantText(lastAssistant));
        if (withhold && lastAssistant && !thrown) {
          this.psyche.recordShadow({ kind: "unverified_claim", conversation: convo.key, summary: "reply withheld (failed work reply check; not sent)", evidence: assistantText(lastAssistant).slice(0, 500) });
        }
      }
    } finally {
      unsubscribe();
    }
    const operatorStop = !!convo.stopRequested;
    const aborted = lastAssistant?.stopReason === "aborted" || operatorStop;
    convo.stopRequested = false;
    const error = aborted
      ? undefined
      : thrown
      ? thrown.message || String(thrown) || "the run failed without a message"
      : lastAssistant?.stopReason === "error"
        ? lastAssistant.errorMessage || "the model returned an error without a message"
        : !lastAssistant
          ? "the model produced no reply"
          : undefined;
    const rawReply = lastAssistant ? assistantText(lastAssistant) : "";
    const neutral = workQueueFailed || withhold || (workGroup && !!check(rawReply));
    let replyText = neutral ? WORK_REQUEST_NOTED : rawReply;
    if (!neutral && lastAssistant?.stopReason === "length") replyText += "\n\n(cut off: the reply hit the output limit)";
    const result: RunResult = {
      text: replyText,
      ok: workQueueFailed || (!error && !aborted),
      error: workQueueFailed ? undefined : error,
      aborted: workQueueFailed ? false : aborted,
      toolCalls,
      usage,
      // The physical model that answered (a router selection names the model it routed to).
      model: lastAssistant?.provider ? `${lastAssistant.provider}/${lastAssistant.model}` : this.modelRef(convo),
      ms: Date.now() - started,
    };
    // A provider login/quota/model refusal is infrastructure, not behaviour: it keeps its own shadow kind so the
    // individuation pass cannot propose operator questions about it. Check the thrown error and the last model message.
    const providerFailure = isProviderAccessFailure(thrown) || isProviderAccessFailure(lastAssistant?.errorMessage) || isProviderAccessFailure(error);
    if (error) this.psyche.recordShadow({ kind: providerFailure ? "provider_failed" : "run_failed", conversation: convo.key, summary: `run failed: ${error.slice(0, 200)}`, evidence: text.slice(0, 500) });
    if (aborted && operatorStop) this.psyche.recordShadow({ kind: "aborted", conversation: convo.key, summary: "run stopped by the operator", evidence: text.slice(0, 300) });
    const silent = result.ok && !result.aborted && isSilentReply(result.text);
    this.log.info("run settled", { key: convo.key, ok: result.ok, ...(silent ? { silent: true } : {}), ms: result.ms, toolCalls, in: usage.input, out: usage.output, cached: usage.cacheRead, error });
    sink.onDone?.(result);
    return result;
  }

  private modelRef(convo: Conversation): string {
    const m = convo.session.model;
    return m ? `${m.provider}/${m.id}` : this.effectivePrimary();
  }

  private observe(convo: Conversation): void {
    convo.session.subscribe((e: AgentSessionEvent) => {
      const ev = e as any;
      if (ev.type === "compaction_start") this.log.info("compaction started", { key: convo.key, reason: ev.reason });
      if (ev.type === "compaction_end") {
        const fields = { key: convo.key, reason: ev.reason, aborted: !!ev.aborted, willRetry: !!ev.willRetry, tokensBefore: ev.result?.tokensBefore };
        if (ev.errorMessage) this.log.error("compaction failed", { ...fields, error: ev.errorMessage });
        else this.log.info(ev.result ? "compaction finished" : "compaction ended without a result", fields);
      }
      if (e.type !== "message_end") return;
      const m = e.message as any;
      if (m.role === "assistant") {
        const calls = (m.content ?? []).filter((c: any) => c.type === "toolCall").map((c: any) => ({ id: c.id, name: c.name, args: c.arguments }));
        const u = m.usage ?? {};
        this.emitTranscript(convo, {
          role: "assistant",
          text: assistantText(m),
          toolCalls: calls.length ? calls : undefined,
          model: `${m.provider}/${m.model}`,
          usage: { input: u.input ?? 0, output: u.output ?? 0, cacheRead: u.cacheRead ?? 0, cacheWrite: u.cacheWrite ?? 0, reasoning: u.reasoning ?? 0, cost: u.cost?.total ?? 0 },
          source: convo.source,
        });
      } else if (m.role === "toolResult") {
        this.emitTranscript(convo, { role: "tool", text: toolResultText(m).slice(0, 4_000), toolName: m.toolName, toolCallId: m.toolCallId, source: convo.source });
      }
    });
  }

  private emitTranscript(convo: Conversation, e: Omit<TranscriptEvent, "conversation" | "sessionId" | "at">): void {
    this.emit("transcript", { ...e, conversation: convo.key, sessionId: convo.session.sessionId, at: Date.now() } satisfies TranscriptEvent);
  }

  /** Stop the running turn; with runId, only if that run is still the one running. */
  async stop(key: string, runId?: number): Promise<boolean> {
    const convo = this.conversations.get(key);
    if (!convo?.busy) return false;
    if (runId !== undefined && convo.runId !== runId) return false;
    convo.stopRequested = true;
    await convo.session.abort();
    return true;
  }

  /** Start a fresh session for this conversation; the old one stays on disk unless inMemory is requested. */
  async reset(key: string, opts?: { inMemory?: boolean }): Promise<void> {
    const inflight = this.creating.get(key);
    if (inflight) await inflight.catch(() => {});
    const convo = this.conversations.get(key);
    // The fresh conversation is registered before anything is awaited: a message arriving while the old one closes
    // waits for the fresh one instead of resuming the old transcript.
    this.conversations.delete(key);
    this.closedActivity.delete(key);
    const pending = (async () => {
      if (convo) {
        if (convo.busy) await convo.session.abort().catch(() => {});
        await this.closeSession(convo.session);
      }
      return this.createConversation(key, convo?.source ?? "cli", true, opts?.inMemory === true);
    })().finally(() => {
      if (this.creating.get(key) === pending) this.creating.delete(key);
    });
    this.creating.set(key, pending);
    const fresh = await pending;
    if (!this.creating.has(key) || this.creating.get(key) === pending) {
      this.conversations.set(key, fresh);
    }
  }

  async compact(key: string): Promise<string> {
    const convo = await this.get(key, "cli");
    if (convo.busy) return "Busy; try again when the current run finishes.";
    const before = convo.session.getContextUsage()?.tokens;
    convo.busy = true;
    convo.compacting = true;
    try {
      const job = Promise.resolve().then(() => convo.session.compact()).then(() => undefined, (e: Error) => e);
      // Other callers wait on `pending` exactly as they would for a run.
      convo.pending = job.then(() => ({ text: "", ok: true, aborted: false, toolCalls: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, model: this.modelRef(convo), ms: 0 }));
      const failure = await job;
      if (failure) return `Not compacted: ${failure.message}`;
      const after = convo.session.getContextUsage()?.tokens;
      return `Compacted${before ? ` from ~${before} tokens` : ""}${after ? ` to ~${after}` : ""}.`;
    } finally {
      convo.compacting = false;
      convo.busy = false;
      convo.pending = undefined;
      convo.stopRequested = false;
    }
  }

  async setModel(key: string, ref: string): Promise<string> {
    const convo = await this.get(key, "cli");
    await convo.session.setModel(this.model(ref));
    return `${ref} for this conversation.`;
  }

  async status(key: string): Promise<Record<string, unknown>> {
    const convo = this.conversations.get(key);
    if (!convo) return { open: false };
    const stats = convo.session.getSessionStats();
    const ctx = convo.session.getContextUsage();
    return {
      open: true,
      busy: convo.busy,
      model: this.modelRef(convo),
      thinking: convo.session.thinkingLevel,
      sessionId: stats.sessionId,
      messages: stats.totalMessages,
      toolCalls: stats.toolCalls,
      tokens: stats.tokens,
      context: ctx ? { tokens: ctx.tokens, budget: Math.min(this.cfg.contextBudget, ctx.contextWindow) } : undefined,
    };
  }

  /**
   * The verified senders of the turn running in this session folder, for the work tools: undefined when no turn of an open
   * conversation runs there (a work tool then fails closed). A copy, so a caller cannot change the record.
   */
  workSenderFor(dir: string | undefined): readonly TurnSender[] | undefined {
    if (!dir) return undefined;
    const want = resolve(dir);
    for (const convo of this.conversations.values()) {
      if (convo.busy && convo.senders && resolve(sessionDir(this.cfg.home, convo.key)) === want) return convo.senders.map((s) => ({ ...s }));
    }
    return undefined;
  }

  /** Resolves once a message for this conversation has reached a session (busy), or after 5 s. */
  async whenRegistered(key: string): Promise<void> {
    const end = Date.now() + 5_000;
    while (Date.now() < end) {
      if (this.conversations.get(key)?.busy) return;
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  /** Conversation keys and their state, for /v1/health and the status file. */
  activeConversations(): { key: string; busy: boolean; lastActivity: number }[] {
    return [...this.conversations.values()].map((c) => ({ key: c.key, busy: c.busy, lastActivity: c.lastActivity }));
  }

  busyCount(): number {
    return [...this.conversations.values()].filter((c) => c.busy).length;
  }

  disposeIdle(now = Date.now()): number {
    let closed = 0;
    for (const [key, convo] of this.conversations) {
      if (!convo.busy && now - convo.lastActivity > IDLE_DISPOSE_MS) {
        this.closedActivity.set(key, convo.lastActivity);
        if (this.closedActivity.size > 500) this.closedActivity.delete(this.closedActivity.keys().next().value!);
        void this.closeSession(convo.session);
        this.conversations.delete(key);
        closed++;
        this.log.info("conversation closed (idle)", { key });
      }
    }
    return closed;
  }

  /** Wait for running turns (bounded), then dispose everything. */
  /**
   * Dispose a session the way Pi's own runtime does: extensions get session_shutdown first, so MCP servers and
   * other extension resources are closed instead of outliving the conversation.
   */
  private async closeSession(session: AgentSession): Promise<void> {
    try {
      const runner = (session as any).extensionRunner;
      // Bounded: a stuck MCP server must not hang /new or shutdown.
      if (runner?.hasHandlers?.("session_shutdown")) {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([runner.emit({ type: "session_shutdown", reason: "quit" }), new Promise((_, no) => { timer = setTimeout(() => no(new Error("extensions took over 5 s to shut down")), 5_000); })]);
        } finally {
          clearTimeout(timer);
        }
      }
    } catch (e) {
      this.log.warn("extension shutdown failed", { error: (e as Error).message });
    }
    session.dispose();
  }

  private storageSweeper?: ReturnType<typeof setInterval>;

  /** Sweep expired spill files, aged inbound media and aged rotated session transcripts (always keeping each folder's newest transcript). */
  sweepStorage(now = Date.now(), sessionMaxAgeMs = 30 * 24 * 60 * 60 * 1000): { spillRemoved: number; sessionsRemoved: number; mediaRemoved: number } {
    const spill = sweepSpillDir(join(this.cfg.home, "spill"), { now });
    const activeFiles = new Set<string>();
    for (const convo of this.conversations.values()) {
      const f = (convo.session as any).sessionFile;
      if (typeof f === "string" && f) activeFiles.add(f);
    }
    const sessionsRemoved = sweepSessionsDir(join(this.cfg.home, "sessions"), { activeFiles, now, sessionMaxAgeMs });
    const mediaRemoved = sweepMediaDir(join(this.cfg.home, "media"), { now });
    if (spill.removed || sessionsRemoved || mediaRemoved) {
      this.log.info("storage sweep completed", { spillRemoved: spill.removed, spillFreedBytes: spill.freedBytes, sessionsRemoved, mediaRemoved });
    }
    return { spillRemoved: spill.removed, sessionsRemoved, mediaRemoved };
  }

  async shutdown(timeoutMs = 5_000): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    if (this.storageSweeper) clearInterval(this.storageSweeper);
    closeSpares(); // turns finishing below must not pre-start processes nobody will use
    await closeAgySessions();
    const running = [...this.conversations.values()].filter((c) => c.pending).map((c) => c.pending!);
    if (running.length) {
      this.log.info("waiting for running turns before exit", { count: running.length });
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.allSettled(running),
          new Promise<void>((r) => { timer = setTimeout(r, timeoutMs); timer.unref(); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    // All at once: each close is bounded at 5 s, so shutdown stays inside UltraTerm's grace period.
    await Promise.allSettled([...this.conversations.values()].map(async (convo) => {
      if (convo.busy) {
        let abortTimer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            convo.session.abort().catch(() => {}),
            new Promise<void>((r) => { abortTimer = setTimeout(r, 3_000); abortTimer.unref(); }),
          ]);
        } finally {
          clearTimeout(abortTimer);
        }
      }
      await this.closeSession(convo.session);
    }));
    this.conversations.clear();
    if (!this.opts.shared) rmSync(this.stateDir, { recursive: true, force: true });
  }

  /**
   * Logs and emits one fallback. A pay-per-use (metered) fallback is logged once per bench window of the model it
   * replaces, so the operator sees the paid use without a line per turn; the `fallback` event carries `metered` each time.
   */
  private noteFallback(from: string, to: string, reason: string, until: number, message: string): void {
    const metered = this.cfg.meteredFallbackModels.includes(to);
    const data = { from, to, until: new Date(until).toISOString(), reason };
    if (!metered) this.log.warn(message, data);
    else if ((this.meteredNotice.get(from) ?? 0) <= Date.now()) {
      this.meteredNotice.set(from, until);
      this.log.warn(`pay-per-use fallback in use: ${from} is benched, so ${to} (metered, billed per use) answers until it recovers`, data);
    }
    this.emit("fallback", { from, to, reason, until, metered });
  }

  /**
   * One-off run in a throwaway in-memory session (individuation, titles). No tools unless given. It follows the same
   * fallback chain as a turn: a refusal before any output (usage limit, quota, credits, 5xx) benches the model and
   * the run repeats on the next link. Like a turn on an explicitly chosen model, a call whose model is not a link of
   * the chain has no fallback and fails with the provider's own words.
   */
  async oneShot(prompt: string, opts: { model?: string; system?: string; tools?: string[] } = {}): Promise<string> {
    let ref = opts.model ?? this.cfg.sideModel ?? this.effectivePrimary();
    this.model(ref); // fail fast, naming the model, when it is unknown
    const chain = [this.effectivePrimary(), ...this.fallbackRefs];
    // A link already benched (or without a login) is skipped up front, as the router does for a turn.
    if (this.routerReady && chain.includes(ref) && ((this.routerState.get(ref) ?? 0) > Date.now() || !this.usableModel(ref))) {
      ref = this.nextFallback(ref) ?? ref;
    }
    for (let attempt = 0; ; attempt++) {
      const run = await this.oneShotOn(ref, prompt, opts);
      if (run.ok) return run.text;
      const failed = { stopReason: "error" as const, errorMessage: nameLocalCause(run.error, chain.includes(ref) ? (this.model(ref) as { baseUrl?: string }).baseUrl : undefined) };
      if (!this.routerReady || !chain.includes(ref) || !isExhaustion(failed)) throw new Error(run.error);
      const until = Date.now() + cooldownMs(failed.errorMessage);
      this.routerState.set(ref, until);
      const next = !run.wrote && attempt < this.fallbackRefs.length ? this.nextFallback(ref) : undefined;
      if (!next) throw new Error(run.error);
      const reason = failed.errorMessage.slice(0, 200);
      this.noteFallback(ref, next, reason, until, "primary model unavailable; retrying the one-off run on the next model in the fallback chain");
      ref = next;
    }
  }

  /** One attempt of oneShot on one named model. `wrote` is true when it produced text or ran a tool before failing. */
  private async oneShotOn(ref: string, prompt: string, opts: { system?: string; tools?: string[] }): Promise<{ ok: true; text: string } | { ok: false; error: string; wrote: boolean }> {
    const model = this.model(ref);
    const loader = new DefaultResourceLoader({
      cwd: this.cfg.workspace,
      agentDir: this.piDir,
      noExtensions: true,
      noSkills: true,
      noContextFiles: true,
      noPromptTemplates: true,
      noThemes: true,
      systemPrompt: withGuidance(opts.system ?? "You are a careful, honest analyst. Follow the requested output format exactly.", model, this.cfg.modelGuidance),
      appendSystemPrompt: [],
    });
    await loader.reload();
    const { session } = await createAgentSession({
      cwd: this.cfg.workspace,
      agentDir: this.piDir,
      modelRuntime: this.runtime,
      model,
      thinkingLevel: "medium",
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(this.cfg.workspace),
      settingsManager: SettingsManager.inMemory({ enableInstallTelemetry: false, retry: { enabled: true, maxRetries: 2 } } as any),
      tools: opts.tools ?? [],
    });
    try {
      await session.prompt(prompt, { expandPromptTemplates: false } as any);
      const messages = session.messages as any[];
      const last = [...messages].reverse().find((m: any) => m.role === "assistant");
      if (last?.stopReason === "error") {
        const wrote = hasAssistantOutput(last) || messages.some((m) => m.role === "toolResult");
        return { ok: false, error: last.errorMessage ?? "model error", wrote };
      }
      return { ok: true, text: last ? assistantText(last) : "" };
    } finally {
      await this.closeSession(session);
    }
  }
}

/** Filesystem-safe directory for a conversation key (e.g. "telegram:dm:123"). */
/**
 * Did a tool run after this user message in the conversation's latest transcript? false when none did, or the
 * message never reached the transcript (the turn can be rerun without repeating any action).
 */
export function toolsRanAfter(home: string, key: string, text: string): boolean {
  const dir = sessionDir(home, key);
  if (!existsSync(dir)) return false;
  const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
  if (!files.length) return false;
  const needle = text.slice(0, 200);
  const messages = readFileSync(join(dir, files[files.length - 1]), "utf8").split("\n").filter(Boolean)
    .map((line) => { try { return JSON.parse(line).message; } catch { return undefined; } }).filter(Boolean) as any[];
  const contentText = (m: any) => typeof m.content === "string" ? m.content : (m.content ?? []).map((c: any) => c.text ?? "").join("\n");
  let at = -1;
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user" && contentText(messages[i]).includes(needle)) { at = i; break; }
  if (at < 0) return false;
  return messages.slice(at + 1).some((m) => m.role === "toolResult" || (m.role === "assistant" && (m.content ?? []).some?.((c: any) => c.type === "toolCall")));
}

export function sessionDir(home: string, key: string): string {
  return join(home, "sessions", key.replace(/[^A-Za-z0-9_.-]+/g, "_"));
}

/**
 * Timestamp (epoch ms) of the last user or assistant message in a conversation's newest `.jsonl` transcript,
 * read from a bounded tail window (falling back to file mtime only when no message timestamp is present).
 * Non-message writes (session close, compaction metadata, title entries) therefore never reset the idle clock.
 */
export function latestSessionActivityAt(home: string, key: string): number | undefined {
  const dir = sessionDir(home, key);
  if (!existsSync(dir)) return undefined;
  let newest: { file: string; mtimeMs: number } | undefined;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      const file = join(dir, name);
      try {
        const st = lstatSync(file);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (!newest || st.mtimeMs > newest.mtimeMs) newest = { file, mtimeMs: st.mtimeMs };
      } catch {}
    }
  } catch {
    return undefined;
  }
  if (!newest) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(newest.file, "r");
    const size = fstatSync(fd).size;
    if (size === 0) return newest.mtimeMs;
    const window = Math.min(size, 256 * 1024);
    const offset = size - window;
    const buf = Buffer.allocUnsafe(window);
    const bytes = readSync(fd, buf, 0, window, offset);
    let text = buf.subarray(0, bytes).toString("utf8");
    if (offset > 0) {
      const nl = text.indexOf("\n");
      text = nl === -1 ? "" : text.slice(nl + 1);
    }
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let e: any;
      try { e = JSON.parse(line); } catch { continue; }
      if (e?.type === "message" && (e.message?.role === "user" || e.message?.role === "assistant")) {
        const ts = Date.parse(e.timestamp ?? "") || (typeof e.message?.timestamp === "number" ? e.message.timestamp : 0);
        if (ts > 0) return ts;
      }
    }
  } catch {} finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
  return newest.mtimeMs;
}

/** Most recent session file per conversation, for listing past conversations without opening them. */
export function listSessionFiles(home: string): { key: string; dir: string; file: string; mtime: number }[] {
  const root = join(home, "sessions");
  if (!existsSync(root)) return [];
  const out: { key: string; dir: string; file: string; mtime: number }[] = [];
  for (const dir of readdirSync(root)) {
    const full = join(root, dir);
    let key = dir;
    let files: string[];
    try {
      if (!statSync(full).isDirectory()) continue;
      const keyFile = join(full, "key");
      if (existsSync(keyFile)) key = readFileSync(keyFile, "utf8").trim();
      files = readdirSync(full);
    } catch {
      continue; // a dangling link or a directory removed while listing
    }
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      try {
        out.push({ key, dir, file: join(full, f), mtime: statSync(join(full, f)).mtimeMs });
      } catch {
        // a file removed while listing
      }
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

/**
 * Remove rotated session transcripts older than `sessionMaxAgeMs` (or `scheduleMaxAgeMs` for `schedule:*` folders).
 * Always keeps the newest `.jsonl` in each directory so an idle conversation never loses its only transcript,
 * and skips active open session files and symlinks.
 */
export function sweepSessionsDir(
  sessionsRoot: string,
  opts?: { activeFiles?: ReadonlySet<string>; now?: number; sessionMaxAgeMs?: number; scheduleMaxAgeMs?: number },
): number {
  const now = opts?.now ?? Date.now();
  const minAge = Math.max(opts?.sessionMaxAgeMs ?? 30 * 24 * 60 * 60 * 1000, 24 * 60 * 60 * 1000);
  const scheduleAge = opts?.scheduleMaxAgeMs ?? 60 * 60 * 1000;
  const activeFiles = opts?.activeFiles;
  let dirs: string[];
  try {
    const rootSt = lstatSync(sessionsRoot);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return 0;
    dirs = readdirSync(sessionsRoot);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const d of dirs) {
    const sub = join(sessionsRoot, d);
    try {
      const dst = lstatSync(sub);
      if (dst.isSymbolicLink() || !dst.isDirectory()) continue;
      let key = "";
      try {
        key = readFileSync(join(sub, "key"), "utf8").trim();
      } catch {}
      const cutoff = key.startsWith("schedule:") ? scheduleAge : minAge;
      const files: { path: string; mtimeMs: number }[] = [];
      for (const name of readdirSync(sub)) {
        if (!name.endsWith(".jsonl")) continue;
        const full = join(sub, name);
        try {
          const st = lstatSync(full);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          files.push({ path: full, mtimeMs: st.mtimeMs });
        } catch {}
      }
      if (files.length <= 1) continue;
      files.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const f of files.slice(1)) {
        if (activeFiles?.has(f.path)) continue;
        if (now - f.mtimeMs > cutoff) {
          try {
            unlinkSync(f.path);
            removed++;
          } catch {}
        }
      }
    } catch {}
  }
  return removed;
}

/** Inbound attachment filenames saved by Telegram (`<chat>-<msg>-<hex>...`) and Slack/Discord (`<ms>-<hex>-...`). */
const INBOUND_MEDIA_NAME = /^(?:-?\d+-\d+-[0-9a-f]{8}|\d{13}-[0-9a-f]{8}-)/;

/**
 * Remove inbound media attachments in `CARL_HOME/media` older than `maxAgeMs` (default 30 days).
 * Only touches top-level regular files matching Carl's inbound attachment naming patterns, leaving
 * symlinks and agent-created files/subdirectories untouched.
 */
export function sweepMediaDir(
  mediaRoot: string,
  opts?: { now?: number; maxAgeMs?: number },
): number {
  const now = opts?.now ?? Date.now();
  const maxAgeMs = opts?.maxAgeMs ?? 30 * 24 * 60 * 60 * 1000;
  let names: string[];
  let realRoot: string;
  try {
    const st = lstatSync(mediaRoot);
    if (st.isSymbolicLink() || !st.isDirectory()) return 0;
    realRoot = realpathSync(mediaRoot);
    names = readdirSync(mediaRoot);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!INBOUND_MEDIA_NAME.test(name)) continue;
    const full = join(mediaRoot, name);
    try {
      if (realpathSync(dirname(full)) !== realRoot) continue;
      const st = lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (now - st.mtimeMs > maxAgeMs) {
        unlinkSync(full);
        removed++;
      }
    } catch {}
  }
  return removed;
}

export function assistantText(m: any): string {
  return stripReasoningTags((m.content ?? [])
    .filter((c: any) => c.type === "text")
    .map((c: any) => c.text)
    .join(""))
    .trim();
}

export function toolResultText(r: any): string {
  if (!r) return "";
  if (typeof r === "string") return r;
  const content = r.content ?? r.result?.content;
  if (Array.isArray(content)) return content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
  return JSON.stringify(r).slice(0, 2_000);
}

export function summarizeArgs(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const a = args as Record<string, unknown>;
  const pick = a.command ?? a.path ?? a.file_path ?? a.query ?? a.url ?? a.name ?? Object.values(a).find((v) => typeof v === "string");
  const s = typeof pick === "string" ? pick : JSON.stringify(a);
  return s.replace(/\s+/g, " ").slice(0, 120);
}

/** The UltraCompress engine, found the same way its adapter looks: env, UltraTerm, ~/.local, ~/.cargo, PATH. */
export function findUltraCompress(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const home = homedir();
  const candidates = [env.ULTRACOMPRESS_BIN, join(home, ".ultraterm", "bin", "ultracompress"), join(home, ".local", "bin", "ultracompress"), join(home, ".cargo", "bin", "ultracompress"),
    ...(env.PATH ?? "").split(":").map((d) => join(d, "ultracompress"))];
  return candidates.find((c) => c && existsSync(c));
}
