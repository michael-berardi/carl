// One gateway process hosts several agents: each home listed in `agents` runs beside the lead agent with its own
// name, config, pid file and API port, and a broken extra agent never keeps the lead from starting.
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.ts";

// Generated per run: a literal key-shaped string in a test trips secret scanners.
const TEST_KEY = randomBytes(8).toString("hex");
const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

function agentHome(root: string, dir: string, name: string, port: number, extra: Record<string, unknown> = {}): string {
  const home = join(root, dir);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "carl.json"), JSON.stringify({ name, model: "local/m", tools: [], claude: { enabled: false }, ultracompress: "off", update: { check: false },
    telegram: { enabled: false }, api: { enabled: true, port, keyEnv: "CARL_API_KEY" }, agentDir: join(root, "agent"), ...extra }));
  writeFileSync(join(home, ".env"), `CARL_API_KEY=${TEST_KEY}
`);
  return home;
}

test("agents lists extra homes, resolved against the lead's home", () => {
  const root = mkdtempSync(join(tmpdir(), "carl-agents-cfg-"));
  try {
    const lead = agentHome(root, "lead", "Lead", 1, { agents: ["../second", "/abs/third"] });
    assert.deepEqual(loadConfig(lead).agents, [join(root, "second"), "/abs/third"]);
    assert.deepEqual(loadConfig(agentHome(root, "plain", "Plain", 2)).agents, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

async function health(port: number): Promise<any | undefined> {
  try { return await (await fetch(`http://127.0.0.1:${port}/health`, { headers: { authorization: `Bearer ${TEST_KEY}` } })).json(); } catch { return undefined; }
}

test("one gateway process serves two agents, and a broken extra agent is skipped", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "carl-agents-"));
  mkdirSync(join(root, "agent"));
  writeFileSync(join(root, "agent", "models.json"), JSON.stringify({ providers: { local: { api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", apiKey: "x", models: [{ id: "m", name: "m", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 1000 }] } } }));
  const p1 = 18_700 + Math.floor(Math.random() * 100), p2 = p1 + 100;
  const second = agentHome(root, "second", "Second", p2);
  const broken = join(root, "broken");
  mkdirSync(broken);
  writeFileSync(join(broken, "carl.json"), "{ not json");
  const lead = agentHome(root, "lead", "Lead", p1, { agents: [broken, second] });
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", MAIN, "gateway"], { env: { PATH: process.env.PATH, HOME: root, CARL_HOME: lead, CARL_OFFLINE: "1" }, stdio: "ignore" });
  t.after(() => { child.kill("SIGKILL"); rmSync(root, { recursive: true, force: true }); });
  let a: any, b: any;
  for (let i = 0; i < 100 && !(a && b); i++) {
    a = await health(p1); b = await health(p2);
    if (!(a && b)) await new Promise((r) => setTimeout(r, 300));
  }
  assert.equal(a?.name, "Lead");
  assert.equal(b?.name, "Second");
  assert.equal(a.pid, b.pid, "one process");
  assert.equal(readFileSync(join(lead, "state", "gateway.pid"), "utf8"), readFileSync(join(second, "state", "gateway.pid"), "utf8"), "each home records the one pid, so `carl update` signals it from any home");
  child.kill("SIGTERM");
  await new Promise((r) => child.once("exit", r));
});
