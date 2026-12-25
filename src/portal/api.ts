// Portal API (/carl/*) and the static web app (/). The page is public; every API call needs the bearer key.
import { availableUpdate, readCheckCache } from "../update.ts";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assistantText, listSessionFiles, sessionDir, summarizeArgs, toolResultText } from "../brain.ts";
import { parseSendTarget, type Gateway } from "../gateway.ts";
import { json, sseKeepAlive, type ApiServer } from "../server.ts";

const STATIC = fileURLToPath(new URL("./static/", import.meta.url));
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json", ".png": "image/png" };
const PUBLIC = new Map([["/", "index.html"], ["/index.html", "index.html"], ["/app.js", "app.js"], ["/app.css", "app.css"], ["/icon.svg", "icon.svg"], ["/manifest.webmanifest", "manifest.webmanifest"], ["/sw.js", "sw.js"]]);

const assetCache = new Map<string, { mtimeMs: number; size: number; body: Buffer; type: string; etag: string }>();

export function publicAsset(pathname: string): { body: Buffer; type: string; etag: string } | undefined {
  const name = PUBLIC.get(pathname);
  if (!name) return undefined;
  const file = join(STATIC, name);
  let st;
  try { st = statSync(file); } catch { assetCache.delete(pathname); return undefined; }
  const cached = assetCache.get(pathname);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return { body: cached.body, type: cached.type, etag: cached.etag };
  }
  const body = readFileSync(file);
  const type = TYPES[extname(file)] ?? "application/octet-stream";
  const etag = `"${createHash("sha256").update(body).digest("base64url").slice(0, 16)}"`;
  assetCache.set(pathname, { mtimeMs: st.mtimeMs, size: st.size, body, type, etag });
  return { body, type, etag };
}

// Conversation keys arrive URL-encoded (":" as %3A); match any segment, then validate the decoded key.
const KEY_RE = "([^/]{1,480})";
const VALID_KEY = /^[A-Za-z0-9_.:@-]{1,160}$/;
function conversationKey(url: URL): string {
  let key: string;
  try {
    key = decodeURIComponent(url.pathname.split("/")[3]);
  } catch {
    throw Object.assign(new Error("conversation key is not valid URL encoding"), { status: 400 });
  }
  if (!VALID_KEY.test(key)) throw Object.assign(new Error("conversation key may use letters, digits and _ . : @ - (max 160)"), { status: 400 });
  return key;
}

interface Line { role: "user" | "assistant" | "tool"; text: string; at: number; tool?: string; model?: string }

const MAX_TRANSCRIPT_SCAN_BYTES = 16 * 1024 * 1024;

function parseTranscriptLines(raw: string): Line[] {
  const out: Line[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type !== "message" || !e.message) continue;
    const m = e.message;
    const at = Date.parse(e.timestamp ?? "") || m.timestamp || 0;
    if (m.role === "user") {
      const text = typeof m.content === "string" ? m.content : (m.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
      if (text) out.push({ role: "user", text, at });
    } else if (m.role === "assistant") {
      for (const c of m.content ?? []) if (c.type === "toolCall") out.push({ role: "tool", tool: c.name, text: summarizeArgs(c.arguments), at });
      const text = assistantText(m);
      if (text || m.errorMessage) out.push({ role: "assistant", text: text || `(${m.stopReason}: ${m.errorMessage})`, at, model: `${m.provider}/${m.model}` });
    } else if (m.role === "toolResult" && m.isError) {
      out.push({ role: "tool", tool: m.toolName, text: `error: ${toolResultText(m).slice(0, 300)}`, at });
    }
  }
  return out;
}

