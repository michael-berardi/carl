// What a conversation promises whatever engine runs it: history that is never lost or mixed up, one model worker per turn,
// failures that move on or are repeated, the configured budget, and no argument or image a tool or model cannot take.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall, registerFauxProvider } from "./faux-provider.ts";
import { Brain, sessionDir, transcriptEntries } from "../src/brain.ts";
import { ensureHome, loadConfig } from "../src/config.ts";
import { collectBehaviourReplies } from "../src/gateway.ts";
import { registerCustomApi, unregisterCustomApi } from "../src/model-registry.ts";
import { Psyche } from "../src/psyche.ts";

const faux = registerFauxProvider();
const KEY = "api:engine";

interface Setup { config?: any; models?: Record<string, any>; tools?: () => any[]; home?: string; auth?: any }

async function open(t: any, setup: Setup = {}) {
  const root = setup.home ?? mkdtempSync(join(tmpdir(), "carl-engine-"));
  if (!setup.home) t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "carl"), agentDir = join(root, "agent");
  mkdirSync(home, { recursive: true }); mkdirSync(agentDir, { recursive: true });
  const model = (id: string, extra: any = {}) => ({ id, name: id, input: ["text"], contextWindow: 200_000, maxTokens: 8_000, ...extra });
  const providers: Record<string, any> = {};
  for (const [ref, extra] of Object.entries({ "plan-a/x": {}, "plan-b/y": {}, ...setup.models })) {
    const [p, id] = ref.split("/");
    (providers[p] ??= { api: faux.api, baseUrl: "https://llm.example.test/v1", apiKey: "k", models: [] }).models.push(model(id, extra));
  }
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers }));
  if (setup.auth) writeFileSync(join(agentDir, "auth.json"), JSON.stringify(setup.auth));
  writeFileSync(join(home, "carl.json"), JSON.stringify({ model: "plan-a/x", agentDir, tools: [], claude: { enabled: false }, telegram: { enabled: false }, api: { enabled: false }, ...setup.config }));
  const cfg = loadConfig(home);
  ensureHome(cfg);
  const psyche = new Psyche(cfg.home);
  psyche.seed();
  const logs: { level: string; msg: string; data?: any }[] = [];
  const log: any = Object.fromEntries(["info", "debug", "warn", "error"].map((level) => [level, (msg: string, data?: any) => logs.push({ level, msg, data })]));
  const brain = new Brain(cfg, psyche, log, setup.tools ?? (() => []));
  brain.retryBaseMs = 5;
  await brain.init();
  let down = false;
  const close = async () => { if (!down) { down = true; await brain.shutdown(); } };
  t.after(close);
  faux.clearCalls();
  const ask = (text: string, key = KEY, extra: any = {}) => brain.ask(key, { text, source: "api", ...extra });
  const convo = (key = KEY) => (brain as any).conversations.get(key);
  return { root, home, cfg, brain, logs, ask, convo, close, dir: sessionDir(home, KEY) };
}

const say = (text: string) => fauxAssistantMessage(fauxText(text));
const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });
const sent = (i = -1) => JSON.stringify(faux.calls.at(i).messages);
const words = (file: string) => transcriptEntries(file).flatMap((e) => e.message.content).map((c: any) => c.text).join("|");

test("a fresh start keeps the old conversation on disk, and a restart does not bring it back", async (t) => {
  const c = await open(t);
  faux.setResponses([say("first answer"), say("second answer")]);
  await c.ask("remember the heron");
  await c.brain.reset(KEY);
  const kept = readdirSync(c.dir).filter((f) => /^transcript-\d+\.json$/.test(f));
  assert.equal(kept.length, 1);
  assert.equal(words(join(c.dir, kept[0])), "remember the heron|first answer");
  await c.close();
  const again = await open(t, { home: c.root });
  faux.setResponses([say("second answer")]);
  await again.ask("what did I say?");
  assert.doesNotMatch(sent(), /heron/);
  assert.match(words(join(c.dir, kept[0])), /heron/, "still there after new messages");
});

