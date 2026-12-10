// Claude as a native Carl model route, through the official Claude Code CLI and the user's own login.
//
// Design (after NousResearch's claude-subscription-directsdk Hermes plugin, MIT):
//   - Every model call starts a fresh `claude -p` with stream-json in and out. Claude Code builds the request
//     itself and authenticates with its own login; Carl never reads, copies or refreshes Claude credentials.
//   - Carl supplies content only through the CLI's documented inputs: a system prompt file, history frames
//     (earlier user frames with shouldQuery:false), an inert MCP inventory naming Carl's tools, and generation
//     fields through CLAUDE_CODE_EXTRA_BODY in a private settings file. Native tools, skills, settings sources,
//     slash commands, auto-compaction and session persistence are off.
//   - ANTHROPIC_BASE_URL points at a request-scoped loopback relay that forwards exactly one Messages request
//     upstream (headers and body as the CLI built them) and refuses the CLI's own retries, so one Carl call is
//     one upstream request. The relay captures the streamed response, which is authoritative.
//   - Carl runs the agent loop, executes tools, compacts and persists; Claude Code is only the model client.
import { type ChildProcess, spawn } from "node:child_process";
import { CLAUDE_PRIVATE_ENV } from "../privacy.ts";
import { cooldownMs, OAUTH_DISALLOWED } from "../router.ts";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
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

export const PROVIDER = "claude-code";
export const API = "claude-code-cli";
const PREFIX = "mcp__carl__";
const INERT_MCP = fileURLToPath(new URL("./inert-mcp.mjs", import.meta.url));

/** Pinned routes. Carl ids are the plain model names; the CLI gets the explicit long-context form. */
export const CLAUDE_MODELS: { id: string; name: string; native: string; contextWindow: number; maxTokens: number; mandatoryThinking: boolean; adaptive: boolean }[] = [
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", native: "claude-sonnet-5-5[1m]", contextWindow: 1_000_000, maxTokens: 64_000, mandatoryThinking: true, adaptive: true },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", native: "claude-opus-5-5[1m]", contextWindow: 1_000_000, maxTokens: 64_000, mandatoryThinking: true, adaptive: true },
  { id: "claude-fable-5-1", name: "Claude Fable 5.1", native: "claude-fable-5-1[1m]", contextWindow: 1_000_000, maxTokens: 64_000, mandatoryThinking: true, adaptive: true },
  { id: "claude-sonnet-5", name: "Claude Sonnet 5", native: "claude-sonnet-5[1m]", contextWindow: 1_000_000, maxTokens: 64_000, mandatoryThinking: false, adaptive: true },
  { id: "claude-opus-5", name: "Claude Opus 5", native: "claude-opus-5[1m]", contextWindow: 1_000_000, maxTokens: 64_000, mandatoryThinking: false, adaptive: true },
  { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", native: "claude-haiku-4-5-20251001", contextWindow: 200_000, maxTokens: 32_000, mandatoryThinking: false, adaptive: false },
];

export interface ClaudeCodeOptions {
  /** claude executable; default: PATH, then the usual install directories. */
  command?: string;
  /** Claude Code config directories (one per login), in preference order; called per request so a host can rebalance.
   *  Another login is tried only when one refuses (401/402/429) before any output. */
  configDirs?: () => string[];
  /** Read-idle timeout per call, ms. */
  idleTimeoutMs?: number;
  /** Stable private working directory (Claude Code writes its cwd into the prompt; a stable one keeps the cache).
   *  Default: a private directory under the OS temp dir, away from any CLAUDE.md the CLI would pick up. */
  workdir?: string;
  /** Where per-call files (system prompt, tool list, settings) are written. Default: the OS temp dir. */
  tmpRoot?: string;
  log?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
}

export class ClaudeCodeError extends Error {
  override name = "ClaudeCodeError";
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

/** Logins that refused for quota or auth, until when (epoch ms) and when recorded; shared across calls so a limited login is skipped. */
const loginCooldown = new Map<string, { until: number; setAt: number }>();
const loginKey = (d: string | undefined) => (d ? d.replace(/\/+$/, "") || d : "default");

/** Refusals that belong to the login's credentials (not its quota). Shared by refusal detection and the auth/quota split. */
const AUTH_REFUSAL_TEXT = /\b(?:authentication_failed|not logged in|oauth[^.\n]{0,40}expired|invalid.?token|token.?expired)\b/i;
const isAuthRefusalText = (message: string) => AUTH_REFUSAL_TEXT.test(message) || OAUTH_DISALLOWED.test(message);
/** Quota/billing refusal messages emitted by the CLI or upstream even when no HTTP status was recorded. */
const ACCOUNT_REFUSAL_TEXT = /\b(?:rate.?limit|usage limit|session limit|weekly limit|limit reached|too many requests|hit your limit|exceed(?:s|ed)? your account'?s? rate limit|insufficient_quota|credit balance|billing_error)\b/i;

/** True when a failure belongs to the current Claude login (quota, billing, or auth), so another login may answer. */
export function isAccountRefusal(err: Pick<ClaudeCodeError, "status" | "message">): boolean {
  if (err.status === 401 || err.status === 402 || err.status === 429) return true;
  if (err.status !== undefined && err.status !== 403) return false;
  return ACCOUNT_REFUSAL_TEXT.test(err.message) || isAuthRefusalText(err.message);
}

/** Clear cached per-login cooldowns (for tests). */
export function clearLoginCooldown(): void {
  loginCooldown.clear();
}

export function defaultWorkdir(): string {
  return join(tmpdir(), `carl-claude-cwd-${process.getuid?.() ?? "user"}`);
}

export function claudeCodeProviderConfig(opts: ClaudeCodeOptions) {
  return {
    name: "Claude (Claude Code login)",
    api: API,
    baseUrl: "process://claude-code", // no HTTP endpoint: each call runs the official CLI
    apiKey: "claude-code-login", // keyless: auth belongs to the CLI; this only marks the provider usable
    streamSimple: (model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions) => streamClaude(model, context, options, opts),
    models: CLAUDE_MODELS.map((m) => ({
      id: m.id,
      name: m.name,
      api: API,
      reasoning: true,
      input: ["text", "image"] as ("text" | "image")[],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, // subscription-included: no per-token spend is implied
      contextWindow: m.contextWindow,
      maxTokens: m.maxTokens,
    })),
  };
}

// ---- History: Pi transcript -> Claude Code stream-json frames ------------------------------------------------

type Block = Record<string, any>;
interface Frame { type: "user" | "assistant"; message: { role: "user" | "assistant"; content: Block[] } }

const safeId = (id: string) => id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "tool";
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const MAX_IMAGE_BASE64 = 6_800_000; // ~5 MB decoded, the API's per-image limit

function imageBlock(img: { data: string; mimeType: string }): Block {
  if (!IMAGE_TYPES.has(img.mimeType) || img.data.length > MAX_IMAGE_BASE64)
    return { type: "text", text: `[image omitted: ${img.mimeType}, ${Math.round((img.data.length * 3) / 4 / 1024)} KB; the model accepts JPEG, PNG, GIF or WebP up to 5 MB]` };
  return { type: "image", source: { type: "base64", media_type: img.mimeType, data: img.data } };
}

const textBlock = (text: string | undefined): Block | undefined => (text && text.trim() ? { type: "text", text } : undefined);

/** Thinking signatures are only valid for the login and model that produced them; Carl tags them on capture. */
export function signatureTag(configDir: string | undefined, model: string): string {
  let h = 0;
  for (const ch of `${loginKey(configDir)}|${model}`) h = (Math.imul(h, 31) + ch.charCodeAt(0)) | 0;
  return `carl1:${(h >>> 0).toString(36)}:`;
}

/**
 * The API caps tool names at 64 characters and Carl adds an 11-character prefix, so a tool name can use 50.
 * Longer or non-ASCII names (MCP servers prefix theirs, e.g. mcp__server__server_a_long_tool_name_that_goes_on)
 * get a stable alias: a readable head plus a hash of the full name. Replies are mapped back to the real name.
 */
export const MAX_TOOL_NAME = 50;
export function wireToolName(name: string): string {
  if (/^[A-Za-z0-9_-]{1,50}$/.test(name)) return name;
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 8);
  const head = name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, MAX_TOOL_NAME - hash.length - 1) || "tool";
  return `${head}_${hash}`;
}