/** Read the last `limit` display lines of a Gauss `transcript.json` or legacy `.jsonl` session file. */
export function transcript(file: string, limit: number): Line[] {
  const cap = Number.isFinite(limit) ? Math.min(Math.floor(limit), 1_000) : 0;
  if (cap <= 0) return [];
  if (file.endsWith(".json")) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as any;
      const items = Array.isArray(raw) ? raw : Array.isArray(raw?.messages) ? raw.messages : [];
      const out: Line[] = [];
      for (const m of items) {
        if (!m || typeof m !== "object") continue;
        const at = Number(m.timestamp) || 0;
        if (m.role === "user") {
          const text = typeof m.content === "string" ? m.content : (m.content ?? []).filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n");
          if (text) out.push({ role: "user", text, at });
        } else if (m.role === "assistant") {
          for (const c of m.content ?? []) if (c?.type === "tool_use" || c?.type === "toolCall") out.push({ role: "tool", tool: c.name, text: summarizeArgs(c.input ?? c.arguments), at });
          const text = assistantText(m);
          if (text || m.errorMessage) out.push({ role: "assistant", text: text || `(${m.stopReason}: ${m.errorMessage})`, at, model: m.provider && m.model ? `${m.provider}/${m.model}` : m.model });
        } else if ((m.role === "tool" || m.role === "toolResult") && (m.is_error || m.isError)) {
          const t = typeof m.content === "string" ? m.content : toolResultText(m);
          out.push({ role: "tool", tool: m.name ?? m.toolName ?? "tool", text: `error: ${t.slice(0, 300)}`, at });
        }
      }
      return out.slice(-cap);
    } catch { return []; }
  }
  let fd: number;
  try { fd = openSync(file, "r"); } catch { return []; }
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return [];
    let window = Math.min(size, Math.max(cap * 4096, 256 * 1024), MAX_TRANSCRIPT_SCAN_BYTES);
    for (;;) {
      const offset = size - window;
      const buf = Buffer.allocUnsafe(window);
      const bytes = readSync(fd, buf, 0, window, offset);
      let text = buf.subarray(0, bytes).toString("utf8");
      if (offset > 0) {
        const nl = text.indexOf("\n");
        text = nl === -1 ? "" : text.slice(nl + 1);
      }
      const out = parseTranscriptLines(text);
      if (out.length >= cap || offset === 0 || window >= MAX_TRANSCRIPT_SCAN_BYTES) return out.slice(-cap);
      window = Math.min(size, window * 2, MAX_TRANSCRIPT_SCAN_BYTES);
    }
  } finally {
    closeSync(fd);
  }
}

function latestFile(home: string, key: string): string | undefined {
  const dir = sessionDir(home, key);
  if (!existsSync(dir)) return undefined;
  let newest: { file: string; mtime: number } | undefined;
  try {
    for (const f of readdirSync(dir)) {
      if (f !== "transcript.json" && !f.endsWith(".jsonl")) continue;
      const file = join(dir, f);
      try {
        const mtime = statSync(file).mtimeMs;
        if (!newest || mtime > newest.mtime) newest = { file, mtime };
      } catch {}
    }
  } catch { return undefined; }
  return newest?.file;
}

/** Read the last `limit` non-empty lines from a log file without loading multi-megabyte history into memory. */
export function readTailLines(file: string, limit: number): string[] {
  if (!existsSync(file) || limit <= 0) return [];
  const fd = openSync(file, "r");
  try {
    const size = statSync(file).size;
    if (size === 0) return [];
    const window = Math.min(size, Math.max(limit * 1024, 512 * 1024));
    const offset = size - window;
    const buf = Buffer.allocUnsafe(window);
    const bytes = readSync(fd, buf, 0, window, offset);
    let text = buf.subarray(0, bytes).toString("utf8");
    if (offset > 0) {
      const nl = text.indexOf("\n");
      text = nl === -1 ? "" : text.slice(nl + 1);
    }
    const trimmed = text.trimEnd();
    return trimmed ? trimmed.split("\n").slice(-limit) : [];
  } finally {
    closeSync(fd);
  }
}

