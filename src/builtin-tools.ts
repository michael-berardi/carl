// Built-in file and shell tools for Carl (lean Gauss-style schemas, sandbox-aware, zero external SDK).
import { spawn } from "node:child_process";
import { dirname, isAbsolute, resolve } from "node:path";
import { constants, homedir } from "node:os";
import { defineTool, type BashSpawnContext, type ToolDefinition } from "./tool-types.ts";

function resolvePath(cwd: string, raw: string): string {
  const expanded = raw.replace(/^~(?=\/|$)/, homedir());
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

/** The most image data handed to a model: providers refuse larger images, and a refused one in the history would fail every later turn. */
const MAX_IMAGE_BYTES = 3_500_000;

export interface ReadOperations {
  readFile(abs: string): Promise<Buffer>;
  access(abs: string): Promise<void>;
  detectImageMimeType?(abs: string): Promise<string | null>;
}

export interface WriteOperations extends ReadOperations {
  writeFile(abs: string, content: string): Promise<void>;
  mkdir(dir: string): Promise<void>;
}

export function createReadToolDefinition(
  cwd: string,
  opts: { operations: ReadOperations },
): ToolDefinition {
  return defineTool({
    name: "read",
    label: "Read",
    description: "Read a file (text or image). Optional 1-based offset and limit lines.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path" },
        offset: { type: "integer", description: "1-based start line" },
        limit: { type: "integer", description: "Max lines to read" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async execute(_id, p) {
      const abs = resolvePath(cwd, String(p.path ?? ""));
      // Each is a sandboxed process of its own, so they run side by side; what access() says about a file still comes first.
      const access = opts.operations.access(abs);
      const kind = opts.operations.detectImageMimeType?.(abs);
      const content = opts.operations.readFile(abs);
      for (const p of [kind, content]) p?.catch(() => {});
      await access;
      const mime = (await kind) ?? null;
      const buf = await content;
      if (mime && buf.length > MAX_IMAGE_BYTES) {
        return { content: [{ type: "text", text: `${abs} is a ${(buf.length / 1e6).toFixed(1)} MB image (${mime}), too large to show a model (limit ${MAX_IMAGE_BYTES / 1e6} MB). Make a smaller copy and read that.` }] };
      }
      if (mime) {
        return {
          content: [
            { type: "text", text: `Read image ${abs} (${mime}, ${buf.length} bytes).` },
            { type: "image", data: buf.toString("base64"), mimeType: mime },
          ],
        };
      }
      const text = buf.toString("utf8");
      const lines = text.split("\n");
      const start = Math.max(1, Number(p.offset) || 1);
      const maxLines = Number(p.limit) > 0 ? Math.floor(Number(p.limit)) : 2000;
      const slice = lines.slice(start - 1, start - 1 + maxLines);
      let out = slice.join("\n");
      if (start - 1 + slice.length < lines.length) {
        out += `\n\n[${lines.length - (start - 1 + slice.length)} more lines; use offset=${start + slice.length}]`;
      }
      return { content: [{ type: "text", text: out }] };
    },
  });
}

export function createWriteToolDefinition(
  cwd: string,
  opts: { operations: WriteOperations },
): ToolDefinition {
  return defineTool({
    name: "write",
    label: "Write",
    description: "Write content to a file, creating parent directories.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path" },
        content: { type: "string", description: "Full file content" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    async execute(_id, p) {
      const abs = resolvePath(cwd, String(p.path ?? ""));
      await opts.operations.mkdir(dirname(abs));
      const content = String(p.content ?? "");
      await opts.operations.writeFile(abs, content);
      return { content: [{ type: "text", text: `Wrote ${Buffer.byteLength(content, "utf8")} bytes to ${p.path}.` }] };
    },
  });
}

export function createEditToolDefinition(
  cwd: string,
  opts: { operations: WriteOperations },
): ToolDefinition {
  return defineTool({
    name: "edit",
    label: "Edit",
    description: "Replace exact text in a file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path" },
        oldText: { type: "string", description: "Exact text to replace" },
        newText: { type: "string", description: "Replacement text" },
      },
      required: ["path", "oldText", "newText"],
      additionalProperties: false,
    },
    async execute(_id, p) {
      const abs = resolvePath(cwd, String(p.path ?? ""));
      const oldText = String(p.oldText ?? "");
      const newText = String(p.newText ?? "");
      if (!oldText) throw new Error("oldText must not be empty");
      const current = (await opts.operations.readFile(abs)).toString("utf8");
      const idx = current.indexOf(oldText);
      if (idx === -1) throw new Error(`oldText not found in ${p.path}`);
      if (current.indexOf(oldText, idx + 1) !== -1) throw new Error(`oldText matches multiple locations in ${p.path}`);
      const updated = current.slice(0, idx) + newText + current.slice(idx + oldText.length);
      await opts.operations.writeFile(abs, updated);
      return { content: [{ type: "text", text: `Edited ${p.path}.` }] };
    },
  });
}