export function buildFrames(context: TranscriptContext, dropThinking = false, sigTag = ""): { system: string; frames: Frame[]; tools: { name: string; description: string; inputSchema: any }[]; toolNames: Map<string, string> } {
  const system = getCurrentSystemPrompt(context.messages);
  const toolNames = new Map<string, string>(); // wire name -> real name
  const wireOf = new Map<string, string>(); // real name -> wire name
  const tools = getCurrentTools(context.messages).map((t) => {
    const wire = wireToolName(t.name);
    const clash = toolNames.get(wire);
    if (clash !== undefined && clash !== t.name) throw new ClaudeCodeError(`tool names "${clash}" and "${t.name}" map to the same Claude tool name "${wire}"; rename one of them`);
    toolNames.set(wire, t.name);
    wireOf.set(t.name, wire);
    return { name: wire, description: t.description, inputSchema: normalizeSchema(t.parameters) };
  });
  const offered = wireOf;
  const frames: Frame[] = [];
  const push = (role: "user" | "assistant", content: Block[]) => {
    if (!content.length) return;
    const last = frames[frames.length - 1];
    if (last && last.type === role && role === "user") last.message.content.push(...content);
    else frames.push({ type: role, message: { role, content } });
  };
  // Tool calls that never got a result (an aborted turn) would make the request invalid: drop them.
  const answered = new Set<string>();
  for (const m of context.messages as any[]) if (m.role === "toolResult") answered.add(safeId(m.toolCallId));
  const called = new Set<string>();
  for (const m of context.messages as any[]) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      const content = typeof m.content === "string" ? [textBlock(m.content)] : m.content.map((c: any) => (c.type === "text" ? textBlock(c.text) : imageBlock(c)));
      push("user", content.filter(Boolean) as Block[]);
    } else if (m.role === "assistant") {
      const native = m.provider === PROVIDER && !dropThinking; // signed thinking only replays to the family that signed it
      const content: Block[] = [];
      for (const c of m.content ?? []) {
        if (c.type === "thinking" && native && sigTag && typeof c.thinkingSignature === "string" && c.thinkingSignature.startsWith(sigTag)) {
          const sig = c.thinkingSignature.slice(sigTag.length);
          content.push(c.redacted ? { type: "redacted_thinking", data: sig } : { type: "thinking", thinking: c.thinking, signature: sig });
        } else if (c.type === "text" && c.text?.trim()) {
          content.push({ type: "text", text: c.text });
        } else if (c.type === "toolCall" && answered.has(safeId(c.id))) {
          called.add(safeId(c.id));
          content.push({ type: "tool_use", id: safeId(c.id), name: offered.has(c.name) ? PREFIX + offered.get(c.name) : c.name, input: c.arguments ?? {} });
        }
      }
      // A reply that is only signed thinking cannot end an assistant turn; keep at least visible text.
      if (content.length && content.every((b) => b.type === "thinking" || b.type === "redacted_thinking")) continue;
      push("assistant", content);
    } else if (m.role === "toolResult") {
      if (!called.has(safeId(m.toolCallId))) continue;
      const parts = (m.content ?? []).map((c: any) => (c.type === "text" ? textBlock(c.text) : imageBlock(c))).filter(Boolean);
      push("user", [{ type: "tool_result", tool_use_id: safeId(m.toolCallId), content: parts.length ? parts : [{ type: "text", text: "(no output)" }], is_error: !!m.isError }]);
    }
  }
  const last = frames[frames.length - 1];
  if (!last || last.type !== "user") throw new ClaudeCodeError("the conversation must end with a user message or tool results (assistant prefill is not supported)");
  return { system, frames, tools, toolNames };
}

/** Anthropic rejects null branches in unions; drop them anywhere in the schema (handlers re-validate inputs). */
function stripNull(node: any): any {
  if (Array.isArray(node)) return node.map(stripNull);
  if (!node || typeof node !== "object") return node;
  const out: any = {};
  for (const [k, v] of Object.entries(node)) {
    if (v === undefined || typeof v === "function") continue;
    if ((k === "anyOf" || k === "oneOf") && Array.isArray(v)) {
      const kept = v.filter((b: any) => !(b && typeof b === "object" && b.type === "null")).map(stripNull);
      if (kept.length === 1) Object.assign(out, kept[0]);
      else out[k] = kept;
    } else if (k === "type" && Array.isArray(v)) {
      const kept = v.filter((t) => t !== "null");
      out.type = kept.length === 1 ? kept[0] : kept;
    } else {
      out[k] = stripNull(v);
    }
  }
  return out;
}

export function normalizeSchema(schema: any): any {
  const s = stripNull(schema && typeof schema === "object" ? schema : { type: "object" });
  for (const k of ["oneOf", "allOf", "anyOf"]) delete s[k];
  if (!s.type) s.type = "object";
  if (s.type === "object" && (typeof s.properties !== "object" || s.properties === null)) s.properties = {};
  return s;
}

// ---- Prompt-cache breakpoint pinning (port of the reference relay's pin_message_breakpoint, fail-open) ----------
//
// Claude Code puts its message cache breakpoint on or after per-request context (date, reminders) that the next
// request does not replay, so the cached prefix never recurs and every tool round re-writes the history to cache.
// What does recur is everything through the last assistant message plus the leading blocks of the newest turn
// that equal the frame Carl queried. Marks after that span move onto its last cacheable block; marks inside it,
// and every system/tools mark, stay. The count never grows and content never changes. Anything unexpected
// forwards the payload untouched.

