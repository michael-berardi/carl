// Native zero-dependency stdio MCP client + codemode tool (scripts run in their own locked-down process, src/codemode.ts).
// Reads CARL_HOME/mcp.json, spawns stdio servers (sandboxed unless listed in trustedMcp),
// discovers tools with readOnlyHint annotations, and exposes them directly (`mcp__<server>__<tool>`)
// or through a sandboxed `codemode` tool whose nested calls pass through Carl's guard.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { runCodemode } from "./codemode.ts";
import { defineTool, type ToolDefinition, type ToolResult } from "./tool-types.ts";

export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  exposure?: "direct" | "codemode";
}

export interface LoadedMcpServer {
  name: string;
  config: McpServerConfig;
}

export function loadMcpConfigFile(filePath: string): LoadedMcpServer[] {
  if (!existsSync(filePath)) return [];
  const raw = JSON.parse(readFileSync(filePath, "utf8")) as any;
  const map = raw?.mcpServers && typeof raw.mcpServers === "object" ? raw.mcpServers : {};
  const out: LoadedMcpServer[] = [];
  for (const [name, config] of Object.entries(map as Record<string, any>)) {
    if (!config || typeof config !== "object") continue;
    out.push({ name, config: { ...config } });
  }
  return out;
}

/** What every tool name of a server starts with (the guard recognises trusted servers by the same rule). */
export function mcpToolPrefix(server: string): string {
  return `mcp__${server.replace(/[^A-Za-z0-9_]/g, "_")}__`;
}

const MAX_TOOL_NAME = 64;
/** The longest message a server may send: one that never ends must not take all of Carl's memory. */
export const MAX_MESSAGE_CHARS = 32 * 1024 * 1024;

/** Signal a server and what it started: `npx`, `uvx` and shell wrappers run the real server as a child of their own. */
function signalServer(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (child.pid && process.platform !== "win32") process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch { /* it has gone */ }
}

/** Call `onLine` for each line of a stream; `onOverflow` (once, and nothing after it) when a line grows past `max`. */
function readLines(stream: NodeJS.ReadableStream, onLine: (line: string) => void, max: number, onOverflow: () => void): void {
  const decoder = new StringDecoder("utf8");
  let held: string[] = [];
  let size = 0;
  let over = false;
  stream.on("data", (chunk: Buffer) => {
    if (over) return;
    const text = decoder.write(chunk);
    let from = 0;
    for (let nl; (nl = text.indexOf("\n", from)) >= 0; from = nl + 1) {
      const end = text.slice(from, nl);
      const line = held.length ? held.join("") + end : end;
      held = [];
      size = 0;
      onLine(line);
    }
    if (from >= text.length) return;
    held.push(from ? text.slice(from) : text);
    size += text.length - from;
    if (size > max) { over = true; held = []; onOverflow(); }
  });
}

/**
 * The name a model calls an MCP tool by. Providers accept only letters, digits, "_" and "-", at most 64 of them, and refuse
 * the whole request over one bad name. The "mcp__<server>__" prefix is never shortened: the guard knows a trusted server by it.
 */
export function wireToolName(prefix: string, remoteName: string, taken: ReadonlySet<string> = new Set()): string {
  const clean = remoteName.replace(/[^A-Za-z0-9_-]/g, "_") || "tool";
  const plain = `${prefix}${clean}`;
  if (plain.length <= MAX_TOOL_NAME && !taken.has(plain)) return plain;
  const hash = createHash("sha256").update(remoteName).digest("hex").slice(0, 8);
  return `${prefix}${clean.slice(0, Math.max(0, MAX_TOOL_NAME - prefix.length - hash.length - 1))}_${hash}`;
}

/** A tool's arguments as a script author would write them: `{query: string, limit?: integer}`. */
function argsHint(schema: any): string {
  const props = schema?.properties && typeof schema.properties === "object" ? Object.entries<any>(schema.properties) : [];
  if (!props.length) return "{}";
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const type = (p: any) => Array.isArray(p?.enum) && p.enum.length <= 12 ? p.enum.map((x: unknown) => JSON.stringify(x)).join("|") : typeof p?.type === "string" ? p.type : "any";
  return `{${props.slice(0, 20).map(([k, p]) => `${k}${required.has(k) ? "" : "?"}: ${type(p)}`).join(", ")}}`;
}

