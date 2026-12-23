// The brain: one GaussAgent per conversation, persisted as Gauss transcript.json, disposed when idle.
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  estimateTokens,
  GaussAgent,
  newSessionId,
} from "gauss-harness";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
} from "./builtin-tools.ts";
import { type CarlConfig, mcpFile, ConfigError, MODEL_REQUIRED } from "./config.ts";
import type { Log } from "./log.ts";
import { capText, pruneOrphanToolResults, sweepSpillDir } from "./budget.ts";
import { guidanceFor, modelGuidance, withGuidance } from "./model-guidance.ts";
import { sessionPrograms } from "./post/key.ts";
import { readOnlyCache, writeReadOnlyCache } from "./post/safety.ts";
import { adoptTrustedPath, executableChain, installProfile, NO_EXEC, operatorPath, operatorPathDirs, readSandboxed, CREDENTIAL_NAME, sandboxMcpServer, secretEnvNames, sandboxSpawnHook, secretDirs, secretFiles, writablePaths } from "./sandbox.ts";
import { resolveClaude, claudeCodeProviderConfig, closeSpares, PROVIDER as CLAUDE_PROVIDER, sweepCallFolders, currentClaudeRef } from "./providers/claude-code.ts";
import { agyProviderConfig, closeAgySessions, PROVIDER as AGY_PROVIDER, resolveAgy } from "./providers/agy.ts";
import { isProviderAccessFailure } from "./provider-failure.ts";
import { benchModelCooldown, cooldownMs, createRouter, isExhaustion, isTransientFailure, nameLocalCause, providerErrorText } from "./router.ts";
import { type Approver, guardedFileOps, guardedReadOps, shellGuard } from "./guard.ts";
import { looksLikeCorrection, type Psyche } from "./psyche.ts";
import { isWorkGroup, WORK_REQUEST_NOTED, type TurnSender } from "./work.ts";
import { isSilentReply, mayHoldReasoningTag, SILENT_TOKEN, stripReasoningTags } from "./reply-text.ts";
import { checkToolArgs } from "./tool-args.ts";
import { webFetchTool } from "./web-fetch.ts";
import { CarlModelRegistry } from "./model-registry.ts";
import { loadMcpConfigFile, McpHub } from "./mcp-client.ts";
import type {
  ExtensionAPI,
  ImageContent,
  InlineExtension,
  ModelSpec,
  SessionManagerShim,
  ToolDefinition,
} from "./tool-types.ts";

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

class ExtensionHost {
  private readonly handlers = new Map<string, Array<(...args: any[]) => any>>();
  readonly extraTools: ToolDefinition[] = [];
  private readonly onError: (event: string, error: Error) => void;

  constructor(onError: (event: string, error: Error) => void = () => {}) {
    this.onError = onError;
  }

  readonly api: ExtensionAPI = {
    on: (event: string, handler: (...args: any[]) => any) => {
      const list = this.handlers.get(event) ?? [];
      list.push(handler);
      this.handlers.set(event, list);
    },
    registerTool: (tool: ToolDefinition) => {
      this.extraTools.push(tool);
    },
  };

  add(ext: InlineExtension): void {
    const fn = typeof ext === "function" ? ext : ext.factory;
    fn(this.api);
  }

  has(event: string): boolean {
    return (this.handlers.get(event)?.length ?? 0) > 0;
  }

  /** The first answer. A handler that fails fails the caller: a tool call whose check broke must not run. */
  async emitFirst(event: string, payload: any, ctx?: any): Promise<any> {
    for (const fn of this.handlers.get(event) ?? []) {
      const res = await fn(payload, ctx);
      if (res !== undefined) return res;
    }
    return undefined;
  }

  /** Every answer. One extension's mistake is logged and costs neither the turn nor the other extensions. */
  async emitAll(event: string, payload: any, ctx?: any): Promise<any[]> {
    const results: any[] = [];
    for (const fn of this.handlers.get(event) ?? []) {
      try {
        const res = await fn(payload, ctx);
        if (res !== undefined) results.push(res);
      } catch (e) {
        this.onError(event, e as Error);
      }
    }
    return results;
  }
}

interface SessionAdapter {
  readonly sessionId: string;
  readonly sessionFile: string;
  readonly messages: any[];
  readonly systemPrompt: string;
  model: ModelSpec;
  thinkingLevel: string;
  getActiveToolNames(): string[];
  getAllTools(): ToolDefinition[];
  getLastAssistantText(): string | undefined;
  getContextUsage(): { tokens: number; contextWindow: number } | undefined;
  getSessionStats(): { sessionId: string; totalMessages: number; toolCalls: number; tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } };
  setModel(model: ModelSpec): Promise<void>;
  abort(): Promise<void>;
  steer(text: string, images?: ImageContent[]): Promise<void>;
  compact(): Promise<void>;
  dispose(): void;
}

interface Conversation {
  key: string;
  dir: string;
  agent: GaussAgent;
  session: SessionAdapter;
  extensions: ExtensionHost;
  mcpHub?: McpHub;
  providers: Map<string, any>;
  activeTools: ToolDefinition[];
  baseSystemPrompt: string;
  modelRef: string;
  thinkingLevel: string;
  inMemory: boolean;
  busy: boolean;
  /** A compaction is running: there is no turn to steer into, so every caller waits. */
  compacting?: boolean;
  /** The run's last turn is over and it is only finishing up: a message steered in now would be read by nobody. */
  settling?: boolean;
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
  /** The model answering the running turn (a fallback included), or that answered the last one. */
  active: ModelSpec;
  /** Current per-run listener attached by run(). */
  runListener?: (ev: any) => void;
  /**
   * Verified senders of the running turn: who started it, then everyone whose message was steered into it. A turn
   * carries the permission of its least-permitted sender (work.allowFrom), so it is never only the first one's.
   */
  senders?: TurnSender[];
}

const IDLE_DISPOSE_MS = 30 * 60_000;
const SHUTTING_DOWN = "Carl is shutting down; send it again in a moment";
/** Model calls one message may take. A long job needs far more than a chat; this only ends one that will never finish. */
const MAX_STEPS = 500;
/** How often a call is repeated on the same model after a passing failure (an outage, a dropped connection). */
const MAX_RETRIES = 3;
/** The transcript in use, transcripts a reset put aside, and the sessions of releases before 0.28. */
const SESSION_FILE = /^transcript(?:-[\w-]+)?\.json$|\.jsonl$/;

/** Today in the host's own time zone, as the schedules keep it (toISOString would say tomorrow every evening west of Greenwich). */
function localDate(now = new Date()): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}
const CURRENT_DATE = /^- Current date: \d{4}-\d{2}-\d{2}\./m;

/** Remove the state/run/<pid> folders of commands that ended without clearing up (a failed start, a kill). */
function sweepRunFolders(runRoot: string): void {
  let names: string[];
  try { names = readdirSync(runRoot); } catch { return; }
  for (const name of names) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try { process.kill(Number(name), 0); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") rmSync(join(runRoot, name), { recursive: true, force: true });
    }
  }
}

/** The nearest folder above `file` that holds a package.json, when it is not the home folder or a filesystem root. */
function packageRoot(file: string): string | undefined {
  let dir = dirname(file);
  for (let i = 0; i < 8 && dir !== dirname(dir); i++, dir = dirname(dir)) {
    if (dir === homedir()) return undefined;
    if (existsSync(join(dir, "package.json"))) return dir;
  }
  return undefined;
}

