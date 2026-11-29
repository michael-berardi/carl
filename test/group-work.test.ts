import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, symlinkSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { Gateway } from "../src/gateway.ts";
import { TelegramChannel } from "../src/channels/telegram.ts";
import { loadConfig, ConfigError } from "../src/config.ts";
import { GroupArchive, groupHistoryTool, readableScope } from "../src/group-archive.ts";
import { Log } from "../src/log.ts";
import { WORK_REQUEST_NOTED, WorkLedger, filesForMessages, runStopCommand, workTools } from "../src/work.ts";
import { FakeTelegram } from "./fake-telegram.ts";

const OP = 4242, GROUP = -10001, OTHER = -10002, MEMBER = 10003, STRANGER = 77;
const ctx = (dir: string) => ({ sessionManager: { getSessionDir: () => dir } });
const text = (r: any) => r.content.map((c: any) => c.text).join("");

test("every group message is archived, addressed or not, member or not; Carl still answers only members it was addressed by", async (t) => {
  const tg = new FakeTelegram();
  await tg.start();
  const home = mkdtempSync(join(tmpdir(), "carl-gw-"));
  mkdirSync(join(home, "state"), { recursive: true });
  writeFileSync(join(home, "carl.json"), JSON.stringify({ telegram: { allowFrom: [OP], homeChat: OP, apiBase: tg.base, stream: false, groups: [{ chat: GROUP, members: { [String(MEMBER)]: "Member" } }] }, api: { enabled: false } }));
  const asked: string[] = [];
  const brain: any = { ask: async (_k: string, i: any) => { asked.push(i.text); return { ok: true, text: "ok", aborted: false, toolCalls: 0 }; }, whenRegistered: async () => {}, status: () => ({}), routerState: new Map() };
  const ch = new TelegramChannel(loadConfig(home), "123456:TEST_TOKEN_abcdefghijklmnopqrstuvwxyz", brain, new Log(undefined));
  await ch.start();
  t.after(async () => { await ch.stop(); await tg.stop(); rmSync(home, { recursive: true, force: true }); });

  tg.groupMessage(GROUP, MEMBER, "Eat Example: add casual eats", { firstName: "Member" });
  tg.groupMessage(GROUP, STRANGER, "random chatter", { firstName: "Visitor" });
  tg.groupMessage(GROUP, MEMBER, "@carl_test_bot queue it", { firstName: "Member" });
  await tg.waitFor(() => asked.length >= 1, 10_000, "addressed message");
  await new Promise((r) => setTimeout(r, 300));

  const rows = ch.archive.read(GROUP);
  assert.deepEqual(rows.map((r) => r.text), ["Eat Example: add casual eats", "random chatter", "@carl_test_bot queue it"]);
  assert.equal(rows[1].from, "Visitor", "non-members are archived too (Carl can read the whole chat it is in)");
  assert.equal(asked.length, 1, "only the addressed member message reaches the brain");
  assert.equal(statSync(ch.archive.file(GROUP)).mode & 0o777, 0o600, "the archive is private");
  assert.equal(tg.calls.filter((c) => c.method === "forwardMessage" || c.method === "copyMessage").length, 0, "reading never forwards anything");
});

