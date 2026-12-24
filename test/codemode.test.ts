// Codemode scripts are the model's own code: they must not reach Carl's process, files, network or environment, must not stop
// the gateway, and can act only through tool calls the guard has seen.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { codemodeArgv, runCodemode } from "../src/codemode.ts";

const run = (code: string, opts: Partial<Parameters<typeof runCodemode>[0]> = {}) =>
  runCodemode({ code, tools: ["echo"], callTool: async (_n, input) => JSON.stringify(input), ...opts });

test("codemode: output, return values, tool results and errors", async () => {
  assert.equal(await run("text('a'); text('b');"), "a\nb");
  assert.equal(await run("return { n: 1 };"), '{"n":1}');
  assert.equal(await run("return 'x';"), "x");
  assert.equal(await run(""), "(ok)");
  assert.equal(await run("const r = await Promise.all([tools.echo({ a: 1 }), tools.echo({ b: 2 })]); text(r.join());"), '{"a":1},{"b":2}');
  await assert.rejects(() => run("text('so far'); throw new Error('nope')"), /nope[\s\S]*so far/);
  await assert.rejects(() => run("const = 1"), /./);
  assert.equal(await run("try { await tools.echo({}); } catch (e) { text('caught ' + e.message); }", { callTool: async () => { throw new Error("denied"); } }), "caught denied");
});

test("codemode: no way out of the script's context reaches Node", async () => {
  // Each expression is a known route from a VM context to the outer realm's Function, and so to `process`.
  const routes = [
    "Array.constructor('return process')()",
    "Object.constructor.constructor('return process')()",
    "text.constructor('return process')()",
    "tools.echo.constructor('return process')()",
    "this.constructor.constructor('return process')()",
    "globalThis.constructor.constructor('return process')()",
    "(await import('node:fs').catch((e) => e.constructor.constructor('return process')()))",
    "(await import('node:child_process'))",
    "(async () => {}).constructor('return process')()",
    "Promise.resolve().constructor.constructor('return process')()",
    "new Proxy({}, {}).constructor.constructor('return process')()",
    "(() => { try { (function f() { f(); })(); } catch (e) { return e.constructor.constructor('return process')(); } })()",
    "(() => { Error.prepareStackTrace = (_e, frames) => frames; const f = new Error().stack; return f[0].getFunction && f[0].getThis() && f[0].getThis().process; })()",
    "tools.echo({}).constructor.constructor('return process')()",
    "eval('process')",
  ];
  for (const route of routes) {
    const out = await run(`let found; try { found = ${route}; } catch (e) { found = undefined; } text(found && (found.pid || found.env || found.spawn || found.readFileSync) ? 'ESCAPED' : 'contained');`);
    assert.equal(out, "contained", route);
  }
  assert.equal(await run("text([typeof process, typeof require, typeof fetch, typeof console, typeof setTimeout, typeof module].join())"), "undefined,undefined,undefined,undefined,undefined,undefined");
});

test("codemode: even a full escape finds no files, programs, network, environment or parent to act on", { skip: process.platform !== "darwin" }, async (t) => {
  const dir = mkdtempSync(join(homedir(), ".carl-codemode-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "secret"), "s3cret");
  const server = createServer((_q, res) => res.end("reached"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => server.close());
  const port = (server.address() as any).port;
  // The same command line codemode uses, running attacker code in place of the runner: what the process itself may do.
  const attempt = (source: string) => {
    const argv = codemodeArgv();
    const r = spawnSync(argv[0], [...argv.slice(1, -1), `try { ${source} } catch (e) { console.log("denied " + (e.code || e.message)); }`], { cwd: "/", env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 20_000 });
    return `${r.stdout}${r.stderr}`;
  };
  assert.match(attempt("console.log('alive')"), /alive/, "the process starts at all");
  assert.doesNotMatch(attempt(`console.log(require("fs").readFileSync(${JSON.stringify(join(dir, "secret"))}, "utf8"))`), /s3cret/);
  assert.doesNotMatch(attempt(`require("fs").writeFileSync(${JSON.stringify(join(tmpdir(), "codemode-probe"))}, "x"); console.log("wrote")`), /wrote/);
  assert.doesNotMatch(attempt(`console.log("ran " + require("child_process").execFileSync("/bin/echo", ["hi"]))`), /ran hi/);
  assert.doesNotMatch(attempt(`require("http").get("http://127.0.0.1:${port}", (r) => r.on("data", (d) => console.log(String(d)))).on("error", (e) => console.log(e.code))`), /reached/);
  assert.doesNotMatch(attempt(`process.kill(${process.pid}, 0); console.log("signalled")`), /signalled/);
  assert.doesNotMatch(attempt("new Worker('1', { eval: true }); console.log('worker')"), /worker$/m);
  assert.doesNotMatch(attempt("console.log(Function('return 1')() === 1 ? 'codegen' : '')"), /codegen/);
  process.env.CARL_CODEMODE_PROBE = "leak";
  t.after(() => { delete process.env.CARL_CODEMODE_PROBE; });
  assert.doesNotMatch(attempt("console.log(JSON.stringify(process.env))"), /leak/);
});

test("codemode: a script that loops is stopped and never blocks the gateway", async () => {
  let ticks = 0;
  const heart = setInterval(() => { ticks++; }, 20);
  try {
    for (const code of ["while (true) {}", "await null; while (true) {}", "await new Promise(() => {});", "tools.echo({}); for (;;) {}"]) {
      ticks = 0;
      await assert.rejects(() => run(code, { idleMs: 600 }), /did not finish/, code);
      assert.ok(ticks > 5, `the event loop kept running during: ${code}`);
    }
  } finally {
    clearInterval(heart);
  }
});

test("codemode: waiting for an approval is not being stuck, and a stop ends the script", async () => {
  const slow = () => new Promise<string>((r) => setTimeout(() => r("approved"), 4_000));
  assert.equal(await run("text(await tools.echo({}));", { idleMs: 3_000, callTool: slow }), "approved");
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 200);
  await assert.rejects(() => run("await tools.echo({});", { callTool: () => new Promise(() => {}), signal: stop.signal }), /stopped/);
});

test("codemode: only listed tools can be called, with plain JSON arguments", async () => {
  const seen: any[] = [];
  const callTool = async (n: string, input: any) => { seen.push([n, input]); return "ok"; };
  // Reaching for names the script was not given, or forging arguments, gets nothing further than Carl's own check.
  await run("try { await tools.constructor({}); } catch {} try { await tools.__proto__({}); } catch {} await tools.echo([1]); await tools.echo('x'); const c = {}; c.c = c; try { await tools.echo(c); } catch {}", { callTool });
  assert.deepEqual(seen, [["echo", {}], ["echo", {}]]);
});
