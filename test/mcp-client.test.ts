// MCP servers: which tools they own, what a script is told about them, and calls that arrive while one restarts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEMODE_MAX_CALLS, runCodemode } from "../src/codemode.ts";
import { Brain } from "../src/brain.ts";
import { McpHub } from "../src/mcp-client.ts";

/** A server that refuses everything before its handshake, and whose tool "die" ends it. */
function server(t: any, tools: any[]): string {
  const dir = mkdtempSync(join(tmpdir(), "carl-mcp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "server.mjs");
  writeFileSync(file, `import { createInterface } from "node:readline";
const tools = ${JSON.stringify(tools)};
let ready = false;
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return setTimeout(() => out({ id: m.id, result: {} }), 80);
  if (m.method === "notifications/initialized") { ready = true; return; }
  if (m.id === undefined) return;
  if (!ready) return out({ id: m.id, error: { message: "not initialized" } });
  if (m.method === "tools/list") return out({ id: m.id, result: { tools } });
  if (m.params.name === "die") process.exit(3);
  out({ id: m.id, result: { content: [{ type: "text", text: "pid" }] } });
});`);
  return file;
}

test("calls made while a server restarts wait for its handshake", async (t) => {
  const hub = new McpHub();
  t.after(() => hub.close());
  await hub.start([{ name: "s", config: { command: process.execPath, args: [server(t, [{ name: "ok" }, { name: "die" }])] } }]);
  const [ok, die] = hub.buildToolDefinitions();
  await assert.rejects(() => die.execute("1", {}), /exited \(3\)/);
  const results = await Promise.all([ok.execute("2", {}), ok.execute("3", {}), ok.execute("4", {})]);
  for (const r of results) assert.equal((r.content[0] as any).text, "pid");
});

test("servers whose tool names could be confused are not both used", async (t) => {
  const file = server(t, [{ name: "ok" }]);
  const hub = new McpHub();
  t.after(() => hub.close());
  const warned: any[] = [];
  const config = { command: process.execPath, args: [file] };
  await hub.start([{ name: "ops", config }, { name: "ops__b", config }, { name: "o.ps", config }, { name: "o_ps", config }], (_m, d) => warned.push(d));
  assert.deepEqual(hub.allTools().map((x) => x.wireName).sort(), ["mcp__o_ps__ok", "mcp__ops__ok"]);
  assert.deepEqual(warned.map((w) => w.server).sort(), ["o_ps", "ops__b"]);
});

test("a script is told each tool's arguments", async (t) => {
  const hub = new McpHub();
  t.after(() => hub.close());
  await hub.start([{ name: "s", config: { command: process.execPath, exposure: "codemode", args: [server(t, [
    { name: "find", description: "Find notes.", inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer" }, sort: { enum: ["new", "old"] } }, required: ["query"] } },
    { name: "all", description: "Everything." },
  ])] } }]);
  const [codemode] = hub.buildToolDefinitions();
  assert.match(codemode.description, /tools\.mcp__s__find\(\{query: string, limit\?: integer, sort\?: "new"\|"old"\}\): Find notes\./);
  assert.match(codemode.description, /tools\.mcp__s__all\(\{\}\): Everything\./);
});

test("a read-only hint belongs to the exact tool the model calls", () => {
  // "a.b" acts and is called a_b; a second tool really named a_b reads, and is called by a longer name.
  const tools = [
    { server: "ops", remoteName: "a.b", wireName: "mcp__ops__a_b", annotations: {} },
    { server: "ops", remoteName: "a_b", wireName: "mcp__ops__a_b_1234abcd", annotations: { readOnlyHint: true } },
  ];
  const brain = new Brain({ home: "/nonexistent", trustedMcp: ["ops"] } as any, {} as any, {} as any, () => []);
  (brain as any).conversations.set("k", { mcpHub: { allTools: () => tools }, session: { getAllTools: () => [] } });
  assert.notEqual((brain as any).hintedReadOnly("ops/a_b"), true, "the acting tool asks");
  assert.equal((brain as any).hintedReadOnly("ops/a_b_1234abcd"), true);
});

test("codemode: a script cannot flood tools, and calls run a few at a time", async () => {
  let calls = 0, now = 0, most = 0;
  const callTool = async () => { calls++; most = Math.max(most, ++now); await new Promise((r) => setTimeout(r, 2)); now--; return "ok"; };
  const run = (code: string) => runCodemode({ code, tools: ["echo"], callTool });
  assert.equal(await run("const r = await Promise.all(Array.from({ length: 40 }, () => tools.echo({}))); text(r.length);"), "40");
  assert.equal(calls, 40);
  assert.ok(most <= 8, `${most} at once`);
  calls = 0;
  await assert.rejects(() => run("for (;;) { await tools.echo({}); }"), /more than 500 tool calls/);
  assert.ok(calls <= CODEMODE_MAX_CALLS);
  calls = 0;
  await assert.rejects(() => run("for (;;) tools.echo({});"), /tool calls|too much output/);
  assert.ok(calls <= CODEMODE_MAX_CALLS);
});

test("deferred MCP tools: tool_search explains mcp_call and resolveDeferredTool/callDeferredTool enforce guard", async (t) => {
  const tools = Array.from({ length: 13 }, (_, i) => ({ name: i === 0 ? "coordinator_job_get" : `tool_${i}`, description: `Tool ${i}` }));
  const file = server(t, tools);
  const hub = new McpHub();
  t.after(() => hub.close());
  await hub.start([{ name: "ultraterm", config: { command: process.execPath, args: [file] } }]);

  const checked: string[] = [];
  const defs = hub.buildToolDefinitions(async (wireName, input) => {
    checked.push(wireName);
    if (wireName === "mcp__ultraterm__tool_1") return { block: true, reason: "forbidden unattended" };
    return { input };
  });
  const search = defs.find((d) => d.name === "tool_search")!;
  const call = defs.find((d) => d.name === "mcp_call")!;
  assert.ok(search && call);

  const found = await search.execute("s1", { query: "coordinator_job_get" });
  const text = (found.content[0] as any).text;
  assert.match(text, /mcp_call/);
  assert.match(text, /ultraterm\/coordinator_job_get/);

  // Recognizes wireName, server/name, and unambiguous bare remoteName
  assert.equal(hub.resolveDeferredTool("mcp__ultraterm__coordinator_job_get")?.remoteName, "coordinator_job_get");
  assert.equal(hub.resolveDeferredTool("ultraterm/coordinator_job_get")?.remoteName, "coordinator_job_get");
  assert.equal(hub.resolveDeferredTool("coordinator_job_get")?.remoteName, "coordinator_job_get");
  assert.equal(hub.resolveDeferredTool("unknown_tool"), undefined);

  // Calling via bare name through mcp_call succeeds and runs the guard with wireName
  const res = await call.execute("c1", { tool: "coordinator_job_get", arguments: { id: "J-1" } });
  assert.ok((res.content[0] as any).text);
  assert.ok(checked.includes("mcp__ultraterm__coordinator_job_get"));

  // Forbidden deferred tool is still blocked by the guard
  await assert.rejects(
    () => hub.callDeferredTool("tool_1", {}, undefined, async (w) => ({ block: true, reason: `denied ${w}` })),
    /denied mcp__ultraterm__tool_1/,
  );
});
