// The real Carl stack against scripted providers: a router route refuses with a 402 "insufficient
// credits" before writing anything. Pi does not retry that error class, so Carl must bench the route and answer the
// same turn on the next model without stalling. The fallback event and the log name the cause.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { Brain } from "../src/brain.ts";
import { ensureHome, loadConfig } from "../src/config.ts";
import { Log } from "../src/log.ts";
import { Psyche } from "../src/psyche.ts";
const ROUTE_ID = "vendor/model-x:variant";

const faux = registerFauxProvider({ models: [{ id: "faux-1", contextWindow: 200_000, maxTokens: 8_000 }] });

const modelDef = (id: string, name: string) => ({ id, name, reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 8_000 });

/** A Carl home whose two providers both point at the scripted api. */
function home(): string {
  const root = mkdtempSync(join(tmpdir(), "carl-openrouter-fallback-"));
  const carl = join(root, "carl"), agentDir = join(root, "agent");
  mkdirSync(carl); mkdirSync(agentDir);
  writeFileSync(join(carl, "carl.json"), JSON.stringify({
    model: "router-a/vendor/model-x:variant",
    fallbackModels: ["plan-b/model-y"],
    agentDir, thinking: "medium", tools: [], claude: { enabled: false },
    ultracompress: "off", telegram: { enabled: false }, api: { enabled: false },
  }));
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: {
    "router-a": { api: faux.api, baseUrl: "http://127.0.0.1:9", apiKey: "test",
      models: [modelDef(ROUTE_ID, "Model X")] },
    "plan-b": { api: faux.api, baseUrl: "http://127.0.0.1:9", apiKey: "test",
      models: [modelDef("model-y", "Model Y")] },
  } }));
  return carl;
}

test("an OpenRouter 402 before output moves the turn to the next tier and names the cause", async (t) => {
  const carl = home();
  t.after(() => rmSync(join(carl, ".."), { recursive: true, force: true }));
  const cfg = loadConfig(carl);
  ensureHome(cfg);
  const psyche = new Psyche(cfg.home);
  psyche.seed();
  const warnings: { msg: string; data?: unknown }[] = [];
  const log = { info: () => {}, debug: () => {}, error: () => {},
    warn: (msg: string, data?: unknown) => warnings.push({ msg, data }) };
  const brain = new Brain(cfg, psyche, log as any, () => []);
  const fallbacks: any[] = [];
  brain.on("fallback", (e) => fallbacks.push(e));
  await brain.init();
  t.after(() => brain.shutdown());
  faux.setResponses([
    fauxAssistantMessage("", { stopReason: "error",
      errorMessage: "OpenRouter error (402): insufficient credits to run vendor/model-x:variant" }),
    fauxAssistantMessage(fauxText("CARL-OR-OK")),
  ]);
  const result = await brain.ask("cli:openrouter", { text: "Reply with exactly: CARL-OR-OK", source: "cli" });
  assert.ok(result.ok, result.error);
  // The scripted api stamps its own provider id on messages; the model id shows which route answered.
  assert.equal(result.model, "faux/model-y", "the next model answered the turn");
  assert.match(result.text, /CARL-OR-OK/);
  assert.equal(fallbacks.length, 1, "one fallback event");
  assert.equal(fallbacks[0].from, "router-a/vendor/model-x:variant");
  assert.equal(fallbacks[0].to, "plan-b/model-y");
  assert.match(fallbacks[0].reason, /402|insufficient credits/, "the event names the provider's own words");
  assert.ok(warnings.some((w) => /next model in the fallback chain/.test(w.msg) && /insufficient credits/.test(JSON.stringify(w.data))),
    "the logged warning names the cause");
  // The refused route stays benched: the next turn starts on the next model without hitting the refused route again.
  const callsBefore = faux.state.callCount;
  faux.setResponses([fauxAssistantMessage(fauxText("second"))]);
  const second = await brain.ask("cli:openrouter", { text: "again", source: "cli" });
  assert.ok(second.ok, second.error);
  assert.equal(second.model, "faux/model-y");
  assert.equal(faux.state.callCount - callsBefore, 1, "the benched route was not called again");
});

test("an OpenRouter 404 \"no endpoints available\" also moves to the next tier", async (t) => {
  const carl = home();
  t.after(() => rmSync(join(carl, ".."), { recursive: true, force: true }));
  const cfg = loadConfig(carl);
  ensureHome(cfg);
  const psyche = new Psyche(cfg.home);
  psyche.seed();
  const log = { info: () => {}, debug: () => {}, error: () => {}, warn: () => {} };
  const brain = new Brain(cfg, psyche, log as any, () => []);
  const fallbacks: any[] = [];
  brain.on("fallback", (e) => fallbacks.push(e));
  await brain.init();
  t.after(() => brain.shutdown());
  faux.setResponses([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "OpenRouter error (404): no endpoints available for this model" }),
    fauxAssistantMessage(fauxText("CARL-OR-OK")),
  ]);
  const result = await brain.ask("cli:openrouter", { text: "Reply with exactly: CARL-OR-OK", source: "cli" });
  assert.ok(result.ok, result.error);
  assert.equal(result.model, "faux/model-y");
  assert.equal(fallbacks.length, 1);
  assert.match(fallbacks[0].reason, /no endpoints available/);
});

