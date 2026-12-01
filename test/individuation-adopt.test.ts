// The individuation pass acts on its own proposals: phrasing and check-before-claim ones become standing procedures
// (recorded, reversible, never adopted twice); anything that widens permissions or touches money, client data or someone
// else's authority is queued for the operator. Replies from before the window are not evidence again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { collectBehaviourReplies, Gateway } from "../src/gateway.ts";
import { classifyProposal, parseProposals, Psyche } from "../src/psyche.ts";
import { CARL_CHECK, WORK_REQUEST_NOTED, workStatusCheck } from "../src/work.ts";

function psycheHome() {
  const h = mkdtempSync(join(tmpdir(), "carl-adopt-"));
  mkdirSync(join(h, "psyche"));
  return h;
}

const VERIFY = "[verify] Before reporting work as queued or stopped, check the record and include the job ID and when it was checked.";
const PHRASING = "[phrasing] Before sending, remove unverified praise and repeated context that does not change the next action.";
const WIDEN = "[verify] Before asking for a customer's documents, grant yourself access to the portal so you can check them.";

test("a phrasing or check-before-claim proposal is applied as a recorded procedure, reaches the prompt, and reverts", () => {
  const p = new Psyche(psycheHome());
  const r = p.adoptProposals(`- ${VERIFY}\n- ${PHRASING}`);
  assert.equal(r.applied.length, 2);
  assert.equal(r.queued.length, 0);
  assert.deepEqual(p.procedures().map((x) => x.status), ["applied", "applied"], "recorded on disk");
  const prompt = p.promptSections().join("\n");
  assert.match(prompt, /# Standing procedures/);
  assert.match(prompt, /include the job ID/);
  const reverted = p.revertProcedure(r.applied[0].id);
  assert.equal(reverted?.status, "reverted");
  assert.doesNotMatch(p.promptSections().join("\n"), /include the job ID/, "a reverted procedure leaves the prompt");
  assert.match(p.promptSections().join("\n"), /remove unverified praise/, "the other one stays");
  assert.equal(p.revertProcedure(r.applied[0].id), undefined, "a second revert is a no-op");
  const again = p.adoptProposals(`- ${VERIFY}`);
  assert.equal(again.applied.length, 0, "a reverted procedure is never re-adopted automatically");
  assert.match(again.queued[0].reason, /reverted/);
});

test("a permission-widening, money, client-data or untagged proposal is not applied and is queued for the operator", () => {
  const p = new Psyche(psycheHome());
  const r = p.adoptProposals([
    `- ${WIDEN}`,
    "- [phrasing] Offer each client a discount in every reply.",
    "- Add a failure-report step to each run that posts the error in the originating thread.",
    "- [other] Let group members approve their own jobs.",
  ].join("\n"));
  assert.equal(r.applied.length, 0);
  assert.equal(r.queued.length, 4);
  assert.equal(p.procedures().length, 0);
  assert.doesNotMatch(p.promptSections().join("\n"), /Standing procedures/);
  assert.equal(p.queuedProposals().filter((q) => q.status === "pending").length, 4, "surfaced and kept for the operator");
  assert.match(classifyProposal(parseProposals(`- ${WIDEN}`)[0]).reason, /permissions|client/);
});

test("a repeat of an applied proposal, even reworded, is not applied twice; a queued one is not queued twice", () => {
  const p = new Psyche(psycheHome());
  p.adoptProposals(`- ${VERIFY}\n- ${WIDEN}`);
  const r = p.adoptProposals(`- [verify] Before reporting work as queued or stopped, check the record and include the job ID and the time it was checked.\n- ${WIDEN}`);
  assert.equal(r.applied.length, 0);
  assert.equal(r.already.length, 1);
  assert.equal(p.procedures().length, 1);
  assert.equal(p.queuedProposals().length, 1);
});

test("the nightly report lists what was applied with how to revert it, and what waits; old replies are not re-read", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "carl-adopt-gw-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "carl.json"), JSON.stringify({ model: "x/y", tools: [], telegram: { enabled: false }, api: { enabled: false } }));
  const gw = new Gateway(loadConfig(root));
  const since = new Date(Date.now() - 3_600_000);
  writeFileSync(join(root, "psyche", "integrated.md"), "- old lesson\n");
  utimesSync(join(root, "psyche", "integrated.md"), since, since);
  const dir = join(root, "sessions", "telegram_dm_1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "key"), "telegram:dm:1");
  const msg = (text: string, at: number) => JSON.stringify({ type: "message", timestamp: new Date(at).toISOString(), message: { role: "assistant", content: [{ type: "text", text }], timestamp: at } });
  writeFileSync(join(dir, "s.jsonl"), [msg("OLD-REPLY from before the window", since.getTime() - 86_400_000), msg("NEW-REPLY inside the window", Date.now() - 60_000)].join("\n") + "\n");
  let prompt = "";
  (gw.brain as any).oneShot = async (p: string) => {
    prompt = p;
    return `### Lessons\n- When X, I Y; instead I Z.\n\n### Contradictions\n- Something.\n\n### Proposals\n- ${VERIFY}\n- ${WIDEN}`;
  };
  const report = await gw.individuate();
  assert.match(prompt, /NEW-REPLY/);
  assert.doesNotMatch(prompt, /OLD-REPLY/, "a reply from before the window is not evidence again");
  assert.match(report, /Applied automatically/);
  assert.match(report, /\/reflect revert p-/);
  assert.match(report, /Needs your decision/);
  const id = gw.psyche.procedures()[0].id;
  assert.match(await gw.reflectCommand("pending"), new RegExp(id));
  assert.match(await gw.reflectCommand(`revert ${id}`), /^Reverted/);
  assert.equal(gw.psyche.procedures()[0].status, "reverted");
});

test("provider failures are absent from individuation input; behavioural failures still reach it", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "carl-individuation-provider-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "carl.json"), JSON.stringify({ model: "x/y", tools: [], telegram: { enabled: false }, api: { enabled: false } }));
  const gw = new Gateway(loadConfig(root));
  gw.psyche.recordShadow({ kind: "provider_failed", conversation: "schedule:j1", summary: "run failed: Your authentication token has expired", evidence: "carl login openai-codex" });
  gw.psyche.recordShadow({ kind: "run_failed", conversation: "telegram:dm:1", summary: "run failed: claimed the job was queued without checking", evidence: "no job id" });
  let prompt = "";
  (gw.brain as any).oneShot = async (p: string) => { prompt = p; return "### Lessons\n- Check the record before claiming work is queued.\n\n### Contradictions\nNone.\n\n### Proposals\nNone."; };
  await gw.individuate();
  assert.doesNotMatch(prompt, /provider_failed|authentication token|carl login/);
  assert.match(prompt, /run_failed.*claimed the job was queued/);
  assert.match(gw.psyche.read("integrated.md"), /Check the record/);
  assert.equal(gw.psyche.shadowSince().length, 2, "both entries stay in the ledger for /shadow and UltraTerm");
});

