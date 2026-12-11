// Logins and model routes: a login is never lost or spent twice, and each provider is spoken to the way it expects.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeFrom, codexSignIn } from "../src/codex-login.ts";
import { login } from "../src/login.ts";
import { CarlModelRegistry } from "../src/model-registry.ts";
import { isExhaustion, isOutage, isTransientFailure, providerErrorText } from "../src/router.ts";
import { isProviderAccessFailure } from "../src/provider-failure.ts";

const jwt = (account: string) => `h.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url")}.s`;

function home(t: any, models: unknown = {}, auth?: unknown, env: NodeJS.ProcessEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "carl-registry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "models.json"), JSON.stringify(models));
  if (auth !== undefined) writeFileSync(join(dir, "auth.json"), typeof auth === "string" ? auth : JSON.stringify(auth));
  const open = () => new CarlModelRegistry({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json"), env });
  return { dir, open, registry: open(), stored: () => JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")) };
}

function fakeFetch(t: any, handler: (url: string, init: any) => Promise<Response> | Response) {
  const real = globalThis.fetch;
  globalThis.fetch = ((url: any, init: any) => Promise.resolve(handler(String(url), init))) as any;
  t.after(() => { globalThis.fetch = real; });
}

test("an expiring sign-in is refreshed once, however many turns and processes need it", async (t) => {
  let posts = 0;
  fakeFetch(t, async (_url, init) => {
    posts++;
    const token = JSON.parse(init.body).refresh_token;
    await new Promise((r) => setTimeout(r, 60));
    // The provider takes each refresh token once; a second use signs the account out.
    return token === "r1" ? Response.json({ access_token: "a2", refresh_token: "r2", expires_in: 3600 }) : new Response("", { status: 401 });
  });
  const { open, stored, dir } = home(t, {}, { "openai-codex": { type: "oauth", access: "a1", refresh: "r1", expires: Date.now() - 1 }, other: { type: "api_key", key: "keep" } });
  const answers = await Promise.all([open().getAuth("openai-codex"), open().getAuth("openai-codex"), open().getAuth("openai-codex")]);
  assert.deepEqual(answers.map((a) => a?.apiKey), ["a2", "a2", "a2"]);
  assert.equal(posts, 1);
  assert.equal(stored()["openai-codex"].refresh, "r2");
  assert.equal(stored().other.key, "keep");
  assert.equal(existsSync(join(dir, "auth.json.lock")), false, "the lock is released");
});

test("a sign-in another process is refreshing is waited for, not refreshed again", async (t) => {
  fakeFetch(t, () => { throw new Error("must not refresh"); });
  const { dir, registry } = home(t, {}, { "openai-codex": { type: "oauth", access: "a1", refresh: "r1", expires: Date.now() - 1 } });
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(dir, "auth.json.lock"));
  const waiting = registry.getAuth("openai-codex");
  await new Promise((r) => setTimeout(r, 250));
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ "openai-codex": { type: "oauth", access: "theirs", refresh: "r2", expires: Date.now() + 3_600_000 } }));
  rmSync(join(dir, "auth.json.lock"), { recursive: true });
  assert.equal((await waiting)?.apiKey, "theirs");
});

test("a dead sign-in names itself and the fix; an outage of the login server is not called a dead login", async (t) => {
  let status = 401;
  fakeFetch(t, () => new Response("", { status }));
  const { registry, stored } = home(t, {}, { "openai-codex": { type: "oauth", access: "a1", refresh: "r1", expires: 1 } });
  const failure = await registry.getAuth("openai-codex").then(() => "", (e) => e.message);
  assert.match(failure, /expired or was revoked \(HTTP 401\); run `carl login openai-codex`/);
  status = 503;
  await assert.rejects(() => registry.getAuth("openai-codex"), /could not refresh.*HTTP 503/);
  assert.equal(stored()["openai-codex"].refresh, "r1", "the login is kept");
});

test("a damaged login file is never replaced, and a linked one stays linked", (t) => {
  const broken = home(t, {}, '{"anthropic": {"key": "k"}');
  assert.throws(() => broken.registry.saveApiKey("openai", "new"), /cannot read .*nothing was changed/);
  assert.throws(() => broken.registry.logout("anthropic"), /nothing was changed/);
  assert.equal(readFileSync(join(broken.dir, "auth.json"), "utf8"), '{"anthropic": {"key": "k"}');

  const shared = home(t);
  writeFileSync(join(shared.dir, "shared.json"), JSON.stringify({ openai: { type: "api_key", key: "old" } }));
  symlinkSync(join(shared.dir, "shared.json"), join(shared.dir, "auth.json"));
  shared.registry.saveApiKey("anthropic", "new");
  assert.ok(lstatSync(join(shared.dir, "auth.json")).isSymbolicLink());
  assert.deepEqual(JSON.parse(readFileSync(join(shared.dir, "shared.json"), "utf8")), { openai: { type: "api_key", key: "old" }, anthropic: { type: "api_key", key: "new" } });
});

