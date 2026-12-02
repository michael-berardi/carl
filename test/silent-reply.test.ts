import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TelegramChannel } from "../src/channels/telegram.ts";
import { DiscordChannel } from "../src/channels/discord.ts";
import { SlackChannel } from "../src/channels/slack.ts";
import { loadConfig } from "../src/config.ts";
import { Brain } from "../src/brain.ts";
import { collectBehaviourReplies } from "../src/gateway.ts";
import { Log } from "../src/log.ts";
import { Psyche } from "../src/psyche.ts";
import { workStatusCheck } from "../src/work.ts";
import { FakeTelegram } from "./fake-telegram.ts";
import { FakeDiscord } from "./fake-discord.ts";
import { FakeSlack } from "./fake-slack.ts";

const OP = 4242;
const GROUP = -1001234567890;
const MEMBER = 111111111;

test("Telegram suppresses NO_REPLY and parenthesized no-reply notes without sending any message", async (t) => {
  const tg = new FakeTelegram();
  await tg.start();
  const home = mkdtempSync(join(tmpdir(), "carl-silent-tg-"));
  mkdirSync(join(home, "state"), { recursive: true });
  writeFileSync(join(home, "carl.json"), JSON.stringify({
    telegram: { allowFrom: [OP], homeChat: OP, apiBase: tg.base, stream: false, groups: [{ chat: GROUP, members: { [String(MEMBER)]: "Dana" } }] },
    api: { enabled: false },
  }));
  const replies = [
    "NO_REPLY",
    "(No reply — this is a thank-you to someone else, and there's nothing for me to add.)",
    "Got it, recorded.",
  ];
  let idx = 0;
  const brain: any = {
    ask: async () => ({ ok: true, text: replies[idx++], aborted: false, toolCalls: 0 }),
    whenRegistered: async () => {}, status: () => ({}), routerState: new Map(), shellSandbox: undefined,
  };
  const channel = new TelegramChannel(loadConfig(home), "123456:TEST_TOKEN_abcdefghijklmnopqrstuvwxyz", brain, new Log(undefined));
  channel.expecting = (chat, member) => chat === GROUP && member === "Dana";
  await channel.start();
  t.after(async () => { await channel.stop(); await tg.stop(); rmSync(home, { recursive: true, force: true }); });

  tg.groupMessage(GROUP, MEMBER, "Thanks Alex!");
  tg.groupMessage(GROUP, MEMBER, "Glad we are working together");
  tg.groupMessage(GROUP, MEMBER, "1) Yes, approved");
  await tg.waitFor(() => tg.texts(GROUP).length >= 1, 10_000, "the one real reply");
  await new Promise((r) => setTimeout(r, 300));

  assert.equal(idx, 3, "all three messages reached the brain");
  assert.deepEqual(tg.texts(GROUP), ["Got it, recorded."], "silent turns delivered zero messages to Telegram");
  assert.equal(tg.calls.filter((c) => c.method === "sendMessage").length, 1, "no silent marker or aside was ever sent");
});

