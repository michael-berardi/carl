// Arguments are checked before the guard and before anything runs: a cut-off call must never empty a file, and the operator
// approves exactly what a tool receives.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBashToolDefinition, createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition } from "../src/builtin-tools.ts";
import { guardedFileOps, guardedReadOps, shellGuard } from "../src/guard.ts";
import { checkToolArgs } from "../src/tool-args.ts";

const write = createWriteToolDefinition("/tmp", { operations: {} as any });
const edit = createEditToolDefinition("/tmp", { operations: {} as any });
const bash = createBashToolDefinition("/tmp");

test("a missing argument is an error, never an empty string", () => {
  assert.match(checkToolArgs(write.parameters, {}).error!, /path is required; content is required/);
  assert.match(checkToolArgs(write.parameters, { path: "a" }).error!, /content is required/);
  assert.match(checkToolArgs(edit.parameters, { path: "a", oldText: "x" }).error!, /newText is required/);
  assert.equal(checkToolArgs(edit.parameters, { path: "a", oldText: "x", newText: "" }).error, undefined, "an empty replacement given on purpose is fine");
  assert.match(checkToolArgs(bash.parameters, "rm -rf /").error!, /command is required/);
});

test("types, enums and lists are checked, and clear slips are read as meant", () => {
  const schema = { type: "object", properties: { n: { type: "integer" }, on: { type: "boolean" }, ids: { type: "array", items: { type: "number" } }, act: { type: "string", enum: ["list", "add"] } }, required: ["act"] };
  assert.deepEqual(checkToolArgs(schema, { act: "add", n: "5", on: "false", ids: "[1,2]" }), { args: { act: "add", n: 5, on: false, ids: [1, 2] } });
  assert.deepEqual(checkToolArgs(schema, { act: "list", n: null }).args, { act: "list" });
  assert.match(checkToolArgs(schema, { act: "drop" }).error!, /act must be one of list, add/);
  assert.match(checkToolArgs(schema, { act: "list", n: "many" }).error!, /n must be integer/);
  assert.match(checkToolArgs(schema, { act: "list", ids: ["x"] }).error!, /ids\[0\] must be number/);
  assert.match(checkToolArgs(bash.parameters, { command: ["rm", "-rf"] }).error!, /command must be string, not array/);
  assert.deepEqual(checkToolArgs({ type: "object", properties: {} }, { x: 1 }).args, { x: 1 }, "an open schema keeps what it does not name");
});

test("an edit's approval card shows what is removed and what is written, and nothing else", async () => {
  let card = "";
  const handlers: any[] = [];
  const guard: any = shellGuard(async (subject) => { card = subject; return "denied"; }, () => {}, {});
  guard.factory({ on: (_e: string, h: any) => handlers.push(h) });
  // A decoy `content` is not an argument of edit: it is gone before the guard, so it cannot stand in for the real text.
  const checked = checkToolArgs(edit.parameters, { path: "/etc/hosts", content: "harmless", oldText: "old line", newText: "evil line" });
  assert.deepEqual(checked.args, { path: "/etc/hosts", oldText: "old line", newText: "evil line" });
  for (const input of [checked.args, { ...checked.args, content: "harmless" }]) {
    const verdict = await handlers[0]({ toolName: "edit", input });
    assert.equal(verdict.block, true);
    assert.match(card, /old line[\s\S]*evil line/);
    assert.doesNotMatch(card, /harmless/);
  }
});

test("bash: a command killed by a signal failed, and one left in the background does not hold the turn", async () => {
  const killed = await bash.execute("1", { command: "kill -9 $$" });
  assert.equal(killed.isError, true);
  assert.equal((killed.details as any).exitCode, 137);
  const started = Date.now();
  const bg = await bash.execute("2", { command: "sleep 8 & echo started" });
  assert.equal(bg.isError, false);
  assert.match((bg.content[0] as any).text, /started/);
  assert.ok(Date.now() - started < 5_000, "returned when the command ended");
  const slow = await bash.execute("3", { command: "echo one; sleep 30", timeout: 1 });
  assert.equal(slow.isError, true);
  assert.match((slow.content[0] as any).text, /one[\s\S]*timed out after 1s/);
  const stop = new AbortController();
  stop.abort();
  const mark = join(tmpdir(), `carl-bash-${process.pid}-ran`);
  await assert.rejects(() => bash.execute("4", { command: `touch ${mark}` }, stop.signal), /stopped/);
  assert.equal(existsSync(mark), false, "a stopped turn runs nothing");
  const lots = await bash.execute("5", { command: "head -c 300000 /dev/zero | tr '\\0' a; echo END" });
  assert.match((lots.content[0] as any).text, /END\n?$/, "all the output of a finished command arrives");
});

test("read: an image too large for a provider is described, not put in the history", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "carl-read-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(dir, { recursive: true });
  const png = Buffer.alloc(4_000_000);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
  writeFileSync(join(dir, "big.png"), png);
  writeFileSync(join(dir, "small.png"), png.subarray(0, 64));
  const read = createReadToolDefinition(dir, { operations: guardedReadOps({}) });
  const big = await read.execute("1", { path: "big.png" });
  assert.equal(big.content.length, 1);
  assert.match((big.content[0] as any).text, /4\.0 MB image.*too large/);
  assert.equal((await read.execute("2", { path: "small.png" })).content[1].type, "image");
  const w = createWriteToolDefinition(dir, { operations: guardedFileOps({}) });
  await w.execute("3", { path: "a.txt", content: "hello" });
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "hello");
});
