// What must hold when things overlap, end early or go wrong: nothing left running, no message lost, no request without an answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxText, registerFauxProvider } from "./faux-provider.ts";
import { Brain } from "../src/brain.ts";
import { createReadToolDefinition } from "../src/builtin-tools.ts";
import { ensureHome, loadConfig } from "../src/config.ts";
import { Gateway } from "../src/gateway.ts";
import { guardedFileOps } from "../src/guard.ts";
import { mountHooks } from "../src/hooks.ts";
import { McpHub } from "../src/mcp-client.ts";
import { Psyche } from "../src/psyche.ts";
import { stripReasoningTags } from "../src/reply-text.ts";
import { runCommand } from "../src/scheduler.ts";
import * as serverModule from "../src/server.ts";

const faux = registerFauxProvider();
const KEY = "telegram:dm:7";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ENV = { ...process.env }; // a Brain narrows its process's own PATH
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const say = (text: string) => fauxAssistantMessage(fauxText(text));
const until = async (what: () => boolean, ms = 4_000) => { for (const end = Date.now() + ms; !what(); await pause(10)) if (Date.now() > end) return false; return true; };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const within = <T>(work: Promise<T>, ms: number, what: string) => { let timer: any; return Promise.race([work, new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error(`${what} took over ${ms} ms`)), ms); })]).finally(() => clearTimeout(timer)); };

function temp(t: any, prefix = "carl-rel-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { process.chdir(ROOT); rmSync(dir, { recursive: true, force: true }); }); // a Brain works in its own home
  return dir;
}

async function open(t: any, setup: { config?: any; before?: (home: string) => void } = {}) {
  const root = temp(t), home = join(root, "carl"), agentDir = join(root, "agent");
  mkdirSync(home); mkdirSync(agentDir);
  const providers = Object.fromEntries(["plan-a/x", "plan-b/y", "plan-c/z"].map((ref) => ref.split("/")).map(([p, id]) => [p, {
    api: faux.api, baseUrl: "https://llm.example.test/v1", apiKey: "k", models: [{ id, name: id, input: ["text"], contextWindow: 200_000, maxTokens: 8_000 }],
  }]));
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers }));
  writeFileSync(join(home, "carl.json"), JSON.stringify({ model: "plan-a/x", agentDir, tools: [], mcp: false, claude: { enabled: false }, telegram: { enabled: false }, api: { enabled: false }, ...setup.config }));
  setup.before?.(home);
  const cfg = loadConfig(home);
  ensureHome(cfg);
  const psyche = new Psyche(home);
  psyche.seed();
  const log: any = { info() {}, debug() {}, warn() {}, error() {} };
  const brain = new Brain(cfg, psyche, log, () => []);
  brain.retryBaseMs = 5;
  await brain.init();
  t.after(() => brain.shutdown());
  faux.clearCalls();
  return { home, brain, inner: brain as any, ask: (text: string, sink?: any) => brain.ask(KEY, { text, source: "telegram" }, sink) };
}

// ---- conversations ----

test("a conversation that cannot be opened leaves none of its MCP servers running", async (t) => {
  const dir = temp(t), pidFile = join(dir, "pid"), file = join(dir, "server.mjs");
  writeFileSync(file, `import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setTimeout(() => process.exit(), 60_000);
createInterface({ input: process.stdin }).on("line", (l) => { const m = JSON.parse(l); if (m.id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [] } })); });`);
  const c = await open(t, { config: { mcp: true, trustedMcp: ["s"] }, before: (home) => writeFileSync(join(home, "mcp.json"), JSON.stringify({ mcpServers: { s: { command: process.execPath, args: [file] } } })) });
  c.inner.systemPrompt = () => { throw new Error("no prompt today"); };
  await assert.rejects(async () => { const r = await c.ask("hello"); throw new Error(r.error); }, /no prompt today/);
  const pid = Number(readFileSync(pidFile, "utf8"));
  t.after(() => { if (alive(pid)) process.kill(pid, "SIGKILL"); });
  assert.ok(await until(() => !alive(pid)), "the server has ended");
});