test("a group message handed to the brain carries its Telegram message id", async (t) => {
  const tg = new FakeTelegram();
  await tg.start();
  const home = mkdtempSync(join(tmpdir(), "carl-gw-header-"));
  mkdirSync(join(home, "state"), { recursive: true });
  writeFileSync(join(home, "carl.json"), JSON.stringify({ telegram: { allowFrom: [OP], homeChat: OP, apiBase: tg.base, stream: false, groups: [{ chat: GROUP, members: { [String(MEMBER)]: "Member" } }] }, api: { enabled: false } }));
  const asked: string[] = [];
  const brain: any = { ask: async (_k: string, i: any) => { asked.push(i.text); return { ok: true, text: "ok", aborted: false, toolCalls: 0 }; }, whenRegistered: async () => {}, status: () => ({}), routerState: new Map() };
  const ch = new TelegramChannel(loadConfig(home), "123456:TEST_TOKEN_abcdefghijklmnopqrstuvwxyz", brain, new Log(undefined));
  await ch.start();
  t.after(async () => { await ch.stop(); await tg.stop(); rmSync(home, { recursive: true, force: true }); });

  const id = tg.groupMessage(GROUP, MEMBER, "@carl_test_bot queue this", { firstName: "Member" });
  await tg.waitFor(() => asked.length >= 1, 10_000, "addressed message with its id");
  assert.equal(asked.length, 1);
  assert.match(asked[0], new RegExp(`^\\[from Member \\(Member\\) #${id}\\]`), `the group header names the exact message: ${asked[0]}`);
  assert.match(asked[0], /queue this/);
});

test("group_history is scoped: a group reads only itself, the operator reads any group, others none", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-gw-"));
  const a = new GroupArchive(home);
  a.append({ id: 1, chat: GROUP, at: new Date().toISOString(), from: "Member", text: "beach pass feedback" });
  a.append({ id: 2, chat: OTHER, at: new Date().toISOString(), from: "Guest", text: "private legal note" });
  a.append({ id: 3, chat: GROUP, at: new Date().toISOString(), from: "Member", text: "commute feedback" });
  const tool = groupHistoryTool(a, [OP], () => 1);
  const groupDir = join(home, "sessions", `telegram_group_${GROUP}`);
  assert.match(text(await tool.execute("x", {}, undefined, undefined, ctx(groupDir) as any)), /beach pass feedback/);
  await assert.rejects(tool.execute("x", { chat: OTHER }, undefined, undefined, ctx(groupDir) as any), /only this group/);
  assert.match(text(await tool.execute("x", { chat: OTHER }, undefined, undefined, ctx(join(home, "sessions", `telegram_dm_${OP}`)) as any)), /private legal note/);
  await assert.rejects(tool.execute("x", { chat: GROUP }, undefined, undefined, ctx(join(home, "sessions", `telegram_dm_${MEMBER}`)) as any), /not available/);
  const unq = text(await tool.execute("x", { unqueued_only: true }, undefined, undefined, ctx(groupDir) as any));
  assert.doesNotMatch(unq, /beach pass/, "unqueued_only skips messages already turned into work");
  assert.match(unq, /commute feedback/);
  assert.deepEqual(readableScope(undefined, [OP]), {});
  rmSync(home, { recursive: true, force: true });
});

