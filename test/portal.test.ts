// The web app: what its page shows of replies, logs, schedules and models, its shell files, and the routes behind it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Gateway } from "../src/gateway.ts";
import { mountPortal } from "../src/portal/api.ts";

const read = (name: string) => readFileSync(new URL(`../src/portal/static/${name}`, import.meta.url), "utf8");
const app = read("app.js"), html = read("index.html"), css = read("app.css");

// ---- the page's own functions, run over a stand-in for the page ----
class El {
  tag: string; attrs: Record<string, any> = {}; kids: any[] = [];
  constructor(tag: string) { this.tag = tag; }
  setAttribute(k: string, v: any) { this.attrs[k] = v; }
  addEventListener() {}
  append(n: any) { this.kids.push(n); }
  get text(): string { return this.kids.map((k) => k.text).join(""); }
  all(cls: string): El[] { return this.kids.flatMap((k) => k instanceof El ? [...(String(k.attrs.class ?? "").split(" ").includes(cls) ? [k] : []), ...k.all(cls)] : []); }
}
class Txt extends El { data: string; constructor(data: string) { super("#text"); this.data = data; } override get text() { return this.data; } }
function page(...names: string[]): any {
  const source = names.map((name) => {
    const found = app.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}\\n`, "m")) ?? app.match(new RegExp(`^const ${name} = .*;\\n`, "m"));
    assert.ok(found, `app.js has ${name}`);
    return found[0];
  }).join("");
  const document = { createElement: (tag: string) => new El(tag), createTextNode: (data: string) => new Txt(data) };
  return new Function("Node", "document", `${source}; return { ${names.join(", ")} };`)(El, document);
}

test("a reply is shown as text: no markup of its own, no markup inside code or links, and no broken link", () => {
  const { md } = page("md");
  assert.equal(md('<img src=x onerror="alert(1)">'), "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  assert.equal(md("`a*b*c` and **bold**"), "<code>a*b*c</code> and <strong>bold</strong>");
  assert.equal(md("[a](https://e.test/x*y*z_w)"), '<a href="https://e.test/x*y*z_w" target="_blank" rel="noopener noreferrer">a</a>');
  assert.doesNotMatch(md('[a](https://e.test/"onmouseover="x)'), /href="[^"]*"onmouseover/);
  assert.doesNotMatch(md("[a](javascript:alert(1))"), /<a /);
  assert.equal(md("2 * 3 * 4"), "2 * 3 * 4");
  assert.equal(md("Look:\n```js\nif (a < b) {}\n```\nDone"), 'Look:<pre class="code">if (a &lt; b) {}\n</pre>Done', "no empty lines around a block of code");
});

test("log times are this browser's own, as everywhere on the page, with the day when it is not today", (t) => {
  const tz = process.env.TZ;
  t.after(() => { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; });
  process.env.TZ = "America/New_York";
  const { clock, time } = page("clock", "time");
  const at = "2026-12-10T22:41:51.000Z";
  assert.match(clock(at, new Date("2026-12-10T23:00:00Z")), /^0?5:41:51|^17:41:51/, "not 22:41:51");
  assert.match(time(at), /0?5:41|17:41/);
  assert.match(clock(at, new Date("2026-12-12T23:00:00Z")), /10.*41:51/, "another day says which");
  assert.equal(clock(undefined), "");
  assert.equal(clock("nonsense"), "");
});

test("a log line reads as words: time, level, message and fields, with no raw JSON", () => {
  const { logLine } = page("el", "clock", "plain", "clip", "inWords", "logLine");
  const row: El = logLine({ at: "2026-12-10T22:41:51.000Z", level: "error", msg: "run failed", error: 'OpenAI Chat API 400: {"error":{"message":"The model is \\"busy\\"","type":"x"}}', usage: { input: 10, tools: ["a", "b"] } });
  assert.equal(row.attrs.class, "error");
  assert.equal(row.all("level")[0].text, "error", "the level is written, not only coloured");
  assert.deepEqual(row.all("field").map((f) => f.text), ['error OpenAI Chat API 400: The model is "busy"', "usage input 10, tools a, b"]);
  assert.doesNotMatch(row.text, /[{}]/);
  assert.equal(logLine({ msg: "a line of something else" }).text.trim(), "a line of something else");
  assert.equal(logLine({}).text.trim(), "");
});

test("long raw text is cut with an ellipsis, between words, and never inside a letter", () => {
  const { clip, plain } = page("clip", "plain");
  assert.equal(clip("short  text\nhere", 50), "short text here");
  assert.equal(clip("one two three four", 12), "one two…");
  assert.equal(clip("x".repeat(50), 10), `${"x".repeat(9)}…`);
  assert.doesNotMatch(clip("🚀".repeat(50), 10), /[\ud800-\udbff](?![\udc00-\udfff])/);
  assert.equal(plain('run failed: {"type":"error","error":{"type":"x","message":"Too many tokens per min'), "run failed: Too many tokens per min…", "also of JSON that was itself cut");
  assert.equal(plain("no JSON {here}"), "no JSON {here}");
});

test("a schedule's last run says how it ended once, and looks different when it did not end well", () => {
  const { lastRun } = page("el", "time", "plain", "clip", "lastRun");
  const said = (j: any): [string, string] => { const n: El = lastRun(j); return [n.all("state")[0]?.attrs.class, n.text.trim()]; };
  assert.deepEqual(said({ lastStatus: "interrupted", lastError: "interrupted by restart (SIGTERM)" }), ["state interrupted", "interrupted by restart (SIGTERM)"]);
  assert.deepEqual(said({ lastStatus: "error", lastError: "exit 1: boom" }), ["state error", "error exit 1: boom"]);
  assert.deepEqual(said({ lastStatus: "error", lastError: "errors found" }), ["state error", "error errors found"]);
  assert.deepEqual(said({ lastStatus: "ok" }), ["state ok", "ok"]);
  assert.equal(lastRun({}).text, "never");
  for (const name of ["error", "interrupted"]) assert.match(css, new RegExp(`\\.state\\.${name} \\{[^}]*color: var\\(--`));
});

test("schedule cards on a phone: the name stands out, every date is labelled, Remove is set apart", () => {
  const rows = app.slice(app.indexOf("async function loadSchedules"), app.indexOf('$("#schedule-form")'));
  assert.match(rows, /\{ class: "name" \}, j\.name/);
  for (const label of ["When", "Kind", "Next", "Last"]) assert.match(rows, new RegExp(`"data-label": "${label}"`));
  assert.match(rows, /class: "quiet danger", "aria-label": `Remove /);
  assert.match(css, /\.table td\.name \{ font-weight: 600; \}/);
  assert.match(css, /td\[data-label\]::before \{ content: attr\(data-label\)/);
  assert.match(css, /\.table th, \.table td \{[^}]*vertical-align: baseline/, "buttons stand on the line of their row's text");
});

test("the status view: each model name whole, the version once", () => {
  const { models } = page("el", "models");
  assert.deepEqual(models(["a/x-1-5", "b/y"]).all("chip").map((c: El) => c.text), ["a/x-1-5", "b/y"]);
  assert.equal(models([]), "none");
  assert.match(css, /\.chip \{[^}]*white-space: nowrap/);
  assert.doesNotMatch(app, /\["Version",/, "the Updates rows already say it");
  assert.match(html, />Check now</);
});

test("the chat: one readable column, a word when it is empty, and conversations that fold away on a phone", () => {
  assert.match(css, /--side: max\(20px, calc\(\(100% - 860px\) \/ 2\)\)/);
  assert.match(css, /\.thread-head, \.messages, \.composer \{ padding-inline: var\(--side\)/, "Send ends where the messages do");
  assert.match(app, /lines\.length \? lines : \[empty\(\)\]/);
  assert.match(html, /<button id="conversations-toggle"[^>]*aria-expanded="false" aria-controls="conversations"/);
  const narrow = css.slice(css.indexOf("@media (max-width: 760px)"));
  assert.match(narrow, /\.conversations \{ display: none;/);
  assert.match(narrow, /\.chat\.listing \.conversations \{ display: block; \}/);
});

test("the page's parts have names, and its offline copy is never an error page", () => {
  assert.equal([...html.matchAll(/<th(?=[\s>])[^>]*>/g)].filter(([th]) => !/scope="col"/.test(th)).length, 0);
  for (const id of ["input", "self", "persona"]) assert.match(html, new RegExp(`<textarea id="${id}"[^>]*aria-label=`));
  assert.match(html, /id="notice"[^>]*role="alert"/);
  for (const id of new Set([...app.matchAll(/\$\("#([\w-]+)"\)/g)].map((m) => m[1]))) assert.ok(html.includes(`id="${id}"`), `index.html has #${id}`);
  assert.doesNotMatch(html + app, /\bpi\b/i);
  assert.match(read("sw.js"), /if \(r\.ok\)/);
});

// ---- routes ----
function portal(t: any) {
  const home = mkdtempSync(join(tmpdir(), "carl-portal-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, "logs"));
  const routes = new Map<string, any>();
  const added: any[] = [];
  const gw = { cfg: { home }, brain: {}, psyche: {}, scheduler: { add: (j: any) => (added.push(j), j) } } as unknown as Gateway;
  mountPortal({ route: (method: string, pattern: RegExp, handler: any) => routes.set(`${method} ${pattern.source}`, handler) } as any, gw);
  const call = async (key: string, body?: any) => {
    const res: any = { status: 0, body: "", writeHead(s: number) { this.status = s; }, end(s: string) { this.body = s; } };
    await routes.get(key)({}, res, new URL("http://x/"), body);
    return { status: res.status, data: JSON.parse(res.body) };
  };
  return { home, added, call };
}

test("a schedule's delivery place is checked when it is added, and an empty one is home", async (t) => {
  const p = portal(t);
  const add = (deliver?: string) => p.call("POST ^\\/carl\\/schedules$", { name: "n", when: "every 1h", prompt: "x", deliver });
  for (const [given, taken] of [["", "home"], [undefined, "home"], ["none", "none"], ["-1001234", "-1001234"], ["telegram:dm:5", "telegram:dm:5"]] as const) {
    assert.equal((await add(given)).status, 201);
    assert.equal(p.added.at(-1).deliver, taken);
  }
  const before = p.added.length, bad = await add("my phone");
  assert.equal(bad.status, 400);
  assert.match(bad.data.error.message, /home, none/);
  assert.equal(p.added.length, before);
});

test("the log list takes any line as one entry", async (t) => {
  const p = portal(t);
  writeFileSync(join(p.home, "logs", "carl.log"), '{"at":"2026-12-10T00:00:00Z","level":"info","msg":"fine"}\nnull\n7\n[1]\n{"cut":\n');
  assert.deepEqual((await p.call("GET ^\\/carl\\/logs$")).data.data.map((l: any) => l.msg), ["fine", "null", "7", "[1]", '{"cut":']);
});