test("several resets at once leave one conversation open", async (t) => {
  const c = await open(t);
  faux.setResponses([say("hi")]);
  await c.ask("hello");
  let standing = 1;
  const { createConversation, closeConversation } = c.inner;
  c.inner.createConversation = async (...a: any[]) => { const convo = await createConversation.apply(c.inner, a); standing++; return convo; };
  c.inner.closeConversation = async (...a: any[]) => { standing--; return closeConversation.apply(c.inner, a); };
  await Promise.all([1, 2, 3, 4].map(() => c.brain.reset(KEY)));
  assert.equal(standing, 1);
  assert.equal(c.brain.activeConversations().length, 1);
});

test("a message sent right after a stop gets an answer of its own", async (t) => {
  const c = await open(t);
  faux.setResponses([async () => { await pause(150); return say("too late"); }, say("the second answer")]);
  const first = c.ask("one");
  assert.ok(await until(() => faux.calls.length === 1));
  const stopped = c.brain.stop(KEY);
  const second = await c.ask("two");
  assert.equal(second.steered, undefined, "not handed to the run that is stopping");
  assert.equal(second.text, "the second answer");
  await Promise.all([first, stopped]);
});

test("a message sent while a finished run is being wound up gets an answer of its own", async (t) => {
  const dir = temp(t), ext = join(dir, "slow.mjs");
  writeFileSync(ext, "export default (api) => { api.on('agent_end', () => new Promise((r) => setTimeout(r, 300))); };");
  const c = await open(t, { config: { extensions: [ext] } });
  faux.setResponses([say("first"), say("second")]);
  const one = c.ask("one");
  assert.ok(await until(() => !!c.inner.conversations.get(KEY)?.agent?.transcript?.messages?.some((m: any) => m.role === "assistant")));
  await pause(100); // in agent_end now
  const two = await c.ask("two");
  assert.equal(two.text, "second");
  assert.equal((await one).text, "first");
});

test("a model whose input filter refuses a message passes it to the next one, and is not benched", async (t) => {
  const c = await open(t, { config: { fallbackModels: ["plan-b/y", "plan-c/z"] } });
  const refusal = () => Object.assign(new Error('OpenAI Chat API 400: {"code":"data_inspection_failed"}'), { status: 400 });
  faux.setResponses([refusal(), refusal(), say("answered")]);
  const r = await c.ask("hello");
  assert.equal(r.text, "answered");
  assert.deepEqual(faux.calls.map((x: any) => x.model), ["x", "y", "z"]);
  assert.equal(c.brain.routerState.size, 0);
  faux.clearCalls();
  faux.setResponses([refusal(), refusal(), refusal(), say("never asked")]);
  assert.equal((await c.ask("again")).ok, false);
  assert.deepEqual(faux.calls.map((x: any) => x.model).sort(), ["x", "y", "z"], "each is asked once");
});