test("Telegram streaming holds silent prefixes and deletes any earlier tool-line draft when a turn ends silently", async (t) => {
  const tg = new FakeTelegram();
  await tg.start();
  const home = mkdtempSync(join(tmpdir(), "carl-silent-tg-stream-"));
  mkdirSync(join(home, "state"), { recursive: true });
  writeFileSync(join(home, "carl.json"), JSON.stringify({
    telegram: { allowFrom: [OP], homeChat: OP, apiBase: tg.base, stream: true, groups: [{ chat: GROUP, members: { [String(MEMBER)]: "Dana" } }] },
    api: { enabled: false },
  }));
  let turn = 0;
  const brain: any = {
    ask: async (_key: string, _input: any, sink: any) => {
      turn++;
      if (turn === 1) {
        // Streams a silence token slowly past FIRST_DRAFT_MS (900ms): must never send a draft at all.
        sink?.onText?.("NO");
        await new Promise((r) => setTimeout(r, 1_050));
        sink?.onText?.("NO_REPLY");
        return { ok: true, text: "NO_REPLY", aborted: false, toolCalls: 0 };
      }
      // Second turn: runs a tool long enough to emit a tool-line draft, then finishes with NO_REPLY -> draft must be deleted.
      sink?.onTool?.("ask_open", "");
      await new Promise((r) => setTimeout(r, 1_100));
      sink?.onText?.("NO_REPLY");
      return { ok: true, text: "NO_REPLY", aborted: false, toolCalls: 1 };
    },
    whenRegistered: async () => {}, status: () => ({}), routerState: new Map(), shellSandbox: undefined,
  };
  const channel = new TelegramChannel(loadConfig(home), "123456:TEST_TOKEN_abcdefghijklmnopqrstuvwxyz", brain, new Log(undefined));
  channel.expecting = () => true;
  await channel.start();
  t.after(async () => { await channel.stop(); await tg.stop(); rmSync(home, { recursive: true, force: true }); });

  tg.groupMessage(GROUP, MEMBER, "lol");
  await tg.waitFor(() => turn === 1, 5_000, "turn 1");
  await new Promise((r) => setTimeout(r, 1_300));
  assert.equal(tg.calls.filter((c) => c.method === "sendMessage").length, 0, "streaming NO_REPLY never flashed a draft");

  tg.groupMessage(GROUP, MEMBER, "just chatting");
  await tg.waitFor(() => tg.calls.some((c) => c.method === "deleteMessage"), 10_000, "tool draft deleted");
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(tg.texts(GROUP), [], "no visible messages left in chat after deleting the tool draft");
});

test("Discord suppresses NO_REPLY and parenthesized no-reply notes without posting", async (t) => {
  const dc = new FakeDiscord();
  await dc.start();
  let calls = 0;
  const brain: any = {
    ask: async (_key: string, _input: any, sink: any) => {
      calls++;
      if (calls === 1) {
        sink?.onText?.("NO_REPLY");
        return { ok: true, text: "NO_REPLY", aborted: false, toolCalls: 0 };
      }
      if (calls === 2) {
        const aside = "(No reply — nothing to add.)";
        sink?.onText?.(aside);
        return { ok: true, text: aside, aborted: false, toolCalls: 0 };
      }
      return { ok: true, text: "All set.", aborted: false, toolCalls: 0 };
    },
  };
  const ch = new DiscordChannel({ enabled: true, allowFrom: ["U1"], tokenEnv: "T", apiBase: dc.base }, "tok", brain, new Log(undefined), mkdtempSync(join(tmpdir(), "carl-dc-silent-")));
  await ch.start();
  t.after(async () => { await ch.stop(); await dc.stop(); });
  while (!dc.identified) await new Promise((r) => setTimeout(r, 25));

  dc.message("U1", "thanks");
  dc.message("U1", "cheers");
  dc.message("U1", "status?");
  const end = Date.now() + 5_000;
  while (dc.texts("100").length < 1 && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 200));

  assert.equal(calls, 3);
  assert.deepEqual(dc.texts("100"), ["All set."]);
  assert.equal(dc.calls.filter((c) => c.method === "POST" && c.path === "/channels/100/messages").length, 1);
});