test("work_queue runs the operator's fixed command with the group and project from config, and records what was queued", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-gw-"));
  const got = join(home, "got.json");
  const cmd = join(home, "queue.sh");
  writeFileSync(cmd, `#!/bin/sh\ncat > ${JSON.stringify(got)}\necho "queued J-4242"\n`);
  chmodSync(cmd, 0o755);
  writeFileSync(join(home, "carl.json"), JSON.stringify({ work: { command: [cmd] }, telegram: { allowFrom: [OP], groups: [{ chat: GROUP, members: { [String(MEMBER)]: "Member" }, work: { project: "example-project" } }, { chat: OTHER, members: {} }] }, api: { enabled: false } }));
  const cfg = loadConfig(home);
  const tool = workTools(cfg).find((t) => t.name === "work_queue")!;
  const groupDir = join(home, "sessions", `telegram_group_${GROUP}`);
  mkdirSync(join(home, "media"));
  writeFileSync(join(home, "media", `${GROUP}-6562-0a1b2c3d.jpg`), "img");
  writeFileSync(join(home, "media", `${OTHER}-6562-0a1b2c3d.jpg`), "other chat");
  writeFileSync(join(home, "secret.txt"), "secret");
  symlinkSync(join(home, "secret.txt"), join(home, "media", `${GROUP}-6561-deadbeef.txt`));
  const r = text(await tool.execute("x", { title: "Example: Member's feedback", request: "Eat Example: add casual eats (#6561)", message_ids: [6561, 6562], requested_by: "Member", chat: GROUP }, undefined, undefined, ctx(groupDir) as any));
  assert.match(r, /J-4242/);
  const sent = JSON.parse(readFileSync(got, "utf8"));
  assert.equal(sent.chat, GROUP);
  assert.equal(sent.project, "example-project");
  assert.deepEqual(sent.messageIds, [6561, 6562]);
  assert.deepEqual(sent.files, [join(home, "media", `${GROUP}-6562-0a1b2c3d.jpg`)], "only the regular file saved for a queued id is passed along");
  assert.deepEqual(filesForMessages(join(home, "nowhere"), GROUP, [1]), []);
  assert.equal(new WorkLedger(home).lastQueued(GROUP), 6562);
  await assert.rejects(tool.execute("x", { title: "t", request: "r", message_ids: [], requested_by: "Member", chat: OTHER }, undefined, undefined, ctx(groupDir) as any), /only for that group/);
  await assert.rejects(tool.execute("x", { title: "t", request: "r", message_ids: [], requested_by: "x" }, undefined, undefined, ctx(join(home, "sessions", "telegram_dm_99")) as any), /team group or by the operator/);
  await assert.rejects(tool.execute("x", { title: "t", request: "r", message_ids: [], requested_by: "Operator", chat: OTHER }, undefined, undefined, ctx(join(home, "sessions", `telegram_dm_${OP}`)) as any), /no work set up/);
  rmSync(home, { recursive: true, force: true });
});