test("the date a model is told is the host's own, and today's", async (t) => {
  const tz = process.env.TZ;
  t.after(() => { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; });
  const c = await open(t);
  const today = (zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(new Date());
  for (const zone of ["Pacific/Kiritimati", "Etc/GMT+12"]) { // at any hour one of them is not at the UTC date
    process.env.TZ = zone;
    assert.ok(c.inner.systemPrompt(KEY).includes(`- Current date: ${today(zone)}.`), zone);
  }
  faux.setResponses([say("hi"), say("hi")]);
  await c.ask("hello");
  const convo = c.inner.conversations.get(KEY);
  convo.baseSystemPrompt = convo.baseSystemPrompt.replace(/Current date: [\d-]+/, "Current date: 2001-01-01"); // opened long ago
  await c.ask("hello again");
  const asked = JSON.stringify(faux.calls.at(-1));
  assert.ok(asked.includes(`Current date: ${today("Etc/GMT+12")}`));
  assert.ok(!asked.includes("2001-01-01"));
});

test("the folders of commands that have ended are removed at start, those of live ones are not", async (t) => {
  const dead = spawnSync(process.execPath, ["-e", "0"]).pid!;
  const run = (home: string, name: string | number) => join(home, "state", "run", String(name));
  const c = await open(t, { before: (home) => { for (const n of [dead, process.pid, process.ppid, "kept"]) mkdirSync(run(home, n), { recursive: true }); } });
  assert.equal(existsSync(run(c.home, dead)), false);
  for (const n of [process.pid, process.ppid, "kept"]) assert.ok(existsSync(run(c.home, n)), String(n));
});

test("a conversation being opened during a shutdown is closed again, and later messages are refused", async (t) => {
  const c = await open(t);
  const { loadExtensions, closeConversation } = c.inner;
  let closed = 0, opening = false;
  c.inner.loadExtensions = async (...a: any[]) => { opening = true; await pause(100); return loadExtensions.apply(c.inner, a); };
  c.inner.closeConversation = async (...a: any[]) => { closed++; return closeConversation.apply(c.inner, a); };
  const asked = c.ask("hello").then((r) => r.error ?? r.text, (e) => e.message);
  assert.ok(await until(() => opening));
  await c.brain.shutdown();
  assert.equal(closed, 1);
  assert.match(String(await asked), /shutting down/);
  await assert.rejects(() => c.ask("later"), /shutting down/);
});

test("reasoning stays out of a reply as it streams, however its tags are cut up", async (t) => {
  const c = await open(t);
  const pieces = ["<th", "ink>", "sec", "ret</thi", "nk>", "Hi", " there", " <", "thinking>aside</thinking", "> all"];
  faux.setResponses([(req: any) => { for (const text of pieces) req.onDelta({ kind: "text", text }); return say(""); }]);
  const seen: string[] = [];
  await c.ask("hello", { onText: (text: string) => seen.push(text) });
  assert.deepEqual(seen.slice(0, pieces.length), pieces.map((_, i) => stripReasoningTags(pieces.slice(0, i + 1).join(""))), "as if the whole text were searched each time");
  assert.match(seen[pieces.length - 1], /Hi there\s+all$/);
});

// ---- MCP ----

test("an MCP message without end is cut off, not collected until memory runs out", { timeout: 60_000 }, async (t) => {
  const file = join(temp(t), "server.mjs");
  writeFileSync(file, `import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (l) => { const m = JSON.parse(l); if (m.id === undefined) return;
  if (m.method !== "tools/call") return console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "big" }] } }));
  const part = "x".repeat(1 << 20); const more = () => { while (process.stdout.write(part)); process.stdout.once("drain", more); }; more(); });`);
  const hub = new McpHub();
  t.after(() => hub.close());
  await hub.start([{ name: "s", config: { command: process.execPath, args: [file] } }]);
  const [big] = hub.buildToolDefinitions();
  await assert.rejects(() => within(Promise.resolve(big.execute("1", {})), 20_000, "the call"), /over 32 MB/);
});

test("ending an MCP server ends what it started", { skip: process.platform === "win32" }, async (t) => {
  const dir = temp(t), pidFile = join(dir, "pid"), file = join(dir, "server.mjs");
  writeFileSync(file, `import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (l) => { const m = JSON.parse(l); if (m.id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [] } })); });`);
  const hub = new McpHub();
  await hub.start([{ name: "s", config: { command: "/bin/sh", args: ["-c", `sleep 60 >/dev/null 2>&1 & echo $! > '${pidFile}'; '${process.execPath}' '${file}'`] } }]);
  const pid = Number(readFileSync(pidFile, "utf8"));
  t.after(() => { if (alive(pid)) process.kill(pid, "SIGKILL"); });
  assert.ok(alive(pid));
  await hub.close();
  assert.ok(await until(() => !alive(pid)), "its child has ended");
});

// ---- API ----

const API_KEY = "k".repeat(24);
async function api(t: any, ask: (key: string, input: any, sink: any) => Promise<any> = async () => ({ ok: true, text: "ok", usage: {} })) {
  const cfg = loadConfig(temp(t));
  cfg.api.port = 0;
  const server = new serverModule.ApiServer(cfg, API_KEY, { listModels: () => [], ask, stop: async () => true } as any, { info() {}, warn() {}, error() {} } as any, () => ({}));
  await server.start();
  t.after(() => { (server as any).server.closeAllConnections(); return server.stop(); });
  const port = (server as any).server.address().port as number;
  const call = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers: { authorization: `Bearer ${API_KEY}`, "content-type": "application/json", ...init.headers } });
  const chat = (body: any, headers: any = {}) => call("/v1/chat/completions", { method: "POST", headers, body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], ...body }) });
  return { server, port, call, chat };
}
async function streamed(res: Response): Promise<string> {
  return [...(await res.text()).matchAll(/^data: (\{.*\})$/gm)].map((m) => JSON.parse(m[1]).choices[0].delta.content ?? "").join("");
}

test("a request that is too large is told so", async (t) => {
  const { call } = await api(t);
  const res = await call("/v1/chat/completions", { method: "POST", body: JSON.stringify({ pad: "x".repeat(20 * 1024 * 1024) }) });
  assert.equal(res.status, 413);
});

