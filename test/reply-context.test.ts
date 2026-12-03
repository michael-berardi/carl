import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TelegramChannel } from "../src/channels/telegram.ts";
import { loadConfig } from "../src/config.ts";
import { Log } from "../src/log.ts";

function makeMinimalPdf(text: string): Buffer {
  const escaped = text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const stream = `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, "ascii")} >>\nstream\n${stream}endstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, "ascii"));
    body += obj;
  }
  const xrefPos = Buffer.byteLength(body, "ascii");
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(body, "ascii");
}

const TOKEN = "123456:TEST_TOKEN_abcdefghijklmnopqrstuvwxyz";
const OP = 4242;
const GROUP = -1001234567890;
const MEMBER = 111111111;
const STRANGER = 999999;

class FakeTelegramFiles {
  private updates: any[] = [];
  private files = new Map<string, { path: string; data: Buffer }>();
  private nextUpdateId = 1;
  private nextMessageId = 7500;
  private waiters: (() => void)[] = [];
  private server!: Server;
  port = 0;

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const url = req.url ?? "";
      if (url.startsWith(`/file/bot${TOKEN}/`)) {
        const rel = url.slice(`/file/bot${TOKEN}/`.length);
        const found = [...this.files.values()].find((f) => f.path === rel);
        if (!found) {
          res.writeHead(404);
          return res.end("not found");
        }
        res.writeHead(200, { "content-type": "application/octet-stream" });
        return res.end(found.data);
      }
      let raw = "";
      req.on("data", (b) => (raw += b));
      req.on("end", async () => {
        const method = url.split("/").pop()!;
        let body: any = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch { /* ignore */ }
        const reply = (result: unknown) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, result }));
        };
        switch (method) {
          case "getMe":
            return reply({ id: 1, is_bot: true, first_name: "Carl", username: "carl_test_bot" });
          case "getUpdates": {
            const deadline = Date.now() + Math.min((body.timeout ?? 0) * 1000, 1_500);
            while (!this.updates.some((u) => u.update_id >= (body.offset ?? 0)) && Date.now() < deadline) {
              await new Promise<void>((r) => { this.waiters.push(r); setTimeout(r, 50); });
            }
            return reply(this.updates.filter((u) => u.update_id >= (body.offset ?? 0)));
          }
          case "getFile": {
            const f = this.files.get(body.file_id);
            if (!f) {
              res.writeHead(400, { "content-type": "application/json" });
              return res.end(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: invalid file_id" }));
            }
            return reply({ file_id: body.file_id, file_path: f.path, file_size: f.data.length });
          }
          case "sendMessage":
            return reply({ message_id: this.nextMessageId++, date: 0, chat: { id: body.chat_id, type: "group" }, text: body.text });
          default:
            return reply(true);
        }
      });
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.port = (this.server.address() as any).port;
  }

  get base(): string { return `http://127.0.0.1:${this.port}`; }

  registerFile(fileId: string, relPath: string, data: Buffer): void {
    this.files.set(fileId, { path: relPath, data });
  }

  pushMessage(msg: Record<string, unknown>): number {
    const message_id = (msg.message_id as number | undefined) ?? this.nextMessageId++;
    this.updates.push({
      update_id: this.nextUpdateId++,
      message: { date: Math.floor(Date.now() / 1000), ...msg, message_id },
    });
    for (const w of this.waiters.splice(0)) w();
    return message_id;
  }

  stop(): Promise<void> {
    return new Promise((r) => this.server.close(() => r()));
  }
}