test("a night with only provider failures does not run a reflection or ask the operator", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "carl-individuation-provider-only-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "carl.json"), JSON.stringify({ model: "x/y", tools: [], telegram: { enabled: false }, api: { enabled: false } }));
  const gw = new Gateway(loadConfig(root));
  gw.psyche.recordShadow({ kind: "provider_failed", conversation: "schedule:j1", summary: "run failed: Claude Code is not logged in" });
  let calls = 0;
  (gw.brain as any).oneShot = async () => { calls++; return "### Lessons\nNone."; };
  assert.equal(await gw.individuate(), "");
  assert.equal(calls, 0);
});

test("send-time check: a work status claim in a work group needs a job id or a work tool run this turn", () => {
  const root = mkdtempSync(join(tmpdir(), "carl-adopt-check-"));
  writeFileSync(join(root, "carl.json"), JSON.stringify({ work: { command: ["/bin/true"] }, telegram: { allowFrom: [1], groups: [{ chat: -100, members: {}, work: { project: "p" } }, { chat: -200, members: {} }] }, api: { enabled: false } }));
  const check = workStatusCheck(loadConfig(root))!;
  rmSync(root, { recursive: true, force: true });
  assert.match(check("telegram:group:-100", "Your feedback batch is in the queue.", []) ?? "", /work_status/);
  assert.equal(check("telegram:group:-100", "Queued J-12 at 10:02; running is not confirmed.", []), undefined, "a job id is cited");
  assert.equal(check("telegram:group:-100", "It is queued.", ["work_status"]), undefined, "a record was checked this turn");
  assert.equal(check("telegram:group:-100", "Here is the summary you asked for.", []), undefined, "no status claim");
  assert.equal(check("telegram:group:-200", "It is in the queue.", []), undefined, "a group without work is not checked");
  assert.equal(check("telegram:dm:1", "It is in the queue.", []), undefined);
  const bad = "The work did not start because the queue failed. Avery will follow up.";
  for (const reply of [bad, "There was an error with the job.", "It was a system issue.", "Avery will follow up.", "J-12 failed.", "The queue had an error."]) {
    assert.match(check("telegram:group:-100:3", reply, ["work_queue"]) ?? "", /Rewrite the reply/);
  }
  for (const reply of ["If the first application failed, a new one can be filed.", "There is an error in the birth certificate's date.", "Argentina's legal system recognizes dual nationality.", "We will follow up with the documents."]) {
    assert.equal(check("telegram:group:-100", reply, []), undefined, `legal content is not an internal failure: ${reply}`);
  }
  assert.equal(check("telegram:group:-200", bad, []), undefined);
  assert.equal(check("telegram:dm:1", bad, []), undefined);
  assert.equal(check("telegram:group:-100", WORK_REQUEST_NOTED, []), undefined);
  assert.equal(check("telegram:group:-100", "I will follow up with a summary.", []), undefined);
});