test("a bad path or an overlong conversation name is the client's mistake, and says so", async (t) => {
  const { port, chat } = await api(t);
  const first = await new Promise<string>((resolve, reject) => {
    const s = connect(port, "127.0.0.1", () => s.write(`GET // HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${API_KEY}\r\nConnection: close\r\n\r\n`));
    let got = "";
    s.on("data", (d) => { got += d; }).on("end", () => resolve(got.split("\r\n")[0])).on("error", reject);
  });
  assert.match(first, / 400 /);
  assert.equal((await chat({ user: "x".repeat(300) })).status, 400);
});

test("a connection held open does not hold up the shutdown", async (t) => {
  const { server, call } = await api(t);
  let reached = false;
  server.route("GET", /^\/never$/, () => { reached = true; });
  const held = call("/never").then(() => "answered", () => "cut");
  assert.ok(await until(() => reached));
  await within(server.stop(100), 3_000, "stopping");
  assert.equal(await held, "cut");
});

test("once a shutdown begins nothing new is started, while reading still works", async (t) => {
  const { server, call, chat } = await api(t);
  server.drain();
  assert.equal((await chat({})).status, 503);
  assert.equal((await call("/health")).status, 200);
});

test("a streamed reply is whole: also text that got shorter on the way, or was never streamed", async (t) => {
  const shrinks = await api(t, async (_k, _i, sink) => { for (const s of ["Hello <think>aside", "Hello ", "Hello world"]) sink.onText(s); return { ok: true, text: "Hello world" }; });
  assert.match(await streamed(await shrinks.chat({ stream: true })), /world$/);
  const silent = await api(t, async () => ({ ok: true, text: "All of it at once" }));
  assert.equal(await streamed(await silent.chat({ stream: true })), "All of it at once");
  const noted = await api(t, async (_k, _i, sink) => { sink.onText("Half a reply"); return { ok: true, text: "Half a reply\n\n(cut off)" }; });
  assert.equal(await streamed(await noted.chat({ stream: true })), "Half a reply\n\n(cut off)");
});

test("a quiet event stream is kept open, and only while it is open", async () => {
  const written: string[] = [], closers: (() => void)[] = [];
  const res: any = { writableEnded: false, destroyed: false, write: (s: string) => written.push(s), on: (_e: string, f: () => void) => closers.push(f) };
  serverModule.sseKeepAlive(res, 10);
  const alive = setTimeout(() => {}, 1_000); // the timer itself holds nothing open
  assert.ok(await until(() => written.length >= 2));
  clearTimeout(alive);
  assert.match(written[0], /^:[^\n]*\n\n$/, "a comment, which clients ignore");
  for (const f of closers) f();
  const n = written.length;
  await pause(40);
  assert.equal(written.length, n);
});

// ---- gateway, hooks, schedules ----

test("a part of the gateway that cannot stop does not keep the others running", async (t) => {
  const stopped: string[] = [], errors: string[] = [];
  const gw = Object.assign(Object.create(Gateway.prototype), {
    cfg: { home: temp(t) }, pidFile: join(temp(t), "none"), plugins: [], log: { info() {}, error: (_m: string, d: any) => errors.push(d.part) },
    scheduler: { stop: async () => { throw new Error("stuck"); } }, telegram: { stop: () => { throw new Error("stuck too"); } },
    brain: { shutdown: async () => { stopped.push("brain"); } }, api: { drain() {}, stop: async () => { stopped.push("api"); } },
  });
  await gw.stop("test");
  assert.deepEqual(stopped, ["brain", "api"]);
  assert.deepEqual(errors, ["schedules", "telegram"]);
});

test("a delivery not yet begun when Carl stops is kept for the next start; one cut short is reported then", async (t) => {
  const home = temp(t), routes: any[] = [], asked: string[] = [];
  let release!: (v: any) => void;
  const gw: any = {
    cfg: { home, envFiles: [] }, log: { info() {}, warn() {}, error() {} }, send: async () => "", isStopping: false,
    brain: { reset: async () => {}, ask: (_k: string, i: any) => { asked.push(i.text); return new Promise((_, no) => { release = no; }); } },
  };
  const { journal } = mountHooks({ publicRoute: (_m: string, _p: RegExp, handler: any) => routes.push(handler) } as any, gw, { h: { prompt: "{{payload}}", deliver: "none" } as any });
  t.after(() => journal.close());
  for (const body of ["one", "two"]) await routes[0]({ headers: {} }, { writeHead() {}, setHeader() {}, end() {} }, new URL("http://x/hooks/h"), Buffer.from(body), true);
  assert.ok(await until(() => asked.length === 1));
  gw.isStopping = true;
  release(new Error("Carl is shutting down"));
  await pause(50);
  assert.equal(asked.length, 1);
  assert.deepEqual(journal.pending().map((d) => d.status).sort(), ["accepted", "running"]);
});