function discoverSkills(dirs: string[], allow: string[]): { name: string; description: string; filePath: string }[] {
  const out: { name: string; description: string; filePath: string }[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let entries: string[];
    try { entries = readdirSync(dir); } catch { continue; }
    for (const entry of entries) {
      const file = join(dir, entry, "SKILL.md");
      if (!existsSync(file)) continue;
      let raw: string;
      try { raw = readFileSync(file, "utf8"); } catch { continue; }
      const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      let name = entry;
      let desc = "";
      if (fm) {
        const n = fm[1].match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
        // A long description is often a YAML block ("description: >" with the text indented below it).
        const block = fm[1].match(/^description:[ \t]*[>|][+-]?[ \t]*\r?\n((?:[ \t]+.*(?:\r?\n|$)|[ \t]*\r?\n)+)/m)?.[1];
        const d = block ? block.replace(/\s+/g, " ").trim() : fm[1].match(/^description:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
        if (/^disable-model-invocation:\s*true\s*$/m.test(fm[1])) continue; // the operator runs it by name; the model is not offered it
        if (n) name = n;
        if (d) desc = d;
      }
      if (allow.length && !allow.includes(name)) continue;
      if (seen.has(name)) continue;
      seen.add(name);
      out.push({ name, description: desc, filePath: file });
    }
  }
  return out;
}

function toGaussImages(images?: ImageContent[]): Array<{ type: "image"; mime: string; data: string }> {
  return (images ?? []).map((img) => ({
    type: "image" as const,
    mime: img.mimeType || "image/png",
    data: img.data,
  }));
}

/** Messages for a model that takes no images: each image is named in words, or the provider would refuse the conversation from then on. */
function withoutImages(messages: any[]): any[] {
  return messages.map((m) => {
    const parts = Array.isArray(m?.content) && m.content.some((p: any) => p?.type === "image");
    if (!parts && !m?.images?.length) return m;
    const { images, ...rest } = m;
    if (parts) rest.content = m.content.map((p: any) => p?.type === "image" ? { type: "text", text: "(image omitted: this model cannot see images)" } : p);
    if (images?.length && typeof rest.content === "string") rest.content += "\n(image omitted: this model cannot see images)";
    return rest;
  });
}

/** What a model call cost: the provider's own figure, else the model's prices in models.json (per million tokens). */
function callCost(u: any, spec: ModelSpec | undefined): number {
  if (typeof u?.cost === "number" && u.cost > 0) return u.cost;
  const c = spec?.cost;
  if (!c) return 0;
  return ((u?.input ?? 0) * (c.input ?? 0) + (u?.output ?? 0) * (c.output ?? 0) + (u?.cacheRead ?? 0) * (c.cacheRead ?? 0) + (u?.cacheWrite ?? 0) * (c.cacheWrite ?? 0)) / 1e6;
}

function canonicalMessageToTranscriptView(m: any): any {
  if (!m) return m;
  if (m.role === "tool") {
    return {
      role: "toolResult",
      toolCallId: m.tool_use_id,
      toolName: m.name,
      content: [{ type: "text", text: String(m.content ?? "") }],
      isError: Boolean(m.is_error),
    };
  }
  if (m.role === "assistant" && Array.isArray(m.content)) {
    return {
      ...m,
      content: m.content.map((b: any) =>
        b?.type === "tool_use" ? { type: "toolCall", id: b.id, name: b.name, arguments: b.input || {} } : b,
      ),
    };
  }
  return m;
}

export class Brain extends EventEmitter {
  private runtime!: CarlModelRegistry;
  private readonly conversations = new Map<string, Conversation>();
  private readonly creating = new Map<string, Promise<Conversation>>();
  /** Reusable warm provider pool (e.g. claude-code relays + pre-warmed workers) for instant turn startup across conversations. */
  private readonly providerPool = new Map<string, any[]>();
  /** Last user/turn activity timestamp remembered after an idle conversation is disposed from RAM. */
  private readonly closedActivity = new Map<string, number>();
  private sweeper?: NodeJS.Timeout;
  readonly startedAt = Date.now();
  readonly engineDir: string;
  /** Back-compat alias for engineDir. */
  get piDir(): string { return this.engineDir; }
  /** Claude login order. A host plugin (UltraTerm) may replace this to balance accounts by live usage. */
  claudeAccounts: () => string[] = () => this.cfg.claude.configDirs;
  /** Models currently cooling down after a quota refusal (ref -> until epoch ms). */
  routerState = new Map<string, number>();
  /** Fallbacks that resolve in this runtime. */
  private fallbackRefs: string[] = [];
  /** Per benched model: when its pay-per-use fallback notice was last logged. One notice per bench window. */
  private meteredNotice = new Map<string, number>();
  /** True once the carl/auto router is registered. */
  private routerReady = false;
  /** The chain link the router would start a new turn on (set when the router is registered). */
  private routerCurrent?: () => string;

  /** The first pause before a failed model call is repeated; it doubles each time. */
  retryBaseMs = 2_000;

  /** A failed model call in words the router knows: the status and cause spelled out, a local server that is down named. */
  private namedFailure(error: unknown, spec: ModelSpec): string {
    const raw = String((error as Error)?.message ?? error ?? "");
    const local = nameLocalCause(raw, spec.baseUrl);
    return local !== raw ? local : providerErrorText(error);
  }

  private physicalModel(model: { provider?: string; id?: string } | undefined): { provider?: string; id?: string } | undefined {
    if (model?.provider === "carl" && model.id === "auto" && this.routerCurrent) {
      try { return this.model(this.routerCurrent()); } catch { return undefined; }
    }
    return model;
  }

  /** Set when carl.json's primary does not resolve and a configured fallback starts instead (the gateway alerts the owner once). */
  primaryUnavailable?: { primary: string; start: string; error: string };

  private effectivePrimary(): string {
    return this.primaryUnavailable ? this.primaryUnavailable.start : this.cfg.model;
  }

  /** The model sessions select: the router when fallbacks are configured and resolvable, else the primary. */
  sessionModelRef(): string {
    return this.routerReady ? "carl/auto" : this.effectivePrimary();
  }

  /** Whether a model can be called at all: its provider has a login. Claude Code and agy logins live in their CLIs. */
  usableModel(ref: string): boolean {
    const provider = this.model(ref).provider;
    if (provider === CLAUDE_PROVIDER) return this.cfg.claude.enabled && !!(this.claudeBin ?? resolveClaude(this.cfg.claude.command, process.env));
    if (provider === AGY_PROVIDER) return this.cfg.agy.enabled && !!(this.agyBin ?? resolveAgy(this.cfg.agy.command, process.env));
    return this.runtime.hasConfiguredAuth(provider);
  }

  private nextFallback(failed: string, refused?: ReadonlySet<string>): string | undefined {
    for (const ref of [this.effectivePrimary(), ...this.fallbackRefs]) {
      if (ref === failed || refused?.has(ref)) continue;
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
  private sandboxProfile?: string;
  private claudeBin?: string;
  private agyBin?: string;
  private trusted: Record<string, string> = {};
  get resolvedPrograms(): Record<string, string> { return this.trusted; }
  private readonly opts: { shared?: boolean; secondary?: boolean };
  private get stateDir(): string { return this.opts.shared ? join(this.cfg.home, "state") : join(this.cfg.home, "state", "run", String(process.pid)); }
  get shellSandbox(): string | undefined { return this.sandboxProfile; }

  constructor(cfg: CarlConfig, psyche: Psyche, log: Log, tools: () => ToolDefinition[], opts: { shared?: boolean; secondary?: boolean } = {}) {
    super();
    this.opts = opts;
    this.cfg = cfg;
    this.psyche = psyche;
    this.log = log;
    this.tools = tools;
    this.engineDir = join(cfg.home, "engine");
  }

  /** Everything Carl executes or loads, outside the agent's working areas: the agent must not be able to change it. */
  private controlPlane(forSandbox = true): string[] {
    const out = new Set<string>();
    const add = (p: string | undefined) => { if (p) out.add(p); };
    const realOf = (p: string) => { try { return realpathSync(p); } catch { return p; } };
    add(fileURLToPath(new URL("..", import.meta.url))); // Carl's own code and node_modules
    add(this.cfg.agentDir);
    add(this.cfg.modelsPath); // names the endpoints logins are sent to
    add(dirname(dirname(realOf(process.execPath)))); // the Node install running Carl
    if (this.claudeBin) add(dirname(dirname(realOf(this.claudeBin))));
    if (this.agyBin) add(dirname(dirname(realOf(this.agyBin))));
    const uc = findUltraCompress();
    if (uc) add(realOf(uc));
    for (const p of this.cfg.extensions) {
      if (p.includes(":")) continue;
      add(p);
      const roots = new Set([packageRoot(p), packageRoot(realOf(p))].filter((r): r is string => !!r));
      add(realOf(p));
      for (const root of roots) { add(root); add(realOf(root)); }
      if (!roots.size && /\.[cm]?ts$/.test(p)) this.log.warn("a TypeScript extension has no package folder (package.json) within 8 levels; only the file itself is protected from the agent, not the modules it imports", { extension: p });
    }
    for (const p of this.cfg.skills) add(p);
    if (this.cfg.ultraterm) {
      const bin = this.cfg.ultraterm.controlBin;
      if (bin) {
        add(dirname(bin));
        add(dirname(realOf(bin)));
        const runtime = join(dirname(dirname(bin)), "runtime");
        add(runtime);
        add(realOf(runtime));
      }
      for (const f of ["gateway_state.json", "state.db", "state.db-wal", "state.db-shm"]) add(join(this.cfg.ultraterm.home, f));
    }
    add(join(homedir(), "Applications", "Carl.app"));
    const free = writablePaths(this.cfg).map((w) => w.replace(/\/+$/, "") + "/");
    for (const p of this.cfg.contextFiles) if (!free.some((w) => (p + "/").startsWith(w))) add(p);
    const freeReal = writablePaths(this.cfg).map((w) => realOf(w).replace(/\/+$/, "") + "/");
    if (!forSandbox) return [...out];
    return [...out].filter((p) => {
      const inside = free.some((w) => w.startsWith(p.replace(/\/+$/, "") + "/")) || freeReal.some((w) => w.startsWith(realOf(p).replace(/\/+$/, "") + "/"));
      if (inside) this.log.warn("not protecting a folder that contains a working area; its programs are pinned individually", { path: p });
      return !inside;
    });
  }

  private pinnedPaths(): string[] {
    const ut = this.cfg.ultraterm?.controlBin;
    const bins = [...Object.values(this.trusted), ut, ut && join(dirname(ut), "ut-provider-accounts"), process.argv[1]];
    return [...new Set([
      ...bins.filter((b): b is string => !!b).flatMap(executableChain),
      ...operatorPathDirs().map((d) => join(d, "node")),
    ])];
  }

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
      read: () => createReadToolDefinition(cwd, { operations: guardedReadOps(this.guardRules()) }),
      bash: () => createBashToolDefinition(cwd, { shellPath: "/bin/bash", spawnHook: sandboxSpawnHook(this.cfg, this.sandboxProfile) }),
      edit: () => createEditToolDefinition(cwd, { operations: guardedFileOps(this.guardRules()) }),
      write: () => createWriteToolDefinition(cwd, { operations: guardedFileOps(this.guardRules()) }),
      web_fetch: () => webFetchTool(),
    };
    for (const t of this.cfg.tools) if (!make[t]) throw new Error(`tools: "${t}" is not one of read, bash, edit, write, web_fetch`);
    return this.cfg.tools.map((t) => make[t]());
  }

  async init(): Promise<void> {
    // Refs are compared as strings (router, picker), so the config itself is brought up to date first.
    this.cfg.model = this.currentRef(this.cfg.model);
    this.cfg.fallbackModels = [...new Set(this.cfg.fallbackModels.map((r) => this.currentRef(r)))];
    this.cfg.meteredFallbackModels = this.cfg.meteredFallbackModels.map((r) => this.currentRef(r));
    if (this.cfg.sideModel) this.cfg.sideModel = this.currentRef(this.cfg.sideModel);
    mkdirSync(this.engineDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.cfg.workspace, { recursive: true, mode: 0o700 });
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    sweepRunFolders(join(this.cfg.home, "state", "run"));
    // The process has one working directory: the first agent in a multi-agent gateway owns it.
    if (!this.opts.secondary) process.chdir(this.stateDir);

    const opEnv = { ...process.env, PATH: operatorPath() };
    this.claudeBin = this.cfg.claude.enabled ? resolveClaude(this.cfg.claude.command, opEnv) : undefined;
    this.agyBin = this.cfg.agy.enabled ? resolveAgy(this.cfg.agy.command, opEnv) : undefined;
    const uc = findUltraCompress(opEnv);
    const ut = this.cfg.ultraterm?.controlBin;
    this.trusted = adoptTrustedPath(
      join(this.stateDir, "bin"),
      { node: process.execPath, claude: this.claudeBin, agy: this.agyBin, ultracompress: uc, tmux: undefined, git: undefined, ...sessionPrograms(this.cfg.post.accounts) },
      ut ? [dirname(ut)] : [],
    );

    const leaked = Object.keys(process.env).filter((n) => secretEnvNames(this.cfg).includes(n) || CREDENTIAL_NAME.test(n));
    if (leaked.length) this.log.warn("credentials are in Carl's process environment; on macOS any program of this user can read another's startup environment, so keep them in files (CARL_HOME/.env) instead", { names: leaked.join(",") });

    this.sandboxProfile = installProfile(
      this.cfg,
      { controlPlane: this.controlPlane(), pinned: this.pinnedPaths(), apiPorts: this.cfg.api.enabled ? [this.cfg.api.port] : [] },
      join(this.stateDir, "sandbox.sb"),
    );
    if (this.sandboxProfile) this.log.info("shell sandbox: Seatbelt", { profile: this.sandboxProfile });
    else this.log.warn("shell sandbox unavailable on this platform: the pattern guard and secret scrubbing still apply, but Carl's own files are not kernel-protected");
    this.log.info("engine: Gauss (deterministic zero-LLM compaction)");

    this.runtime = await CarlModelRegistry.create({
      authPath: join(this.cfg.agentDir, "auth.json"),
      modelsPath: this.cfg.modelsPath,
    });

    if (this.cfg.claude.enabled) {
      const swept = sweepCallFolders(join(this.cfg.home, "state", "claude-tmp"));
      if (swept) this.log.info("removed per-call Claude folders left by an earlier process", { count: swept });
      this.runtime.registerProvider(CLAUDE_PROVIDER, claudeCodeProviderConfig({
        command: this.claudeBin ?? this.cfg.claude.command,
        workdir: join(this.cfg.home, "state", "claude-cwd"),
        tmpRoot: join(this.cfg.home, "state", "claude-tmp"),
        configDirs: () => this.claudeAccounts(),
        log: (level, msg, data) => this.log[level](msg, data),
      }));
    }

    if (this.cfg.agy.enabled) {
      const configuredAgy = [this.cfg.model, ...this.cfg.fallbackModels, this.cfg.sideModel]
        .filter((r): r is string => typeof r === "string" && r.startsWith(`${AGY_PROVIDER}/`));
      // Only run the synchronous `agy models` CLI probe when an agy/* model is actually configured.
      if (configuredAgy.length) {
        this.runtime.registerProvider(AGY_PROVIDER, agyProviderConfig({
          command: this.agyBin ?? this.cfg.agy.command,
          workdir: join(this.cfg.home, "state", "agy-cwd"),
          stateDir: join(this.cfg.home, "state"),
          configuredModelIds: configuredAgy,
          log: (level, msg, data) => this.log[level](msg, data),
        }));
      }
    }

    if (!this.cfg.model) throw new ConfigError(MODEL_REQUIRED);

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
      this.log.error(`primary model "${this.cfg.model}" is not in Carl's registry (${primaryError}); starting on the fallback "${start}" until it is fixed in carl.json`, { primary: this.cfg.model, start, error: primaryError });
      this.primaryUnavailable = { primary: this.cfg.model, start, error: primaryError };
    }

    if (this.fallbackRefs.length) {
      const router = createRouter({
        primary: () => this.effectivePrimary(),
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
        route: (request) => router.route(request),
      });
    }

    this.sweeper = setInterval(() => this.disposeIdle(), 60_000);
    this.sweeper.unref();
    // Defer the initial disk walk so startup binds the API and channels immediately.
    this.initialSweepTimer = setTimeout(() => {
      this.initialSweepTimer = undefined;
      if (!this.closing) this.sweepStorage();
    }, 5_000);
    this.initialSweepTimer.unref();
    this.storageSweeper = setInterval(() => this.sweepStorage(), 60 * 60_000);
    this.storageSweeper.unref();
  }

  private readonly retiredSeen = new Set<string>();

  /** A retired model id is replaced by its successor, with one log line per id. */
  private currentRef(ref: string): string {
    const next = currentClaudeRef(ref);
    if (next !== ref && !this.retiredSeen.has(ref)) {
      this.retiredSeen.add(ref);
      this.log.warn(`model "${ref}" is retired; using "${next}" instead`);
    }
    return next;
  }

  /** Resolve "provider/model" through Carl's Gauss model registry. */
  model(requested: string): ModelSpec {
    const ref = this.currentRef(requested);
    const at = ref.indexOf("/");
    if (at <= 0 || at === ref.length - 1) {
      throw new Error(`model "${ref}" must be formatted as "provider/model"`);
    }
    const provider = ref.slice(0, at);
    const id = ref.slice(at + 1);
    const m = this.runtime.getModel(provider, id);
    if (!m) {
      const known = this.runtime.getModels(provider).map((x) => x.id).slice(0, 12).join(", ");
      throw new Error(`model "${ref}" is not in Carl's model registry${known ? ` (provider ${provider} has: ${known})` : ` (unknown provider ${provider})`}`);
    }
    return m;
  }

  listModels(): string[] {
    const out = new Set(this.runtime.getAvailableSnapshot().map((m) => `${m.provider}/${m.id}`));
    // A public provider's models need no models.json entry: the ones carl.json names count once the provider is signed in.
    for (const ref of [this.cfg.model, ...this.cfg.fallbackModels, this.cfg.sideModel]) {
      try { if (ref && this.usableModel(ref)) out.add(ref); } catch { /* not a model Carl knows */ }
    }
    return [...out];
  }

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

- You run inside ${this.cfg.name}, a gateway powered by Gauss: replies go to chat (Telegram or an API client). Keep them short; long output goes in a file you name.
- Multiple independent tool calls in one turn execute in parallel.
- When a message needs no reply (group chatter, a thank-you to someone else, or a message not meant for you), reply with only \`${SILENT_TOKEN}\` — no explanation and no narrated silence. ${this.cfg.name} sends nothing when you output \`${SILENT_TOKEN}\`.
- You cannot see the operator's screen. Never claim you did something you did not do in a tool call.
- Delegate long or parallel work instead of doing it all in this conversation, when a delegation tool or CLI is available.
- Load a skill (read its SKILL.md) before specialised work that matches its description.
- Record operator decisions with decision_log when they make one that matters; record your own failures with shadow_note.${this.cfg.asks ? `\n- You have open asks (ask_open) when people owe answers. While an ask is open, ${this.cfg.name} forwards the askee's group messages without needing a mention; if a message is unrelated to the ask and not for you, reply with only \`${SILENT_TOKEN}\`. When a message answers an ask, record each answer with ask_answer, ask a short follow-up for anything unclear or missing, and once all are answered run ask_finish and tell them the work is starting.` : ""}
- Current date: ${localDate()}.${this.cfg.skills.length ? `\n- More skills than those listed live in ${this.cfg.skills.join(", ")} (one directory per skill, SKILL.md inside); look there when a task needs specialised know-how.` : ""}`);

    const workNote = key === undefined ? undefined : this.groupWorkNote(key);
    if (workNote) parts.push(workNote);

    const skills = discoverSkills(this.cfg.skills, this.cfg.skillAllow);
    if (skills.length > 0) {
      parts.push("# Skills\n" + skills.map((s) => `- ${s.name}${s.description ? `: ${s.description}` : ""} (${s.filePath})`).join("\n"));
    }

    for (const f of this.contextFiles()) {
      parts.push(`# Context: ${f.path}\n\n${f.content}`);
    }

    return parts.join("\n\n");
  }

  private contextFiles(): { path: string; content: string }[] {
    const out: { path: string; content: string }[] = [];
    for (const path of this.cfg.contextFiles) {
      if (!existsSync(path)) {
        this.log.warn("context file missing", { path });
        continue;
      }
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
      const tools = convo.activeTools.map((t) => ({
        name: t.name,
        chars: JSON.stringify({ n: t.name, d: t.description, p: t.parameters }).length,
      }));
      return { systemPrompt: convo.baseSystemPrompt, tools };
    } finally {
      await this.closeConversation(convo);
    }
  }

  private async loadExtensions(extHost: ExtensionHost): Promise<void> {
    for (const extPath of this.cfg.extensions) {
      if (/^(npm|git):/.test(extPath)) {
        this.log.warn("package extensions (npm:/git:) are not auto-downloaded; point extensions at a local JS/TS file", { extension: extPath });
        continue;
      }
      try {
        const real = realpathSync(extPath);
        const mod = await import(pathToFileURL(real).href);
        const fn = typeof mod.default === "function" ? mod.default : typeof mod.factory === "function" ? mod.factory : null;
        if (!fn) throw new Error("extension module has no default export function");
        await fn(extHost.api); // may be async: an unawaited rejection would end the gateway
      } catch (e) {
        this.log.error("extension failed to load", { error: (e as Error).message, path: extPath });
      }
    }
  }

  private acquireClaudeProvider(spec: ModelSpec): any {
    const k = `${spec.provider}/${spec.id}`;
    const list = this.providerPool.get(k);
    if (list && list.length > 0) return list.pop();
    return this.runtime.createGaussProviderFor(spec);
  }

  private releaseClaudeProvider(spec: ModelSpec, provider: any): void {
    if (!provider) return;
    const k = `${spec.provider}/${spec.id}`;
    const list = this.providerPool.get(k) ?? [];
    if (list.length < 2) {
      list.push(provider);
      this.providerPool.set(k, list);
    } else {
      void provider.close?.().catch(() => {});
    }
  }

  private getProviderInstance(convo: Conversation, spec: ModelSpec): any {
    if (spec.provider === CLAUDE_PROVIDER) {
      return this.acquireClaudeProvider(spec);
    }
    const cacheKey = `${spec.provider}/${spec.id}`;
    let p = convo.providers.get(cacheKey);
    if (!p) {
      p = this.runtime.createGaussProviderFor(spec, { sessionId: convo.session.sessionId });
      convo.providers.set(cacheKey, p);
    }
    return p;
  }

  private releaseConversationProviders(convo: Conversation): Promise<void> {
    const closers: Promise<unknown>[] = [];
    for (const p of convo.providers.values()) {
      if (p?.close) closers.push(Promise.resolve().then(() => p.close()));
    }
    convo.providers.clear();
    return Promise.allSettled(closers).then(() => {});
  }

  /** How much context a model may hold here: the configured budget, or its own window when that is smaller. */
  private budgetFor(spec: ModelSpec): number {
    return Math.min(this.cfg.contextBudget, spec.contextWindow || this.cfg.contextBudget);
  }

  /** A model that does not reason is sent no thinking level: many endpoints refuse one. */
  private effortFor(convo: Conversation, spec: ModelSpec): string {
    return spec.reasoning === false ? "off" : convo.thinkingLevel;
  }

  /** Put a conversation's transcript aside when it starts afresh, under the time it was last written; the storage sweep removes old ones. */
  private archiveTranscript(dir: string): void {
    const file = join(dir, "transcript.json");
    try {
      const st = statSync(file);
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      const items = Array.isArray(parsed) ? parsed : parsed?.messages;
      rmSync(join(dir, "meta.json"), { force: true });
      if (Array.isArray(items) && !items.length) return; // nothing was said in it
      renameSync(file, join(dir, `transcript-${new Date(st.mtimeMs).toISOString().replace(/[^0-9]/g, "")}.json`));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.log.warn("could not put the previous transcript aside", { file, error: (e as Error).message });
    }
  }

  /** Wait a little for a stopped turn to wind down, so its tools have ended before what follows. */
  private async settle(convo: Conversation, timeoutMs = 3_000): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        convo.session.abort().then(() => convo.pending?.catch(() => {})),
        new Promise<void>((r) => { timer = setTimeout(r, timeoutMs); timer.unref(); }),
      ]);
    } catch { /* it is being closed either way */ } finally {
      clearTimeout(timer);
    }
  }

  private async createConversation(key: string, source: Inbound["source"], fresh: boolean, inMemory = false): Promise<Conversation> {
    if (this.closing) throw new Error(SHUTTING_DOWN);
    const opened: { mcpHub?: McpHub } = {};
    try {
      const convo = await this.buildConversation(key, source, fresh, inMemory, opened);
      if (!this.closing) return convo;
      await this.closeConversation(convo); // the shutdown has already closed the others
      throw new Error(SHUTTING_DOWN);
    } catch (e) {
      // The MCP servers it had started would otherwise run on for nobody, one more set for every message that fails.
      await opened.mcpHub?.close().catch(() => {});
      throw e;
    }
  }

  private async buildConversation(key: string, source: Inbound["source"], fresh: boolean, inMemory: boolean, opened: { mcpHub?: McpHub }): Promise<Conversation> {
    const dir = sessionDir(this.cfg.home, key);
    if (!inMemory) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, "key"), key, { mode: 0o600 });
    }

    const modelRef = this.sessionModelRef();
    const initialModel = this.model(modelRef);
    const activeRef = modelRef === "carl/auto" && this.routerCurrent ? this.routerCurrent() : modelRef;
    const physical = this.model(activeRef);

    const extHost = new ExtensionHost((event, e) => this.log.error("extension handler failed", { event, key, error: e?.message ?? String(e) }));
    extHost.add(shellGuard(
      this.approver(key),
      (command, why) => this.psyche.recordShadow({ kind: "tool_error", conversation: key, summary: `blocked: ${why}`, evidence: command.slice(0, 500) }),
      { ...this.guardRules(), operatorText: () => this.conversations.get(key)?.operatorText },
    ));
    extHost.add(modelGuidance(this.cfg.modelGuidance, (m) => this.physicalModel(m)));
    await this.loadExtensions(extHost);

    const baseTools: ToolDefinition[] = [...this.fileTools(), ...this.tools(), ...extHost.extraTools];
    let mcpHub: McpHub | undefined;
    const mcpServerNames: string[] = [];
    if (this.cfg.mcp && existsSync(mcpFile(this.cfg))) {
      let loaded: ReturnType<typeof loadMcpConfigFile> = [];
      try { loaded = loadMcpConfigFile(mcpFile(this.cfg)); } catch (e) {
        // A typo in mcp.json costs the MCP tools, not every conversation.
        this.log.error("mcp.json cannot be read; no MCP tools are available", { file: mcpFile(this.cfg), error: (e as Error).message });
      }
      loaded = loaded.filter((s) => {
        if (!s.config.command) this.log.warn("MCP server skipped: only servers started by a command (stdio) are supported", { server: s.name });
        return !!s.config.command;
      });
      for (const s of loaded) {
        mcpServerNames.push(s.name);
        const cmd = s.config.command!;
        if (this.cfg.trustedMcp.includes(s.name)) s.config = { ...s.config, cwd: s.config.cwd ?? this.stateDir };
        else s.config = sandboxMcpServer(this.cfg, this.sandboxProfile, { ...s.config, command: cmd, cwd: s.config.cwd ?? this.cfg.workspace });
      }
      mcpHub = opened.mcpHub = new McpHub();
      await mcpHub.start(loaded, (msg, data) => this.log.warn(msg, data));
      const mcpTools = mcpHub.buildToolDefinitions(async (wireName, input) => {
        const event = { toolName: wireName, input };
        const verdict = await extHost.emitFirst("tool_call", event);
        if (verdict?.block) return { block: true, reason: verdict.reason };
        return { input: event.input };
      });
      baseTools.push(...mcpTools);
    }

    const baseSystemPrompt = mcpServerNames.length > 0
      ? `${this.systemPrompt(key)}\n\n<mcp_servers>\n${mcpServerNames.join("\n")}\n</mcp_servers>`
      : this.systemPrompt(key);
    let sessionId = newSessionId();
    if (!inMemory && !fresh) {
      try {
        const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
        if (typeof meta?.sessionId === "string" && meta.sessionId) sessionId = meta.sessionId;
      } catch {}
    }
    const providers = new Map<string, any>();

    let convoRef!: Conversation;
    const sessionManager: SessionManagerShim = {
      getSessionDir: () => dir,
      getSessionId: () => sessionId,
      getSessionFile: () => join(dir, "transcript.json"),
      getBranch: () =>
        (convoRef?.agent?.transcript?.messages ?? []).map((m: any) => ({
          type: "message",
          message: canonicalMessageToTranscriptView(m),
        })),
    };

    const wrappedTools = baseTools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
      annotations: t.annotations,
      execute: async (id: string, params: any, signal?: AbortSignal, hostCtx?: { maxToolTimeoutS?: number; deadlineAt?: number }) => {
        return await t.execute(id, params, signal, undefined, {
          sessionManager,
          cwd: this.cfg.workspace,
          sessionId,
          sessionDir: dir,
          signal,
          ...(hostCtx?.maxToolTimeoutS ? { maxToolTimeoutS: hostCtx.maxToolTimeoutS } : {}),
          ...(hostCtx?.deadlineAt ? { deadlineAt: hostCtx.deadlineAt } : {}),
        });
      },
    }));

    const spillDir = join(this.cfg.home, "spill");
    const maxChars = this.cfg.toolResultMaxChars;

    const toolsByName = new Map(baseTools.map((t) => [t.name, t]));
    // Read any pre-0.28 legacy .jsonl before GaussAgent writes an initial empty transcript.json on startup.
    const legacyImport = !inMemory && !fresh ? importLegacySession(dir) : [];

    const agent = new GaussAgent({
      // A Claude Code worker belongs to a running turn: run() takes one for each turn and gives it back.
      provider: physical.provider === CLAUDE_PROVIDER ? null : this.runtime.createGaussProviderFor(physical, { sessionId }),
      model: physical.id,
      effort: this.cfg.thinking,
      cwd: this.cfg.workspace,
      sessionId,
      sessionDir: dir,
      persistSession: !inMemory,
      systemPrompt: baseSystemPrompt,
      tools: wrappedTools,
      maxTurns: MAX_STEPS,
      maxOutputTokens: physical.maxTokens || 16_384,
      contextWindow: this.budgetFor(physical),
      explicitContextWindow: true, // contextBudget decides, not the (larger) window the provider reports
      maxOutputChars: maxChars,
      autoCompact: true,
      workspaceHeader: false,
      workspaceSnapshot: false,
      meter: false,
      onEvent: (ev: any) => this.handleAgentEvent(convoRef, ev),
      beforeToolCall: async (tc: any) => {
        let input: Record<string, unknown> = { ...(tc.input || {}) };
        // Before the guard, so it judges (and the operator approves) exactly what the tool will receive. MCP servers check their own.
        const tool = toolsByName.get(tc.name);
        const deferred = !tool ? mcpHub?.resolveDeferredTool(tc.name) : undefined;
        if (tool && !tc.name.startsWith("mcp__")) {
          const checked = checkToolArgs(tool.parameters, input);
          if (checked.error) return { block: true, reason: `Not run: invalid arguments for ${tc.name}: ${checked.error}.` };
          input = checked.args;
        }
        const event = { toolName: deferred ? deferred.wireName : tc.name, input };
        const verdict = await extHost.emitFirst("tool_call", event);
        if (verdict?.block) return { block: true, reason: verdict.reason };
        return { input: event.input };
      },
      executeTool: async (tc: any, ctx: any) => {
        const deferred = mcpHub?.resolveDeferredTool(tc.name);
        if (!deferred || !mcpHub) {
          return { output: `Unknown tool "${tc.name}".`, isError: true };
        }
        // beforeToolCall already enforced the guard against deferred.wireName.
        return await mcpHub.callDeferredTool(deferred.wireName, tc.input, ctx?.signal);
      },
      afterToolResult: async (tc: any, res: any) => {
        const text = String(res?.output ?? "");
        if (text.length <= maxChars) return res;
        mkdirSync(spillDir, { recursive: true, mode: 0o700 });
        const file = join(spillDir, `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}-${String(tc.id).replace(/[^\w-]/g, "_").slice(0, 40)}.txt`);
        writeFileSync(file, text, { mode: 0o600, flag: "wx" });
        return { ...res, output: capText(text, maxChars, file), outPath: file };
      },
      transformContext: (messages: any[]) => {
        const { messages: cleaned } = pruneOrphanToolResults(messages);
        return convoRef?.active.input && !convoRef.active.input.includes("image") ? withoutImages(cleaned) : cleaned;
      },
    });

    if (!inMemory) {
      if (fresh) {
        this.archiveTranscript(dir);
        agent.transcript.save(); // an empty one: a restart before the first message must not bring the old conversation back
      } else if (legacyImport.length) {
        agent.transcript.messages = legacyImport;
        agent.transcript.save();
        this.log.info("conversation carried over from an earlier release", { key, messages: legacyImport.length });
      } else {
        agent.loadSession();
      }
    }

    const session: SessionAdapter = {
      sessionId,
      sessionFile: join(dir, "transcript.json"),
      get messages() {
        return agent.transcript.messages.map(canonicalMessageToTranscriptView);
      },
      get systemPrompt() {
        return agent.systemPrompt;
      },
      model: initialModel,
      thinkingLevel: this.cfg.thinking,
      getActiveToolNames: () => baseTools.map((t) => t.name),
      getAllTools: () => baseTools,
      getLastAssistantText: () => {
        for (let i = agent.transcript.messages.length - 1; i >= 0; i--) {
          const m = agent.transcript.messages[i];
          if (m?.role === "assistant") return assistantText(m);
        }
        return undefined;
      },
      getContextUsage: () => ({
        tokens: Math.max(agent.lastContextTokens, estimateTokens(agent.transcript.messages, agent.systemPrompt)),
        contextWindow: agent.contextWindow,
      }),
      getSessionStats: () => ({
        sessionId,
        totalMessages: agent.transcript.messages.length,
        toolCalls: agent.usage.tools,
        tokens: {
          input: agent.usage.input,
          output: agent.usage.output,
          cacheRead: agent.usage.cacheRead,
          cacheWrite: agent.usage.cacheWrite,
          total: agent.usage.input + agent.usage.output + agent.usage.cacheRead + agent.usage.cacheWrite,
        },
      }),
      setModel: async (nextModel: ModelSpec) => {
        // Takes effect with the next turn, which sets the agent up for its model: a turn under way keeps the one it started on.
        session.model = nextModel;
        convoRef.modelRef = `${nextModel.provider}/${nextModel.id}`;
      },
      abort: async () => { agent.abort(); },
      steer: async (text: string, images?: ImageContent[]) => { agent.steer(text, toGaussImages(images)); },
      compact: async () => {
        agent.compactNow({ targetTokens: Math.floor(agent.contextWindow * 0.65) });
      },
      dispose: () => { void agent.close().catch(() => {}); },
    };

    convoRef = {
      active: physical,
      key,
      dir,
      agent,
      session,
      extensions: extHost,
      mcpHub,
      providers,
      activeTools: baseTools,
      baseSystemPrompt,
      modelRef,
      thinkingLevel: this.cfg.thinking,
      inMemory,
      busy: false,
      lastActivity: Date.now(),
      source,
    };

    if (physical.provider !== CLAUDE_PROVIDER) {
      providers.set(`${physical.provider}/${physical.id}`, agent.provider);
    }
    this.cacheMcpAnnotations(convoRef);
    this.log.info("conversation opened", { key, sessionId, fresh, messages: agent.transcript.messages.length });
    return convoRef;
  }

  private handleAgentEvent(convo: Conversation, ev: any): void {
    if (!convo) return;
    if (ev.type === "compaction") {
      this.log.info("compaction finished", {
        key: convo.key,
        stage: ev.stage,
        prunedCount: ev.prunedCount,
        savedChars: ev.savedChars,
        tokensBefore: ev.tokensBefore,
        tokensAfter: ev.tokensAfter,
      });
    } else if (ev.type === "turn_end") {
      const calls = (ev.content ?? [])
        .filter((c: any) => c?.type === "tool_use")
        .map((c: any) => ({ id: c.id, name: c.name, args: c.input }));
      const u = ev.usage ?? {};
      this.emitTranscript(convo, {
        role: "assistant",
        text: stripReasoningTags(String(ev.text ?? "")).trim(),
        toolCalls: calls.length ? calls : undefined,
        model: `${convo.active.provider}/${convo.active.id}`, // Carl's own name for it; the engine's is the kind of API
        usage: {
          input: u.input ?? 0,
          output: u.output ?? 0,
          cacheRead: u.cacheRead ?? 0,
          cacheWrite: u.cacheWrite ?? 0,
          reasoning: u.reasoning ?? 0,
          cost: callCost(u, convo.active),
        },
        source: convo.source,
      });
      // A login's real window can be smaller than the model's listed one.
      const window = Number(u.contextWindow ?? 0);
      if (window > 0) convo.agent.contextWindow = Math.min(this.budgetFor(convo.active), window);
    } else if (ev.type === "tool_end") {
      this.emitTranscript(convo, {
        role: "tool",
        text: String(ev.output ?? "").slice(0, 4_000),
        toolName: ev.name,
        toolCallId: ev.id,
        source: convo.source,
      });
    }
    convo.runListener?.(ev);
  }

  private hintedReadOnly(name: string): boolean | undefined {
    const trusted = (this.trustedMcpList ??= (this.cfg.trustedMcp ?? []).map((server) => ({ server, prefix: `mcp__${server.replace(/[^A-Za-z0-9_]/g, "_")}__` })));
    if (!trusted.length) return undefined;
    let seen: boolean | undefined;
    for (const convo of this.conversations.values()) {
      for (const t of convo.mcpHub?.allTools() ?? []) {
        const entry = trusted.find((s) => t.wireName.startsWith(s.prefix));
        // By the name the model calls it, as the guard does: two tools can differ only in characters that name cannot hold.
        if (!entry || `${entry.server}/${t.wireName.slice(entry.prefix.length)}` !== name) continue;
        if (t.annotations?.readOnlyHint !== true) return false;
        seen = true;
      }
      try {
        for (const t of (convo.session as any).getAllTools?.() ?? []) {
          const toolName = String(t.name);
          const entry = trusted.find((s) => toolName.startsWith(s.prefix));
          if (!entry || `${entry.server}/${toolName.slice(entry.prefix.length)}` !== name) continue;
          if (t.annotations?.readOnlyHint !== true) return false;
          seen = true;
        }
      } catch {}
    }
    return seen;
  }

  private cacheMcpAnnotations(convo: Conversation): void {
    const trusted = (this.trustedMcpList ??= (this.cfg.trustedMcp ?? []).map((server) => ({ server, prefix: `mcp__${server.replace(/[^A-Za-z0-9_]/g, "_")}__` })));
    if (!trusted.length || !convo.mcpHub) return;
    try {
      const listed: Record<string, boolean> = {};
      for (const t of convo.mcpHub.allTools()) {
        const entry = trusted.find((s) => t.wireName.startsWith(s.prefix));
        if (!entry) continue;
        listed[`${entry.server}/${t.wireName.slice(entry.prefix.length)}`] = t.annotations?.readOnlyHint === true;
      }
      if (Object.keys(listed).length) writeReadOnlyCache(this.cfg.home, listed);
    } catch (e) {
      this.log.warn("could not cache MCP tool annotations", { error: (e as Error).message });
    }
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
    if (this.closing) throw new Error(SHUTTING_DOWN);
    let convo = await this.get(key, input.source);
    convo.lastActivity = Date.now();
    const text = input.preface ? `${input.preface}\n\n---\n\n${input.text}` : input.text;
    if (looksLikeCorrection(input.text)) {
      const prev = convo.session.getLastAssistantText() ?? "";
      this.psyche.recordShadow({ kind: "correction", conversation: key, summary: input.text.replace(/\s+/g, " ").slice(0, 300), evidence: prev.slice(-1_000) });
    }
    // A run that is being stopped, or has said its last word, reads no more messages: what comes now gets a run of its own.
    while (convo.busy && convo.pending && (input.source !== "telegram" || convo.compacting || convo.settling || convo.stopRequested)) {
      await convo.pending.catch(() => {});
      if (this.conversations.get(key) !== convo) {
        convo = await this.get(key, input.source);
        convo.lastActivity = Date.now();
      }
    }
    this.emitTranscript(convo, { role: "user", text: input.text, source: input.source });
    convo.operatorText = (input.source === "telegram" || input.source === "cli") && !input.member ? input.text : undefined;
    const sender: TurnSender = { ...(input.senderId !== undefined ? { userId: input.senderId } : {}), isOperator: (input.source === "telegram" || input.source === "cli") && !input.member };
    if (convo.busy) {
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

  private async resolveSystemPromptForTurn(convo: Conversation, spec: ModelSpec): Promise<string> {
    // A conversation in daily use is never reopened: without this it would keep the date it was opened on.
    let prompt = convo.baseSystemPrompt = convo.baseSystemPrompt.replace(CURRENT_DATE, `- Current date: ${localDate()}.`);
    const guidance = guidanceFor(spec, this.cfg.modelGuidance);
    if (guidance && !prompt.includes(guidance)) {
      prompt = `${prompt}\n\n<model_guidance>\n${guidance}\n</model_guidance>`;
    }
    if (convo.extensions.has("before_agent_start")) {
      const ev = { systemPrompt: prompt, systemPromptOptions: { sections: {} as Record<string, string> } };
      const res = await convo.extensions.emitAll("before_agent_start", ev, { model: spec });
      for (const r of res) {
        if (r && typeof r.systemPrompt === "string") prompt = r.systemPrompt;
      }
      for (const [sec, val] of Object.entries(ev.systemPromptOptions.sections)) {
        if (val && !prompt.includes(val)) prompt = `${prompt}\n\n<${sec}>\n${val}\n</${sec}>`;
      }
    }
    return prompt;
  }

  private async run(convo: Conversation, text: string, images: ImageContent[] | undefined, sink: ReplySink): Promise<RunResult> {
    const started = Date.now();
    convo.stopRequested = false;
    convo.settling = false;
    convo.runId = (convo.runId ?? 0) + 1;
    convo.fallbackHops = 0;
    sink.onRunStart?.(convo.runId);

    let live = "";
    let tagged = false; // a reasoning tag has begun in `live`: only then is all of it searched again with every delta
    let liveEnd = "";
    /** Models whose input filter refused this turn: not benched, but not asked the same thing twice. */
    const refusedInput = new Set<string>();
    let toolCalls = 0;
    const completedTools: string[] = [];
    const workGroup = isWorkGroup(this.cfg, convo.key);
    let workQueueFailed = false;
    let attemptStreamedText = false;
    const errors: string[] = [];
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

    let activeRef = convo.modelRef === "carl/auto" && this.routerCurrent ? this.routerCurrent() : convo.modelRef;
    let activeSpec = this.model(activeRef);
    let lastStopReason = "end_turn";
    let finalRawText = "";
    let turnAborted = false;
    let hitStepLimit = false;
    let thrown: Error | undefined;
    let withhold = false;
    let retries = 0;

    convo.runListener = (ev: any) => {
      if (ev.type === "turn_start") {
        live = liveEnd = "";
        tagged = attemptStreamedText = false;
        sink.onMessageStart?.();
      } else if (ev.type === "delta" && ev.kind === "text") {
        const piece = String(ev.text || "");
        live += piece;
        if (!attemptStreamedText && piece.trim()) attemptStreamedText = true;
        if (!tagged) {
          tagged = mayHoldReasoningTag(liveEnd + piece);
          liveEnd = (liveEnd + piece).slice(-8); // a tag may arrive in pieces
        }
        if (!workGroup) sink.onText?.(tagged ? stripReasoningTags(live) : live);
      } else if (ev.type === "tool_start") {
        toolCalls++;
        if (!workGroup) sink.onTool?.(ev.name, summarizeArgs(ev.args ?? { command: ev.command }));
      } else if (ev.type === "tool_end") {
        if (!ev.isError) {
          if (workGroup && ev.name === "work_queue" && ev.details?.workQueueFailed === true) workQueueFailed = true;
          else completedTools.push(ev.name);
        } else {
          const msg = String(ev.output ?? "").slice(0, 600);
          const sig = `${ev.name}:${msg.slice(0, 80)}`;
          if (!errors.includes(sig)) {
            errors.push(sig);
            this.psyche.recordShadow({ kind: "tool_error", conversation: convo.key, summary: `${ev.name} failed`, evidence: msg });
          }
        }
      } else if (ev.type === "turn_end") {
        const u = ev.usage ?? {};
        usage.input += u.input ?? 0;
        usage.output += u.output ?? 0;
        usage.cacheRead += u.cacheRead ?? 0;
        usage.cacheWrite += u.cacheWrite ?? 0;
        usage.cost += callCost(u, activeSpec);
        retries = 0; // it answered: a later outage in the same turn has its own retries
      }
    };

    const check = (reply: string) => this.replyCheck?.(convo.key, reply, completedTools);

    try {
      if (convo.extensions.has("agent_start")) {
        await convo.extensions.emitAll("agent_start", { conversation: convo.key }, { model: activeSpec });
      }

      const gaussImages = toGaussImages(images);

      activeSpec = this.model(activeRef);
      const lease: { current: { spec: ModelSpec; provider: any } | null } = { current: null };
      const checkoutProvider = (spec: ModelSpec) => {
        if (lease.current) {
          this.releaseClaudeProvider(lease.current.spec, lease.current.provider);
          lease.current = null;
        }
        const p = this.getProviderInstance(convo, spec);
        if (spec.provider === CLAUDE_PROVIDER) lease.current = { spec, provider: p };
        return p;
      };

      const limitsOf = (spec: ModelSpec) => ({ effort: this.effortFor(convo, spec), maxOutputTokens: spec.maxTokens || 16_384, contextWindow: this.budgetFor(spec) });

      convo.active = activeSpec;
      convo.agent.provider = checkoutProvider(activeSpec);
      convo.agent.model = activeSpec.id;
      Object.assign(convo.agent, limitsOf(activeSpec));
      convo.agent.systemPrompt = await this.resolveSystemPromptForTurn(convo, activeSpec);

      // Mid-turn AND first-step silent-error failover inside GaussAgent (preserves already-completed tool calls!)
      (convo.agent as any).onProviderError = async (err: Error) => {
        if (convo.stopRequested) return null;
        const named = this.namedFailure(err, activeSpec);
        // The same model once more, after a pause: for a passing failure with no other model to take over.
        const again = async () => {
          if (attemptStreamedText || retries >= MAX_RETRIES || !isTransientFailure(named)) return null;
          const wait = this.retryBaseMs * 2 ** retries++;
          this.log.warn("model call failed; trying again", { key: convo.key, model: activeRef, attempt: retries, waitMs: wait, error: named.slice(0, 200) });
          await pause(wait, (convo.agent as any).activeAbort?.signal);
          return { retry: true };
        };
        if (!this.routerReady || convo.modelRef !== "carl/auto" || !isExhaustion({ stopReason: "error", errorMessage: named })) return again();
        const chain = [this.effectivePrimary(), ...this.fallbackRefs];
        const { ms, until } = benchModelCooldown(this.routerState, activeRef, named, chain);
        // Only switch when this failed step produced no visible text (a partial answer belongs to the model that wrote it).
        if (attemptStreamedText) return null;
        // An input filter judges the message, not the model: another model may well answer it, and this one is not benched.
        if (ms <= 0) refusedInput.add(activeRef);
        const hops: number = convo.fallbackHops ?? 0;
        const next = hops < this.fallbackRefs.length ? this.nextFallback(activeRef, refusedInput) : undefined;
        if (!next) return again();
        convo.fallbackHops = hops + 1;
        this.noteFallback(activeRef, next, named.slice(0, 200), until, "primary model unavailable; retrying the turn on the next model in the fallback chain");
        activeRef = next;
        activeSpec = this.model(activeRef);
        convo.active = activeSpec;
        const nextProvider = checkoutProvider(activeSpec);
        const nextSystemPrompt = await this.resolveSystemPromptForTurn(convo, activeSpec);
        return { retry: true, provider: nextProvider, model: activeSpec.id, systemPrompt: nextSystemPrompt, ...limitsOf(activeSpec) };
      };
      const turn = async (prompt: string, opts?: { images?: any[] }) => {
        const res = await convo.agent.runTurn(prompt, opts);
        turnAborted = Boolean(res.aborted);
        lastStopReason = res.stopReason || "end_turn";
        finalRawText = stripReasoningTags(res.text || "").trim();
        hitStepLimit = Boolean(res.maxTurnsReached);
      };

      // The model's worker is this turn's alone until everything below is done with it, the corrected reply included.
      try {
        try {
          if (convo.stopRequested) turnAborted = true; // stopped while the turn was being set up
          else await turn(text, { images: gaussImages });
        } catch (e) {
          thrown = e as Error;
        }
        const correction = !workQueueFailed && !convo.stopRequested && !turnAborted && !thrown && finalRawText
          ? check(finalRawText)
          : undefined;
        if (correction) {
          this.log.info("reply check: one corrected reply requested", { key: convo.key });
          try {
            await turn(correction);
          } catch (e) {
            thrown = e as Error;
          }
          withhold = !!thrown || !finalRawText || !!check(finalRawText);
          if (withhold && finalRawText && !thrown) {
            this.psyche.recordShadow({ kind: "unverified_claim", conversation: convo.key, summary: "reply withheld (failed work reply check; not sent)", evidence: finalRawText.slice(0, 500) });
          }
        }
        // Pre-warm the next worker in the background for stateful CLI providers (e.g. claude-code)
        if (!turnAborted && !thrown && !convo.stopRequested && !this.closing && convo.agent.provider?.prewarm) {
          convo.agent.provider.prewarm({
            model: activeSpec.id,
            effort: this.effortFor(convo, activeSpec),
            systemPrompt: convo.agent.systemPrompt,
            tools: convo.activeTools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
          });
        }
      } finally {
        convo.settling = true;
        (convo.agent as any).onProviderError = null;
        if (lease.current) {
          this.releaseClaudeProvider(lease.current.spec, lease.current.provider);
          lease.current = null;
        }
      }
    } finally {
      convo.runListener = undefined;
      if (convo.extensions.has("agent_end")) await convo.extensions.emitAll("agent_end", { conversation: convo.key }, { model: activeSpec });
    }

    const operatorStop = !!convo.stopRequested;
    const aborted = turnAborted || operatorStop;
    convo.stopRequested = false;

    const error = aborted
      ? undefined
      : thrown
        ? providerErrorText(thrown)
        : undefined;

    const neutral = workQueueFailed || withhold || (workGroup && !error && !aborted && !!check(finalRawText));
    let replyText = neutral ? WORK_REQUEST_NOTED : finalRawText;
    if (!neutral && (lastStopReason === "length" || lastStopReason === "max_tokens")) {
      replyText += "\n\n(cut off: the reply hit the output limit)";
    }
    if (!neutral && hitStepLimit) replyText = `${replyText}\n\n(stopped: the job reached ${MAX_STEPS} steps without finishing)`.trim();

    const result: RunResult = {
      text: replyText,
      ok: workQueueFailed || (!error && !aborted),
      error: workQueueFailed ? undefined : error,
      aborted: workQueueFailed ? false : aborted,
      toolCalls,
      usage,
      model: `${activeSpec.provider}/${activeSpec.id}`,
      ms: Date.now() - started,
    };

    const providerFailure = isProviderAccessFailure(thrown) || isProviderAccessFailure(error);
    if (error) this.psyche.recordShadow({ kind: providerFailure ? "provider_failed" : "run_failed", conversation: convo.key, summary: `run failed: ${error.slice(0, 200)}`, evidence: text.slice(0, 500) });
    if (aborted && operatorStop) this.psyche.recordShadow({ kind: "aborted", conversation: convo.key, summary: "run stopped by the operator", evidence: text.slice(0, 300) });

    const silent = result.ok && !result.aborted && isSilentReply(result.text);
    this.log.info("run settled", { key: convo.key, ok: result.ok, ...(silent ? { silent: true } : {}), ms: result.ms, toolCalls, in: usage.input, out: usage.output, cached: usage.cacheRead, error });
    sink.onDone?.(result);
    return result;
  }

  private modelRef(convo: Conversation): string {
    return convo.modelRef || this.effectivePrimary();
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
    // Looked at again after each wait: of several resets that waited together, only one may go on at a time.
    for (let inflight; (inflight = this.creating.get(key));) await inflight.catch(() => {});
    const convo = this.conversations.get(key);
    this.conversations.delete(key);
    this.closedActivity.delete(key);
    const pending = (async () => {
      if (convo) {
        // The stopped turn winds down on its own time (a tool, an approval), and saves as it does: never again into this
        // conversation's files, where the fresh one would take its transcript for an edit and carry on the old talk.
        convo.agent.persistSession = false;
        if (convo.busy) await this.settle(convo);
        await this.closeConversation(convo);
      }
      return this.createConversation(key, convo?.source ?? "cli", true, opts?.inMemory === true);
    })().finally(() => {
      if (this.creating.get(key) === pending) this.creating.delete(key);
    });
    this.creating.set(key, pending);
    const fresh = await pending;
    if (!this.creating.has(key) || this.creating.get(key) === pending) {
      this.conversations.set(key, fresh);
    } else await this.closeConversation(fresh);
  }

  async compact(key: string): Promise<string> {
    const convo = await this.get(key, "cli");
    if (convo.busy) return "Busy; try again when the current run finishes.";
    const before = convo.session.getContextUsage()?.tokens;
    convo.busy = true;
    convo.compacting = true;
    try {
      const job = Promise.resolve().then(() => convo.session.compact()).then(() => undefined, (e: Error) => e);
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
    const spec = this.model(ref);
    await convo.session.setModel(spec);
    return `${this.currentRef(ref)} for this conversation.`;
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

  workSenderFor(dir: string | undefined): readonly TurnSender[] | undefined {
    if (!dir) return undefined;
    const want = resolve(dir);
    for (const convo of this.conversations.values()) {
      if (convo.busy && convo.senders && resolve(sessionDir(this.cfg.home, convo.key)) === want) return convo.senders.map((s) => ({ ...s }));
    }
    return undefined;
  }

  async whenRegistered(key: string): Promise<void> {
    const end = Date.now() + 5_000;
    while (Date.now() < end) {
      if (this.conversations.get(key)?.busy) return;
      await new Promise((r) => setTimeout(r, 25));
    }
  }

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
        void this.closeConversation(convo);
        this.conversations.delete(key);
        closed++;
        this.log.info("conversation closed (idle)", { key });
      }
    }
    return closed;
  }

  private async closeConversation(convo: Conversation): Promise<void> {
    if (convo.extensions.has("session_shutdown")) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          convo.extensions.emitAll("session_shutdown", { type: "session_shutdown", reason: "quit" }),
          new Promise((_, no) => { timer = setTimeout(() => no(new Error("extensions took over 5 s to shut down")), 5_000); timer.unref?.(); }),
        ]);
      } catch (e) {
        this.log.warn("extension shutdown failed", { error: (e as Error).message });
      } finally {
        clearTimeout(timer);
      }
    }
    await convo.mcpHub?.close().catch(() => {});
    await this.releaseConversationProviders(convo);
  }

  private initialSweepTimer?: ReturnType<typeof setTimeout>;
  private storageSweeper?: ReturnType<typeof setInterval>;
  private closing = false;

  sweepStorage(now = Date.now(), sessionMaxAgeMs = 30 * 24 * 60 * 60 * 1000): { spillRemoved: number; sessionsRemoved: number; mediaRemoved: number } {
    const spill = sweepSpillDir(join(this.cfg.home, "spill"), { now });
    const activeFiles = new Set<string>();
    for (const convo of this.conversations.values()) {
      if (convo.session.sessionFile) activeFiles.add(convo.session.sessionFile);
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
    if (this.initialSweepTimer) clearTimeout(this.initialSweepTimer);
    if (this.storageSweeper) clearInterval(this.storageSweeper);
    this.closing = true; // turns finishing below must not start workers nobody will use
    const running: Promise<unknown>[] = [...this.conversations.values()].filter((c) => c.pending).map((c) => c.pending!);
    running.push(...this.creating.values()); // one still being opened closes itself, and the MCP servers it started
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
    await Promise.allSettled([...this.conversations.values()].map(async (convo) => {
      if (convo.busy) await this.settle(convo);
      await this.closeConversation(convo);
    }));
    this.conversations.clear();
    this.providerPool.clear();
    // Last: these end the model processes of every turn, so a turn still finishing above keeps its own until now.
    await Promise.allSettled([closeSpares(), closeAgySessions()]);
    if (!this.opts.shared) rmSync(this.stateDir, { recursive: true, force: true });
  }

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

  /** One-off run in a throwaway in-memory GaussAgent (individuation, titles). Follows the fallback chain. */
  async oneShot(prompt: string, opts: { model?: string; system?: string; tools?: string[] } = {}): Promise<string> {
    let ref = this.currentRef(opts.model ?? this.cfg.sideModel ?? this.effectivePrimary());
    this.model(ref);
    const chain = [this.effectivePrimary(), ...this.fallbackRefs];
    if (this.routerReady && chain.includes(ref) && ((this.routerState.get(ref) ?? 0) > Date.now() || !this.usableModel(ref))) {
      ref = this.nextFallback(ref) ?? ref;
    }
    for (let attempt = 0; ; attempt++) {
      const run = await this.oneShotOn(ref, prompt, opts);
      if (run.ok) return run.text;
      const failed = { stopReason: "error" as const, errorMessage: run.error };
      if (!this.routerReady || !chain.includes(ref) || !isExhaustion(failed)) throw new Error(run.error);
      const { until } = benchModelCooldown(this.routerState, ref, failed.errorMessage, chain);
      const next = !run.wrote && attempt < this.fallbackRefs.length ? this.nextFallback(ref) : undefined;
      if (!next) throw new Error(run.error);
      const reason = failed.errorMessage.slice(0, 200);
      this.noteFallback(ref, next, reason, until, "primary model unavailable; retrying the one-off run on the next model in the fallback chain");
      ref = next;
    }
  }

  private async oneShotOn(ref: string, prompt: string, opts: { system?: string; tools?: string[] }): Promise<{ ok: true; text: string } | { ok: false; error: string; wrote: boolean }> {
    const spec = this.model(ref);
    const provider = this.runtime.createGaussProviderFor(spec);
    let wrote = false;
    let retries = 0;
    const tools = (opts.tools ?? []).length
      ? this.fileTools().filter((t) => opts.tools!.includes(t.name))
      : [];
    const agent = new GaussAgent({
      provider,
      model: spec.id,
      effort: spec.reasoning === false ? "off" : "medium",
      cwd: this.cfg.workspace,
      persistSession: false,
      onProviderError: async (err: Error) => {
        const named = this.namedFailure(err, spec);
        const hasOther = this.routerReady && [this.effectivePrimary(), ...this.fallbackRefs].includes(ref) && isExhaustion({ stopReason: "error", errorMessage: named });
        if (wrote || hasOther || retries >= MAX_RETRIES || !isTransientFailure(named)) return null;
        await pause(this.retryBaseMs * 2 ** retries++);
        return { retry: true };
      },
      workspaceHeader: false,
      workspaceSnapshot: false,
      meter: false,
      systemPrompt: withGuidance(opts.system ?? "You are a careful, honest analyst. Follow the requested output format exactly.", spec, this.cfg.modelGuidance),
      tools: tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        execute: (id: string, params: any, signal?: AbortSignal) => {
          const checked = checkToolArgs(t.parameters, params);
          if (checked.error) throw new Error(`Not run: invalid arguments for ${t.name}: ${checked.error}.`);
          return t.execute(id, checked.args, signal);
        },
      })),
      maxOutputTokens: spec.maxTokens || 16_384,
      onEvent: (ev: any) => {
        if (ev.type === "delta" && ev.kind === "text" && ev.text?.trim()) wrote = true;
        if (ev.type === "tool_start") wrote = true;
      },
    });
    try {
      const res = await agent.runTurn(prompt);
      return { ok: true, text: stripReasoningTags(res.text || "").trim() };
    } catch (e) {
      return { ok: false, error: this.namedFailure(e, spec), wrote };
    } finally {
      await agent.close().catch(() => {});
    }
  }
}