const plain = (b: any) => {
  if (!b || typeof b !== "object") return b;
  const { cache_control: _, ...rest } = b;
  return rest;
};
const same = (a: any, b: any) => JSON.stringify(plain(a)) === JSON.stringify(plain(b));

/** On the first turn only: put the queried frame ahead of the context the CLI prepends, so the turn becomes a stable prefix. */
function frameFirst(messages: any[], queried: Block[]): boolean {
  if (messages.some((m) => m.role === "assistant")) return false;
  const first = messages.find((m) => m.role === "user");
  const content = first?.content;
  if (!Array.isArray(content) || !queried.length || content.length <= queried.length) return false;
  const starts: number[] = [];
  for (let k = 0; k + queried.length <= content.length; k++) if (queried.every((q, i) => same(content[k + i], q))) starts.push(k);
  if (starts.length !== 1 || starts[0] === 0) return false;
  const k = starts[0];
  if (!content.slice(0, k).every((b: any) => b?.type === "text")) return false;
  first.content = [...content.slice(k, k + queried.length), ...content.slice(0, k), ...content.slice(k + queried.length)];
  return true;
}

export function pinMessageBreakpoint(payload: Buffer, queried: Block[] | undefined): Buffer {
  if (!queried?.length) return payload;
  try {
    const body = JSON.parse(payload.toString("utf8"));
    const messages: any[] = body.messages;
    const reordered = frameFirst(messages, queried);
    const blocks: [number, number, any][] = [];
    messages.forEach((m, i) => Array.isArray(m.content) && m.content.forEach((b: any, j: number) => blocks.push([i, j, b])));
    const marked = blocks.filter(([, , b]) => b && typeof b === "object" && "cache_control" in b);
    if (!marked.length) return reordered ? Buffer.from(JSON.stringify(body)) : payload;
    let last = -1;
    messages.forEach((m, i) => { if (m.role === "assistant") last = i; });
    const stable = blocks.filter(([i]) => i <= last);
    const newest = messages[last + 1];
    if (newest?.role === "user" && Array.isArray(newest.content)) {
      const prefix: [number, number, any][] = [];
      for (let j = 0; j < Math.min(newest.content.length, queried.length); j++) {
        if (!same(newest.content[j], queried[j])) break;
        prefix.push([last + 1, j, newest.content[j]]);
      }
      const rest = newest.content.slice(prefix.length);
      if (!(rest[0]?.type === "tool_result")) stable.push(...prefix);
    }
    const target = [...stable].reverse().find(([, , b]) => b && typeof b === "object" && b.type !== "thinking" && b.type !== "redacted_thinking");
    const after = target ? marked.filter(([i, j]) => i > target[0] || (i === target[0] && j > target[1])) : [];
    if (target && after.length) {
      const moved = after.map(([, , b]) => { const cc = b.cache_control; delete b.cache_control; return cc; })[0];
      if (!("cache_control" in target[2])) target[2].cache_control = moved;
    } else if (!reordered) {
      return payload;
    }
    return Buffer.from(JSON.stringify(body));
  } catch {
    return payload;
  }
}

// ---- The admission relay -------------------------------------------------------------------------------------

/** Rebuilds the Messages API response from its SSE stream. */
export class Capture {
  message: any = null;
  complete = false;
  /** An `event: error` the API sent mid-stream (e.g. overloaded_error). */
  streamError?: { type?: string; message?: string };
  truncatedArgs = false;
  private pending = "";
  private args = new Map<number, string>();

  feed(chunk: string): void {
    this.pending += chunk;
    let m: RegExpExecArray | null;
    while ((m = /\r?\n\r?\n/.exec(this.pending))) {
      const frame = this.pending.slice(0, m.index);
      this.pending = this.pending.slice(m.index + m[0].length);
      const data = frame.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
      if (data) this.event(JSON.parse(data));
    }
  }

  event(e: any): void {
    switch (e.type) {
      case "message_start":
        this.message = { ...e.message, content: [...(e.message?.content ?? [])], usage: { ...(e.message?.usage ?? {}) } };
        break;
      case "content_block_start":
        this.message.content.push({ ...e.content_block });
        break;
      case "content_block_delta": {
        const block = this.message.content[e.index];
        const d = e.delta;
        if (d.type === "text_delta") block.text = (block.text ?? "") + d.text;
        else if (d.type === "thinking_delta") block.thinking = (block.thinking ?? "") + d.thinking;
        else if (d.type === "signature_delta") block.signature = (block.signature ?? "") + d.signature;
        else if (d.type === "input_json_delta") this.args.set(e.index, (this.args.get(e.index) ?? "") + d.partial_json);
        break;
      }
      case "content_block_stop":
        if (this.args.has(e.index)) {
          const raw = this.args.get(e.index)!;
          this.args.delete(e.index);
          try {
            this.message.content[e.index].input = raw.trim() ? JSON.parse(raw) : {};
          } catch {
            this.message.content[e.index].input = {};
            this.truncatedArgs = true; // cut off (max_tokens); stop_reason says why
          }
        }
        break;
      case "error":
        this.streamError = e.error ?? { message: "stream error" };
        break;
      case "message_delta":
        Object.assign(this.message, e.delta ?? {});
        Object.assign(this.message.usage, e.usage ?? {});
        break;
      case "message_stop":
        this.complete = !!(this.message?.stop_reason && this.args.size === 0);
        break;
    }
  }
}

export class Admission {
  readonly prefix = "/admit/" + randomBytes(24).toString("base64url");
  readonly capture = new Capture();
  used = false;
  denied = 0;
  status?: number;
  requestId?: string;
  failure?: string;
  errorBody = "";
  private server!: Server;
  private sockets = new Set<any>();
  url = "";
  private readonly upstream: URL;
  private readonly idleMs: number;
  /** The frame Carl queried (for cache-breakpoint pinning); a pre-started process gets it when it is adopted. */
  queried?: Block[];
  private upstreamRequest?: { destroy(): void };
  /** Set when the CLI tried to authenticate with an API key instead of the subscription login. */
  refusedAuth?: string;
  pinned = false;

  constructor(upstream = "https://api.anthropic.com", idleMs = 180_000, queried?: Block[]) {
    this.upstream = new URL(upstream);
    this.queried = queried;
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(this.upstream.hostname);
    // The relay forwards the login's bearer token: only Anthropic's API, or a loopback test fixture, may receive it.
    if (!(this.upstream.protocol === "https:" && this.upstream.hostname === "api.anthropic.com") && !(this.upstream.protocol === "http:" && loopback))
      throw new ClaudeCodeError(`refusing Claude upstream ${this.upstream.origin}: only https://api.anthropic.com (or a loopback test fixture) may receive the login`);
    this.idleMs = idleMs;
  }

