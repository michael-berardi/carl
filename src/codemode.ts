// Runs a codemode script: JavaScript the model wrote, whose only power is calling MCP tools through Carl's guard.
//
// The script never runs in Carl's own process. node:vm is a convenience, not a boundary: one object from the outer realm
// (an Array, an error, a Promise) leads to the outer Function, and from there to everything Carl can do, outside the
// sandbox and past the guard. A script that merely loops would also stop the whole gateway. So each script gets a Node
// process of its own:
//   - no environment, no files, no child processes, no workers (Node's permission model), no eval
//   - on macOS a Seatbelt profile as well: no network, no writes, no reads in the home folder, no signals
//   - inside it, a bare VM context: no process, require or fetch, only text() and tools.*
// The two sides exchange lines of JSON. All a script can do, escaped or not, is ask for a tool call by name, and Carl checks
// that name and runs the guard on every one. Where Seatbelt is missing the rest still holds.
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { StringDecoder } from "node:string_decoder";

/** How long a script may go without finishing or waiting for a tool. Time spent inside tool calls (approvals) does not count. */
export const CODEMODE_IDLE_MS = 60_000;
/** Tool calls one script may make, and how many run at once: a runaway loop must not flood a server or the operator with approvals. */
export const CODEMODE_MAX_CALLS = 500;
const MAX_PARALLEL_CALLS = 8;
const MAX_OUTPUT_CHARS = 4 * 1024 * 1024;
const MAX_LINE_CHARS = 8 * 1024 * 1024;

/** Runs inside the script's VM context. `post` stays in this closure: the script is never handed anything from outside. */
const BOOTSTRAP = String.raw`(function (post, names) {
  "use strict";
  const { stringify, parse } = JSON;
  const create = Object.create, freeze = Object.freeze;
  const Err = Error, Prom = Promise, Str = String;
  const waiting = create(null);
  let seq = 0;
  const send = (o) => { try { post(stringify(o)); } catch {} };
  const tools = create(null);
  for (const name of parse(names)) {
    tools[name] = freeze((args) => new Prom((resolve, reject) => {
      const id = ++seq;
      let input = "{}";
      try { input = stringify(args === undefined ? {} : args) ?? "{}"; } catch (e) { reject(new Err("arguments must be JSON")); return; }
      waiting[id] = { __proto__: null, resolve, reject };
      send({ __proto__: null, call: id, tool: name, input });
    }));
  }
  const global = globalThis;
  delete global.console;
  const define = (name, value) => Object.defineProperty(global, name, { __proto__: null, value });
  define("tools", freeze(tools));
  define("text", freeze((s) => send({ __proto__: null, text: Str(s ?? "") })));
  return {
    __proto__: null,
    settle(json) {
      const m = parse(json);
      const w = waiting[m.call];
      if (!w) return;
      delete waiting[m.call];
      if (m.ok) w.resolve(m.value); else w.reject(new Err(m.value));
    },
    run(fn) {
      const failed = (e) => { let m; try { m = Str(e?.message ?? e); } catch { m = "the script failed"; } send({ __proto__: null, error: m }); };
      const finished = (v) => {
        let value;
        try { value = v === undefined ? undefined : typeof v === "string" ? v : stringify(v); } catch (e) { return failed(e); }
        send({ __proto__: null, done: true, value });
      };
      (async () => { let v; try { v = await fn(); } catch (e) { return failed(e); } finished(v); })();
    },
  };
})`;

const RUNNER = `"use strict";
const vm = require("node:vm");
const ctx = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
const post = (line) => { if (typeof line === "string") process.stdout.write(line + "\\n"); };
let api, buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (d) => {
  buf += d;
  for (let nl; (nl = buf.indexOf("\\n")) >= 0;) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    try {
      if (api) { api.settle(line); continue; }
      const start = JSON.parse(line);
      api = new vm.Script(start.bootstrap).runInContext(ctx)(post, JSON.stringify(start.tools));
      let fn;
      try { fn = new vm.Script("(async () => {\\n" + start.code + "\\n})", { filename: "codemode.js" }).runInContext(ctx); }
      catch (e) { post(JSON.stringify({ error: String(e && e.message) })); continue; }
      api.run(fn);
    } catch {}
  }
});`;