interface DiscoveredTool {
  server: string;
  remoteName: string;
  wireName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; [k: string]: unknown };
  exposure: "direct" | "codemode";
}

class StdioMcpConnection {
  readonly name: string;
  private readonly cfg: McpServerConfig;
  private child?: ChildProcess;
  private seq = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private closed = false;
  /** Set once a running server's process has ended: the next call starts it again. */
  private dead = false;
  private starting?: Promise<unknown>;
  private stderr = "";

  constructor(name: string, cfg: McpServerConfig) {
    this.name = name;
    this.cfg = cfg;
  }

  async start(): Promise<DiscoveredTool[]> {
    if (!this.cfg.command) return [];
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries({ ...process.env, ...(this.cfg.env || {}) })) {
      if (v !== undefined) env[k] = v;
    }
    const child = spawn(this.cfg.command, this.cfg.args || [], {
      cwd: this.cfg.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32", // a process group of its own, so that all of it can be ended
    });
    this.child = child;
    this.dead = false;
    this.stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (d: string) => { this.stderr = (this.stderr + d).slice(-4000); });
    // A write to a server that has gone raises EPIPE here; unheard it would end the gateway. Its exit fails the calls.
    child.stdin?.on("error", () => {});

    readLines(child.stdout!, (line) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("{")) return;
      let msg: any;
      try { msg = JSON.parse(trimmed); } catch { return; }
      if (msg.id === undefined) return;
      if (typeof msg.method === "string") {
        // The server asks us something. Its ids are its own: matched against ours, one would answer a call of ours.
        this.write(msg.method === "ping" ? { jsonrpc: "2.0", id: msg.id, result: {} }
          : { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Carl does not support ${msg.method}` } });
        return;
      }
      const p = this.pending.get(Number(msg.id));
      if (!p) return;
      this.pending.delete(Number(msg.id));
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    }, MAX_MESSAGE_CHARS, () => {
      if (this.child === child) this.failAll(new Error(`MCP server "${this.name}" sent a message over ${MAX_MESSAGE_CHARS / 1024 / 1024} MB; it was stopped`));
      signalServer(child, "SIGKILL");
    });

    // Kept for the child's whole life: a signal that cannot be delivered raises "error" too, and unheard it ends the gateway.
    child.on("error", (err) => { if (this.child === child) { this.dead = true; this.failAll(err); } });
    child.once("exit", (code) => {
      // Whatever it left running serves nobody now.
      signalServer(child, "SIGTERM");
      setTimeout(() => signalServer(child, "SIGKILL"), 500).unref();
      if (this.child !== child) return; // an earlier process of this server: the one running now is not affected
      this.dead = true;
      if (!this.closed) this.failAll(new Error(`MCP server "${this.name}" exited (${code})${this.stderr ? `: ${this.stderr.trim().slice(-200)}` : ""}`));
    });

    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "carl", version: "1.0.0" },
    }, 15_000);
    this.notify("notifications/initialized", {});

    const tools: any[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const listed = await this.request("tools/list", cursor ? { cursor } : {}, 15_000);
      if (Array.isArray(listed?.tools)) tools.push(...listed.tools);
      cursor = typeof listed?.nextCursor === "string" && listed.nextCursor ? listed.nextCursor : undefined;
      if (!cursor) break;
    }
    const prefix = mcpToolPrefix(this.name);
    const exposure = this.cfg.exposure === "codemode" ? "codemode" : "direct";
    const taken = new Set<string>();
    return tools
      .filter((t: any) => typeof t?.name === "string" && t.name)
      .map((t: any) => {
        const wireName = wireToolName(prefix, t.name, taken);
        taken.add(wireName);
        return {
          server: this.name,
          remoteName: t.name,
          wireName,
          description: String(t.description || ""),
          inputSchema: (t.inputSchema && typeof t.inputSchema === "object") ? t.inputSchema : { type: "object", properties: {} },
          annotations: t.annotations,
          exposure,
        };
      });
  }

  private write(message: unknown): void {
    if (this.child?.stdin?.writable) this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  private notify(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  private request(method: string, params: unknown, timeoutMs = 60_000, signal?: AbortSignal): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      if (this.dead || !this.child?.stdin?.writable) return reject(new Error(`MCP server "${this.name}" is not running`));
      const give = (why: string) => {
        this.pending.delete(id);
        done();
        this.notify("notifications/cancelled", { requestId: id, reason: why });
        reject(new Error(why));
      };
      const onAbort = () => give(`MCP "${this.name}" ${method} stopped`);
      const timer = setTimeout(() => give(`MCP "${this.name}" ${method} timed out after ${timeoutMs}ms`), timeoutMs);
      const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
      timer.unref?.();
      this.pending.set(id, { resolve: (v) => { done(); resolve(v); }, reject: (e) => { done(); reject(e); }, timer });
      signal?.addEventListener("abort", onAbort, { once: true });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  async callTool(remoteName: string, args: Record<string, unknown>, signal?: AbortSignal, timeoutMs = 120_000): Promise<ToolResult> {
    if (signal?.aborted) throw new Error("stopped");
    // Every call waits for a restart under way, not only the one that began it: the server answers nothing before its handshake.
    if (this.dead && !this.closed) this.starting ??= this.start()
      .catch((e: Error) => { this.dead = true; if (this.child) signalServer(this.child, "SIGKILL"); throw e; }) // half-started: the next call tries afresh
      .finally(() => { this.starting = undefined; });
    if (this.starting) await this.starting;
    const res = await this.request("tools/call", { name: remoteName, arguments: args || {} }, timeoutMs, signal);
    const blocks = Array.isArray(res?.content) ? res.content : [];
    const content = blocks.length
      ? blocks.map((b: any) => {
          if (b?.type === "image" && b.data) return { type: "image" as const, data: String(b.data), mimeType: String(b.mimeType || "image/png") };
          return { type: "text" as const, text: typeof b?.text === "string" ? b.text : JSON.stringify(b) };
        })
      : [{ type: "text" as const, text: typeof res === "string" ? res : JSON.stringify(res ?? "") }];
    return { content, isError: Boolean(res?.isError) };
  }

  private failAll(err: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.failAll(new Error(`MCP server "${this.name}" closed`));
    if (!this.child) return;
    const child = this.child;
    this.child = undefined;
    if (this.dead) return; // already gone (or never started): there is no exit to wait for
    try { child.stdin?.end(); } catch {}
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      child.once("exit", done);
      signalServer(child, "SIGTERM");
      const t = setTimeout(() => {
        signalServer(child, "SIGKILL");
        done();
      }, 1500);
      t.unref?.();
    });
  }
}

export class McpHub {
  private readonly connections = new Map<string, StdioMcpConnection>();
  private readonly discovered: DiscoveredTool[] = [];

  async start(
    servers: LoadedMcpServer[],
    onWarn: (msg: string, data?: Record<string, unknown>) => void = () => {},
  ): Promise<void> {
    // Tools are known by their server's name with punctuation folded to "_". Two servers that fold to one name would share
    // tool names, and with them the guard's answer to "is this server trusted?".
    const owner = new Map<string, string>();
    const usable = servers.filter(({ name }) => {
      const prefix = mcpToolPrefix(name);
      // ...and neither may start with the other's prefix: "a" and "a__b" both own "mcp__a__b__tool".
      const other = [...owner].find(([p]) => p.startsWith(prefix) || prefix.startsWith(p))?.[1];
      if (other !== undefined) onWarn("MCP server skipped: its name cannot be told apart from another's", { server: name, other });
      else if (prefix.length > MAX_TOOL_NAME - 16) onWarn("MCP server skipped: its name is too long", { server: name });
      else { owner.set(prefix, name); return true; }
      return false;
    });
    await Promise.all(usable.map(async ({ name, config }) => {
      const conn = new StdioMcpConnection(name, config);
      try {
        const tools = await conn.start();
        this.connections.set(name, conn);
        this.discovered.push(...tools);
      } catch (err) {
        onWarn("MCP server failed to start", { server: name, error: (err as Error).message });
        await conn.close().catch(() => {});
      }
    }));
  }

  /** All discovered MCP tools (for annotation caching and guard checks). */
  allTools(): DiscoveredTool[] {
    return [...this.discovered];
  }

  /** Deferred direct MCP tools (when >12 direct tools are deferred behind tool_search + mcp_call). */
  private deferredDirectTools(): DiscoveredTool[] {
    const direct = this.discovered.filter((t) => t.exposure !== "codemode");
    return direct.length > 12 ? direct : [];
  }

  /** Resolve a recognized deferred MCP tool by wireName, "server/name", or unambiguous bare remoteName. */
  resolveDeferredTool(rawName: string): DiscoveredTool | undefined {
    const name = String(rawName ?? "").trim();
    if (!name) return undefined;
    const direct = this.deferredDirectTools();
    if (!direct.length) return undefined;
    for (const t of direct) {
      if (t.wireName === name || `${t.server}/${t.remoteName}` === name) return t;
    }
    const bare = direct.filter((t) => t.remoteName === name);
    return bare.length === 1 ? bare[0] : undefined;
  }

  /** Invoke a deferred MCP tool through the optional nested guard check. */
  async callDeferredTool(
    rawName: string,
    args: Record<string, unknown> | undefined,
    signal?: AbortSignal,
    checkNestedCall?: (toolName: string, input: Record<string, unknown>) => Promise<{ block?: boolean; reason?: string; input?: Record<string, unknown> } | undefined>,
  ) {
    const meta = this.resolveDeferredTool(rawName);
    if (!meta) throw new Error(`unknown MCP tool "${String(rawName ?? "").trim()}"; use tool_search first`);
    let input = (args && typeof args === "object" && !Array.isArray(args)) ? { ...args } : {};
    if (checkNestedCall) {
      const verdict = await checkNestedCall(meta.wireName, input);
      if (verdict?.block) throw new Error(verdict.reason || `Blocked: ${meta.wireName}`);
      if (verdict?.input) input = verdict.input;
    }
    const conn = this.connections.get(meta.server)!;
    return await conn.callTool(meta.remoteName, input, signal);
  }

  /** Build ToolDefinitions: small direct tool sets (<=12) expose directly; large direct sets defer behind `tool_search` + `mcp_call` to protect prompt budget; codemode servers expose behind `codemode`. */
  buildToolDefinitions(
    checkNestedCall?: (toolName: string, input: Record<string, unknown>) => Promise<{ block?: boolean; reason?: string; input?: Record<string, unknown> } | undefined>,
  ): ToolDefinition[] {
    const out: ToolDefinition[] = [];
    const directTools: DiscoveredTool[] = [];
    const codemodeTools: DiscoveredTool[] = [];

    for (const t of this.discovered) {
      if (t.exposure === "codemode") codemodeTools.push(t);
      else directTools.push(t);
    }

    if (directTools.length <= 12) {
      for (const t of directTools) {
        const conn = this.connections.get(t.server)!;
        out.push(defineTool({
          name: t.wireName,
          label: `${t.server}/${t.remoteName}`,
          description: t.description || `MCP tool ${t.server}/${t.remoteName}`,
          parameters: t.inputSchema,
          annotations: t.annotations,
          async execute(_id, params, signal) {
            return await conn.callTool(t.remoteName, (params && typeof params === "object") ? params : {}, signal);
          },
        }));
      }
    } else {
      const servers = [...new Set(directTools.map((t) => t.server))].join(", ");
      const hub = this;

      out.push(defineTool({
        name: "tool_search",
        label: "Search MCP tools",
        description: `Search ${directTools.length} deferred MCP tools across servers (${servers}). Returns matching tool names, descriptions and parameter schemas to invoke with mcp_call.`,
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Keywords or server name (e.g. 'job', 'memory', 'vault')" },
            limit: { type: "integer", description: "Max matches (default 15)" },
          },
          required: ["query"],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: true },
        async execute(_id, params) {
          const q = String(params?.query ?? "").trim().toLowerCase();
          const terms = q.split(/\s+/).filter(Boolean);
          const limit = Math.max(1, Math.min(40, Number(params?.limit) || 15));
          const scored = directTools
            .map((t) => {
              const hay = `${t.server} ${t.remoteName} ${t.wireName} ${t.description}`.toLowerCase();
              let score = 0;
              for (const term of terms) {
                if (t.remoteName.toLowerCase().includes(term)) score += 3;
                else if (t.server.toLowerCase().includes(term)) score += 2;
                else if (hay.includes(term)) score += 1;
              }
              return { t, score };
            })
            .filter((x) => terms.length === 0 || x.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, limit);
          if (!scored.length) return { content: [{ type: "text", text: `No MCP tools matched "${q}". Servers: ${servers}.` }] };
          const header = `Invoke deferred MCP tools via mcp_call({ "tool": "<server>/<name>", "arguments": { ... } }). Do not call the tool name directly.`;
          const body = scored.map(({ t }) =>
            `- ${t.server}/${t.remoteName} (wire: ${t.wireName}${t.annotations?.readOnlyHint ? ", read-only" : ""}): ${t.description}\n  params: ${JSON.stringify(t.inputSchema)}`,
          ).join("\n");
          return { content: [{ type: "text", text: `${header}\n${body}` }] };
        },
      }));

      out.push(defineTool({
        name: "mcp_call",
        label: "Call MCP tool",
        description: `Invoke a deferred MCP tool found via tool_search. Pass tool as "mcp__<server>__<name>" or "<server>/<name>" and its JSON arguments.`,
        parameters: {
          type: "object",
          properties: {
            tool: { type: "string", description: "Full tool name from tool_search" },
            arguments: { type: "object", description: "Tool arguments object" },
          },
          required: ["tool"],
          additionalProperties: false,
        },
        async execute(_id, params, signal) {
          const rawName = String(params?.tool ?? "").trim();
          const args = (params?.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments))
            ? params.arguments as Record<string, unknown>
            : {};
          return await hub.callDeferredTool(rawName, args, signal, checkNestedCall);
        },
      }));
    }

    if (codemodeTools.length > 0) {
      const toolList = codemodeTools.map((t) => `- tools.${t.wireName}(${argsHint(t.inputSchema)}): ${t.description || `${t.server}/${t.remoteName}`}`).join("\n");
      const byWire = new Map(codemodeTools.map((t) => [t.wireName, t]));
      const connections = this.connections;

      out.push(defineTool({
        name: "codemode",
        label: "Codemode",
        description: `Run an async JS snippet to call MCP tools and filter results before returning. Available helpers: text(str) to append output, and tools.<name>(args):\n${toolList}`,
        parameters: {
          type: "object",
          properties: {
            code: { type: "string", description: "Async JS body (may use await tools.<name>(args) and text(str))" },
          },
          required: ["code"],
          additionalProperties: false,
        },
        async execute(_id, params, signal) {
          const code = String(params?.code ?? "");
          const text = await runCodemode({
            code,
            tools: [...byWire.keys()],
            signal,
            async callTool(wireName, args) {
              const meta = byWire.get(wireName)!;
              let input: Record<string, unknown> = { ...args };
              if (checkNestedCall) {
                const verdict = await checkNestedCall(wireName, input);
                if (verdict?.block) throw new Error(verdict.reason || `Blocked: ${wireName}`);
                if (verdict?.input) input = verdict.input;
              }
              if (signal?.aborted) throw new Error("stopped");
              const res = await connections.get(meta.server)!.callTool(meta.remoteName, input, signal);
              const joined = res.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
              if (res.isError) throw new Error(joined || `${wireName} failed`);
              return joined;
            },
          });
          return { content: [{ type: "text", text }] };
        },
      }));
    }

    return out;
  }

  async close(): Promise<void> {
    const conns = [...this.connections.values()];
    this.connections.clear();
    await Promise.allSettled(conns.map((c) => c.close()));
  }
}