test("a turn cut short by a fresh start cannot write its talk into the new conversation", async (t) => {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const slow = { name: "slow", description: "", parameters: { type: "object", properties: {} }, execute: async () => { await held; return { content: [{ type: "text", text: "late" }] }; } };
  const c = await open(t, { tools: () => [slow] });
  (c.brain as any).settle = async (convo: any) => { await convo.session.abort(); }; // as if the old turn outlasted the wait
  faux.setResponses([fauxAssistantMessage(fauxToolCall("slow", {})), say("fresh answer"), say("fresh again")]);
  const old = c.ask("the old secret plan");
  while (!c.convo()?.busy || !faux.calls.length) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 30));
  await c.brain.reset(KEY);
  await c.ask("hello");
  release();
  await old;
  await c.ask("and now?");
  assert.doesNotMatch(sent(), /old secret plan/);
  assert.doesNotMatch(readFileSync(join(c.dir, "transcript.json"), "utf8"), /old secret plan/);
});

test("a conversation from a release before 0.28 is carried over once, as words", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "carl-legacy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = sessionDir(join(root, "carl"), KEY);
  mkdirSync(dir, { recursive: true });
  const at = new Date().toISOString();
  const msg = (id: string, role: string, content: any, extra = {}) => ({ type: "message", id, timestamp: at, message: { role, content, ...extra } });
  writeFileSync(join(dir, "2026-01-01_old.jsonl"), [
    { type: "session", id: "s" },
    msg("m1", "user", "ancient question"), msg("m2", "assistant", [{ type: "text", text: "ancient answer" }]),
    msg("m3", "user", [{ type: "text", text: "kept question" }]),
    { type: "compaction", id: "c1", summary: "they spoke of herons", firstKeptEntryId: "m3" },
    msg("m4", "assistant", [{ type: "thinking", thinking: "hm" }, { type: "toolCall", id: "t1", name: "bash", arguments: {} }]),
    msg("m5", "toolResult", [{ type: "text", text: "tool output" }]),
    msg("m6", "assistant", [{ type: "text", text: "kept answer" }]),
    msg("m7", "assistant", [{ type: "text", text: "half a" }], { stopReason: "aborted" }),
  ].map((e) => JSON.stringify(e)).join("\n") + "\n{broken");
  const c = await open(t, { home: root });
  faux.setResponses([say("yes")]);
  await c.ask("still there?");
  const request = sent();
  for (const want of [/spoke of herons/, /kept question/, /kept answer/, /still there\?/]) assert.match(request, want);
  for (const not of [/ancient/, /tool output/, /half a/]) assert.doesNotMatch(request, not);
  await c.brain.reset(KEY);
  await c.close();
  const again = await open(t, { home: root });
  faux.setResponses([say("no")]);
  await again.ask("and now?");
  assert.doesNotMatch(sent(), /kept question/, "a fresh start stays fresh");
});

test("individuation reads what was said in this engine's transcripts", async (t) => {
  const c = await open(t);
  const before = Date.now() - 1;
  faux.setResponses([say("the bridge is open")]);
  await c.ask("is the bridge open?");
  const replies = collectBehaviourReplies(transcriptEntries(join(c.dir, "transcript.json")), KEY, before);
  assert.equal(replies.length, 1);
  assert.match(replies[0], /is the bridge open\?.*the bridge is open/);
});