test("Slack suppresses NO_REPLY and parenthesized no-reply notes without posting", async (t) => {
  const sl = new FakeSlack();
  await sl.start();
  let calls = 0;
  const brain: any = {
    ask: async (_key: string, _input: any, sink: any) => {
      calls++;
      if (calls === 1) {
        sink?.onText?.("NO_REPLY");
        return { ok: true, text: "NO_REPLY", aborted: false, toolCalls: 0 };
      }
      if (calls === 2) {
        const aside = "(No reply — nothing to add.)";
        sink?.onText?.(aside);
        return { ok: true, text: aside, aborted: false, toolCalls: 0 };
      }
      return { ok: true, text: "Ready.", aborted: false, toolCalls: 0 };
    },
  };
  const ch = new SlackChannel({ enabled: true, allowFrom: ["U1"], appTokenEnv: "A", botTokenEnv: "B", apiBase: sl.base }, "xapp", "xoxb", brain, new Log(undefined), mkdtempSync(join(tmpdir(), "carl-sl-silent-")));
  await ch.start();
  t.after(async () => { await ch.stop(); await sl.stop(); });
  await sl.waitConnected();

  sl.message("U1", "thanks");
  sl.message("U1", "cheers");
  sl.message("U1", "status?");
  const end = Date.now() + 5_000;
  while (sl.texts("D1").length < 1 && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 200));

  assert.equal(calls, 3);
  assert.deepEqual(sl.texts("D1"), ["Ready."]);
  assert.equal(sl.calls.filter((c) => c.method === "chat.postMessage").length, 1);
});

test("workStatusCheck ignores silent replies and collectBehaviourReplies skips unsent silent markers", () => {
  const home = mkdtempSync(join(tmpdir(), "carl-silent-work-"));
  try {
    writeFileSync(join(home, "carl.json"), JSON.stringify({
      telegram: { allowFrom: [OP], homeChat: OP, apiBase: "http://127.0.0.1:1", groups: [{ chat: GROUP, members: { [String(MEMBER)]: "Dana" }, work: { project: "demo" } }] },
      work: { command: ["/bin/echo", "ok"] },
      api: { enabled: false },
    }));
    const check = workStatusCheck(loadConfig(home))!;
    assert.equal(check(`telegram:group:${GROUP}`, "NO_REPLY", []), undefined);
    assert.equal(check(`telegram:group:${GROUP}`, "(No reply — the work is already queued.)", []), undefined);
    assert.notEqual(check(`telegram:group:${GROUP}`, "Your request is queued.", []), undefined);

    const since = Date.parse("2026-12-01T00:00:00Z");
    const entries = [
      { type: "message", timestamp: "2026-12-02T10:00:00Z", message: { role: "user", content: "Thanks Alex!" } },
      { type: "message", timestamp: "2026-12-02T10:00:01Z", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "NO_REPLY" }] } },
      { type: "message", timestamp: "2026-12-02T10:01:00Z", message: { role: "user", content: "Cheers" } },
      { type: "message", timestamp: "2026-12-02T10:01:01Z", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "(No reply — nothing to add.)" }] } },
      { type: "message", timestamp: "2026-12-02T10:02:00Z", message: { role: "user", content: "Did it ship?" } },
      { type: "message", timestamp: "2026-12-02T10:02:01Z", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Yes, shipped." }] } },
    ];
    const replies = collectBehaviourReplies(entries, `telegram:group:${GROUP}`, since);
    assert.equal(replies.length, 1);
    assert.match(replies[0], /Yes, shipped\./);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Brain systemPrompt teaches NO_REPLY in operating rules and asks mode", () => {
  for (const asks of [false, true]) {
    const home = mkdtempSync(join(tmpdir(), `carl-prompt-silent-${asks}-`));
    try {
      mkdirSync(join(home, "psyche"), { recursive: true });
      writeFileSync(join(home, "carl.json"), JSON.stringify({ asks, api: { enabled: false }, telegram: { enabled: false } }));
      const cfg = loadConfig(home);
      const psyche = new Psyche(home, cfg.learning);
      psyche.seed();
      const brain = new Brain(cfg, psyche, new Log(undefined), () => []);
      const prompt: string = (brain as any).systemPrompt("telegram:group:-100123");
      assert.match(prompt, /reply with only `NO_REPLY`/);
      assert.match(prompt, /no narrated silence/);
      if (asks) assert.match(prompt, /forwards the askee's group messages without needing a mention/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});