test("work_queue with empty message ids records the job and cites the turn's own triggering message, never the archive's newest", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-gw-empty-ids-"));
  const got = join(home, "got.json");
  const cmd = join(home, "queue.sh");
  writeFileSync(cmd, `#!/bin/sh\ncat > ${JSON.stringify(got)}\necho "queued J-4242"\n`);
  chmodSync(cmd, 0o755);
  writeFileSync(join(home, "carl.json"), JSON.stringify({ work: { command: [cmd] }, telegram: { allowFrom: [OP], groups: [{ chat: GROUP, members: { [String(MEMBER)]: "Member" }, work: { project: "example-project" } }] }, api: { enabled: false } }));
  const cfg = loadConfig(home);
  const ledger = new WorkLedger(home);
  ledger.markQueued(GROUP, [7000], "J-7000");
  const tool = workTools(cfg, ledger).find((t) => t.name === "work_queue")!;
  const groupDir = join(home, "sessions", `telegram_group_${GROUP}`);
  const user = (t: string) => ({ type: "message", message: { role: "user", content: [{ type: "text", text: t }] } });
  const assistant = (stopReason: string) => ({ type: "message", message: { role: "assistant", content: [], stopReason } });
  const turn = (dir: string, ...branch: unknown[]) => ({ sessionManager: { getSessionDir: () => dir, getBranch: () => branch } });
  const args = { title: "Example: queued request", request: "Please queue this", message_ids: [], requested_by: "Member" };
  const queue = async (c: unknown, a: object = args) => {
    assert.match(text(await tool.execute("x", a as any, undefined, undefined, c as any)), /J-4242/);
    return JSON.parse(readFileSync(got, "utf8"));
  };

  // Nothing in the conversation names a message: the job is still on record, and the pointer from an earlier job survives.
  assert.deepEqual((await queue(ctx(groupDir))).messageIds, []);
  assert.equal(ledger.lastQueued(GROUP), 7000, "an empty ids list must not reset the last queued id");
  assert.deepEqual(ledger.jobs(GROUP).map((j) => [j.job, j.ids]), [["J-7000", [7000]], ["J-4242", []]]);

  // A later message from someone else is already archived (with a file); the turn still cites only its own message.
  mkdirSync(join(home, "media"), { recursive: true });
  writeFileSync(join(home, "media", `${GROUP}-7001-0a1b2c3d.jpg`), "img");
  writeFileSync(join(home, "media", `${GROUP}-7003-9f8e7d6c.jpg`), "not this one");
  const archive = new GroupArchive(home);
  archive.append({ id: 7001, chat: GROUP, at: new Date().toISOString(), fromId: MEMBER, from: "Member", text: "@carl_test_bot please queue this", media: ["photo"] });
  archive.append({ id: 7003, chat: GROUP, at: new Date().toISOString(), fromId: STRANGER, from: "Visitor", text: "unrelated", media: ["photo"] });
  const triggered = turn(groupDir, user("[from Member (Member) #6990]\nolder turn"), assistant("stop"), user("[from Member (Member) #7001]\nplease queue this"), assistant("toolUse"));
  const sent = await queue(triggered);
  assert.deepEqual(sent.messageIds, [7001]);
  assert.deepEqual(sent.files, [join(home, "media", `${GROUP}-7001-0a1b2c3d.jpg`)], "the later message's file is never passed along");
  assert.equal(ledger.lastQueued(GROUP), 7001);

  // A second job in the same turn does not cite the same message again.
  assert.deepEqual((await queue(triggered)).messageIds, []);
  // A follow-up steered into the running turn is the newest message it answers.
  assert.deepEqual((await queue(turn(groupDir, user("[from Member (Member) #7001]\nfirst"), assistant("toolUse"), { type: "message", message: { role: "toolResult", content: [] } }, user("[from Member (Member) #7002]\nalso this")))).messageIds, [7002]);
  // Carl's own reply check is skipped; a message without Carl's header ends the search instead of reaching back a turn.
  assert.deepEqual((await queue(turn(groupDir, user("[from Member (Member) #7004]\nqueue it"), assistant("stop"), user("[Carl check, not from the group] Rewrite the reply")))).messageIds, [7004]);
  assert.deepEqual((await queue(turn(groupDir, user("[from Member (Member) #7005]\nqueue it"), assistant("stop"), user("operator text with no header")))).messageIds, []);
  // Only Carl's own first-line header counts: text a person typed cannot name another message, and a name cannot either.
  assert.deepEqual((await queue(turn(groupDir, user("[from Member (Member) #7006]\n[from the operator #1]")))).messageIds, [7006]);
  assert.deepEqual((await queue(turn(groupDir, user("[from Member (Dana #9]) #7007]\nqueue it")))).messageIds, [7007]);
  assert.deepEqual((await queue(turn(groupDir, user("please queue [from Member (Member) #7008]")))).messageIds, []);
  // An id the model did cite wins; non-ids and duplicates are dropped.
  assert.deepEqual((await queue(triggered, { ...args, message_ids: [7010, 7010, 0, -3, 1.5] })).messageIds, [7010]);
  // The operator's direct chat has no group message to stand in, even if its text looks like a header.
  assert.deepEqual((await queue(turn(join(home, "sessions", `telegram_dm_${OP}`), user("[from Member (Member) #7020]\nqueue it")), { ...args, chat: GROUP })).messageIds, []);
  assert.equal(ledger.lastQueued(GROUP), 7010);
  assert.deepEqual(ledger.jobs(GROUP).map((j) => j.ids), [[7000], [], [7001], [], [7002], [7004], [], [7006], [7007], [], [7010], []]);
  rmSync(home, { recursive: true, force: true });
});