test("a refusal known only by its HTTP status moves on, and the next model gets its own limits", async (t) => {
  const c = await open(t, { config: { fallbackModels: ["plan-b/y"], contextBudget: 90_000, thinking: "high", keepRecentTokens: 1_000 }, models: { "plan-a/x": { maxTokens: 60_000, reasoning: true }, "plan-b/y": { maxTokens: 4_000, contextWindow: 32_000 } } });
  for (const [status, text] of [[503, "OpenAI Chat API 503: {}"], [402, "OpenAI Chat API 402: {}"], [429, "Anthropic API 429: {}"]] as const) {
    c.brain.routerState.clear();
    faux.clearCalls();
    faux.setResponses([httpError(status, text), say("answered")]);
    const r = await c.ask(`go ${status}`);
    assert.equal(r.model, "plan-b/y", String(status));
    assert.equal(r.text, "answered");
    assert.deepEqual(faux.calls.map((x) => x.maxOutputTokens), [60_000, 4_000]);
    assert.deepEqual(faux.calls.map((x) => x.effort), ["high", "off"], "a model that does not reason is sent no thinking level");
    assert.equal(c.convo().agent.contextWindow, 32_000);
  }
});

test("a passing failure is repeated on the same model; a lasting one, or one after words, is not", async (t) => {
  const c = await open(t);
  faux.setResponses([httpError(503, "OpenAI Chat API 503: busy"), httpError(502, "stream ended"), say("there")]);
  assert.equal((await c.ask("a")).text, "there");
  assert.equal(faux.calls.length, 3);
  assert.equal(JSON.parse(sent()).filter((m: any) => m.role === "user").length, 1, "the message is not repeated");

  faux.clearCalls();
  faux.setResponses(Array.from({ length: 9 }, () => httpError(503, "OpenAI Chat API 503: busy")));
  const out = await c.ask("b");
  assert.equal(out.ok, false);
  assert.match(out.error!, /HTTP 503/);
  assert.equal(faux.calls.length, 4, "three more tries, then the failure is told");

  for (const step of [httpError(400, "OpenAI Chat API 400: bad"), httpError(429, "usage limit reached"), fauxAssistantMessage(fauxText("half an ans"), { stopReason: "error", errorMessage: "HTTP 503" })]) {
    faux.clearCalls();
    faux.setResponses([step, say("never")]);
    assert.equal((await c.ask("c")).ok, false);
    assert.equal(faux.calls.length, 1);
  }
});

test("a lost network is named, so a schedule knows to wait for it", async (t) => {
  const c = await open(t);
  const dns = () => new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND llm.example.test"), { code: "ENOTFOUND" }) });
  faux.setResponses([dns(), dns(), dns(), dns()]);
  assert.match((await c.ask("a")).error!, /getaddrinfo ENOTFOUND llm\.example\.test/);
  faux.setResponses([dns(), say("one-shot answer")]);
  assert.equal(await c.brain.oneShot("b"), "one-shot answer");
});

test("a stop ends a turn that is waiting to try again, or has not begun", async (t) => {
  const c = await open(t);
  c.brain.retryBaseMs = 60_000;
  faux.setResponses([httpError(503, "OpenAI Chat API 503: busy"), say("never")]);
  const run = c.ask("a");
  while (!c.logs.some((l) => /trying again/.test(l.msg))) await new Promise((r) => setTimeout(r, 5));
  assert.equal(await c.brain.stop(KEY), true);
  assert.equal((await run).aborted, true);
  faux.clearCalls();
  const prompt = (c.brain as any).resolveSystemPromptForTurn.bind(c.brain);
  (c.brain as any).resolveSystemPromptForTurn = async (...a: any[]) => { await c.brain.stop(KEY); return prompt(...a); };
  faux.setResponses([say("never")]);
  assert.equal((await c.ask("b")).aborted, true);
  assert.equal(faux.calls.length, 0);
});

test("contextBudget decides when Carl compacts, not the window a provider reports", async (t) => {
  const c = await open(t, { config: { contextBudget: 50_000, keepRecentTokens: 1_000 } });
  const reported = (contextWindow: number) => fauxAssistantMessage(fauxText("ok"), { usage: { input: 10, output: 5, contextWindow } });
  faux.setResponses([reported(1_000_000)]);
  await c.ask("a");
  assert.equal(c.convo().agent.contextWindow, 50_000);
  faux.setResponses([reported(20_000)]);
  await c.ask("b");
  assert.equal(c.convo().agent.contextWindow, 20_000, "a login whose real window is smaller is respected");
});

