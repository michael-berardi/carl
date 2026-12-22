// A gateway that starts before the network is up (a reboot) stays up, says it is waiting, and connects when the network comes.
// UltraBot was down for almost three minutes on 2026-12-22 because it exited instead.
import { randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeSlack } from "./fake-slack.ts";
import { FakeTelegram } from "./fake-telegram.ts";

const TEST_KEY = randomBytes(8).toString("hex");
const TOKEN = `123456:${randomBytes(20).toString("hex")}`;
const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

/** A port nothing listens on: every request to it is refused before it is sent, like a request without DNS. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  await new Promise((r) => server.close(r));
  return port;
}

async function gateway(t: TestContext, channels: Record<string, unknown>, env: string) {
  const root = mkdtempSync(join(tmpdir(), "carl-offline-")), home = join(root, "home"), port = await closedPort();
  mkdirSync(join(root, "agent"), { recursive: true });
  mkdirSync(home);
  writeFileSync(join(root, "agent", "models.json"), JSON.stringify({ providers: { local: { api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", apiKey: "x", models: [{ id: "m", name: "m", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 1000 }] } } }));
  writeFileSync(join(home, "carl.json"), JSON.stringify({ name: "Lead", model: "local/m", tools: [], claude: { enabled: false }, ultracompress: "off", update: { check: false },
    api: { enabled: true, port, keyEnv: "CARL_API_KEY" }, agentDir: join(root, "agent"), ...channels }));
  writeFileSync(join(home, ".env"), `CARL_API_KEY=${TEST_KEY}\n${env}\n`);
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", MAIN, "gateway"],
    { env: { PATH: process.env.PATH, HOME: root, CARL_HOME: home, CARL_OFFLINE: "1", CARL_MESSAGE_LOG_DIR: join(root, "messages") }, stdio: ["ignore", "pipe", "pipe"] });
  let log = "", code: number | null | undefined;
  child.stdout.on("data", (d) => (log += d)); child.stderr.on("data", (d) => (log += d));
  const exited = new Promise<void>((r) => child.once("exit", (c) => { code = c; r(); }));
  t.after(() => { child.kill("SIGKILL"); rmSync(root, { recursive: true, force: true }); });
  const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 60_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
      if (await ok()) return;
      if (code !== undefined) break;
    }
    assert.fail(`${what} (exit ${code})\n${log}`);
  };
  const health = async () => { try { return await (await fetch(`http://127.0.0.1:${port}/health`, { headers: { authorization: `Bearer ${TEST_KEY}` } })).json() as any; } catch { return undefined; } };
  return { child, exited, until, health, log: () => log, code: () => code };
}

test("Telegram out of reach at the start: the gateway stays up and connects when it answers", async (t) => {
  const tg = new FakeTelegram(), port = await closedPort();
  const g = await gateway(t, { telegram: { enabled: true, allowFrom: [4242], homeChat: 4242, apiBase: `http://127.0.0.1:${port}` } }, `TELEGRAM_BOT_TOKEN=${TOKEN}`);
  await g.until("it waits instead of exiting", () => /telegram getMe failed; retrying/.test(g.log()));
  assert.ok(await g.health(), "its API answers meanwhile");
  await tg.start(port);
  t.after(() => tg.stop());
  await g.until("it connects", () => /carl ready/.test(g.log()));
  assert.equal(g.code(), undefined, "one process all along");
  g.child.kill("SIGTERM");
  await g.exited;
  assert.equal(g.code(), 0);
});

test("a stop while it waits for the network ends it cleanly", async (t) => {
  const g = await gateway(t, { telegram: { enabled: true, allowFrom: [4242], homeChat: 4242, apiBase: `http://127.0.0.1:${await closedPort()}` } }, `TELEGRAM_BOT_TOKEN=${TOKEN}`);
  await g.until("it waits", () => /telegram getMe failed; retrying/.test(g.log()));
  const at = Date.now();
  g.child.kill("SIGTERM");
  await g.exited;
  assert.equal(g.code(), 0);
  assert.ok(Date.now() - at < 10_000, "at once");
  assert.doesNotMatch(g.log(), /failed to start|carl ready|uncaught|unhandled/);
});

test("Slack out of reach at the start: the gateway starts and connects when it answers", async (t) => {
  const slack = new FakeSlack(), port = await closedPort();
  const g = await gateway(t, { telegram: { enabled: false }, slack: { allowFrom: ["UOP"], homeChannel: "D1", apiBase: `http://127.0.0.1:${port}/api` } }, "SLACK_APP_TOKEN=xapp-test\nSLACK_BOT_TOKEN=xoxb-test");
  await g.until("it starts", () => /slack auth\.test failed; retrying/.test(g.log()) && /carl ready/.test(g.log()));
  await slack.start(port);
  t.after(() => slack.stop());
  await g.until("it connects", () => /slack connected/.test(g.log()));
  assert.ok(slack.calls.some((c) => c.method === "auth.test"), "it learns its own user first");
});

test("Slack refuses the account after an offline start: the channel stops with the cause and asks no more", async (t) => {
  const slack = new FakeSlack(), port = await closedPort();
  slack.authErrors = ["account_inactive"];
  const g = await gateway(t, { telegram: { enabled: false }, slack: { allowFrom: ["UOP"], homeChannel: "D1", apiBase: `http://127.0.0.1:${port}/api` } }, "SLACK_APP_TOKEN=xapp-test\nSLACK_BOT_TOKEN=xoxb-test");
  await g.until("it starts", () => /slack auth\.test failed; retrying/.test(g.log()) && /carl ready/.test(g.log()));
  await slack.start(port);
  t.after(() => slack.stop());
  await g.until("it gives up", () => /slack token rejected; channel stopped.*account_inactive/.test(g.log()));
  const asked = slack.calls.length;
  await new Promise((r) => setTimeout(r, 5_000));
  assert.equal(slack.calls.length, asked, "no further attempts");
  assert.equal(g.code(), undefined, "the gateway itself stays up");
});

test("a passing error of Slack after an offline start is asked again", async (t) => {
  const slack = new FakeSlack(), port = await closedPort();
  slack.authErrors = ["internal_error", ""];
  const g = await gateway(t, { telegram: { enabled: false }, slack: { allowFrom: ["UOP"], homeChannel: "D1", apiBase: `http://127.0.0.1:${port}/api` } }, "SLACK_APP_TOKEN=xapp-test\nSLACK_BOT_TOKEN=xoxb-test");
  await g.until("it starts", () => /slack auth\.test failed; retrying/.test(g.log()) && /carl ready/.test(g.log()));
  await slack.start(port);
  t.after(() => slack.stop());
  await g.until("it connects", () => /slack connected/.test(g.log()));
});