test("keys and headers may be written as $NAME or a !command", async (t) => {
  const { registry } = home(t, { providers: {
    a: { baseUrl: "https://a.test/v1", apiKey: "$A_KEY", models: [{ id: "m" }] },
    b: { baseUrl: "https://b.test/v1", apiKey: "!printf from-command", models: [{ id: "m" }] },
    c: { baseUrl: "https://c.test/v1", apiKey: "${MISSING}", models: [{ id: "m" }] },
  } }, undefined, { A_KEY: "from-env" });
  assert.equal((await registry.getAuth("a"))?.apiKey, "from-env");
  assert.equal((await registry.getAuth("b"))?.apiKey, "from-command");
  assert.equal(registry.hasConfiguredAuth("c"), false, "a key that names nothing is no login");
  assert.deepEqual(registry.getAvailableSnapshot().map((m) => m.provider), ["a", "b"], "only models with a login are offered");
});

test("a ChatGPT sign-in is sent to its backend with the account named and no output limit; an API key is not", async (t) => {
  const seen: any[] = [];
  fakeFetch(t, (url, init) => {
    seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return new Response('data: {"type":"response.output_text.delta","delta":"hi"}\n\ndata: {"type":"response.completed","response":{"status":"completed","usage":{}}}\n\n');
  });
  const call = async (registry: CarlModelRegistry, provider: string) => {
    const model = registry.getModel(provider, "some-model")!;
    await registry.createGaussProviderFor(model).complete({ systemPrompt: "s", messages: [], tools: [], model: model.id, maxOutputTokens: 100 });
    return seen.at(-1);
  };
  const signedIn = home(t, {}, { "openai-codex": { type: "oauth", access: jwt("acct-1"), refresh: "r", expires: Date.now() + 3_600_000 } });
  const codex = await call(signedIn.registry, "openai-codex");
  assert.equal(codex.url, "https://chatgpt.com/backend-api/codex/responses");
  assert.equal(codex.headers["chatgpt-account-id"], "acct-1");
  assert.equal(codex.body.max_output_tokens, undefined);
  assert.equal(codex.body.store, false);
  const keyed = home(t, {}, undefined, { OPENAI_API_KEY: "sk-test" });
  assert.equal(keyed.registry.hasConfiguredAuth("openai-codex"), false, "an API key is no ChatGPT sign-in");
  const plain = await call(keyed.registry, "openai");
  assert.equal(plain.headers["chatgpt-account-id"], undefined);
  assert.equal(plain.body.max_output_tokens, 100);
  const odd = home(t, { providers: { x: { api: "something-else", baseUrl: "https://x.test", apiKey: "k", models: [{ id: "m" }] } } });
  assert.throws(() => odd.registry.createGaussProviderFor(odd.registry.getModel("x", "m")!), /uses the API "something-else", which Carl does not support/);

  const oc = home(t, { providers: { oc: { api: "openai-responses", baseUrl: "https://opencode.ai/zen/go/v1", apiKey: "k", models: [{ id: "m" }] } } });
  const ocModel = oc.registry.getModel("oc", "m")!;
  await oc.registry.createGaussProviderFor(ocModel, { sessionId: "sess-123" }).complete({ systemPrompt: "s", messages: [], tools: [], model: "m", maxOutputTokens: 100 });
  const ocReq = seen.at(-1);
  assert.equal(ocReq.headers["x-opencode-session"], "sess-123");
  assert.equal(ocReq.headers["x-opencode-client"], "carl");
  assert.equal(plain.headers["x-opencode-session"], undefined);
});