const sbQuote = (p: string) => `"${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** Node's command line for a script process, under Seatbelt where there is one. */
export function codemodeArgv(): string[] {
  const node = realpathSync(process.execPath);
  const flags = ["--permission", "--disallow-code-generation-from-strings", "--max-old-space-size=256", "--no-warnings"]
    .filter((f) => f !== "--permission" || process.allowedNodeEnvironmentFlags.has("--permission"));
  const argv = [node, ...flags, "-e", RUNNER];
  if (process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")) return argv;
  const profile = [
    "(version 1)", "(allow default)",
    "(deny network*)", "(deny file-write*)", '(allow file-write* (literal "/dev/null"))',
    `(deny file-read* (subpath ${sbQuote(realpathSync(homedir()))}))`,
    // A Node kept in the home folder, and shared libraries linked from there, must still load.
    `(allow file-read* (literal ${sbQuote(node)}) (regex #"\\.dylib$"))`, "(allow file-read-metadata)",
    "(deny process-exec*)", `(allow process-exec (literal ${sbQuote(node)}))`, "(deny process-fork)",
    "(deny signal)", "(deny appleevent-send)",
  ].join("\n");
  return ["/usr/bin/sandbox-exec", "-p", profile, ...argv];
}

/**
 * Run `code` with `tools` as the only tools it can name; `callTool` (guard included) performs each call in Carl.
 * Resolves with the script's output; rejects with its error, on abort, or when it stops making progress.
 */
export function runCodemode(opts: {
  code: string;
  tools: string[];
  callTool: (name: string, input: Record<string, unknown>) => Promise<string>;
  signal?: AbortSignal;
  idleMs?: number;
}): Promise<string> {
  const idleMs = opts.idleMs ?? CODEMODE_IDLE_MS;
  const known = new Set(opts.tools);
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) return reject(new Error("stopped"));
    const [command, ...args] = codemodeArgv();
    const child = spawn(command, args, { cwd: "/", env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let buf = "";
    let stderr = "";
    let inFlight = 0;
    let calls = 0;
    const queue: (() => void)[] = [];
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (error?: string, value?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      child.kill("SIGKILL");
      const text = out.replace(/\n$/, "");
      if (error !== undefined) return reject(new Error(text ? `${error}\n\nOutput before that:\n${text}` : error));
      resolve(text || value || "(ok)");
    };
    const onAbort = () => finish("stopped");
    const arm = () => {
      clearTimeout(timer);
      if (settled || inFlight > 0) return; // waiting for a tool (perhaps for the operator's approval) is not being stuck
      timer = setTimeout(() => finish(`the script did not finish within ${Math.round(idleMs / 1000)} s`), idleMs);
      timer.unref?.();
    };
    const send = (o: unknown) => { if (!settled && child.stdin.writable) child.stdin.write(JSON.stringify(o) + "\n"); };

    const onMessage = (m: any) => {
      if (typeof m?.text === "string") {
        out += m.text + "\n";
        if (out.length > MAX_OUTPUT_CHARS) finish("the script wrote too much output");
      } else if (typeof m?.error === "string") finish(m.error);
      else if (m?.done === true) finish(undefined, typeof m.value === "string" ? m.value : undefined);
      else if (Number.isSafeInteger(m?.call)) {
        if (++calls > CODEMODE_MAX_CALLS) return finish(`the script made more than ${CODEMODE_MAX_CALLS} tool calls`);
        const answer = (ok: boolean, value: string) => { inFlight--; send({ call: m.call, ok, value }); queue.shift()?.(); arm(); };
        const start = () => {
          if (settled) return; // stopped while it waited its turn
          inFlight++;
          clearTimeout(timer);
          (async () => {
            if (!known.has(m.tool)) throw new Error(`unknown tool "${String(m.tool).slice(0, 100)}"`);
            const input = JSON.parse(String(m.input ?? "{}"));
            return opts.callTool(m.tool, input && typeof input === "object" && !Array.isArray(input) ? input : {});
          })().then((v) => answer(true, v), (e: Error) => answer(false, e?.message ?? String(e)));
        };
        if (inFlight < MAX_PARALLEL_CALLS) start();
        else queue.push(start);
      }
    };

    const decoder = new StringDecoder("utf8");
    child.stdout.on("data", (d: Buffer) => {
      if (settled) return;
      buf += decoder.write(d);
      if (buf.length > MAX_LINE_CHARS) return finish("the script wrote too much output");
      for (let nl; (nl = buf.indexOf("\n")) >= 0 && !settled;) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let m: unknown;
        try { m = JSON.parse(line); } catch { continue; }
        onMessage(m);
      }
      arm();
    });
    child.stderr.on("data", (d: Buffer) => { if (stderr.length < 2_000) stderr += d; });
    child.stdin.on("error", () => {});
    child.once("error", (e) => finish(`codemode could not start: ${e.message}`));
    child.once("close", (code) => finish(`the script's process ended (${code})${stderr.trim() ? `: ${stderr.trim().slice(-300)}` : ""}`));
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    arm();
    send({ bootstrap: BOOTSTRAP, tools: opts.tools, code: opts.code });
  });
}