/** Resolves after `ms`, or at once when the turn is stopped. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** The messages of a `transcript.json`, as the entries individuation reads. */
export function transcriptEntries(file: string): any[] {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const items = Array.isArray(raw) ? raw : Array.isArray(raw?.messages) ? raw.messages : [];
    return items.map((m: any) => ({ type: "message", message: canonicalMessageToTranscriptView(m) }));
  } catch {
    return [];
  }
}

const LEGACY_MESSAGES = 60;
const LEGACY_CHARS = 60_000;

/**
 * The end of a conversation kept by a release before 0.28 (its newest .jsonl), as plain words: what was said, with the
 * compaction summary that stood for what came earlier. Tool calls are left out; their ids mean nothing to this engine.
 */
export function importLegacySession(dir: string): any[] {
  let newest: { file: string; mtimeMs: number } | undefined;
  try {
    for (const name of readdirSync(dir)) {
      if (name === "transcript.json") return []; // already on this engine
      if (!name.endsWith(".jsonl")) continue;
      const st = lstatSync(join(dir, name));
      if (st.isFile() && (!newest || st.mtimeMs > newest.mtimeMs)) newest = { file: join(dir, name), mtimeMs: st.mtimeMs };
    }
  } catch { return []; }
  if (!newest) return [];
  let entries: any[];
  try {
    entries = readFileSync(newest.file, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return undefined; } }).filter(Boolean);
  } catch { return []; }
  const compacted = entries.findLastIndex((e) => e.type === "compaction" && typeof e.summary === "string");
  const kept = compacted < 0 ? -1 : entries.findIndex((e) => e.id !== undefined && e.id === entries[compacted].firstKeptEntryId);
  const from = compacted < 0 ? 0 : kept >= 0 && kept < compacted ? kept : compacted;
  const out: any[] = [];
  let chars = 0;
  for (const e of entries.slice(from).reverse()) {
    const m = e.type === "message" ? e.message : undefined;
    if ((m?.role !== "user" && m?.role !== "assistant") || m.stopReason === "error" || m.stopReason === "aborted") continue;
    const text = (typeof m.content === "string" ? m.content : m.role === "assistant" ? assistantText(m) : (m.content ?? []).filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n")).trim();
    if (!text) continue;
    chars += text.length;
    if (out.length >= LEGACY_MESSAGES || (out.length && chars > LEGACY_CHARS)) break;
    out.push({ role: m.role, content: [{ type: "text", text }], timestamp: typeof m.timestamp === "number" ? m.timestamp : Date.parse(e.timestamp ?? "") || 0 });
  }
  out.reverse();
  while (out.length && out[0].role !== "user") out.shift();
  if (out.length && compacted >= 0) {
    out.unshift({ role: "user", content: [{ type: "text", text: `[Summary of the earlier conversation]\n${String(entries[compacted].summary).slice(0, LEGACY_CHARS)}` }], timestamp: out[0].timestamp });
  }
  return out;
}