test("a refusal after output is not retried on another model, but its route stays benched", async (t) => {
  const carl = home();
  t.after(() => rmSync(join(carl, ".."), { recursive: true, force: true }));
  const cfg = loadConfig(carl);
  ensureHome(cfg);
  const psyche = new Psyche(cfg.home);
  psyche.seed();
  const log = { info: () => {}, debug: () => {}, error: () => {}, warn: () => {} };
  const brain = new Brain(cfg, psyche, log as any, () => []);
  const fallbacks: any[] = [];
  brain.on("fallback", (e) => fallbacks.push(e));
  await brain.init();
  t.after(() => brain.shutdown());
  faux.setResponses([
    fauxAssistantMessage("half an answer", { stopReason: "error", errorMessage: "OpenRouter error (402): insufficient credits" }),
  ]);
  const result = await brain.ask("cli:openrouter", { text: "say something", source: "cli" });
  assert.equal(result.ok, false, "the turn ends on its own model when it already wrote something");
  assert.match(result.error ?? "", /402|insufficient credits/);
  assert.equal(fallbacks.length, 0, "no silent mid-turn model switch");
  assert.ok((brain.routerState.get("router-a/vendor/model-x:variant") ?? 0) > Date.now(),
    "the failed route is benched for the next turn");
});

test("a mid-turn upstream outage after completed tool calls continues on the fallback without re-running tools", async (t) => {
  const carl = home();
  t.after(() => rmSync(join(carl, ".."), { recursive: true, force: true }));
  const cfg = loadConfig(carl);
  ensureHome(cfg);
  const psyche = new Psyche(cfg.home);
  psyche.seed();
  const log = { info: () => {}, debug: () => {}, error: () => {}, warn: () => {} };
  let toolRuns = 0;
  const pingTool = {
    name: "ping",
    label: "Ping",
    description: "Test tool",
    parameters: Type.Object({}),
    async execute() {
      toolRuns++;
      return { content: [{ type: "text" as const, text: "pong" }], details: {} };
    },
  };
  const brain = new Brain(cfg, psyche, log as any, () => [pingTool]);
  const fallbacks: any[] = [];
  brain.on("fallback", (e) => fallbacks.push(e));
  await brain.init();
  t.after(() => brain.shutdown());

  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("ping", {})),
    fauxAssistantMessage([{ type: "thinking", thinking: "" } as any], {
      stopReason: "error",
      errorMessage: "upstream_error: The model is temporarily unavailable. Please try again later.",
    }),
    fauxAssistantMessage(fauxText("FINISHED-AFTER-TOOL")),
  ]);
  const result = await brain.ask("cli:midturn", { text: "Run ping and report", source: "cli" });
  assert.ok(result.ok, result.error);
  assert.equal(result.model, "faux/model-y", "the fallback finished the turn after the completed tool call");
  assert.match(result.text, /FINISHED-AFTER-TOOL/);
  assert.equal(toolRuns, 1, "the completed tool call was not duplicated");
  assert.equal(fallbacks.length, 1);
  assert.equal(fallbacks[0].from, "router-a/vendor/model-x:variant");
  assert.equal(fallbacks[0].to, "plan-b/model-y");
  assert.match(fallbacks[0].reason, /temporarily unavailable/);
  assert.ok((brain.routerState.get("router-a/vendor/model-x:variant") ?? 0) > Date.now(), "the failed model is benched");
});

test("when every fallback in the chain also fails mid-turn, the run settles cleanly without looping", async (t) => {
  const carl = home();
  t.after(() => rmSync(join(carl, ".."), { recursive: true, force: true }));
  const cfg = loadConfig(carl);
  ensureHome(cfg);
  const psyche = new Psyche(cfg.home);
  psyche.seed();
  const log = { info: () => {}, debug: () => {}, error: () => {}, warn: () => {} };
  const brain = new Brain(cfg, psyche, log as any, () => []);
  const fallbacks: any[] = [];
  brain.on("fallback", (e) => fallbacks.push(e));
  await brain.init();
  t.after(() => brain.shutdown());

  faux.setResponses([
    fauxAssistantMessage([{ type: "thinking", thinking: "" } as any], {
      stopReason: "error",
      errorMessage: "upstream_error: The model is temporarily unavailable. Please try again later.",
    }),
    fauxAssistantMessage([{ type: "thinking", thinking: "" } as any], {
      stopReason: "error",
      errorMessage: "model_backend_error: The model is temporarily unavailable. Please try again later.",
    }),
  ]);
  const result = await brain.ask("cli:exhausted", { text: "hello", source: "cli" });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /model_backend_error/);
  assert.equal(fallbacks.length, 1);
});

test("a conversation explicitly pinned off carl/auto does not silently fall back", async (t) => {
  const carl = home();
  t.after(() => rmSync(join(carl, ".."), { recursive: true, force: true }));
  const cfg = loadConfig(carl);
  ensureHome(cfg);
  const psyche = new Psyche(cfg.home);
  psyche.seed();
  const log = { info: () => {}, debug: () => {}, error: () => {}, warn: () => {} };
  const brain = new Brain(cfg, psyche, log as any, () => []);
  const fallbacks: any[] = [];
  brain.on("fallback", (e) => fallbacks.push(e));
  await brain.init();
  t.after(() => brain.shutdown());

  await brain.setModel("cli:pinned", "router-a/vendor/model-x:variant");
  faux.setResponses([
    fauxAssistantMessage("", {
      stopReason: "error",
      errorMessage: "upstream_error: The model is temporarily unavailable. Please try again later.",
    }),
  ]);
  const result = await brain.ask("cli:pinned", { text: "hello", source: "cli" });
  assert.equal(result.ok, false);
  assert.equal(fallbacks.length, 0);
});