  start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    this.server.on("connection", (s) => { this.sockets.add(s); s.on("close", () => this.sockets.delete(s)); });
    return new Promise((resolve) => this.server.listen(0, "127.0.0.1", () => {
      this.url = `http://127.0.0.1:${(this.server.address() as any).port}${this.prefix}`;
      resolve();
    }));
  }

  errorText(): string {
    try {
      const parsed = JSON.parse(this.errorBody);
      return parsed?.error?.message ?? parsed?.message ?? this.errorBody;
    } catch {
      return this.errorBody;
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method !== "POST" || url.pathname !== this.prefix + "/v1/messages" || req.headers.origin) {
      res.writeHead(404).end();
      return;
    }
    if (this.used) {
      this.denied++;
      const body = '{"type":"error","error":{"type":"invalid_request_error","message":"CARL_MODEL_ADMISSION_CONSUMED"}}';
      res.writeHead(400, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
      return;
    }
    this.used = true;
    // Subscription only: an API key (x-api-key, or a bearer that is not an OAuth token) would bill the API account.
    const auth = String(req.headers.authorization ?? "");
    const fixture = this.upstream.protocol === "http:";
    if (!fixture && (req.headers["x-api-key"] || !/^Bearer\s+sk-ant-oat/i.test(auth))) {
      this.refusedAuth = req.headers["x-api-key"] ? "x-api-key" : auth ? auth.split(/\s+/)[0] + " (not an OAuth token)" : "none";
      this.status = 403;
      const body = JSON.stringify({ type: "error", error: { type: "permission_error", message: `Carl refused to forward: Claude Code authenticated with ${this.refusedAuth}, not the subscription login` } });
      res.writeHead(403, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
      this.errorBody = body;
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let payload: Buffer = Buffer.concat(chunks);
    const pinned = pinMessageBreakpoint(payload, this.queried);
    if (pinned !== payload) { payload = pinned; this.pinned = true; }
    const headers: Record<string, any> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!["host", "connection", "content-length", "transfer-encoding", "proxy-authorization", "proxy-connection", "accept-encoding"].includes(k)) headers[k] = v;
    }
    headers["accept-encoding"] = "identity";
    headers["content-length"] = payload.length;
    await new Promise<void>((resolve) => {
      const send = this.upstream.protocol === "http:" ? httpRequest : httpsRequest;
      const up = send(
        { host: this.upstream.hostname.replace(/^\[|\]$/g, ""), port: this.upstream.port || (this.upstream.protocol === "http:" ? 80 : 443), method: "POST", path: this.upstream.pathname.replace(/\/$/, "") + "/v1/messages" + url.search, headers },
        (upRes) => {
          this.status = upRes.statusCode;
          this.requestId = (upRes.headers["request-id"] ?? upRes.headers["x-request-id"]) as string | undefined;
          const out: Record<string, any> = {};
          for (const [k, v] of Object.entries(upRes.headers)) if (!["connection", "transfer-encoding", "server", "date"].includes(k)) out[k] = v;
          out.connection = "close";
          res.writeHead(upRes.statusCode ?? 502, out);
          upRes.setEncoding("utf8");
          upRes.setTimeout(this.idleMs, () => {
            this.failure = `no upstream bytes for ${this.idleMs / 1000}s`;
            upRes.destroy();
          });
          upRes.on("data", (chunk: string) => {
            try {
              if (upRes.statusCode === 200) this.capture.feed(chunk);
              else if (this.errorBody.length < 65_536) this.errorBody += chunk;
            } catch (e) {
              this.failure = `bad upstream stream: ${(e as Error).message}`;
            }
            res.write(chunk);
          });
          upRes.on("end", () => { res.end(); resolve(); });
          upRes.on("error", (e) => { this.failure ??= e.message; res.destroy(); resolve(); });
        },
      );
      this.upstreamRequest = up;
      up.on("error", (e) => {
        this.failure = e.message;
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "api_error", message: e.message } }));
        else res.destroy();
        resolve();
      });
      up.end(payload);
    });
  }

  /** Closing also cancels the upstream request, so a stopped turn stops spending quota. */
  close(): void {
    this.upstreamRequest?.destroy();
    for (const s of this.sockets) s.destroy();
    this.server?.close();
  }
}

// ---- One model call ------------------------------------------------------------------------------------------

const NATIVE_STATUS: Record<string, number> = { rate_limit: 429, billing_error: 402, authentication_failed: 401, overloaded: 529, server_error: 503 };

export function resolveClaude(command: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  const head = command ?? env.CARL_CLAUDE_COMMAND ?? "claude";
  if (head.includes("/")) return existsSync(head) ? head : undefined;
  const home = env.HOME ?? homedir();
  const dirs = [...(env.PATH ?? "").split(delimiter), ...[".local/bin", ".claude/local", "bin", ".npm-global/bin", ".bun/bin", ".volta/bin"].map((p) => join(home, p)), "/opt/homebrew/bin", "/usr/local/bin"];
  for (const d of dirs) if (d && existsSync(join(d, head))) return join(d, head);
  return undefined;
}

