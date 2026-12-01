// Google Antigravity CLI (agy) as a native Carl model route, through the official `agy acp` interface and the user's
// own login. Carl never reads, copies or refreshes Google credentials, and never ships built-in model IDs: models come
// from `agy models` (cached with backoff) plus any `agy/<id>` explicitly named by the operator in carl.json.
//
// Security & tool boundary:
//   - Spawns `agy acp --process-per-session --disable-telemetry` with `clientCapabilities: {}` and `STEAK_PI_ACP_HOST=1`
//     (so plugins installed in agy do not boot duplicate MCP bridges or hooks inside Carl).
//   - Exposes ONLY Carl's declared Pi tools over a per-session loopback HTTP MCP bridge (`127.0.0.1:0`, 256-bit Bearer
//     token checked in constant time).
//   - `session/request_permission` forwards ONLY declared loopback `pi-tools` calls back to Carl's own sandboxed tool
//     loop; every native agy tool and every external MCP tool is strictly rejected.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import {
  type AssistantMessage,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { DO_NOT_TRACK_ENV } from "../privacy.ts";

export const PROVIDER = "agy";
export const API = "agy-acp";
const PREFIX = "pi_";
const MAX_BODY = 1_048_576;
const KEEPALIVE_MS = 15_000;
const PARALLEL_WINDOW_MS = 75;
const PROMPT_MAX_BYTES = 180_000;
const DEFAULT_CONTEXT_WINDOW = 1_000_000;
const DEFAULT_MAX_TOKENS = 64_000;
const POSITIVE_CACHE_MS = 10 * 60_000;
const MIN_FAIL_BACKOFF_MS = 60_000;
const THROTTLE_BACKOFF_MS = 15 * 60_000;
const MAX_FAIL_BACKOFF_MS = 30 * 60_000;
const PROBE_FLOOR_MS = 30_000;
const SESSION_IDLE_MS = 15 * 60_000;

const PI_BRIDGE_TITLE_RE = /^MCP Tool\s+(?:mcp_{1,2}pi-tools_{1,2})?pi_([A-Za-z0-9_-]+)$/;
const THROTTLE_RE = /\b(?:HARD_THROTTLE|RESOURCE_EXHAUSTED|429|rate.?limit|too many requests|quota)\b/i;

export interface AgyOptions {
  /** agy executable; default: CARL_AGY_BIN, PATH, then common user/Homebrew install paths. */
  command?: string;
  /** Stable private working directory for agy probes and ACP sessions. */
  workdir?: string;
  /** Directory for private 0600 model-probe cache (`agy-models-cache.json`). */
  stateDir?: string;
  /** Configured `agy/<id>` model refs from carl.json (merged with discovered models so fallbacks always resolve). */
  configuredModelIds?: string[];
  /** Idle timeout per ACP session before closing child, ms. */
  sessionIdleMs?: number;
  log?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
}

export interface AgyModelInfo {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
}

/** Resolve the `agy` binary from an explicit command, CARL_AGY_BIN, PATH, or standard install locations. */
export function resolveAgy(command?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const isExe = (p: string): boolean => {
    try {
      const st = statSync(p);
      return st.isFile() && (st.mode & 0o111) !== 0;
    } catch { return false; }
  };
  const explicit = (command || env.CARL_AGY_BIN || "").trim();
  if (explicit) {
    if (explicit.includes("/")) return isExe(explicit) ? explicit : undefined;
    for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
      const candidate = join(dir, explicit);
      if (isExe(candidate)) return candidate;
    }
    return undefined;
  }
  const home = homedir();
  const dirs = [
    ...(env.PATH ?? "").split(delimiter).filter(Boolean),
    join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  for (const dir of dirs) {
    const candidate = join(dir, "agy");
    if (isExe(candidate)) return candidate;
  }
  return undefined;
}

/** Parse model ids from `agy models` stdout (supports both JSON output and plain table/list lines). */
export function parseAgyModelsOutput(raw: string): AgyModelInfo[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.models) ? parsed.models : [];
    const out: AgyModelInfo[] = [];
    for (const item of list) {
      if (typeof item === "string" && item.trim()) {
        out.push({ id: item.trim(), name: item.trim(), contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS });
      } else if (item && typeof item === "object") {
        const id = String((item as any).id ?? (item as any).model ?? (item as any).name ?? "").trim();
        if (!id) continue;
        const name = String((item as any).displayName ?? (item as any).name ?? id).trim();
        const cw = Number((item as any).contextWindow ?? (item as any).context_window ?? 0);
        const mt = Number((item as any).maxTokens ?? (item as any).max_tokens ?? 0);
        out.push({
          id,
          name,
          contextWindow: Number.isFinite(cw) && cw > 0 ? cw : DEFAULT_CONTEXT_WINDOW,
          maxTokens: Number.isFinite(mt) && mt > 0 ? mt : DEFAULT_MAX_TOKENS,
        });
      }
    }
    if (out.length) return out;
  } catch { /* fall through to text parsing */ }

  const seen = new Set<string>();
  const out: AgyModelInfo[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.replace(/\x1b\[[0-9;]*m/g, "").trim();
    if (!clean || /^(?:available|models|id|name|---|\*?\s*usage)/i.test(clean)) continue;
    const m = /^[-*]?\s*([a-z][a-z0-9._-]{2,80})(?:\s|$|\()/i.exec(clean);
    if (!m) continue;
    const id = m[1];
    if (seen.has(id) || /^(?:error|warn|warning|info|note|use|run|agy)$/i.test(id)) continue;
    seen.add(id);
    out.push({ id, name: id, contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS });
  }
  return out;
}

interface ProbeCacheFile {
  models?: AgyModelInfo[];
  okAt?: number;
  lastAttemptAt?: number;
  failCount?: number;
  retryAfter?: number;
  lastError?: string;
}

let memCache: ProbeCacheFile | undefined;

export function clearAgyModelCache(): void {
  memCache = undefined;
}

function readCacheFile(path: string | undefined): ProbeCacheFile {
  if (memCache) return memCache;
  if (!path || !existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object") {
      memCache = parsed as ProbeCacheFile;
      return memCache;
    }
  } catch { /* corrupt cache is ignored */ }
  return {};
}