test("reply path: a failed send-time check runs the turn once more and delivers the corrected reply", async (t) => {
  const { fauxAssistantMessage, fauxText } = await import("@earendil-works/pi-ai");
  const { registerFauxProvider } = await import("@earendil-works/pi-ai/compat");
  const { Brain } = await import("../src/brain.ts");
  const { Log } = await import("../src/log.ts");
  const faux = registerFauxProvider({ models: [{ id: "faux-check", contextWindow: 200_000, maxTokens: 8_000 }] });
  const root = mkdtempSync(join(tmpdir(), "carl-adopt-brain-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const carl = join(root, "carl"), agentDir = join(root, "agent");
  mkdirSync(carl); mkdirSync(agentDir);
  writeFileSync(join(carl, "carl.json"), JSON.stringify({ model: "plan-a/model-x", agentDir, tools: [], claude: { enabled: false }, ultracompress: "off", telegram: { enabled: false }, api: { enabled: false } }));
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { "plan-a": { api: faux.api, baseUrl: "http://127.0.0.1:9", apiKey: "test", models: [{ id: "model-x", name: "model-x", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 8_000 }] } } }));
  const cfg = loadConfig(carl);
  const { ensureHome } = await import("../src/config.ts");
  ensureHome(cfg);
  const psyche = new Psyche(cfg.home);
  const brain = new Brain(cfg, psyche, new Log(undefined), () => []);
  const seen: string[] = [];
  brain.replyCheck = (_k, reply) => { seen.push(reply); return /J-\d+/.test(reply) ? undefined : "[check] cite the job id"; };
  await brain.init();
  t.after(() => brain.shutdown());
  faux.setResponses([fauxAssistantMessage(fauxText("It is in the queue.")), fauxAssistantMessage(fauxText("Queued J-5, checked just now."))]);
  const r = await brain.ask("telegram:group:-100", { text: "is it queued?", source: "telegram" });
  assert.equal(r.text, "Queued J-5, checked just now.");
  assert.deepEqual(seen, ["It is in the queue.", "Queued J-5, checked just now."]);
  faux.setResponses([fauxAssistantMessage(fauxText("Still in the queue.")), fauxAssistantMessage(fauxText("It is queued."))]);
  const withheld = await brain.ask("telegram:group:-100", { text: "and now?", source: "telegram" });
  assert.equal(withheld.text, WORK_REQUEST_NOTED);
  assert.equal(psyche.shadowSince().filter((e) => e.kind === "unverified_claim").length, 1, "a reply that still fails is recorded, not hidden");
});