test("signing in: the browser's answer is checked, the login saved, and an API key never replaces it", async (t) => {
  assert.equal(codeFrom("http://localhost:1455/auth/callback?code=c1&state=s1", "s1"), "c1");
  assert.equal(codeFrom("c1", "s1"), "c1");
  assert.equal(codeFrom("  ", "s1"), undefined);
  assert.throws(() => codeFrom("http://localhost:1455/auth/callback?code=c1&state=other", "s1"), /another sign-in/);
  assert.throws(() => codeFrom("?error=access_denied&error_description=denied", "s1"), /denied/);

  const { dir, stored } = home(t, {}, { "openai-codex": { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 1e6 } });
  const errors: string[] = [];
  t.mock.method(console, "error", (m: string) => errors.push(m));
  assert.equal(await login({ agentDir: dir, modelsPath: join(dir, "models.json") } as any, ["openai-codex", "--api-key"]), 1);
  assert.match(errors[0], /takes a sign-in, not an API key/);
  assert.equal(stored()["openai-codex"].refresh, "r");

  let sent: URLSearchParams | undefined;
  fakeFetch(t, (_url, init) => { sent = init.body; return Response.json({ access_token: jwt("acct-9"), refresh_token: "r9", expires_in: 100 }); });
  let shown = "";
  t.mock.method(console, "log", (m: string) => { shown += m; });
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "linux" }); // no browser is opened
  t.after(() => Object.defineProperty(process, "platform", platform));
  let released = false;
  const entry = await codexSignIn(async (_m, signal) => {
    signal.addEventListener("abort", () => { released = true; });
    return `http://localhost:1455/auth/callback?code=c9&state=${shown.match(/state=([0-9a-f]+)/)![1]}`;
  });
  assert.equal(sent!.get("code"), "c9");
  assert.ok(sent!.get("code_verifier"));
  assert.deepEqual([entry.type, entry.refresh, entry.accountId], ["oauth", "r9", "acct-9"]);
  assert.equal(released, true, "the terminal prompt is let go");
});

test("the engine's errors are named so failover, retry and login checks know them", () => {
  const http = (message: string, status: number) => providerErrorText(Object.assign(new Error(message), { status }));
  const failed = (errorMessage: string) => ({ stopReason: "error", errorMessage });
  assert.equal(http('OpenAI Chat API 503: {"detail":"x"}', 503), 'OpenAI Chat API HTTP 503: {"detail":"x"}');
  assert.ok(isOutage(failed(http("OpenAI Chat API 503: x", 503))));
  assert.ok(isExhaustion(failed(http("OpenAI Chat API 429: slow down", 429))));
  assert.ok(isExhaustion(failed(http("Anthropic API 402: pay", 402))));
  assert.ok(isExhaustion(failed(http("stream ended", 502))));
  assert.ok(!isExhaustion(failed(http("OpenAI Chat API 400: bad field", 400))));
  assert.ok(isProviderAccessFailure(http("OpenAI Chat API 401: nope", 401)));
  assert.equal(providerErrorText(new Error("OpenRouter error (402): x")), "OpenRouter error (402): x");
  const dns = new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.test"), { code: "ENOTFOUND" }) });
  assert.equal(providerErrorText(dns), "fetch failed (getaddrinfo ENOTFOUND api.test)");
  const both = new TypeError("fetch failed", { cause: Object.assign(new AggregateError([Object.assign(new Error("connect ECONNREFUSED ::1:9"), { code: "ECONNREFUSED" })]), { code: "ECONNREFUSED" }) });
  assert.match(providerErrorText(both), /connect ECONNREFUSED ::1:9/);
  assert.ok(isTransientFailure(providerErrorText(dns)));
  assert.ok(!isTransientFailure("HTTP 429: usage limit reached"));
  assert.ok(!isTransientFailure("HTTP 400: bad request"));
});

test("model context windows resolve from on-file catalogs and default to 1M instead of 200k", (t) => {
  const { dir } = home(t, {
    providers: {
      custom: {
        baseUrl: "https://router.example.test/v1",
        models: [{ id: "omitted-window-model" }],
      },
    },
  });
  writeFileSync(join(dir, "models-store.json"), JSON.stringify({
    anthropic: { models: [{ id: "stored-small", contextWindow: 200_000 }, { id: "stored-huge", contextWindow: 2_000_000 }] },
    custom: { models: [{ id: "omitted-window-model", contextWindow: 512_000 }] },
  }));
  const reg = new CarlModelRegistry({
    authPath: join(dir, "auth.json"),
    modelsPath: join(dir, "models.json"),
    env: { HOME: dir },
  });
  assert.equal(reg.getModel("custom", "omitted-window-model")?.contextWindow, 512_000);
  assert.equal(reg.getModel("anthropic", "stored-small")?.contextWindow, 200_000);
  assert.equal(reg.getModel("anthropic", "stored-huge")?.contextWindow, 2_000_000);
  assert.equal(reg.getModel("anthropic", "brand-new-unlisted")?.contextWindow, 1_000_000);
});