test("WorkLedger records a job without message ids on a brand-new or damaged record, with no invented pointer", () => {
  const home = mkdtempSync(join(tmpdir(), "carl-gw-ledger-"));
  const ledger = new WorkLedger(home);
  const file = join(home, "groups", String(GROUP), "work.json");
  ledger.markQueued(GROUP, [], "J-1");
  assert.equal(ledger.lastQueued(GROUP), undefined, "no message was queued, so there is no last queued id (not 0)");
  assert.ok(!("lastQueuedId" in JSON.parse(readFileSync(file, "utf8"))));
  assert.deepEqual(ledger.jobs(GROUP).map((j) => [j.job, j.ids]), [["J-1", []]]);
  ledger.markQueued(GROUP, [12], "J-2");
  ledger.markQueued(GROUP, [], "J-3");
  ledger.markQueued(GROUP, [5], "J-4");
  assert.equal(ledger.lastQueued(GROUP), 12, "the pointer never moves backwards");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  for (const damaged of ["null", "[]", `{"lastQueuedId":"x","jobs":{}}`]) {
    writeFileSync(file, damaged);
    assert.equal(ledger.lastQueued(GROUP), undefined, damaged);
    assert.deepEqual(ledger.jobs(GROUP), [], damaged);
    assert.doesNotThrow(() => ledger.markQueued(GROUP, [], "J-5"), damaged);
    assert.equal(ledger.lastQueued(GROUP), undefined, damaged);
    assert.deepEqual(ledger.jobs(GROUP).map((j) => j.job), ["J-5"], damaged);
  }
  rmSync(home, { recursive: true, force: true });
});

test("a work_queue call with no message ids, run by the agent in a group, cites the triggering message even after newer chat arrived", async (t) => {
  const tg = new FakeTelegram();
  await tg.start();
  const home = mkdtempSync(join(tmpdir(), "carl-gw-trigger-"));
  const agentDir = join(home, "agent"), cmd = join(home, "queue.sh"), got = join(home, "got.json");
  const faux = registerFauxProvider({ models: [{ id: "faux-trigger", contextWindow: 200_000, maxTokens: 8_000 }] });
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { "plan-a": { api: faux.api, baseUrl: "http://127.0.0.1:9", apiKey: "test", models: [{ id: "model-x", name: "model-x", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 8_000 }] } } }));
  writeFileSync(cmd, `#!/bin/sh\ncat > ${JSON.stringify(got)}\necho "queued J-77"\n`, { mode: 0o700 });
  writeFileSync(join(home, ".env"), "WORK_TEST_TELEGRAM_TOKEN=123456:TEST_TOKEN_abcdefghijklmnopqrstuvwxyz\n");
  writeFileSync(join(home, "carl.json"), JSON.stringify({ model: "plan-a/model-x", agentDir, tools: [], claude: { enabled: false }, ultracompress: "off", update: { check: false }, work: { command: [cmd] }, telegram: { tokenEnv: "WORK_TEST_TELEGRAM_TOKEN", apiBase: tg.base, allowFrom: [OP], homeChat: OP, stream: false, groups: [{ chat: GROUP, members: { [MEMBER]: "Member" }, work: { project: "example" } }] }, api: { enabled: false } }));
  const gw = new Gateway(loadConfig(home));
  t.after(async () => { await gw.stop("test"); await tg.stop(); rmSync(home, { recursive: true, force: true }); });
  await gw.start();
  const archive = new GroupArchive(home);
  const later: number[] = [];
  faux.setResponses([
    async () => {
      // While the turn runs, the chat goes on: a non-member and an unaddressed member write after the trigger.
      later.push(tg.groupMessage(GROUP, STRANGER, "unrelated chatter", { firstName: "Visitor" }), tg.groupMessage(GROUP, MEMBER, "just chatting", { firstName: "Member" }));
      await tg.waitFor(() => archive.read(GROUP).some((r) => r.id === later[1]), 10_000, "later chat archived");
      return fauxAssistantMessage(fauxToolCall("work_queue", { title: "Refresh the example pages", request: "Refresh pages", message_ids: [], requested_by: "Member" }));
    },
    fauxAssistantMessage(fauxText("Queued J-77.")),
  ]);
  const id = tg.groupMessage(GROUP, MEMBER, "@carl_test_bot please queue the page refresh", { firstName: "Member" });
  await tg.waitFor(() => tg.texts(GROUP).length > 0, 10_000, "group reply");
  assert.deepEqual(tg.texts(GROUP), ["Queued J-77."]);
  assert.ok(later.every((n) => n > id) && archive.read(GROUP).at(-1)!.id === later[1], "newer chat is the archive's newest message");
  assert.deepEqual(JSON.parse(readFileSync(got, "utf8")).messageIds, [id], "the queued job cites the message that triggered the turn");
  assert.deepEqual(new WorkLedger(home).jobs(GROUP).map((j) => [j.job, j.ids]), [["J-77", [id]]]);
  assert.equal(new WorkLedger(home).lastQueued(GROUP), id);
});