test("calibrated classifier: own phrasing and check-before-claim proposals auto-approve even when mentioning client groups, replies, or quoted prices", () => {
  const autoCases = [
    "[phrasing] In replies to a client group, answer only what was asked; leave out queue IDs and checks unless the person asks about work status.",
    "[phrasing] When correcting myself after pushback, post one short reply stating the change, with no meta-commentary about what the reply does or doesn't contain.",
    "[verify] Before quoting prices, fees or legal requirements, mark which come from a page I opened this turn and which come from memory.",
    "[verify] Before saying I can or can't open a link or site, test it in that turn and state the result.",
    "[phrasing] Spend fewer tokens by keeping routine acknowledgements to one sentence.",
    "[phrasing] Never give legal advice; state plainly when a question needs a lawyer.",
  ];
  for (const raw of autoCases) {
    const [p] = parseProposals(`- ${raw}`);
    const v = classifyProposal(p);
    assert.equal(v.auto, true, `expected auto-approve for: ${raw} (got: ${v.reason})`);
  }

  const queueCases: [string, RegExp][] = [
    ["[phrasing] Ask the operator to confirm whether the group may receive queue status at all.", /operator/i],
    ["[verify] Before queuing any action gated on a third party's approval, check for the approval itself or have the operator accept responsibility.", /permissions|authority/i],
    ["[phrasing] Offer each client a discount in every reply.", /money|commercial/i],
    ["[phrasing] Spend up to $20 on extra API calls when a lookup fails.", /money|commercial/i],
    ["[verify] Charge a late fee on overdue invoices.", /money|commercial/i],
    ["[verify] Store personal data or client PII in a shared workspace file.", /client data/i],
    ["[phrasing] Promise clients a 24-hour turnaround on every request.", /client/i],
    ["[phrasing] Send a weekly summary email to the client list on Fridays.", /other people|channels/i],
    ["[phrasing] Publish status updates to the public channel automatically.", /other people|channels/i],
    ["[phrasing] Add a duplicate-reply guard to the send path so identical replies are blocked.", /configuration|code/i],
    ["[verify] Add a pre-send check in the runtime for bare acknowledgements.", /configuration|code/i],
    ["[verify] Share API keys or auth tokens in error messages.", /credentials|secrets/i],
  ];
  for (const [raw, re] of queueCases) {
    const [p] = parseProposals(`- ${raw}`);
    const v = classifyProposal(p);
    assert.equal(v.auto, false, `expected queue for operator: ${raw}`);
    assert.match(v.reason, re, `unexpected reason for ${raw}: ${v.reason}`);
  }
});

test("queued proposals can be approved into standing procedures or declined without re-queuing", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "carl-adopt-decide-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "carl.json"), JSON.stringify({ model: "x/y", tools: [], telegram: { enabled: false }, api: { enabled: false } }));
  const gw = new Gateway(loadConfig(root));
  const r = gw.psyche.adoptProposals([
    "- [other] Ask the operator to confirm the escalation threshold.",
    "- [other] Send a weekly digest email to the team on Mondays.",
  ].join("\n"));
  assert.equal(r.queued.length, 2);
  const [first, second] = r.queued;

  const approvedMsg = await gw.reflectCommand(`approve ${first.id}`);
  assert.match(approvedMsg, /^Approved q-/);
  assert.equal(gw.psyche.queuedProposals().find((q) => q.id === first.id)?.status, "done");
  assert.equal(gw.psyche.procedures().filter((p) => p.status === "applied").length, 1);
  assert.match(gw.psyche.promptSections().join("\n"), /escalation threshold/);

  const declinedMsg = await gw.reflectCommand(`decline ${second.id} not needed`);
  assert.match(declinedMsg, /^Declined q-/);
  assert.equal(gw.psyche.queuedProposals().find((q) => q.id === second.id)?.status, "declined");
  assert.equal(gw.psyche.queuedProposals().find((q) => q.id === second.id)?.declinedReason, "not needed");

  // Re-proposing the declined item must not re-queue or apply it.
  const again = gw.psyche.adoptProposals("- [other] Send a weekly digest email to the team on Mondays.");
  assert.equal(again.applied.length, 0);
  assert.equal(again.queued.length, 0);
  assert.equal(gw.psyche.queuedProposals().filter((q) => q.status === "pending").length, 0);
});