export function mountPortal(api: ApiServer, gw: Gateway): void {
  const { brain, scheduler, psyche, cfg } = gw;

  api.route("GET", /^\/carl\/status$/, (_q, res) => {
    const available = availableUpdate(cfg.home);
    const cache = readCheckCache();
    return json(res, 200, {
      ...gw.health(),
      primary: cfg.model,
      fallbacks: cfg.fallbackModels,
      limits: Object.fromEntries([...brain.routerState.entries()].filter(([, until]) => until > Date.now()).map(([ref, until]) => [ref, new Date(until).toISOString()])),
      conversationsOpen: brain.activeConversations(),
      schedules: scheduler.list().length,
      lessons: psyche.read("integrated.md").split("\n").filter((l) => l.trim().startsWith("-")).length,
      updateAvailable: available ?? null,
      updateNotes: available && cache?.version === available ? cache.notes ?? "" : "",
      updateCheck: cfg.update.check,
      updateAuto: cfg.update.auto,
    });
  });

  // The Updates section's actions: the same controls as /update and the Telegram buttons. An install runs npm in a
  // child process, so it is started here and reported in the log, not held on the request.
  api.route("POST", /^\/carl\/update$/, async (_q, res, _u, body) => {
    const controls = gw.updates;
    if (!controls) return json(res, 503, { error: { message: "the update plugin is not running" } });
    const on = body?.on;
    switch (body?.action) {
      case "install":
        void controls.install().then((message) => gw.log.info("update requested from the web app", { message }), (e) => gw.log.warn("update from the web app failed", { error: (e as Error).message }));
        return json(res, 202, { message: "Installing in the background. Carl restarts on it once nothing is running." });
      case "check": return json(res, 200, { message: await controls.check().catch((e) => `Check failed: ${(e as Error).message}`) });
      case "skip": return json(res, 200, { message: controls.skip() });
      case "auto": if (typeof on === "boolean") return json(res, 200, { message: controls.setAuto(on) }); break;
      case "checks": if (typeof on === "boolean") return json(res, 200, { message: controls.setCheck(on) }); break;
    }
    return json(res, 400, { error: { message: "action must be install, check, skip, or auto/checks with a boolean on" } });
  });

  api.route("GET", /^\/carl\/conversations$/, (_q, res) => {
    const open = new Map(brain.activeConversations().map((c) => [c.key, c]));
    const seen = new Set<string>();
    const rows: any[] = [];
    for (const f of listSessionFiles(cfg.home)) {
      if (seen.has(f.key) || f.key === "inspect") continue;
      seen.add(f.key);
      rows.push({ key: f.key, updatedAt: new Date(f.mtime).toISOString(), busy: !!open.get(f.key)?.busy });
    }
    json(res, 200, { data: rows.slice(0, 100) });
  });

  api.route("GET", new RegExp(`^/carl/conversations/${KEY_RE}/messages$`), (_q, res, url) => {
    const key = conversationKey(url);
    const file = latestFile(cfg.home, key);
    const limit = Math.min(Number(url.searchParams.get("limit") ?? 200) || 200, 1_000);
    json(res, 200, { key, data: file ? transcript(file, limit) : [] });
  });

  // Send a message; the reply streams back as server-sent events: text, tool, done.
  api.route("POST", new RegExp(`^/carl/conversations/${KEY_RE}/messages$`), async (_q, res, url, body) => {
    const key = conversationKey(url);
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    if (!text) return json(res, 400, { error: { message: "text is required" } });
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    const send = (event: string, data: unknown) => {
      if (!res.writableEnded && !res.destroyed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const quiet = sseKeepAlive(res);
    let myRun: number | undefined;
    let closed = false;
    res.on("close", () => {
      closed = true;
      if (!res.writableEnded && myRun !== undefined) void brain.stop(key, myRun);
    });
    try {
      const wantDelta = body?.delta === true;
      let sent = "";
      const result = await brain.ask(key, { text, source: key.startsWith("telegram:") ? "telegram" : "api" }, {
        onRunStart: (id) => { myRun = id; if (closed) void brain.stop(key, id); },
        onMessageStart: () => { sent = ""; },
        onText: (t) => {
          if (wantDelta && sent && t.startsWith(sent)) {
            const delta = t.slice(sent.length);
            if (delta) send("delta", { delta });
          } else {
            send("text", { text: t });
          }
          sent = t;
        },
        onTool: (name, detail) => { sent = ""; send("tool", { name, detail }); },
      });
      send("done", result);
    } catch (e) {
      send("done", { ok: false, error: (e as Error).message, text: "", model: "", ms: 0 });
    }
    quiet();
    if (!res.writableEnded && !res.destroyed) res.end();
  });

  api.route("POST", new RegExp(`^/carl/conversations/${KEY_RE}/(stop|new)$`), async (_q, res, url) => {
    const action = url.pathname.split("/")[4];
    const key = conversationKey(url);
    if (action === "stop") return json(res, 200, { stopped: await brain.stop(key) });
    await brain.reset(key);
    json(res, 200, { reset: true });
  });

  api.route("GET", /^\/carl\/schedules$/, (_q, res) => json(res, 200, { data: scheduler.list() }));
  api.route("POST", /^\/carl\/schedules$/, (_q, res, _u, body) => {
    const deliver = String(body?.deliver ?? "").trim() || "home"; // a field left empty is the usual place, not nowhere
    // Told now, not by a failed delivery after the first run.
    if (!/^(home|none|-?\d+)$/.test(deliver)) try { parseSendTarget(deliver); } catch (e) { return json(res, 400, { error: { message: `${(e as Error).message}: use home, none, a chat id or a conversation key` } }); }
    const job = scheduler.add({ name: String(body?.name ?? ""), when: String(body?.when ?? ""), prompt: body?.prompt || undefined, command: body?.command || undefined, deliver, onlyIfOutput: !!body?.onlyIfOutput });
    json(res, 201, job);
  });
  api.route("POST", /^\/carl\/schedules\/[A-Za-z0-9_-]{1,64}\/(pause|resume|run|remove)$/, async (_q, res, url) => {
    const [, , , id, action] = url.pathname.split("/");
    if (action === "remove") return json(res, 200, { removed: scheduler.remove(id) });
    if (action === "run") {
      scheduler.get(id); // 404 for an unknown id before anything starts
      void scheduler.runNow(id, { force: true, source: "portal" }).catch((e) => gw.log.error("schedule run failed", { id, error: (e as Error).message }));
      return json(res, 202, { started: true });
    }
    scheduler.setEnabled(id, action === "resume");
    json(res, 200, { ok: true });
  });

  api.route("GET", /^\/carl\/psyche$/, (_q, res) =>
    json(res, 200, {
      self: psyche.read("self.md"),
      persona: psyche.read("persona.md"),
      lessons: psyche.read("integrated.md"),
      lastIndividuation: psyche.lastIndividuation() ?? null,
      shadow: psyche.shadowSince(undefined, 60).reverse(),
      decisions: psyche.decisions(60).reverse(),
    }));
  api.route("PUT", /^\/carl\/psyche\/(self|persona)$/, (_q, res, url, body) => {
    const which = url.pathname.endsWith("self") ? "self.md" : "persona.md";
    if (typeof body?.text !== "string" || !body.text.trim()) return json(res, 400, { error: { message: "text is required" } });
    psyche.write(which, body.text);
    json(res, 200, { saved: which, note: "New conversations use it; open ones keep their prompt until /new." });
  });
  api.route("POST", /^\/carl\/reflect$/, async (_q, res) => json(res, 200, { report: (await gw.individuate()) || null, lessons: psyche.read("integrated.md") }));

  api.route("GET", /^\/carl\/models$/, (_q, res) => json(res, 200, { primary: cfg.model, fallbacks: cfg.fallbackModels, available: brain.listModels() }));

  api.route("GET", /^\/carl\/logs$/, (_q, res, url) => {
    const file = join(cfg.home, "logs", "carl.log");
    const n = Math.min(Number(url.searchParams.get("lines") ?? 200) || 200, 2_000);
    const lines = readTailLines(file, n);
    json(res, 200, { data: lines.map((l) => {
      let entry: unknown;
      try { entry = JSON.parse(l); } catch { /* a line cut short, or not one of Carl's */ }
      return entry && typeof entry === "object" && !Array.isArray(entry) ? entry : { msg: l };
    }) });
  });
}