function killGroup(child: ReturnType<typeof spawn>): void {
  if (!child.pid) return;
  try {
    if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    try { child.kill("SIGKILL"); } catch {}
  }
}

function toolDeadlineNote(kind: "expired" | "stopped", effectiveS: number, requestedS: number, capS: number): string {
  const limit = Number.isFinite(capS) ? `${Math.round(capS * 100) / 100}s` : `${Math.round(effectiveS * 100) / 100}s`;
  const req = requestedS > effectiveS ? ` (requested ${requestedS}s)` : "";
  const tail = "Run long work detached (`nohup CMD > LOG 2>&1 &`) and poll its log/PID instead of waiting in one bash call.";
  if (kind === "expired") {
    return `[tool deadline ${limit}${req}: the single-call tool deadline was already reached before this command started. ${tail}]`;
  }
  return `[tool deadline ${limit}${req}: the command exceeded the single-call tool deadline and was stopped to avoid wedging the tool bridge. ${tail}]`;
}

export function createBashToolDefinition(
  cwd: string,
  opts: {
    shellPath?: string;
    spawnHook?: (ctx: BashSpawnContext) => BashSpawnContext;
    defaultTimeoutS?: number;
  } = {},
): ToolDefinition {
  const shell = opts.shellPath || "/bin/bash";
  const defaultTimeoutS = opts.defaultTimeoutS ?? 120;

  return defineTool({
    name: "bash",
    label: "Bash",
    description: "Run a bash command in the workspace. Multiple bash calls in one turn run in parallel.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command" },
        timeout: { type: "integer", description: `Timeout in seconds (default ${defaultTimeoutS}); set it higher for long commands` },
      },
      required: ["command"],
      additionalProperties: false,
    },
    async execute(_id, p, signal, _onUpdate, ctx) {
      const rawCmd = String(p.command ?? "");
      if (!rawCmd.trim()) throw new Error("command must be a non-empty string");
      if (signal?.aborted) throw new Error("stopped before it ran");
      const requestedS = Math.max(1, Math.min(86400, Number(p.timeout ?? p.timeout_s) || defaultTimeoutS));
      // A provider with a single-call tool deadline (agy's MCP client) must not be outlived by one call.
      const capS = Number(ctx?.maxToolTimeoutS) > 0 ? Number(ctx?.maxToolTimeoutS) : Infinity;
      const deadlineS = Number(ctx?.deadlineAt) > 0 ? (Number(ctx?.deadlineAt) - Date.now()) / 1000 : Infinity;
      const remainingS = Math.min(capS, deadlineS);
      if (remainingS <= 0) {
        return { content: [{ type: "text", text: toolDeadlineNote("expired", 0, requestedS, capS) }], isError: true, details: { exitCode: 124, timedOut: true, aborted: false } };
      }
      const timeoutS = Math.min(requestedS, remainingS);
      const clampedByDeadline = timeoutS < requestedS;
      const baseCtx: BashSpawnContext = { command: rawCmd, cwd, env: { ...process.env } };
      const hooked = opts.spawnHook ? opts.spawnHook(baseCtx) : baseCtx;
      const runEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(hooked.env ?? {})) {
        if (v !== undefined) runEnv[k] = v;
      }

      return await new Promise((resolveDone, rejectDone) => {
        const child = spawn(shell, ["--noprofile", "--norc", "-c", hooked.command], {
          cwd: hooked.cwd || cwd,
          env: runEnv,
          stdio: ["ignore", "pipe", "pipe"],
          detached: process.platform !== "win32",
        });

        const chunks: Buffer[] = [];
        let bytes = 0;
        const MAX_CAPTURE = 4 * 1024 * 1024;
        let truncated = false;
        let timedOut = false;
        let aborted = false;

        let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
        let drain: NodeJS.Timeout | undefined;
        let drainUntil = 0;
        let settled = false;

        // A program left in the background holds the output open after the command itself has ended: a moment for the last
        // output, then the command is done and the program keeps running.
        const armDrain = () => {
          clearTimeout(drain);
          drain = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); finish(); }, Math.max(0, Math.min(250, drainUntil - Date.now())));
        };

        const append = (chunk: Buffer) => {
          if (exited) armDrain();
          if (bytes >= MAX_CAPTURE) { truncated = true; return; }
          const remaining = MAX_CAPTURE - bytes;
          if (chunk.length <= remaining) {
            chunks.push(chunk);
            bytes += chunk.length;
          } else {
            chunks.push(chunk.subarray(0, remaining));
            bytes = MAX_CAPTURE;
            truncated = true;
          }
        };

        child.stdout?.on("data", append);
        child.stderr?.on("data", append);

        const timer = setTimeout(() => {
          timedOut = true;
          killGroup(child);
        }, timeoutS * 1000);
        timer.unref?.();

        const onAbort = () => {
          aborted = true;
          killGroup(child);
        };
        if (signal?.aborted) {
          onAbort();
        } else {
          signal?.addEventListener("abort", onAbort, { once: true });
        }

        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearTimeout(drain);
          signal?.removeEventListener("abort", onAbort);
          if (err) return rejectDone(err);
          const { code, signal: killedBy } = exited ?? { code: null, signal: null };
          let out = Buffer.concat(chunks).toString("utf8");
          if (truncated) out += "\n[output truncated at 4 MiB]";
          if (timedOut && clampedByDeadline) out = `${out}\n${toolDeadlineNote("stopped", timeoutS, requestedS, capS)}`.trim();
          else if (timedOut) out = `${out}\n[timed out after ${timeoutS}s]`.trim();
          else if (aborted) out = `${out}\n[aborted]`.trim();
          // A command ended by a signal (a crash, out of memory) has no exit code; it did not succeed.
          const exitCode = timedOut || aborted ? code || 124 : code ?? 128 + (killedBy ? constants.signals[killedBy] ?? 0 : 0);
          if (exitCode !== 0 && !out) out = `(exited with code ${exitCode})`;
          else if (exitCode !== 0) out = `${out}\n\nCommand exited with code ${exitCode}`;
          resolveDone({
            content: [{ type: "text", text: out || "(no output)" }],
            isError: exitCode !== 0 || timedOut || aborted,
            details: { exitCode, timedOut, aborted },
          });
        };
        child.once("error", (err) => finish(err));
        child.once("exit", (code, killedBy) => {
          exited = { code, signal: killedBy };
          drainUntil = Date.now() + 2_000;
          armDrain();
        });
        child.once("close", (code, killedBy) => {
          exited ??= { code, signal: killedBy };
          finish();
        });
      });
    },
  });
}