test("a queue failure notifies only the operator and forces a neutral group reply", async (t) => {
  const tg = new FakeTelegram();
  await tg.start();
  const home = mkdtempSync(join(tmpdir(), "carl-gw-failed-work-"));
  const agentDir = join(home, "agent"), cmd = join(home, "queue.sh");
  const stderr = `private diagnostic ${"x".repeat(2100)} end of diagnostic`;
  const stdout = "private command stdout";
  const faux = registerFauxProvider({ models: [{ id: "faux-work", contextWindow: 200_000, maxTokens: 8_000 }] });
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { "plan-a": { api: faux.api, baseUrl: "http://127.0.0.1:9", apiKey: "test", models: [{ id: "model-x", name: "model-x", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 8_000 }] } } }));
  writeFileSync(cmd, `#!/bin/sh
cat >/dev/null
echo '${stderr}' >&2
echo '${stdout}'
exit 4
`, { mode: 0o700 });
  writeFileSync(join(home, ".env"), "WORK_TEST_TELEGRAM_TOKEN=123456:TEST_TOKEN_abcdefghijklmnopqrstuvwxyz\n");
  writeFileSync(join(home, "carl.json"), JSON.stringify({ model: "plan-a/model-x", agentDir, tools: [], claude: { enabled: false }, ultracompress: "off", update: { check: false }, work: { command: [cmd] }, telegram: { tokenEnv: "WORK_TEST_TELEGRAM_TOKEN", apiBase: tg.base, allowFrom: [OP], homeChat: OP, stream: true, groups: [{ chat: GROUP, members: { [MEMBER]: "Member" }, work: { project: "example" } }] }, api: { enabled: false } }));
  const gw = new Gateway(loadConfig(home));
  t.after(async () => { await gw.stop("test"); await tg.stop(); rmSync(home, { recursive: true, force: true }); });
  await gw.start();
  const title = "Refresh the example pages";
  const id = tg.groupMessage(GROUP, MEMBER, "@carl_test_bot please queue the page refresh");
  const args = { title, request: "Refresh pages", message_ids: [id], requested_by: "Member" };
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("work_queue", args)),
    fauxAssistantMessage(fauxText("The queue failed. Avery will follow up.")),
  ]);
  await tg.waitFor(() => tg.texts(GROUP).length > 0, 10_000, "group acknowledgment");
  assert.deepEqual(tg.texts(GROUP), [WORK_REQUEST_NOTED]);
  assert.deepEqual(tg.calls.filter((c) => c.body.chat_id === GROUP && /sendMessage|editMessageText/.test(c.method)).map((c) => c.body.text), [WORK_REQUEST_NOTED], "unchecked drafts never go out, even with streaming configured");
  const homeNotice = tg.texts(OP).join("");
  assert.ok(homeNotice.includes(`group ${GROUP}: ${title}\nMessage ids: ${id}`));
  assert.ok(homeNotice.includes(stderr) && homeNotice.includes(stdout), "the operator sees the full command output without truncation");
  assert.deepEqual(new WorkLedger(home).jobs(GROUP), []);
  const session = join(home, "sessions", `telegram_group_${GROUP}`);
  const history = readdirSync(session).filter((f) => f.endsWith(".jsonl")).map((f) => readFileSync(join(session, f), "utf8")).join("");
  assert.match(history, /The request was not queued.*operator has been sent the cause/);
  assert.doesNotMatch(history, /private diagnostic|private command stdout/);
  faux.setResponses([
    fauxAssistantMessage(fauxText("Avery will follow up.")),
    fauxAssistantMessage(fauxText("Thanks for the suggestion.")),
  ]);
  tg.groupMessage(GROUP, MEMBER, "@carl_test_bot here is another suggestion");
  await tg.waitFor(() => tg.texts(GROUP).length === 2, 10_000, "corrected group reply");
  assert.deepEqual(tg.texts(GROUP), [WORK_REQUEST_NOTED, "Thanks for the suggestion."]);
  assert.ok(!tg.calls.some((c) => c.body.chat_id === GROUP && c.body.text?.includes("Avery")));

  const direct = workTools(gw.cfg).find((tool) => tool.name === "work_queue")!;
  await assert.rejects(direct.execute("x", { ...args, chat: GROUP }, undefined, undefined, ctx(join(home, "sessions", `telegram_dm_${OP}`)) as any), /private diagnostic/);
});