async function waitFor(pred: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function hasPdftotext(): boolean {
  return !spawnSync("pdftotext", ["-v"], { stdio: "ignore" }).error;
}

test("replying to a bot document includes file name, downloads the file, and archives the replied-to message once", async (t) => {
  const tg = new FakeTelegramFiles();
  await tg.start();
  const home = mkdtempSync(join(tmpdir(), "carl-reply-doc-"));
  mkdirSync(join(home, "state"), { recursive: true });
  writeFileSync(join(home, "carl.json"), JSON.stringify({
    telegram: {
      allowFrom: [OP],
      homeChat: OP,
      apiBase: tg.base,
      stream: false,
      groups: [{ chat: GROUP, members: { [String(MEMBER)]: "Dana" } }],
    },
    api: { enabled: false },
  }));
  const asked: { text: string }[] = [];
  const brain: any = {
    ask: async (_k: string, input: any) => { asked.push({ text: input.text }); return { ok: true, text: "ok", aborted: false, toolCalls: 0 }; },
    whenRegistered: async () => {},
    status: () => ({}),
    routerState: new Map(),
    shellSandbox: undefined,
  };
  const channel = new TelegramChannel(loadConfig(home), TOKEN, brain, new Log(undefined));
  await channel.start();
  t.after(async () => { await channel.stop(); await tg.stop(); rmSync(home, { recursive: true, force: true }); });

  const mdContent = "# Status update\n\nAll tasks green.\n";
  tg.registerFile("doc-7462", "documents/brief.md", Buffer.from(mdContent, "utf8"));

  const botDocReply = {
    message_id: 7462,
    date: Math.floor(Date.now() / 1000) - 60,
    chat: { id: GROUP, type: "group", title: "Team" },
    from: { id: 1, is_bot: true, first_name: "Carl", username: "carl_test_bot" },
    document: { file_id: "doc-7462", file_name: "brief.md", mime_type: "text/markdown" },
  };

  // Operator replies to the bot's document (never seen via getUpdates because sent by same token)
  tg.pushMessage({
    chat: { id: GROUP, type: "group", title: "Team" },
    from: { id: OP, is_bot: false, first_name: "Alex" },
    text: "you have to put it in message here",
    reply_to_message: botDocReply,
  });

  // Unlisted stranger replying to the same bot document is still refused by admission guard
  tg.pushMessage({
    chat: { id: GROUP, type: "group", title: "Team" },
    from: { id: STRANGER, is_bot: false, first_name: "Stranger" },
    text: "hi bot",
    reply_to_message: botDocReply,
  });

  // Second reply to the same message #7462: must NOT duplicate #7462 in the group archive
  tg.pushMessage({
    chat: { id: GROUP, type: "group", title: "Team" },
    from: { id: MEMBER, is_bot: false, first_name: "Dana" },
    text: "second reply to 7462",
    reply_to_message: botDocReply,
  });

  await waitFor(() => asked.length >= 2, 10_000, "two admitted replies");
  await new Promise((r) => setTimeout(r, 300));

  assert.equal(asked.length, 2, "stranger reply never reached the brain");
  const first = asked[0].text;
  assert.match(first, /\[replying to #7462 from you \(this bot\); document: brief\.md \(text\/markdown\)\]/);
  const fileMatch = first.match(/\[file received: ([^\]]+brief\.md)\]/);
  assert.ok(fileMatch, `expected downloaded file note in: ${first}`);
  assert.equal(readFileSync(fileMatch[1], "utf8"), mdContent);
  assert.equal(statSync(fileMatch[1]).mode & 0o777, 0o600);

  // Archive check: #7462 recorded once, marked as bot
  const rows = channel.archive.read(GROUP);
  const archived7462 = rows.filter((r) => r.id === 7462);
  assert.equal(archived7462.length, 1);
  assert.equal(archived7462[0].bot, true);
  assert.deepEqual(archived7462[0].media, ["document: brief.md"]);

  const rawLines = readFileSync(channel.archive.file(GROUP), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(rawLines.filter((r) => r.id === 7462).length, 1, "replied-to message appended to jsonl only once");
});

test("replying to a text message, caption, photo, or voice preserves rich reply context", async (t) => {
  const tg = new FakeTelegramFiles();
  await tg.start();
  const home = mkdtempSync(join(tmpdir(), "carl-reply-text-"));
  mkdirSync(join(home, "state"), { recursive: true });
  writeFileSync(join(home, "carl.json"), JSON.stringify({
    telegram: {
      allowFrom: [OP],
      homeChat: OP,
      apiBase: tg.base,
      stream: false,
      groups: [{ chat: GROUP, members: { [String(MEMBER)]: "Dana (reviewer)" } }],
    },
    api: { enabled: false },
  }));
  const asked: { text: string }[] = [];
  const brain: any = {
    ask: async (_k: string, input: any) => { asked.push({ text: input.text }); return { ok: true, text: "ok", aborted: false, toolCalls: 0 }; },
    whenRegistered: async () => {},
    status: () => ({}),
    routerState: new Map(),
    shellSandbox: undefined,
  };
  const channel = new TelegramChannel(loadConfig(home), TOKEN, brain, new Log(undefined));
  await channel.start();
  t.after(async () => { await channel.stop(); await tg.stop(); rmSync(home, { recursive: true, force: true }); });

  // 1. Reply to a bot text message
  tg.pushMessage({
    chat: { id: GROUP, type: "group", title: "Team" },
    from: { id: MEMBER, is_bot: false, first_name: "Dana" },
    text: "yes, approved",
    reply_to_message: {
      message_id: 501,
      date: Math.floor(Date.now() / 1000) - 30,
      chat: { id: GROUP, type: "group" },
      from: { id: 1, is_bot: true, first_name: "Carl" },
      text: "Should I file the renewal?",
    },
  });

  // 2. Reply to a member's photo with caption (addressed via @mention)
  tg.pushMessage({
    chat: { id: GROUP, type: "group", title: "Team" },
    from: { id: OP, is_bot: false, first_name: "Alex" },
    text: "@carl_test_bot check this receipt",
    reply_to_message: {
      message_id: 502,
      date: Math.floor(Date.now() / 1000) - 20,
      chat: { id: GROUP, type: "group" },
      from: { id: MEMBER, is_bot: false, first_name: "Dana" },
      caption: "Stamped receipt",
      photo: [{ file_id: "p1", width: 800, height: 600 }],
    },
  });

  await waitFor(() => asked.length >= 2, 10_000, "two text/photo replies");
  assert.match(asked[0].text, /\[replying to #501 from you \(this bot\)\] \[replying to: "Should I file the renewal\?"\]/);
  assert.match(asked[1].text, /\[replying to #502 from Dana \(reviewer\); photo\] \[replying to: "Stamped receipt"\]/);
});

test("incoming and replied-to PDF documents extract text via pdftotext", async (t) => {
  if (!hasPdftotext()) {
    t.skip("pdftotext is not installed on PATH");
    return;
  }
  const tg = new FakeTelegramFiles();
  await tg.start();
  const home = mkdtempSync(join(tmpdir(), "carl-reply-pdf-"));
  mkdirSync(join(home, "state"), { recursive: true });
  writeFileSync(join(home, "carl.json"), JSON.stringify({
    telegram: {
      allowFrom: [OP],
      homeChat: OP,
      apiBase: tg.base,
      stream: false,
      groups: [{ chat: GROUP, members: { [String(MEMBER)]: "Dana" } }],
    },
    api: { enabled: false },
  }));
  const asked: { text: string }[] = [];
  const brain: any = {
    ask: async (_k: string, input: any) => { asked.push({ text: input.text }); return { ok: true, text: "ok", aborted: false, toolCalls: 0 }; },
    whenRegistered: async () => {},
    status: () => ({}),
    routerState: new Map(),
    shellSandbox: undefined,
  };
  const channel = new TelegramChannel(loadConfig(home), TOKEN, brain, new Log(undefined));
  await channel.start();
  t.after(async () => { await channel.stop(); await tg.stop(); rmSync(home, { recursive: true, force: true }); });

  tg.registerFile("pdf-in", "documents/filing.pdf", makeMinimalPdf("Direct PDF text from member"));
  tg.registerFile("pdf-reply", "documents/prior.pdf", makeMinimalPdf("Replied PDF text from archive"));

  // Incoming PDF in DM
  tg.pushMessage({
    chat: { id: OP, type: "private" },
    from: { id: OP, is_bot: false, first_name: "Alex" },
    caption: "please read",
    document: { file_id: "pdf-in", file_name: "filing.pdf", mime_type: "application/pdf" },
  });

  // Replied-to PDF in group
  tg.pushMessage({
    chat: { id: GROUP, type: "group", title: "Team" },
    from: { id: OP, is_bot: false, first_name: "Alex" },
    text: "@carl_test_bot summarize this",
    reply_to_message: {
      message_id: 7470,
      date: Math.floor(Date.now() / 1000) - 10,
      chat: { id: GROUP, type: "group" },
      from: { id: MEMBER, is_bot: false, first_name: "Dana" },
      document: { file_id: "pdf-reply", file_name: "prior.pdf", mime_type: "application/pdf" },
    },
  });

  await waitFor(() => asked.length >= 2, 10_000, "incoming and replied-to PDF asks");

  const directAsk = asked.find((a) => a.text.includes("filing.pdf"));
  assert.ok(directAsk, `expected direct PDF ask in: ${JSON.stringify(asked)}`);
  const directMatch = directAsk.text.match(/\[file received: ([^\];]+filing\.pdf); text extracted to ([^\]]+filing\.pdf\.txt)\]/);
  assert.ok(directMatch, `expected PDF extraction note in: ${directAsk.text}`);
  assert.match(readFileSync(directMatch[2], "utf8"), /Direct PDF text from member/);

  const replyAsk = asked.find((a) => a.text.includes("prior.pdf"));
  assert.ok(replyAsk, `expected replied-to PDF ask in: ${JSON.stringify(asked)}`);
  const replyMatch = replyAsk.text.match(/\[file received: ([^\];]+prior\.pdf); text extracted to ([^\]]+prior\.pdf\.txt)\]/);
  assert.ok(replyMatch, `expected replied-to PDF extraction note in: ${replyAsk.text}`);
  assert.match(readFileSync(replyMatch[2], "utf8"), /Replied PDF text from archive/);
});