/**
 * Did a tool run after this user message in the conversation's latest transcript?
 * Supports both Gauss `transcript.json` and legacy `.jsonl` files.
 */
export function toolsRanAfter(home: string, key: string, text: string): boolean {
  const dir = sessionDir(home, key);
  if (!existsSync(dir)) return false;
  const needle = text.slice(0, 200);
  const contentText = (m: any) => typeof m.content === "string" ? m.content : (m.content ?? []).map((c: any) => c?.text ?? "").join("\n");

  let messages: any[] = [];
  const jsonFile = join(dir, "transcript.json");
  if (existsSync(jsonFile)) {
    try {
      const parsed = JSON.parse(readFileSync(jsonFile, "utf8"));
      messages = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.messages) ? parsed.messages : [];
    } catch { messages = []; }
  } else {
    const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
    if (!files.length) return false;
    messages = readFileSync(join(dir, files[files.length - 1]), "utf8").split("\n").filter(Boolean)
      .map((line) => { try { return JSON.parse(line).message; } catch { return undefined; } }).filter(Boolean) as any[];
  }
  let at = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user" && contentText(messages[i]).includes(needle)) { at = i; break; }
  }
  if (at < 0) return false;
  return messages.slice(at + 1).some((m) =>
    m.role === "tool" || m.role === "toolResult"
    || (m.role === "assistant" && (m.content ?? []).some?.((c: any) => c?.type === "tool_use" || c?.type === "toolCall")),
  );
}