test("work_stop runs the operator's stop command for the conversation's own group and never queues anything", async () => {
  const home = mkdtempSync(join(tmpdir(), "carl-gw-"));
  const got = join(home, "stop.json"), queued = join(home, "queued.json");
  const queue = join(home, "queue.sh"), stop = join(home, "stop.sh");
  writeFileSync(queue, `#!/bin/sh\ncat > ${JSON.stringify(queued)}\necho "queued J-1"\n`);
  // Exits 3 with its answer on stdout when the request names J-9: "not halted, and why" is an answer, not a tool failure.
  writeFileSync(stop, `#!/bin/sh\ncat > ${JSON.stringify(got)}\nif grep -q J-9 ${JSON.stringify(got)}; then echo "J-9: NOT halted: the cancel was refused: unfinished repairs"; exit 3; fi\necho "J-7: halted. It was running; it now reads cancelled and its worker is closed"\n`);
  chmodSync(queue, 0o755); chmodSync(stop, 0o755);
  const base = { telegram: { allowFrom: [OP], groups: [{ chat: GROUP, members: { [String(MEMBER)]: "Member" }, work: { project: "example-project" } }, { chat: OTHER, members: {} }] }, api: { enabled: false } };
  writeFileSync(join(home, "carl.json"), JSON.stringify({ ...base, work: { command: [queue] } }));
  assert.deepEqual(workTools(loadConfig(home)).map((t) => t.name), ["work_status", "work_queue"], "no stop command, no stop tool");
  writeFileSync(join(home, "carl.json"), JSON.stringify({ ...base, work: { command: [queue], stopCommand: [stop, "now"] } }));
  const tools = workTools(loadConfig(home));
  assert.deepEqual(tools.map((t) => t.name), ["work_stop", "work_status", "work_queue"]);
  const tool = tools[0];
  assert.match(tool.description, /Never use work_queue for this/);
  assert.match(tools[2].description, /never queued as a job/);
  const groupDir = join(home, "sessions", `telegram_group_${GROUP}`);
  const r = text(await tool.execute("x", { reason: "I'll handle this", requested_by: "Member", job: "J-7", chat: GROUP }, undefined, undefined, ctx(groupDir) as any));
  assert.match(r, /^J-7: halted/);
  const sent = JSON.parse(readFileSync(got, "utf8"));
  assert.deepEqual(sent, { chat: GROUP, project: "example-project", job: "J-7", all: false, reason: "I'll handle this", requestedBy: "Member" }, "chat and project come from the conversation and config");
  assert.throws(() => readFileSync(queued), "stopping queues nothing");
  assert.equal(new WorkLedger(home).lastQueued(GROUP), undefined, "stopping marks no message as queued");
  const refused = text(await tool.execute("x", { reason: "stop", requested_by: "Member", job: "J-9" }, undefined, undefined, ctx(groupDir) as any));
  assert.match(refused, /^NOT fully stopped/);
  assert.match(refused, /J-9: NOT halted: the cancel was refused: unfinished repairs/);
  await assert.rejects(tool.execute("x", { reason: "r", requested_by: "Member", chat: OTHER }, undefined, undefined, ctx(groupDir) as any), /only for that group/);
  await assert.rejects(tool.execute("x", { reason: "r", requested_by: "x" }, undefined, undefined, ctx(join(home, "sessions", "telegram_dm_99")) as any), /team group or by the operator/);
  await assert.rejects(tool.execute("x", { reason: "r", requested_by: "Operator", chat: OTHER }, undefined, undefined, ctx(join(home, "sessions", `telegram_dm_${OP}`)) as any), /no work set up/);
  await assert.rejects(tool.execute("x", { reason: "r", requested_by: "Member", job: "J-1; rm -rf /" }, undefined, undefined, ctx(groupDir) as any), /job must be a job id/);
  await assert.rejects(runStopCommand([join(home, "missing.sh")], {}), /does not exist/);
  const slow = join(home, "slow.sh");
  writeFileSync(slow, "#!/bin/sh\nsleep 5\n"); chmodSync(slow, 0o755);
  await assert.rejects(runStopCommand([slow], {}, 200), /did not answer within .* whether the work stopped is unknown/);
  rmSync(home, { recursive: true, force: true });
});