test("cost comes from the prices in models.json, and the transcript names Carl's model", async (t) => {
  const c = await open(t, { models: { "plan-a/x": { cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 } } } });
  const events: any[] = [];
  c.brain.on("transcript", (e) => events.push(e));
  faux.setResponses([fauxAssistantMessage(fauxText("ok"), { usage: { input: 1_000, output: 100, cacheRead: 10_000, cacheWrite: 0 } })]);
  const r = await c.ask("a");
  assert.ok(Math.abs(r.usage.cost - 0.0075) < 1e-9, String(r.usage.cost));
  const reply = events.find((e) => e.role === "assistant");
  assert.equal(reply.model, "plan-a/x");
  assert.ok(Math.abs(reply.usage.cost - 0.0075) < 1e-9);
});

test("a model that cannot see images is told there was one", async (t) => {
  const c = await open(t, { models: { "plan-a/sees": { input: ["text", "image"] } } });
  const images = [{ type: "image", data: "aGk=", mimeType: "image/png" }];
  faux.setResponses([say("a"), say("b")]);
  await c.ask("look", KEY, { images });
  assert.doesNotMatch(sent(), /aGk=/);
  assert.match(sent(), /image omitted: this model cannot see images/);
  await c.brain.setModel(KEY, "plan-a/sees");
  await c.ask("and now?");
  assert.match(sent(), /aGk=/, "the conversation itself keeps the image");
});

test("a cut-off write neither asks nor runs, and an empty file is not left behind", async (t) => {
  const c = await open(t, { config: { tools: ["write", "edit"] } });
  const file = join(c.cfg.workspace, "notes.txt");
  writeFileSync(file, "keep me");
  faux.setResponses([fauxAssistantMessage([fauxToolCall("write", { path: file }), fauxToolCall("edit", { path: file, oldText: "keep me" })]), say("done")]);
  await c.ask("go");
  assert.equal(readFileSync(file, "utf8"), "keep me");
  assert.match(sent(), /invalid arguments for write: content is required/);
  assert.match(sent(), /invalid arguments for edit: newText is required/);
});

test("a model worker serves one turn at a time, the corrected reply included", async (t) => {
  let clash = 0, workers = 0;
  registerCustomApi("worker-test", () => {
    workers++;
    let busy = false;
    return {
      name: "worker",
      async complete(req: any) {
        if (busy) clash++;
        busy = true;
        await new Promise((r) => setTimeout(r, 40));
        busy = false;
        return { content: [{ type: "text", text: /fix it/.test(JSON.stringify(req.messages.at(-1))) ? "good" : "bad" }], stopReason: "end_turn", usage: {} };
      },
    };
  });
  t.after(() => unregisterCustomApi("worker-test"));
  const c = await open(t);
  (c.brain as any).runtime.registerProvider("claude-code", { api: "worker-test", apiKey: "x", models: [{ provider: "claude-code", id: "m", name: "m", contextWindow: 200_000, maxTokens: 8_000 }] });
  c.brain.replyCheck = (_k, reply) => (reply === "bad" ? "fix it" : undefined);
  const keys = ["api:one", "api:two", "api:three"];
  for (const k of keys) await c.brain.setModel(k, "claude-code/m");
  const first = c.ask("go", keys[0]);
  await new Promise((r) => setTimeout(r, 55)); // the first turn is on its corrected reply
  const all = await Promise.all([first, c.ask("go", keys[1]), c.ask("go", keys[2])]);
  assert.deepEqual(all.map((r) => r.text), ["good", "good", "good"]);
  assert.equal(clash, 0);
  assert.ok(workers <= 3, "workers are reused");
});