export function sessionDir(home: string, key: string): string {
  return join(home, "sessions", key.replace(/[^A-Za-z0-9_.-]+/g, "_"));
}

/** Timestamp (epoch ms) of the last user or assistant message in a conversation's newest transcript. */
export function latestSessionActivityAt(home: string, key: string): number | undefined {
  const dir = sessionDir(home, key);
  if (!existsSync(dir)) return undefined;
  let newest: { file: string; mtimeMs: number } | undefined;
  try {
    for (const name of readdirSync(dir)) {
      if (name !== "transcript.json" && !name.endsWith(".jsonl")) continue;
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
  if (newest.file.endsWith(".json")) {
    const meta = join(dir, "meta.json");
    if (existsSync(meta)) {
      try {
        const parsed = JSON.parse(readFileSync(meta, "utf8"));
        const ts = Date.parse(parsed?.updatedAt ?? "");
        if (ts > 0) return ts;
      } catch {}
    }
    return newest.mtimeMs;
  }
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
      continue;
    }
    for (const f of files) {
      if (!SESSION_FILE.test(f)) continue;
      try {
        out.push({ key, dir, file: join(full, f), mtime: statSync(join(full, f)).mtimeMs });
      } catch {}
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

/** Remove rotated session transcripts older than `sessionMaxAgeMs` (always keeping the newest file per dir). */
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
      try { key = readFileSync(join(sub, "key"), "utf8").trim(); } catch {}
      const cutoff = key.startsWith("schedule:") ? scheduleAge : minAge;
      const files: { path: string; mtimeMs: number }[] = [];
      for (const name of readdirSync(sub)) {
        if (!SESSION_FILE.test(name)) continue;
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

const INBOUND_MEDIA_NAME = /^(?:-?\d+-\d+-[0-9a-f]{8}|\d{13}-[0-9a-f]{8}-)/;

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

export function findUltraCompress(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const home = homedir();
  const candidates = [env.ULTRACOMPRESS_BIN, join(home, ".ultraterm", "bin", "ultracompress"), join(home, ".local", "bin", "ultracompress"), join(home, ".cargo", "bin", "ultracompress"),
    ...(env.PATH ?? "").split(":").map((d) => join(d, "ultracompress"))];
  return candidates.find((c) => c && existsSync(c));
}