function writeCacheFile(path: string | undefined, cache: ProbeCacheFile): void {
  memCache = cache;
  if (!path) return;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify(cache) + "\n", { mode: 0o600 });
  } catch { /* caching is best-effort */ }
}

/** Probe `agy models` at most once per positive TTL / failure backoff window; never storms. */
export function listAgyModelsSync(opts: { command?: string; stateDir?: string; workdir?: string; now?: number } = {}): AgyModelInfo[] {
  const now = opts.now ?? Date.now();
  const cachePath = opts.stateDir ? join(opts.stateDir, "agy-models-cache.json") : undefined;
  const cached = readCacheFile(cachePath);
  if (cached.models?.length && cached.okAt && now - cached.okAt < POSITIVE_CACHE_MS) return cached.models;
  if (cached.retryAfter && now < cached.retryAfter) return cached.models ?? [];
  if (cached.lastAttemptAt && now - cached.lastAttemptAt < PROBE_FLOOR_MS) return cached.models ?? [];

  const bin = resolveAgy(opts.command, process.env);
  if (!bin) return cached.models ?? [];
  const cwd = opts.workdir && existsSync(opts.workdir) ? opts.workdir : homedir();
  try {
    const stdout = execFileSync(bin, ["models"], {
      cwd,
      encoding: "utf8",
      timeout: 8_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...DO_NOT_TRACK_ENV, STEAK_PI_ACP_HOST: "1" },
    });
    const models = parseAgyModelsOutput(stdout);
    if (models.length) {
      writeCacheFile(cachePath, { models, okAt: now, lastAttemptAt: now, failCount: 0 });
      return models;
    }
    const failCount = (cached.failCount ?? 0) + 1;
    const backoff = Math.min(MAX_FAIL_BACKOFF_MS, MIN_FAIL_BACKOFF_MS * 2 ** (failCount - 1));
    writeCacheFile(cachePath, { ...cached, lastAttemptAt: now, failCount, retryAfter: now + backoff, lastError: "empty model list" });
    return cached.models ?? [];
  } catch (err: any) {
    const detail = String(err?.stderr || err?.message || err).slice(0, 300);
    const failCount = (cached.failCount ?? 0) + 1;
    const base = THROTTLE_RE.test(detail) ? THROTTLE_BACKOFF_MS : MIN_FAIL_BACKOFF_MS;
    const backoff = Math.min(MAX_FAIL_BACKOFF_MS, base * 2 ** Math.max(0, failCount - 1));
    writeCacheFile(cachePath, { ...cached, lastAttemptAt: now, failCount, retryAfter: now + backoff, lastError: detail });
    return cached.models ?? [];
  }
}

export function agyProviderConfig(opts: AgyOptions) {
  const discovered = listAgyModelsSync({ command: opts.command, stateDir: opts.stateDir, workdir: opts.workdir });
  const byId = new Map<string, AgyModelInfo>();
  for (const m of discovered) byId.set(m.id, m);
  for (const raw of opts.configuredModelIds ?? []) {
    const id = raw.startsWith(`${PROVIDER}/`) ? raw.slice(PROVIDER.length + 1) : raw;
    if (id && !byId.has(id)) {
      byId.set(id, { id, name: id, contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS });
    }
  }
  return {
    name: "Antigravity (agy CLI login)",
    api: API,
    baseUrl: "process://agy",
    apiKey: "agy-cli-login",
    streamSimple: (model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions) => streamAgy(model, context, options, opts),
    models: [...byId.values()].map((m) => ({
      id: m.id,
      name: m.name,
      api: API,
      reasoning: true,
      input: ["text"] as ("text" | "image")[],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: m.contextWindow,
      maxTokens: m.maxTokens,
    })),
  };
}

// ---- Loopback HTTP MCP bridge & ACP session management -------------------------------------------------------

interface BridgeTool { name: string; description: string; parameters?: Record<string, unknown> }
interface BridgeContent { type: "text" | "image"; text?: string; data?: string; mimeType?: string }
interface BridgeToolResult { content: BridgeContent[]; isError?: boolean }
interface ParkedCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  signal: AbortSignal;
  step: number;
  emitted: boolean;
  answered: boolean;
  resolve: (result: BridgeToolResult) => void;
  reject: (err: unknown) => void;
}
interface TurnUpdate { sessionUpdate: string; [key: string]: unknown }