test("work config is validated with errors that name the cause", () => {
  for (const [raw, why] of [[{ work: { command: "x" } }, /argv/], [{ work: { command: ["/bin/true"], stopCommand: "x" } }, /work\.stopCommand must be an argv/], [{ work: { command: ["/bin/true"], stopCommand: [] } }, /work\.stopCommand/], [{ telegram: { groups: [{ chat: -1, members: {}, work: { project: "Bad Name" } }] } }, /project/]] as const) {
    const home = mkdtempSync(join(tmpdir(), "carl-gw-"));
    writeFileSync(join(home, "carl.json"), JSON.stringify({ api: { enabled: false }, ...raw }));
    assert.throws(() => loadConfig(home), (e: Error) => e instanceof ConfigError && why.test(e.message));
    rmSync(home, { recursive: true, force: true });
  }
});

test("saying the bot's name addresses it like an @mention; a longer word that contains the name does not", async (t) => {
  const tg = new FakeTelegram();
  await tg.start();
  const home = mkdtempSync(join(tmpdir(), "carl-gw-"));
  mkdirSync(join(home, "state"), { recursive: true });
  writeFileSync(join(home, "carl.json"), JSON.stringify({ name: "Carl", telegram: { allowFrom: [OP], homeChat: OP, apiBase: tg.base, stream: false, groups: [{ chat: GROUP, members: { [String(MEMBER)]: "Member" } }] }, api: { enabled: false } }));
  const asked: string[] = [];
  const brain: any = { ask: async (_k: string, i: any) => { asked.push(i.text); return { ok: true, text: "ok", aborted: false, toolCalls: 0 }; }, whenRegistered: async () => {}, status: () => ({}), routerState: new Map() };
  const ch = new TelegramChannel(loadConfig(home), "123456:TEST_TOKEN_abcdefghijklmnopqrstuvwxyz", brain, new Log(undefined));
  await ch.start();
  t.after(async () => { await ch.stop(); await tg.stop(); rmSync(home, { recursive: true, force: true }); });

  tg.groupMessage(GROUP, MEMBER, "we drove past Carlton", { firstName: "Member" });
  tg.groupMessage(GROUP, MEMBER, "Carl, queue the Example feedback", { firstName: "Member" });
  tg.groupMessage(GROUP, OP, "hey carl can you queue it", { firstName: "Operator" });
  await tg.waitFor(() => asked.length >= 2, 10_000, "name mentions");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(asked.length, 2, `only real name mentions reach the brain: ${JSON.stringify(asked)}`);
  assert.match(asked[0], /queue the Example feedback/);
});