function effortFor(level: string | undefined): string | undefined {
  if (!level || level === "off") return undefined;
  return ({ minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh" } as Record<string, string>)[level] ?? "medium";
}

// ---- Process launch and the warm spare ------------------------------------------------------------------------
//
// Starting `claude -p` costs about 0.8 s before it sends anything. When a reply asks for a tool, the next call is
// certain, so one process for the same request shape (model, effort, system prompt, tools, login, settings) is
// started while the tools run and adopted by that call. The key covers every input the process reads at startup;
// anything else gets a fresh process. A spare is used at most once and expires unused after SPARE_TTL_MS.

interface LaunchSpec {
  bin: string;
  workdir: string;
  env: NodeJS.ProcessEnv;
  tmpRoot?: string;
  system: string;
  tools: string;
  settings: string;
  maxOutput: string;
  model: string;
  effort?: string;
  idleMs: number;
}

interface Launched {
  child: ChildProcess;
  admission: Admission;
  tmp: string;
  bornAt: number;
  stderr: string;
  /** The adopting call's abort signal. */
  signal?: AbortSignal;
  exited: Promise<number | null>;
  next: () => Promise<any | null>;
}

const SPARE_TTL_MS = 120_000;
const MAX_SPARES = 2;
// A spare is registered as soon as its launch starts, so a call that comes before the process is up still waits for it.
const spares = new Map<string, { ready: Promise<Launched | undefined>; timer: NodeJS.Timeout; proc?: Launched }>();

function launchKey(spec: LaunchSpec, configDir: string | undefined): string {
  const { env: _env, idleMs: _idle, ...rest } = spec;
  const dirKey = configDir ? loginKey(configDir) : null;
  const envKey = spec.env.CLAUDE_CONFIG_DIR ? loginKey(spec.env.CLAUDE_CONFIG_DIR) : null;
  return createHash("sha256").update(JSON.stringify({ ...rest, configDir: dirKey, configEnv: envKey, upstream: process.env.CARL_CLAUDE_UPSTREAM ?? null })).digest("hex");
}

function killGroup(child: ChildProcess | undefined): void {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
  }
}

function dispose(proc: Launched): void {
  killGroup(proc.child);
  proc.admission.close();
  rmSync(proc.tmp, { recursive: true, force: true });
}

async function takeSpare(key: string, signal?: AbortSignal): Promise<Launched | undefined> {
  const s = spares.get(key);
  if (!s) return undefined;
  spares.delete(key);
  clearTimeout(s.timer);
  // A stop while the spare is still starting ends the wait at once; the spare is killed when it is up.
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<"aborted">((resolve) => {
    if (signal?.aborted) resolve("aborted");
    onAbort = () => resolve("aborted");
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  const proc = await Promise.race([s.ready, aborted]);
  if (onAbort) signal?.removeEventListener("abort", onAbort); // one signal spans every call of a run
  if (proc === "aborted") {
    void s.ready.then((p) => p && dispose(p));
    throw new ClaudeCodeError("aborted");
  }
  if (!proc) return undefined;
  if (proc.child.exitCode !== null || proc.child.signalCode !== null || proc.admission.used) { dispose(proc); return undefined; }
  return proc;
}

function drop(key: string): void {
  const s = spares.get(key);
  if (!s) return;
  spares.delete(key);
  clearTimeout(s.timer);
  void s.ready.then((p) => p && dispose(p));
}

/** Start a process for `key` in the background; it waits up to SPARE_TTL_MS for a call, then is killed. */
let sparesClosed = false;

function prestart(key: string, spec: LaunchSpec, log?: ClaudeCodeOptions["log"]): void {
  if (sparesClosed) return;
  drop(key);
  while (spares.size >= MAX_SPARES) drop(spares.keys().next().value!);
  const ready = launch(spec).catch((e) => { log?.("warn", "could not pre-start the next claude call", { error: (e as Error).message }); return undefined; });
  const entry: { ready: Promise<Launched | undefined>; timer: NodeJS.Timeout; proc?: Launched } = { ready, timer: undefined as unknown as NodeJS.Timeout };
  void ready.then((p) => { entry.proc = p; });
  entry.timer = setTimeout(() => { if (spares.get(key) === entry) drop(key); }, SPARE_TTL_MS);
  entry.timer.unref();
  spares.set(key, entry);
}

/** Kill every spare (tests, or a host that keeps running). */
export function disposeSpares(): void {
  for (const k of [...spares.keys()]) drop(k);
}

/** Shutdown: kill every spare and start no new ones (turns still finishing must not leave processes behind). */
export function closeSpares(): void {
  sparesClosed = true;
  disposeSpares();
}
// Shutdown: kill started spares synchronously. A launch still in progress cannot be awaited here; that process
// loses its stdin and its loopback relay with this process and exits on its own.
process.once("exit", () => {
  for (const s of spares.values()) {
    killGroup(s.proc?.child);
    if (s.proc) rmSync(s.proc.tmp, { recursive: true, force: true });
  }
});

/** Remove per-call folders a killed process left behind (each holds a copy of a system prompt). Only folders
 *  older than an hour go, so a folder another live Carl process is using is never touched. */
export function sweepCallFolders(tmpRoot: string): number {
  let removed = 0;
  try {
    for (const name of readdirSync(tmpRoot)) {
      if (!name.startsWith("carl-claude-")) continue;
      const p = join(tmpRoot, name);
      try {
        if (Date.now() - statSync(p).mtimeMs > 3_600_000) { rmSync(p, { recursive: true, force: true }); removed++; }
      } catch {}
    }
  } catch {}
  return removed;
}

/** Number of pre-started processes waiting (tests and status). */
export function spareCount(): number {
  return spares.size;
}

async function launch(spec: LaunchSpec, signal?: AbortSignal): Promise<Launched> {
  const tmp = mkdtempSync(join(spec.tmpRoot ?? tmpdir(), "carl-claude-"));
  // CARL_CLAUDE_UPSTREAM exists for loopback test fixtures only (the Admission constructor refuses anything else but HTTPS).
  let admission: Admission | undefined;
  try {
    admission = new Admission(process.env.CARL_CLAUDE_UPSTREAM ?? "https://api.anthropic.com", spec.idleMs);
    writeFileSync(join(tmp, "tools.json"), spec.tools, { mode: 0o600 });
    writeFileSync(join(tmp, "system.md"), spec.system, { mode: 0o600 });
    writeFileSync(join(tmp, "settings.json"), spec.settings, { mode: 0o600 });
    await admission.start();
    const env = { ...spec.env, CLAUDE_CODE_MAX_OUTPUT_TOKENS: spec.maxOutput, ANTHROPIC_BASE_URL: admission.url };
    const mcp = { mcpServers: { carl: { command: process.execPath, args: [INERT_MCP, join(tmp, "tools.json")] } } };
    const args = [
      "-p", "--model", spec.model,
      "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--tools", "", "--system-prompt-file", join(tmp, "system.md"), "--settings", join(tmp, "settings.json"),
      "--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands", "--max-turns", "1",
      "--permission-mode", "dontAsk", "--no-session-persistence", "--mcp-config", JSON.stringify(mcp),
      ...(spec.effort ? ["--effort", spec.effort] : []),
    ];
    // Claude Code's auto-updater rewrites the binary in place; a spawn that lands mid-write fails with
    // ENOEXEC/ETXTBSY/ENOENT. Wait for the write to finish (bounded) instead of failing the turn.
    let child: ChildProcess;
    for (let waited = 0; ; waited += 500) {
      // spawn() throws synchronously for some failures (ENOEXEC while the binary is being rewritten) and reports
      // others as an "error" event; both take the same bounded retry.
      let c: ChildProcess | undefined;
      let outcome: NodeJS.ErrnoException | null;
      try {
        c = spawn(spec.bin, args, { cwd: spec.workdir, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
        const started = c;
        outcome = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
          started.once("spawn", () => resolve(null));
          started.once("error", (e) => resolve(e));
        });
      } catch (e) {
        outcome = e as NodeJS.ErrnoException;
      }
      if (!outcome && c) { child = c; break; }
      outcome ??= Object.assign(new Error("spawn failed"), { code: "EUNKNOWN" });
      if (!["ENOEXEC", "ETXTBSY", "ENOENT", "EACCES"].includes(outcome.code ?? "") || waited >= 15_000 || signal?.aborted)
        throw new ClaudeCodeError(`could not start claude (${outcome.code ?? "error"}): ${outcome.message}`, 503);
      await new Promise((r) => setTimeout(r, 500));
    }
    const proc: Launched = { child, admission, tmp, bornAt: Date.now(), stderr: "", signal, exited: undefined as any, next: undefined as any };
    // A CLI that exits early turns our stdin writes into EPIPE; the exit is reported through the result path.
    child.stdin!.on("error", () => {});
    child.stderr!.on("data", (b) => { if (proc.stderr.length < 8_000) proc.stderr += b; });
    proc.exited = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
    const spawnError = new Promise<never>((_, reject) => child.on("error", (e) => reject(new ClaudeCodeError(`claude process error: ${e.message}`, 503))));
    spawnError.catch(() => {});
    // Output is queued from the start: a pre-started process may print before a call adopts it.
    const lines = createInterface({ input: child.stdout! });
    const queue: any[] = [];
    let waiter: (() => void) | undefined;
    let ended = false;
    lines.on("line", (line) => {
      if (!line.trim()) return;
      try {
        queue.push(JSON.parse(line));
      } catch {
        queue.push({ type: "__invalid", line: line.slice(0, 300) });
      }
      waiter?.();
    });
    lines.on("close", () => { ended = true; waiter?.(); });
    proc.next = async (): Promise<any | null> => {
      const deadline = Date.now() + spec.idleMs;
      while (!queue.length) {
        if (ended) return null;
        if (proc.signal?.aborted) throw new ClaudeCodeError("aborted");
        if (Date.now() > deadline) throw new ClaudeCodeError(`Claude Code sent nothing for ${spec.idleMs / 1000}s`);
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            new Promise<void>((r) => {
              const done = () => { if (waiter === done) waiter = undefined; clearTimeout(timer); r(); };
              waiter = done;
              timer = setTimeout(done, 250);
              timer.unref();
            }),
            spawnError,
          ]);
        } finally {
          clearTimeout(timer);
          waiter = undefined;
        }
      }
      const e = queue.shift();
      if (e.type === "__invalid") throw new ClaudeCodeError(`Claude Code printed non-JSON output: ${JSON.stringify(e.line)}`);
      return e;
    };
    return proc;
  } catch (e) {
    admission?.close();
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

export function streamClaude(model: Model<any>, context: TranscriptContext, options: SimpleStreamOptions | undefined, opts: ClaudeCodeOptions): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const route = CLAUDE_MODELS.find((m) => m.id === model.id);
  const partial: AssistantMessage = {
    role: "assistant",
    content: [],
    api: API,
    provider: PROVIDER,
    model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "pending" as any,
    timestamp: Date.now(),
  };
  const fail = (reason: "error" | "aborted", message: string) => {
    const err = { ...partial, stopReason: reason, errorMessage: message, timestamp: Date.now() } as AssistantMessage;
    stream.push({ type: "error", reason, error: err });
    stream.end(err);
  };
  queueMicrotask(async () => {
   try {
    const configured = opts.configDirs?.() ?? [];
    const seen = new Set<string>();
    const all: (string | undefined)[] = [];
    for (const d of configured.length ? configured : [undefined]) {
      const k = loginKey(d);
      if (seen.has(k)) continue;
      seen.add(k);
      all.push(d);
    }
    // Logins cooling down after a refusal go last, so a limited login is not hit on every call.
    const now = Date.now();
    const dirs = [
      ...all.filter((d) => (loginCooldown.get(loginKey(d))?.until ?? 0) <= now),
      ...all.filter((d) => (loginCooldown.get(loginKey(d))?.until ?? 0) > now),
    ];
    const streamState = { started: false };
    let lastError: ClaudeCodeError | undefined;
    let quotaError: ClaudeCodeError | undefined;
    let allAccountRefusals = true;
    for (let i = 0; i < dirs.length; i++) {
      const key = loginKey(dirs[i]);
      const callStartedAt = Date.now();
      try {
        try {
          await attempt(model, route, context, options, opts, dirs[i], partial, stream, false, streamState);
        } catch (e) {
          // Thinking signatures are bound to the login that produced them; after a switch, replay without them.
          if (!(e instanceof ClaudeCodeError && e.status === 400 && /signature/i.test(e.message)) || partial.content.length) throw e;
          opts.log?.("warn", "claude rejected replayed thinking signatures; retrying without them", { configDir: key });
          await attempt(model, route, context, options, opts, dirs[i], partial, stream, true, streamState);
        }
        // Only clear a cooldown that predates this call; a concurrent call that just hit a limit wins.
        const existing = loginCooldown.get(key);
        if (existing && existing.setAt < callStartedAt) loginCooldown.delete(key);
        return;
      } catch (e) {
        const err = e instanceof ClaudeCodeError ? e : new ClaudeCodeError((e as Error).message);
        lastError = err;
        if (options?.signal?.aborted) return fail("aborted", "Request was aborted");
        // Only an account-level refusal before any output may move to the next login.
        const accountRefusal = isAccountRefusal(err);
        if (!accountRefusal) allAccountRefusals = false;
        if (accountRefusal) {
          // An org that disallows OAuth matches PLAN_REFUSED, so cooldownMs() benches that login for 6 h (not fallbackMs).
          const isAuth = err.status === 401 || isAuthRefusalText(err.message);
          if (!isAuth && !quotaError) quotaError = err;
          const fallbackMs = isAuth ? 5 * 60_000 : 15 * 60_000;
          const setAt = Date.now();
          const waitMs = Math.min(Math.max(cooldownMs(err.message, setAt, fallbackMs), 60_000), 6 * 3_600_000);
          loginCooldown.set(key, { until: setAt + waitMs, setAt });
        }
        if (!accountRefusal || partial.content.length || i === dirs.length - 1) break;
        opts.log?.("warn", "claude login refused before output; trying the next one", {
          status: err.status, configDir: key, nextConfigDir: loginKey(dirs[i + 1]),
        });
      }
    }
    if (dirs.length > 1 && allAccountRefusals && !partial.content.length) {
      const checkNow = Date.now();
      const earliest = Math.min(...dirs.map((d) => loginCooldown.get(loginKey(d))?.until ?? Infinity).filter((t) => t > checkNow));
      const detail = quotaError?.message ?? lastError?.message ?? "Claude call failed";
      if (Number.isFinite(earliest)) {
        const mins = Math.max(1, Math.ceil((earliest - checkNow) / 60_000));
        return fail("error", `All ${dirs.length} Claude logins refused (next login resets in ${mins}m): ${detail}`);
      }
      return fail("error", detail);
    }
    fail("error", lastError?.message ?? "Claude call failed");
   } catch (e) {
    fail("error", `Claude route failed before the call: ${(e as Error).message}`);
   }
  });
  return stream;
}

/** One call; a pre-started process that fails before reaching the API is replaced by a fresh one, once. */
async function attempt(...args: Parameters<typeof attemptOnce>): Promise<void> {
  try {
    await attemptOnce(...args);
  } catch (e) {
    if (!(e as any)?.coldRetry) throw e;
    args[4].log?.("warn", "a pre-started claude process failed before its request; retrying with a fresh one", { error: (e as Error).message });
    args[10] = false;
    await attemptOnce(...args);
  }
}

async function attemptOnce(
  model: Model<any>,
  route: (typeof CLAUDE_MODELS)[number] | undefined,
  context: TranscriptContext,
  options: SimpleStreamOptions | undefined,
  opts: ClaudeCodeOptions,
  configDir: string | undefined,
  partial: AssistantMessage,
  stream: AssistantMessageEventStream,
  dropThinking: boolean,
  streamState: { started: boolean },
  allowSpare = true,
): Promise<void> {
  const signal = options?.signal;
  const sigTag = signatureTag(configDir, model.id);
  const { system, frames, tools, toolNames } = buildFrames(context, dropThinking, sigTag);
  const realName = (wire: unknown) => { const n = String(wire).replace(PREFIX, ""); return toolNames.get(n) ?? n; };
  const env: NodeJS.ProcessEnv = { ...process.env };
  // The Claude route is the subscription login. API keys or other backends in the environment would silently
  // turn it into paid API use; they are removed for the child, and the removal is logged by name.
  const removed = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_FOUNDRY_API_KEY", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_EXTRA_BODY", "CLAUDE_CODE_EFFORT_LEVEL"].filter((k) => env[k]);
  for (const k of removed) delete env[k];
  if (removed.some((k) => !k.startsWith("CLAUDE_CODE_E"))) opts.log?.("warn", "claude route ignores API-key/backend overrides from the environment", { removed });
  // Claude Code's auto-updater reinstalls the package in place (an npm reinstall of ~250 MB, seen taking over
  // 5 s); during the swap the binary does not exist.
  // Only a CLI that was installed at startup (opts.command) is waited for; a missing install fails at once.
  let bin = resolveClaude(opts.command, env);
  for (let waited = 0; !bin && opts.command && waited < 30_000 && !signal?.aborted; waited += 500) {
    await new Promise((r) => setTimeout(r, 500));
    bin = resolveClaude(opts.command, env);
  }
  if (!bin) throw new ClaudeCodeError("Claude Code is not installed (no `claude` on PATH). Install it with `npm install -g @anthropic-ai/claude-code`, then run `claude auth login`.", 503);
  // The default login (~/.claude) lives in the keychain under a name that changes when CLAUDE_CONFIG_DIR is set,
  // so the default account is selected by unsetting it, never by naming ~/.claude.
  const defaultDir = join(env.HOME ?? homedir(), ".claude");
  if (configDir && configDir.replace(/\/+$/, "") !== defaultDir) env.CLAUDE_CONFIG_DIR = configDir;
  else if (configDir) delete env.CLAUDE_CONFIG_DIR;
  Object.assign(env, {
    ENABLE_TOOL_SEARCH: "false",
    CLAUDE_CODE_MAX_RETRIES: "0",
    DISABLE_AUTO_COMPACT: "1",
    DISABLE_COMPACT: "1",
    CLAUDE_CODE_TOTAL_TOKENS_REMINDER: "off",
    // No usage metrics, error reports, surveys, update checks or other nonessential traffic from the CLI (src/privacy.ts).
    ...CLAUDE_PRIVATE_ENV,
    // The relay is on loopback: never send it through a proxy.
    NO_PROXY: [env.NO_PROXY, "127.0.0.1", "localhost"].filter(Boolean).join(","),
    no_proxy: [env.no_proxy, "127.0.0.1", "localhost"].filter(Boolean).join(","),
  });

  const body: Record<string, any> = {
    tools: tools.map((t) => ({ name: PREFIX + t.name, description: t.description, input_schema: t.inputSchema })),
  };
  const effort = effortFor(options?.reasoning);
  if (!effort) {
    if (route && !route.mandatoryThinking) {
      body.thinking = { type: "disabled" };
      body.context_management = { edits: [] };
    }
  } else {
    if (!route || route.adaptive) body.thinking = { type: "adaptive" };
    body.output_config = { effort };
  }
  if (options?.maxTokens) body.max_tokens = options.maxTokens;
  const workdir = opts.workdir ?? defaultWorkdir();
  mkdirSync(workdir, { recursive: true, mode: 0o700 });
  if (opts.tmpRoot) mkdirSync(opts.tmpRoot, { recursive: true, mode: 0o700 });
  const spec: LaunchSpec = {
    bin, workdir, env, tmpRoot: opts.tmpRoot,
    system, tools: JSON.stringify(tools), settings: JSON.stringify({ env: { CLAUDE_CODE_EXTRA_BODY: JSON.stringify(body) } }),
    maxOutput: String(body.max_tokens ?? route?.maxTokens ?? model.maxTokens ?? 32_000),
    model: route?.native ?? model.id, effort, idleMs: opts.idleTimeoutMs ?? 180_000,
  };
  const key = launchKey(spec, configDir);
  if (signal?.aborted) throw new ClaudeCodeError("aborted");
  // A process started ahead of time for exactly this request shape skips the CLI's startup (~0.8 s per call).
  const warm = allowSpare ? await takeSpare(key, signal) : undefined;
  let proc: Launched;
  try {
    proc = warm ?? (await launch(spec, signal));
  } catch (e) {
    throw e instanceof ClaudeCodeError ? e : new ClaudeCodeError((e as Error).message, 503);
  }
  if (warm) opts.log?.("info", "claude call used a pre-started process", { ageMs: Date.now() - warm.bornAt });
  const { admission, tmp } = proc;
  admission.queried = frames[frames.length - 1]?.message.content;
  proc.signal = signal;
  const child = proc.child;
  const kill = () => killGroup(child);
  const onAbort = () => { kill(); admission.close(); };
  signal?.addEventListener("abort", onAbort, { once: true });
  let prewarmed = false;
  const prewarm = () => {
    if (prewarmed || signal?.aborted) return;
    prewarmed = true;
    prestart(key, spec, opts.log);
  };
  try {
    if (signal?.aborted) throw new ClaudeCodeError("aborted");
    const { next, exited } = proc;
    const stderr = () => proc.stderr;

    // Replay history: every user frame but the last is recorded without a model call (a zero-turn result).
    for (let i = 0; i < frames.length; i++) {
      const replay = frames[i].type === "user" && i < frames.length - 1;
      const frame = replay ? { ...frames[i], shouldQuery: false } : frames[i];
      child.stdin!.write(JSON.stringify(frame) + "\n");
      if (replay) {
        for (;;) {
          const ack = await next();
          if (!ack) throw new ClaudeCodeError(`Claude Code exited during history replay${stderr() ? `: ${stderr().trim().slice(-300)}` : ""}`);
          if (ack.type === "result") {
            if (ack.num_turns !== 0 || ack.is_error) throw new ClaudeCodeError("Claude Code did not accept the history replay (expected a zero-turn acknowledgment)");
            break;
          }
        }
      }
    }
    child.stdin!.end();

    // Stream the answer.
    let started = false;
    const indexMap = new Map<number, number>(); // native block index -> Pi content index
    const toolArgs = new Map<number, string>();
    let nativeError: { code?: string; text: string } | undefined;
    let result: any;
    for (;;) {
      const e = await next();
      if (!e) break;
      if (e.type === "result") { result = e; continue; }
      if (e.type === "assistant" && (e.error || e.message?.error)) {
        const text = (e.message?.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
        nativeError = { code: e.error ?? e.message?.error, text: text || String(e.error ?? e.message?.error) };
        continue;
      }
      if (e.type !== "stream_event") continue;
      const ev = e.event;
      await options?.onProviderStreamEvent?.(ev, model);
      if (ev.type === "message_start") {
        started = true;
        if (!streamState.started) {
          streamState.started = true;
          stream.push({ type: "start", partial: { ...partial } });
        }
      }
      if (!started) continue;
      if (ev.type === "content_block_start") {
        const b = ev.content_block;
        const idx = partial.content.length;
        indexMap.set(ev.index, idx);
        if (b.type === "text") {
          partial.content.push({ type: "text", text: "" });
          stream.push({ type: "text_start", contentIndex: idx, partial: { ...partial } });
        } else if (b.type === "thinking" || b.type === "redacted_thinking") {
          partial.content.push({ type: "thinking", thinking: "", ...(b.type === "redacted_thinking" ? { redacted: true, thinkingSignature: sigTag + b.data } : {}) });
          stream.push({ type: "thinking_start", contentIndex: idx, partial: { ...partial } });
        } else if (b.type === "tool_use") {
          prewarm(); // a tool round means another call follows: start its process while the tools run
          partial.content.push({ type: "toolCall", id: b.id, name: realName(b.name), arguments: {} });
          stream.push({ type: "toolcall_start", contentIndex: idx, partial: { ...partial } });
        } else {
          indexMap.delete(ev.index);
        }
      } else if (ev.type === "content_block_delta") {
        const idx = indexMap.get(ev.index);
        if (idx === undefined) continue;
        const block: any = partial.content[idx];
        const d = ev.delta;
        if (d.type === "text_delta") {
          block.text += d.text;
          stream.push({ type: "text_delta", contentIndex: idx, delta: d.text, partial: { ...partial } });
        } else if (d.type === "thinking_delta") {
          block.thinking += d.thinking;
          stream.push({ type: "thinking_delta", contentIndex: idx, delta: d.thinking, partial: { ...partial } });
        } else if (d.type === "signature_delta") {
          block.thinkingSignature = (block.thinkingSignature ?? "") + d.signature;
        } else if (d.type === "input_json_delta") {
          toolArgs.set(ev.index, (toolArgs.get(ev.index) ?? "") + d.partial_json);
          stream.push({ type: "toolcall_delta", contentIndex: idx, delta: d.partial_json, partial: { ...partial } });
        }
      } else if (ev.type === "content_block_stop") {
        const idx = indexMap.get(ev.index);
        if (idx === undefined) continue;
        const block: any = partial.content[idx];
        if (block.type === "text") stream.push({ type: "text_end", contentIndex: idx, content: block.text, partial: { ...partial } });
        else if (block.type === "thinking") stream.push({ type: "thinking_end", contentIndex: idx, content: block.thinking, partial: { ...partial } });
        else if (block.type === "toolCall") {
          const raw = toolArgs.get(ev.index) ?? "";
          try { block.arguments = raw.trim() ? JSON.parse(raw) : {}; } catch { block.arguments = {}; }
          stream.push({ type: "toolcall_end", contentIndex: idx, toolCall: block, partial: { ...partial } });
        }
      }
    }
    const code = await exited;
    if (signal?.aborted) throw new ClaudeCodeError("aborted");

    if (admission.refusedAuth) throw new ClaudeCodeError(`Claude Code authenticated with ${admission.refusedAuth} instead of the subscription login${configDir ? ` (${configDir})` : ""}; Carl refused to forward it so nothing is billed to an API account. Run \`claude auth login\` with the subscription.`, 401);
    if (admission.used && (admission.status !== 200 || !admission.capture.complete)) {
      const se = admission.capture.streamError;
      const why = admission.errorText() || (se ? `${se.type ?? "error"}: ${se.message ?? ""}` : "") || admission.failure || (admission.capture.complete ? "" : "the response stream ended early");
      const streamStatus = se?.type === "overloaded_error" ? 529 : se?.type === "rate_limit_error" ? 429 : se?.type === "api_error" ? 500 : undefined;
      const status = admission.status && admission.status >= 400 ? admission.status : streamStatus ?? (nativeError?.code ? NATIVE_STATUS[nativeError.code] : undefined);
      throw new ClaudeCodeError(`Claude upstream error${admission.status ? ` (HTTP ${admission.status})` : ""}: ${why}`.trim(), status);
    }
    if (!admission.used) {
      if (nativeError?.code === "authentication_failed") throw new ClaudeCodeError(`Claude Code is not logged in${configDir ? ` for ${configDir}` : ""}: run \`claude auth login\` (${nativeError.text})`, 401);
      if (nativeError) throw new ClaudeCodeError(`Claude Code error: ${nativeError.text}`, nativeError.code ? NATIVE_STATUS[nativeError.code] : undefined);
      throw new ClaudeCodeError(`Claude Code made no model request (exit ${code})${stderr() ? `: ${stderr().trim().slice(-300)}` : ""}`);
    }

    // The relay's capture of the one upstream response is authoritative.
    const msg = admission.capture.message;
    const content: AssistantMessage["content"] = [];
    for (const b of msg.content ?? []) {
      if (b.type === "text") content.push({ type: "text", text: b.text ?? "" });
      else if (b.type === "thinking") content.push({ type: "thinking", thinking: b.thinking ?? "", thinkingSignature: b.signature ? sigTag + b.signature : undefined });
      else if (b.type === "redacted_thinking") content.push({ type: "thinking", thinking: "", redacted: true, thinkingSignature: sigTag + b.data });
      else if (b.type === "tool_use") content.push({ type: "toolCall", id: b.id, name: realName(b.name), arguments: b.input ?? {} });
    }
    const u = msg.usage ?? {};
    const usage = {
      input: u.input_tokens ?? 0,
      output: u.output_tokens ?? 0,
      cacheRead: u.cache_read_input_tokens ?? 0,
      cacheWrite: u.cache_creation_input_tokens ?? 0,
      totalTokens: (u.input_tokens ?? 0) + (u.output_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const stop = msg.stop_reason;
    const final: AssistantMessage = {
      ...partial,
      content,
      usage,
      responseId: msg.id,
      stopReason: stop === "tool_use" ? "toolUse" : stop === "max_tokens" || stop === "model_context_window_exceeded" ? "length" : "stop",
      timestamp: Date.now(),
    } as AssistantMessage;
    if (stop === "refusal") {
      const reason = msg.stop_details?.explanation || msg.stop_details?.category || "no reason given";
      final.content = content.filter((c) => c.type !== "toolCall");
      final.stopReason = "error";
      final.errorMessage = `Claude declined: ${reason}`;
      stream.push({ type: "error", reason: "error", error: final });
      stream.end(final);
      return;
    }
    if (!streamState.started) {
      streamState.started = true;
      stream.push({ type: "start", partial: { ...partial } });
    }
    void result;
    stream.push({ type: "done", reason: final.stopReason as "stop" | "length" | "toolUse", message: final });
    stream.end(final);
  } catch (e) {
    if (warm && !admission.used && !partial.content.length && !signal?.aborted && !(e instanceof ClaudeCodeError && isAccountRefusal(e)))
      throw Object.assign(e instanceof ClaudeCodeError ? e : new ClaudeCodeError((e as Error).message), { coldRetry: true });
    throw e;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    kill();
    admission.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}