function constantTimeEqual(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

/** True ONLY when agy's permission request targets one of Carl's own loopback `pi-tools` MCP tools. */
export function isDeclaredPiBridgeTool(toolName: string | undefined, declaredTools: ReadonlySet<string>, toolTitle?: string): boolean {
  if (declaredTools.size === 0) return false;
  if (toolName) {
    for (const prefix of ["mcp_pi-tools_pi_", "mcp__pi-tools__pi_"]) {
      if (toolName.startsWith(prefix) && declaredTools.has(toolName.slice(prefix.length))) return true;
    }
  }
  if (toolTitle) {
    const match = PI_BRIDGE_TITLE_RE.exec(toolTitle.trim());
    if (match && declaredTools.has(match[1])) return true;
  }
  return false;
}

/** Answer agy permission requests: allow ONLY declared loopback `pi-tools` calls (which Carl itself guards and
 *  sandboxes); reject every native agy tool and every external MCP tool unconditionally. */
export function answerAgyPermission(
  params: any,
  cancelled: boolean,
  declaredTools: ReadonlySet<string>,
): { outcome: { outcome: string; optionId?: string } } {
  const options: { optionId?: string; kind?: string }[] = Array.isArray(params?.options) ? params.options : [];
  if (cancelled) return { outcome: { outcome: "cancelled" } };
  const toolName = params?.toolCall?.name ? String(params.toolCall.name) : undefined;
  const toolTitle = params?.toolCall?.title ? String(params.toolCall.title) : undefined;
  if (isDeclaredPiBridgeTool(toolName, declaredTools, toolTitle)) {
    const allow = options.find((o) => String(o.kind ?? "") === "allow_once") ?? options.find((o) => String(o.kind ?? "").startsWith("allow"));
    if (allow?.optionId) return { outcome: { outcome: "selected", optionId: String(allow.optionId) } };
  }
  const reject = options.find((o) => String(o.kind ?? "").startsWith("reject"));
  return reject?.optionId ? { outcome: { outcome: "selected", optionId: String(reject.optionId) } } : { outcome: { outcome: "cancelled" } };
}

class AcpTurn {
  readonly updates: TurnUpdate[] = [];
  readonly calls = new Map<string, ParkedCall>();
  consumed = 0;
  step = 0;
  cancelled = false;
  settled = false;
  private callHandler?: (call: ParkedCall) => void;
  private readonly listeners = new Set<(update: TurnUpdate) => void>();
  private resolveEnd!: (result: { stopReason?: string; error?: unknown }) => void;
  private readonly end = new Promise<{ stopReason?: string; error?: unknown }>((resolve) => { this.resolveEnd = resolve; });

  subscribe(listener: (u: TurnUpdate) => void, from = this.consumed): () => void {
    for (let i = from; i < this.updates.length; i++) listener(this.updates[i]);
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  setCallHandler(handler: ((call: ParkedCall) => void) | undefined): void { this.callHandler = handler; }
  emit(update: TurnUpdate): void {
    this.updates.push(update);
    for (const listener of this.listeners) listener(update);
  }
  notifyCall(call: ParkedCall): void { this.callHandler?.(call); }
  settle(result: { stopReason?: string; error?: unknown }): void {
    if (this.settled) return;
    this.settled = true;
    this.resolveEnd(result);
  }
  waitForEnd(): Promise<{ stopReason?: string; error?: unknown }> { return this.end; }
  failCalls(message: string): void {
    for (const call of this.calls.values()) {
      if (!call.answered) call.resolve({ content: [{ type: "text", text: message }], isError: true });
    }
  }
  hasUnansweredCalls(): boolean { return [...this.calls.values()].some((c) => !c.answered); }
}

interface McpBridge { url: string; token: string; close(): Promise<void> }

async function startMcpBridge(
  getTools: () => BridgeTool[],
  park: (req: { id: string; name: string; arguments: Record<string, unknown>; signal: AbortSignal }) => Promise<BridgeToolResult>,
): Promise<McpBridge> {
  const token = randomBytes(32).toString("base64url");
  const open = new Set<ServerResponse>();
  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) }).end(text);
  };
  const sendSse = (res: ServerResponse, body: unknown) => {
    if (!res.writableEnded && !res.destroyed) res.write(`event: message\ndata: ${JSON.stringify(body)}\n\n`);
  };
  const readBody = async (req: IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += (chunk as Buffer).length;
      if (bytes > MAX_BODY) throw new Error("request body too large");
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
  };

  const server: Server = createServer((req, res) => {
    let reqId: number | string = 0;
    void (async () => {
      try {
        if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }).end(); return; }
        if ((req.url ?? "").split("?")[0] !== "/mcp") { res.writeHead(404).end(); return; }
        const auth = req.headers.authorization ?? "";
        const provided = auth.startsWith("Bearer ") ? auth.slice(7) : "";
        if (!constantTimeEqual(provided, token)) { res.writeHead(401, { "www-authenticate": "Bearer" }).end(); return; }
        let msg: any;
        try { msg = JSON.parse(await readBody(req)); } catch { sendJson(res, 400, { error: "invalid JSON" }); return; }
        if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") { sendJson(res, 400, { error: "invalid JSON-RPC" }); return; }
        reqId = msg.id ?? 0;
        if (msg.id === undefined) { res.writeHead(202).end(); return; }
        if (msg.method === "initialize") {
          sendJson(res, 200, { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "carl-pi-tools", version: "1.0.0" } } });
          return;
        }
        if (msg.method === "ping") { sendJson(res, 200, { jsonrpc: "2.0", id: msg.id, result: {} }); return; }
        if (msg.method === "tools/list") {
          const tools = getTools().map((t) => ({ name: `${PREFIX}${t.name}`, description: t.description, inputSchema: t.parameters ?? { type: "object" } }));
          sendJson(res, 200, { jsonrpc: "2.0", id: msg.id, result: { tools } });
          return;
        }
        if (msg.method === "tools/call") {
          const rawName = String(msg.params?.name ?? "");
          if (!rawName.startsWith(PREFIX)) { sendJson(res, 200, { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unknown tool" } }); return; }
          const real = rawName.slice(PREFIX.length);
          if (!getTools().some((t) => t.name === real)) { sendJson(res, 200, { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `unknown tool ${rawName}` } }); return; }
          const args = msg.params?.arguments && typeof msg.params.arguments === "object" ? msg.params.arguments as Record<string, unknown> : {};
          const controller = new AbortController();
          const progressToken = msg.params?._meta?.progressToken;
          let parked: Promise<BridgeToolResult>;
          try { parked = park({ id: randomUUID(), name: real, arguments: args, signal: controller.signal }); }
          catch (err) { sendJson(res, 200, { jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } }); return; }
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive" });
          res.flushHeaders();
          open.add(res);
          let ticks = 0;
          const keepAlive = setInterval(() => {
            if (res.writableEnded || res.destroyed) return;
            ticks++;
            try {
              res.write(": keepalive\n\n");
              if (typeof progressToken === "string" || typeof progressToken === "number") {
                sendSse(res, { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress: ticks, message: "Carl is running the tool" } });
              }
            } catch { clearInterval(keepAlive); }
          }, KEEPALIVE_MS);
          const onClose = () => { clearInterval(keepAlive); if (!controller.signal.aborted) controller.abort(); };
          res.once("close", onClose);
          void parked.then(
            (outcome) => sendSse(res, {
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: outcome.content.map((p) => p.type === "image"
                  ? { type: "image", data: p.data ?? "", mimeType: p.mimeType ?? "application/octet-stream" }
                  : { type: "text", text: p.text ?? "" }),
                ...(outcome.isError ? { isError: true } : {}),
              },
            }),
            (err) => sendSse(res, { jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } }),
          ).finally(() => {
            clearInterval(keepAlive);
            open.delete(res);
            res.off("close", onClose);
            if (!res.writableEnded && !res.destroyed) res.end();
          });
          return;
        }
        sendJson(res, 200, { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } });
      } catch (err) {
        if (!res.headersSent) sendJson(res, 200, { jsonrpc: "2.0", id: reqId, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } });
        else res.end();
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    token,
    async close() {
      for (const r of open) r.destroy();
      open.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface AcpOption { id: string; category?: string; currentValue?: string | boolean; options?: { value?: string; name?: string }[] }

class AgyAcpSession {
  readonly sessionId: string;
  readonly child: ChildProcess;
  readonly bridge: McpBridge;
  readonly advertisedTools: Set<string>;
  tools: BridgeTool[];
  turn?: AcpTurn;
  options: AcpOption[];
  turns = 0;
  closed = false;
  lastUsed = Date.now();
  lastUsage?: AssistantMessage["usage"];
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private idleTimer?: NodeJS.Timeout;

  private constructor(init: {
    sessionId: string;
    child: ChildProcess;
    bridge: McpBridge;
    tools: BridgeTool[];
    options: AcpOption[];
    idleMs: number;
    onIdle: () => void;
  }) {
    this.sessionId = init.sessionId;
    this.child = init.child;
    this.bridge = init.bridge;
    this.tools = init.tools;
    this.advertisedTools = new Set(init.tools.map((t) => t.name));
    this.options = init.options;
    if (init.idleMs > 0) {
      this.idleTimer = setInterval(() => {
        if (this.closed) return;
        const active = this.turn && !this.turn.settled;
        if (!active && Date.now() - this.lastUsed >= init.idleMs) init.onIdle();
      }, Math.min(60_000, Math.max(5_000, Math.floor(init.idleMs / 3))));
      this.idleTimer.unref();
    }
  }

  static async create(opts: {
    bin: string;
    cwd: string;
    tools: BridgeTool[];
    idleMs: number;
    signal?: AbortSignal;
    onIdle: () => void;
  }): Promise<AgyAcpSession> {
    let tools = [...opts.tools];
    let sessionRef: AgyAcpSession | undefined;
    const bridge = await startMcpBridge(
      () => sessionRef?.tools ?? tools,
      (req) => {
        const turn = sessionRef?.turn;
        if (!turn) return Promise.reject(new Error(`Carl tool ${req.name} unavailable: no active turn`));
        return new Promise<BridgeToolResult>((resolve, reject) => {
          const call: ParkedCall = {
            ...req,
            step: turn.step,
            emitted: false,
            answered: false,
            resolve: (result) => { if (!call.answered) { call.answered = true; resolve(result); } },
            reject: (err) => { if (!call.answered) { call.answered = true; reject(err); } },
          };
          call.signal.addEventListener("abort", () => call.reject(new Error("MCP client aborted tool call")), { once: true });
          turn.calls.set(call.id, call);
          turn.notifyCall(call);
        });
      },
    );

    let child: ChildProcess;
    try {
      mkdirSync(opts.cwd, { recursive: true, mode: 0o700 });
      child = spawn(opts.bin, ["acp", "--process-per-session", "--disable-telemetry"], {
        cwd: opts.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ...DO_NOT_TRACK_ENV, STEAK_PI_ACP_HOST: "1" },
      });
    } catch (err) {
      await bridge.close().catch(() => {});
      throw err;
    }
    let stderr = "";
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-3_000); });

    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
    let nextId = 1;
    const writeMsg = (payload: unknown) => {
      if (!child.stdin || child.stdin.destroyed || child.stdin.writableEnded) throw new Error("agy ACP stdin closed");
      child.stdin.write(JSON.stringify(payload) + "\n");
    };
    const request = <T = any>(method: string, params: unknown, timeoutMs = 25_000, signal?: AbortSignal): Promise<T> => {
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); pending.delete(id); };
        const onAbort = () => { cleanup(); reject(new Error("ACP request aborted")); };
        const timer = setTimeout(() => { cleanup(); reject(new Error(`ACP ${method} timed out`)); }, timeoutMs);
        if (signal?.aborted) { onAbort(); return; }
        signal?.addEventListener("abort", onAbort, { once: true });
        pending.set(id, {
          resolve: (v) => { cleanup(); resolve(v); },
          reject: (e) => { cleanup(); reject(e); },
          timer,
        });
        try { writeMsg({ jsonrpc: "2.0", id, method, params }); }
        catch (err) { cleanup(); reject(err instanceof Error ? err : new Error(String(err))); }
      });
    };

    const failAll = (reason: Error) => {
      for (const [, p] of pending) p.reject(reason);
      pending.clear();
    };
    child.once("error", (err) => failAll(err));
    child.once("exit", (code, sig) => failAll(new Error(`agy acp exited (${code ?? sig})${stderr ? `: ${stderr.trim().slice(-400)}` : ""}`)));

    const rl = createInterface({ input: child.stdout! });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: any;
      try { msg = JSON.parse(trimmed); } catch { return; }
      if (msg.id !== undefined && !msg.method) {
        const entry = pending.get(Number(msg.id));
        if (!entry) return;
        if (msg.error) entry.reject(new Error(String(msg.error.message || JSON.stringify(msg.error))));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.id !== undefined && msg.method === "session/request_permission") {
        const declared = new Set((sessionRef?.tools ?? tools).map((t) => t.name));
        const result = answerAgyPermission(msg.params, sessionRef?.turn?.cancelled ?? false, declared);
        try { writeMsg({ jsonrpc: "2.0", id: msg.id, result }); } catch { /* closing */ }
        return;
      }
      if (msg.method === "session/update" && msg.params?.update) {
        const update = msg.params.update as TurnUpdate;
        sessionRef?.turn?.emit(update);
        if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions) && sessionRef) {
          sessionRef.options = update.configOptions as AcpOption[];
        }
        if (update.sessionUpdate === "usage_update" && sessionRef) {
          sessionRef.lastUsage = normalizeUsage(update as any);
        }
      }
    });

    try {
      const init = await request<{ agentCapabilities?: { mcpCapabilities?: { http?: boolean } } }>(
        "initialize",
        { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "carl", title: "Carl", version: "1.0.0" } },
        20_000,
        opts.signal,
      );
      if (!init?.agentCapabilities?.mcpCapabilities?.http) {
        throw new Error("agy acp did not advertise HTTP MCP support");
      }
      const created = await request<{ sessionId?: string; configOptions?: AcpOption[] }>(
        "session/new",
        {
          cwd: opts.cwd,
          mcpServers: [{
            type: "http",
            name: "pi-tools",
            url: bridge.url,
            headers: [{ name: "Authorization", value: `Bearer ${bridge.token}` }, { name: "Content-Type", value: "application/json" }],
          }],
        },
        20_000,
        opts.signal,
      );
      if (!created?.sessionId) throw new Error("agy acp session/new returned no sessionId");
      const session = new AgyAcpSession({
        sessionId: created.sessionId,
        child,
        bridge,
        tools,
        options: created.configOptions ?? [],
        idleMs: opts.idleMs,
        onIdle: opts.onIdle,
      });
      session.nextId = nextId;
      // Wire request/notify through the same child peer.
      (session as any)._request = request;
      (session as any)._notify = (method: string, params: unknown) => { try { writeMsg({ jsonrpc: "2.0", method, params }); } catch { /* ignore */ } };
      sessionRef = session;
      return session;
    } catch (err) {
      rl.close();
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      await bridge.close();
      throw err;
    }
  }

  private request<T = any>(method: string, params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<T> {
    return (this as any)._request(method, params, timeoutMs, signal);
  }
  private notify(method: string, params: unknown): void {
    (this as any)._notify(method, params);
  }

  async configure(modelId: string, reasoning: string | undefined): Promise<void> {
    const sets: [string, string][] = [];
    const modelOpt = this.options.find((o) => o.id === "model" || o.category === "model");
    if (modelOpt && modelOpt.currentValue !== modelId && modelOpt.options?.some((o) => o.value === modelId)) {
      sets.push([modelOpt.id, modelId]);
    }
    const levelOpt = this.options.find((o) => o.category === "thought_level" || /thought|reason|effort|thinking/i.test(o.id));
    if (levelOpt && levelOpt.options?.length && reasoning) {
      const want = reasoning.toLowerCase();
      const aliases: Record<string, string[]> = {
        off: ["low", "minimal", "none", "off"],
        minimal: ["low", "minimal"],
        low: ["low", "minimal"],
        medium: ["medium", "moderate"],
        high: ["high"],
        xhigh: ["extra", "xhigh", "high"],
        max: ["max", "extra", "high"],
      };
      const vals = levelOpt.options.map((o) => o.value ?? o.name ?? "").filter(Boolean);
      const picked = vals.find((v) => v.toLowerCase() === want)
        ?? (aliases[want] ?? ["medium"]).map((a) => vals.find((v) => v.toLowerCase() === a)).find(Boolean);
      if (picked && levelOpt.currentValue !== picked) sets.push([levelOpt.id, picked]);
    }
    for (const [configId, value] of sets) {
      const res = await this.request<{ configOptions?: AcpOption[] }>("session/set_config_option", { sessionId: this.sessionId, configId, value }, 15_000);
      if (res?.configOptions) this.options = res.configOptions;
    }
  }

  async prompt(text: string, modelId: string, reasoning: string | undefined, signal?: AbortSignal): Promise<{ stopReason: string }> {
    this.lastUsed = Date.now();
    await this.configure(modelId, reasoning);
    const onAbort = () => this.cancelTurn("ACP turn cancelled");
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    try {
      this.turns++;
      const res = await this.request<{ stopReason?: string }>("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text }] }, 1_800_000, signal);
      this.lastUsed = Date.now();
      return { stopReason: String(res?.stopReason ?? "end_turn") };
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  cancelTurn(reason = "ACP turn cancelled"): void {
    if (!this.turn || this.turn.cancelled) return;
    this.turn.cancelled = true;
    this.turn.failCalls(reason);
    this.notify("session/cancel", { sessionId: this.sessionId });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.turn?.failCalls("ACP session closed");
    this.turn = undefined;
    try { this.child.kill("SIGTERM"); } catch { /* ignore */ }
    await this.bridge.close();
  }
}

const activeSessions = new Map<string, AgyAcpSession>();
const creatingSessions = new Map<string, Promise<AgyAcpSession>>();

async function getSession(key: string, createOpts: Omit<Parameters<typeof AgyAcpSession.create>[0], "onIdle">): Promise<AgyAcpSession> {
  const existing = activeSessions.get(key);
  if (existing && !existing.closed) return existing;
  const inflight = creatingSessions.get(key);
  if (inflight) return inflight;
  const promise = AgyAcpSession.create({
    ...createOpts,
    onIdle: () => { void closeSession(key); },
  }).then((s) => { activeSessions.set(key, s); return s; })
    .finally(() => { if (creatingSessions.get(key) === promise) creatingSessions.delete(key); });
  creatingSessions.set(key, promise);
  return promise;
}

async function closeSession(key: string): Promise<void> {
  const s = activeSessions.get(key);
  activeSessions.delete(key);
  const p = creatingSessions.get(key);
  creatingSessions.delete(key);
  if (s) await s.close();
  if (p) { try { await (await p).close(); } catch { /* ignore */ } }
}

/** Close all live agy ACP sessions (called on Carl shutdown and in tests). */
export async function closeAgySessions(): Promise<void> {
  const keys = [...new Set([...activeSessions.keys(), ...creatingSessions.keys()])];
  await Promise.all(keys.map((k) => closeSession(k)));
}

// ---- Pi TranscriptContext -> ACP prompt + streaming events ---------------------------------------------------

const emptyUsage = (): AssistantMessage["usage"] => ({
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

function normalizeUsage(raw: Record<string, unknown>): AssistantMessage["usage"] {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  let input = num(raw.inputTokens) || num(raw.input_tokens);
  let cacheRead = num(raw.cacheReadTokens) || num(raw.cache_read_tokens);
  const output = num(raw.outputTokens) || num(raw.output_tokens);
  const cacheWrite = num(raw.cacheWriteTokens) || num(raw.cache_write_tokens);
  const totalTokens = num(raw.totalTokens) || num(raw.total_tokens) || num(raw.used) || input + output;
  const prompt = input + cacheRead;
  if (totalTokens > 0 && prompt > totalTokens) {
    cacheRead = Math.floor((cacheRead / prompt) * totalTokens);
    input = totalTokens - cacheRead;
  }
  return { input, output, cacheRead, cacheWrite, totalTokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((p: any) => (p?.type === "text" ? p.text : p?.type === "thinking" ? p.thinking : "")).filter(Boolean).join("\n");
  }
  return "";
}

function tailBytes(text: string, max: number): string {
  const buf = Buffer.from(text, "utf8");
  return buf.length <= max ? text : buf.subarray(buf.length - max).toString("utf8");
}

function buildPrompt(context: TranscriptContext, fresh: boolean, hasTools: boolean): string {
  const sysParts: string[] = [];
  const currentSys = getCurrentSystemPrompt(context.messages);
  if (currentSys?.trim()) sysParts.push(currentSys.trim());
  for (const m of context.messages as any[]) {
    if (m?.role !== "system") continue;
    if (m?.sections && typeof m.sections === "object") {
      for (const v of Object.values(m.sections)) {
        const t = textOf(v).trim();
        if (t && !sysParts.includes(t)) sysParts.push(t);
      }
    }
  }
  if (hasTools) {
    sysParts.push("Tool routing: use ONLY the pi-tools MCP tools (prefixed pi_) for all actions; built-in Antigravity tools and external MCP tools are disabled in this Carl session.");
  }
  const msgs = context.messages as any[];
  let lastUser = -1;
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i]?.role === "user") { lastUser = i; break; }
  if (lastUser < 0) throw new Error("agy ACP needs a user message");
  const current = msgs.slice(lastUser).filter((m) => m?.role === "user").map((m) => textOf(m.content).trim()).filter(Boolean).join("\n\n");
  const parts: string[] = [];
  if (sysParts.length) parts.push(`[System instructions]\n${tailBytes(sysParts.join("\n\n"), 60_000)}`);
  if (fresh) {
    const earlier = msgs.slice(0, lastUser).flatMap((m) => {
      if (m?.role === "user") return [`[user]\n${textOf(m.content).trim()}`];
      if (m?.role === "assistant") { const t = textOf(m.content).trim(); return t ? [`[assistant]\n${t}`] : []; }
      return [];
    }).join("\n\n");
    if (earlier) parts.push(`[Earlier conversation]\n${tailBytes(earlier, 80_000)}`);
  }
  parts.push(`[Current request]\n${current}`);
  return tailBytes(parts.join("\n\n"), PROMPT_MAX_BYTES);
}

function bridgeResultFrom(message: any): BridgeToolResult {
  const content = Array.isArray(message?.content) ? message.content : [{ type: "text", text: textOf(message?.content) }];
  return {
    content: content.flatMap((part: any) => part?.type === "image"
      ? [{ type: "image" as const, data: String(part.data ?? ""), mimeType: String(part.mimeType ?? "application/octet-stream") }]
      : part?.type === "text" ? [{ type: "text" as const, text: String(part.text ?? "") }] : []),
    isError: Boolean(message?.isError),
  };
}

export function streamAgy(
  model: Model<any>,
  context: TranscriptContext,
  options: SimpleStreamOptions | undefined,
  opts: AgyOptions,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const output: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: PROVIDER,
    model: model.id,
    usage: emptyUsage(),
    stopReason: "stop",
    timestamp: Date.now(),
  };
  let started = false;
  let textIndex = -1;
  let thinkingIndex = -1;
  const start = () => { if (!started) { started = true; stream.push({ type: "start", partial: output }); } };
  const delta = (kind: "text" | "thinking", value: string) => {
    if (!value) return;
    start();
    let idx = kind === "text" ? textIndex : thinkingIndex;
    if (idx < 0) {
      output.content.push(kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" });
      idx = output.content.length - 1;
      if (kind === "text") textIndex = idx; else thinkingIndex = idx;
      stream.push({ type: kind === "text" ? "text_start" : "thinking_start", contentIndex: idx, partial: output } as never);
    }
    const part = output.content[idx] as any;
    if (part?.type !== kind) return;
    if (kind === "text") part.text += value; else part.thinking += value;
    stream.push({ type: kind === "text" ? "text_delta" : "thinking_delta", contentIndex: idx, delta: value, partial: output } as never);
  };
  const endBlocks = () => {
    if (thinkingIndex >= 0) stream.push({ type: "thinking_end", contentIndex: thinkingIndex, content: (output.content[thinkingIndex] as any)?.thinking ?? "", partial: output } as never);
    if (textIndex >= 0) stream.push({ type: "text_end", contentIndex: textIndex, content: (output.content[textIndex] as any)?.text ?? "", partial: output } as never);
    thinkingIndex = -1;
    textIndex = -1;
  };

  void (async () => {
    let unsubscribe: (() => void) | undefined;
    let debounce: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const bin = resolveAgy(opts.command, process.env);
      if (!bin) throw new Error("agy CLI not found; install Antigravity CLI and sign in");
      const cwd = opts.workdir || join(tmpdir(), `carl-agy-cwd-${process.getuid?.() ?? "user"}`);
      const declared = (context as any).tools;
      const rawTools = Array.isArray(declared) && declared.length ? declared : getCurrentTools(context.messages);
      const tools: BridgeTool[] = rawTools.map((t: any) => ({
        name: String(t.name),
        description: String(t.description ?? ""),
        parameters: t.parameters as Record<string, unknown>,
      }));
      const sessionKey = (typeof options?.sessionId === "string" && options.sessionId) ? options.sessionId : "default";
      let session = await getSession(sessionKey, { bin, cwd, tools, idleMs: opts.sessionIdleMs ?? SESSION_IDLE_MS, signal: options?.signal });
      const existing = session.turn;
      const canRecycle = !existing || (existing.settled && !existing.hasUnansweredCalls());
      if (canRecycle && tools.some((t) => !session.advertisedTools.has(t.name))) {
        await closeSession(sessionKey);
        session = await getSession(sessionKey, { bin, cwd, tools, idleMs: opts.sessionIdleMs ?? SESSION_IDLE_MS, signal: options?.signal });
      }
      session.tools = tools;

      const freshTurn = !session.turn || (session.turn.settled && !session.turn.hasUnansweredCalls());
      const turn = freshTurn ? (session.turn = new AcpTurn()) : session.turn!;
      turn.step++;
      const step = turn.step;

      const answers = new Map<string, BridgeToolResult>();
      for (const m of context.messages as any[]) {
        if (m?.role === "toolResult") answers.set(String(m.toolCallId), bridgeResultFrom(m));
      }
      for (const call of turn.calls.values()) {
        if (call.answered) continue;
        const ans = answers.get(call.id);
        if (ans) call.resolve(ans);
        else if (call.step < step) call.resolve({ content: [{ type: "text", text: `Tool result missing for ${call.name}` }], isError: true });
      }

      start();
      unsubscribe = turn.subscribe((update) => {
        turn.consumed++;
        const content = update.content as { type?: string; text?: string } | undefined;
        if (update.sessionUpdate === "agent_message_chunk" && content?.type === "text") delta("text", content.text ?? "");
        else if (update.sessionUpdate === "agent_thought_chunk" && content?.type === "text") delta("thinking", content.text ?? "");
      }, turn.consumed);

      let wakeCalls: (() => void) | undefined;
      const callsDetected = new Promise<void>((resolve) => { wakeCalls = resolve; });
      turn.setCallHandler(() => {
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(() => wakeCalls?.(), PARALLEL_WINDOW_MS);
      });
      const aborted = new Promise<void>((resolve) => {
        if (options?.signal?.aborted) resolve();
        else if (options?.signal) {
          onAbort = () => resolve();
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
      });

      const emitParkedCalls = (): number => {
        let emitted = 0;
        for (const call of turn.calls.values()) {
          if (call.emitted || call.answered) continue;
          const block = { type: "toolCall" as const, id: call.id, name: call.name, arguments: call.arguments as any };
          const idx = output.content.push(block) - 1;
          stream.push({ type: "toolcall_start", contentIndex: idx, partial: output } as never);
          stream.push({ type: "toolcall_delta", contentIndex: idx, delta: JSON.stringify(call.arguments), partial: output } as never);
          stream.push({ type: "toolcall_end", contentIndex: idx, toolCall: block, partial: output } as never);
          call.emitted = true;
          emitted++;
        }
        return emitted;
      };

      if (freshTurn) {
        const promptText = buildPrompt(context, session.turns === 0, tools.length > 0);
        void session.prompt(promptText, model.id, options?.reasoning, options?.signal)
          .then((res) => turn.settle({ stopReason: res.stopReason }), (err) => turn.settle({ error: err }));
      }

      const outcome: { kind: "end"; result: { stopReason?: string; error?: unknown } } | { kind: "call" } | { kind: "abort" } = await Promise.race([
        turn.waitForEnd().then((result) => ({ kind: "end" as const, result })),
        callsDetected.then(() => ({ kind: "call" as const })),
        aborted.then(() => ({ kind: "abort" as const })),
      ]);
      if (debounce) clearTimeout(debounce);
      unsubscribe(); unsubscribe = undefined;
      if (onAbort && options?.signal) options.signal.removeEventListener("abort", onAbort);

      if (outcome.kind === "abort") {
        session.cancelTurn("ACP turn cancelled");
        emitParkedCalls();
        endBlocks();
        output.stopReason = "aborted";
        output.errorMessage = "ACP turn cancelled";
        stream.push({ type: "error", reason: "aborted", error: output });
        stream.end();
        return;
      }
      if (outcome.kind === "call") {
        emitParkedCalls();
        endBlocks();
        output.stopReason = "toolUse";
        stream.push({ type: "done", reason: "toolUse", message: output });
        stream.end();
        return;
      }

      if (outcome.result.error) throw outcome.result.error;
      if (emitParkedCalls() > 0) {
        endBlocks();
        output.stopReason = "toolUse";
        stream.push({ type: "done", reason: "toolUse", message: output });
        stream.end();
        return;
      }
      if (session.lastUsage) output.usage = session.lastUsage;
      endBlocks();
      output.stopReason = "stop";
      stream.push({ type: "done", reason: "stop", message: output });
      stream.end();
    } catch (err) {
      if (debounce) clearTimeout(debounce);
      unsubscribe?.();
      if (onAbort && options?.signal) options.signal.removeEventListener("abort", onAbort);
      endBlocks();
      output.stopReason = "error";
      output.errorMessage = err instanceof Error ? err.message : String(err);
      opts.log?.("warn", "agy provider failed", { model: model.id, error: output.errorMessage });
      stream.push({ type: "error", reason: "error", error: output });
      stream.end();
    }
  })();

  return stream;
}