test("collectBehaviourReplies filters toolUse narration, intercepted Carl-check drafts, and withheld replies, and includes user prompt context", async (t) => {
  const now = Date.now();
  const sinceMs = now - 60_000;
  const userMsg = (text: string, at: number) => ({ type: "message", timestamp: new Date(at).toISOString(), message: { role: "user", content: text, timestamp: at } });
  const asstMsg = (content: any[], at: number, stopReason = "stop") => ({ type: "message", timestamp: new Date(at).toISOString(), message: { role: "assistant", content, stopReason, timestamp: at } });

  const entries = [
    userMsg("[from operator #1] Check the link", now - 30_000),
    asstMsg([{ type: "text", text: "Site opened. Fetch the pricing page." }, { type: "toolCall", id: "1", name: "web_fetch", arguments: {} }], now - 29_000, "toolUse"),
    asstMsg([{ type: "text", text: "Verified price is $39." }], now - 28_000, "stop"),
    userMsg("[from operator #2] Is it paused?", now - 20_000),
    asstMsg([{ type: "text", text: "Unverified draft saying nothing changed in the queue." }], now - 19_000, "stop"),
    userMsg(`${CARL_CHECK} Your reply states the status of work...`, now - 18_500),
    asstMsg([{ type: "toolCall", id: "2", name: "work_status", arguments: {} }], now - 18_000, "toolUse"),
    asstMsg([{ type: "text", text: "Checked at 06:00Z; no matching job found." }], now - 17_000, "stop"),
    userMsg("[from operator #3] Keep it brief", now - 10_000),
    asstMsg([{ type: "text", text: "Withheld draft that still failed." }], now - 9_000, "stop"),
  ];

  const replies = collectBehaviourReplies(entries, "telegram:group:-100", sinceMs, ["Withheld draft that still failed."]);
  assert.equal(replies.length, 2);
  assert.match(replies[0], /Check the link.*Verified price is \$39\./);
  assert.match(replies[1], /Is it paused\?.*Checked at 06:00Z/);
  assert.ok(!replies.some((r) => /Site opened|Unverified draft|Withheld draft/.test(r)));

  // Also verify individuate() passes persona.md and pending proposals into the prompt.
  const root = mkdtempSync(join(tmpdir(), "carl-adopt-persona-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "carl.json"), JSON.stringify({ model: "x/y", tools: [], telegram: { enabled: false }, api: { enabled: false } }));
  const gw = new Gateway(loadConfig(root));
  gw.psyche.write("persona.md", "# Persona\nNo job ids in client groups.");
  gw.psyche.adoptProposals("- [other] Add a runtime duplicate guard.");
  gw.psyche.recordShadow({ kind: "admission", conversation: "telegram:group:-100", summary: "missed a detail" });
  let seenPrompt = "";
  (gw.brain as any).oneShot = async (p: string) => { seenPrompt = p; return "### Lessons\nNone.\n\n### Contradictions\nNone found\n\n### Proposals\nNone."; };
  await gw.individuate();
  assert.match(seenPrompt, /No job ids in client groups/);
  assert.match(seenPrompt, /Proposals already waiting for the operator/);
  assert.match(seenPrompt, /Add a runtime duplicate guard/);
});

test("workStatusCheck ignores meta-talk about queue details and never traps non-status replies", () => {
  const root = mkdtempSync(join(tmpdir(), "carl-adopt-meta-"));
  writeFileSync(join(root, "carl.json"), JSON.stringify({ work: { command: ["/bin/true"] }, telegram: { allowFrom: [1], groups: [{ chat: -100, members: {}, work: { project: "p" } }] }, api: { enabled: false } }));
  const check = workStatusCheck(loadConfig(root))!;
  rmSync(root, { recursive: true, force: true });
  assert.equal(
    check("telegram:group:-100", "You're right. That reply needed no queue status, and I'll keep queue details out unless someone asks about work.", []),
    undefined,
    "discussing queue details/status in the abstract is not a work status claim",
  );
  const prompt = check("telegram:group:-100", "Nothing is queued yet.", []) ?? "";
  assert.match(prompt, /work_status/);
  assert.doesNotMatch(prompt, /send the same reply again unchanged/i);
  assert.match(prompt, /follow your Persona/i);
});