test("a command's output keeps letters that arrive in two parts", async () => {
  const out = await runCommand("printf '\\xf0\\x9f'; sleep 0.3; printf '\\x9a\\x80'", 10_000, undefined, { wrap: (a) => a, env: { PATH: process.env.PATH!, HOME: "/nonexistent" } });
  assert.equal(out, "🚀");
});

// ---- tools ----

test("reading a file starts its checks side by side, and what access says still comes first", async () => {
  const started: string[] = [];
  const op = (name: string, ms: number, work: () => any) => async () => { started.push(name); await pause(ms); return work(); };
  const tool = (work: () => any) => createReadToolDefinition("/", { operations: { access: op("access", 30, work), detectImageMimeType: op("kind", 5, () => null), readFile: op("read", 5, () => work() ?? Buffer.from("text")) } as any });
  const ok = tool(() => undefined).execute("1", { path: "/x" }, undefined as any, undefined as any, undefined as any);
  await pause(0);
  assert.deepEqual(started, ["access", "kind", "read"]);
  assert.match((await ok as any).content[0].text, /text/);
  let first = true;
  await assert.rejects(async () => tool(() => { throw new Error(first ? ((first = false), "from the read") : "from access"); }).execute("2", { path: "/x" }, undefined as any, undefined as any, undefined as any), /from access/);
});

test("writing into a folder that exists starts no process to make it", async (t) => {
  const ops = guardedFileOps({ sandboxProfile: "/nonexistent/profile.sb" } as any); // any sandboxed command would fail
  await ops.mkdir(temp(t));
  await assert.rejects(async () => ops.mkdir(join(temp(t), "new")));
});

// ---- command line ----

test("bin/carl starts from a link, a relative path, the PATH, and a folder with a space in its name", { skip: process.platform === "win32" }, (t) => {
  const dir = join(temp(t), "a folder");
  mkdirSync(dir);
  symlinkSync(join(ROOT, "bin", "carl"), join(dir, "carl"));
  const env = { ...ENV, CARL_HOME: dir, CDPATH: "/" };
  const version = (cmd: string, opts: any = {}) => { const r = spawnSync(cmd, ["--version"], { encoding: "utf8", env, ...opts }); return r.status === 0 ? r.stdout : r.stderr; };
  const want = version(join(ROOT, "bin", "carl"));
  assert.match(want, /\d+\.\d+\.\d+/);
  assert.equal(version(join(dir, "carl")), want);
  assert.equal(version("./carl", { cwd: dir }), want);
  assert.equal(version("bin/carl", { cwd: ROOT }), want);
  assert.equal(version("carl", { env: { ...env, PATH: `${dir}:${ENV.PATH}` } }), want);
});

test("doctor asks every account at once, reports them in order, and asks for each login once", { skip: process.platform === "win32" }, (t) => {
  const home = temp(t), claude = join(home, "claude"), trace = join(home, "trace");
  writeFileSync(claude, `#!/bin/sh\necho start >> '${trace}'\nsleep 0.5\necho end >> '${trace}'\necho '{"loggedIn":true}'\n`);
  chmodSync(claude, 0o755);
  writeFileSync(join(home, "carl.json"), JSON.stringify({ model: "claude-code/opus", fallbackModels: ["claude-code/sonnet"], claude: { command: claude, configDirs: ["acct-1", "acct-2", "acct-3"].map((d) => join(home, d)) }, telegram: { enabled: false }, api: { enabled: false }, update: { check: false } }));
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "main.ts"), "doctor"], { env: { PATH: ENV.PATH, HOME: home, CARL_HOME: home }, encoding: "utf8", timeout: 30_000 });
  assert.match(r.stdout, /Claude Code logged in: \S+acct-1, \S+acct-2, \S+acct-3$/m, r.stdout + r.stderr);
  assert.deepEqual(readFileSync(trace, "utf8").trim().split("\n"), ["start", "start", "start", "end", "end", "end"]);
});