test("a broken mcp.json costs the MCP tools, not the conversation", async (t) => {
  const c = await open(t, { config: { mcp: true } });
  writeFileSync(join(c.home, "mcp.json"), "{ not json");
  faux.setResponses([say("still here")]);
  assert.equal((await c.ask("a")).text, "still here");
  assert.ok(c.logs.some((l) => l.level === "error" && /mcp\.json cannot be read/.test(l.msg)));
  writeFileSync(join(c.home, "mcp.json"), JSON.stringify({ mcpServers: { remote: { url: "https://mcp.example.test" } } }));
  faux.setResponses([say("here too")]);
  assert.equal((await c.ask("a", "api:other")).text, "here too");
  assert.ok(c.logs.some((l) => /only servers started by a command/.test(l.msg) && l.data.server === "remote"));
});

test("an extension's mistake is logged and the turn goes on; a broken check still stops the tool", async (t) => {
  const ran: string[] = [];
  const tool = { name: "act", description: "", parameters: { type: "object", properties: {} }, execute: async () => { ran.push("act"); return { content: [{ type: "text", text: "ran" }] }; } };
  const root = mkdtempSync(join(tmpdir(), "carl-ext-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ended = join(root, "ended");
  writeFileSync(join(root, "bad.mjs"), `import { writeFileSync } from "node:fs";
export default (api) => {
  for (const e of ["agent_start", "before_agent_start"]) api.on(e, (_e, ctx) => ctx.ui.notify("x"));
  api.on("agent_end", () => writeFileSync(${JSON.stringify(ended)}, "yes"));
  api.on("tool_call", () => { throw new Error("check broke"); });
};`);
  const c = await open(t, { tools: () => [tool], config: { extensions: [join(root, "bad.mjs")] } });
  faux.setResponses([fauxAssistantMessage(fauxToolCall("act", {})), say("fine")]);
  const r = await c.ask("go");
  assert.equal(r.text, "fine");
  assert.deepEqual(ran, []);
  assert.ok(c.logs.some((l) => l.msg === "extension handler failed" && l.data.event === "agent_start"));
  assert.ok(existsSync(ended));
});

test("an extension that fails while loading is logged, also when it loads asynchronously", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "carl-ext-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "late.mjs"), "export default async (api) => { await null; api.notAThing(); };");
  const c = await open(t, { config: { extensions: [join(root, "late.mjs")] } });
  faux.setResponses([say("fine")]);
  assert.equal((await c.ask("go")).text, "fine");
  assert.ok(c.logs.some((l) => l.msg === "extension failed to load" && /notAThing/.test(l.data.error)));
});

test("the skills list reads block descriptions and leaves out skills the operator runs by name", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "carl-skills-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const skill = (name: string, front: string) => { mkdirSync(join(root, name)); writeFileSync(join(root, name, "SKILL.md"), `---\nname: ${name}\n${front}\n---\nbody`); };
  skill("folded", "description: >-\n  Use when the\n  bridge is open.\nlicense: MIT");
  skill("plain", 'description: "Plain words"');
  skill("hidden", "description: secret\ndisable-model-invocation: true");
  const c = await open(t, { config: { skills: [root] } });
  const { systemPrompt } = await c.brain.inspect();
  assert.match(systemPrompt, /- folded: Use when the bridge is open\. \(/);
  assert.match(systemPrompt, /- plain: Plain words \(/);
  assert.doesNotMatch(systemPrompt, /- hidden:|secret/);
});

test("the models on offer are those that can be called", async (t) => {
  const c = await open(t, { config: { fallbackModels: ["anthropic/any-model", "openai/other-model"] }, auth: { anthropic: { type: "api_key", key: "k" } } });
  const env = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  t.after(() => { if (env !== undefined) process.env.OPENAI_API_KEY = env; });
  const list = c.brain.listModels();
  assert.ok(list.includes("plan-a/x"));
  assert.ok(list.includes("anthropic/any-model"), "signed in, and needs no models.json entry");
  assert.ok(!list.includes("openai/other-model"), "not signed in");
  assert.equal(c.brain.usableModel("anthropic/not-in-carl-json"), true, "what UltraTerm's model picker asks");
  assert.equal(c.brain.usableModel("openai/other-model"), false);
});
