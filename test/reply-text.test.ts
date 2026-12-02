import { test } from "node:test";
import assert from "node:assert/strict";
import { couldBeSilentReply, isSilentReply, SILENT_TOKEN, stripReasoningTags } from "../src/reply-text.ts";
import { assistantText } from "../src/brain.ts";

test("a stray reasoning close tag with an id is removed from the end of a reply", () => {
  // The exact fragment from the 0.16.6 probe: the reply was delivered as "PONG</think:6124c78e>".
  assert.equal(stripReasoningTags("PONG</think:6124c78e>"), "PONG");
  assert.equal(stripReasoningTags("Done.</think>"), "Done.");
  assert.equal(stripReasoningTags("<think:abc12>Answer"), "Answer");
  assert.equal(stripReasoningTags("<thinking>secret plan</thinking>Answer"), "Answer");
  assert.equal(stripReasoningTags("Before <think>hidden</think> after"), "Before  after");
});

test("text that is not a reasoning tag is left alone", () => {
  assert.equal(stripReasoningTags("I think the plan works."), "I think the plan works.");
  assert.equal(stripReasoningTags("a < b and c > d"), "a < b and c > d");
  assert.equal(stripReasoningTags("use <div> in HTML"), "use <div> in HTML");
});

test("a tag quoted inside a fenced code block or an inline code span survives", () => {
  const fenced = "Here is the fix:\n```html\n<think>example</think>\n```\nPONG</think:6124c78e>";
  assert.equal(stripReasoningTags(fenced), "Here is the fix:\n```html\n<think>example</think>\n```\nPONG");
  assert.equal(stripReasoningTags("Write `</think>` to close it."), "Write `</think>` to close it.");
  assert.equal(stripReasoningTags("~~~\n</think:9>\n~~~"), "~~~\n</think:9>\n~~~");
});

test("the model's final reply and the portal transcript both strip the fragment", () => {
  const msg = { role: "assistant", content: [{ type: "text", text: "PONG</think:6124c78e>" }] };
  assert.equal(assistantText(msg), "PONG");
  const split = { role: "assistant", content: [{ type: "text", text: "PONG" }, { type: "text", text: "</think:6124c78e>" }] };
  assert.equal(assistantText(split), "PONG");
});

test("isSilentReply recognizes machine silence markers and parenthesized/bracketed no-reply stage directions", () => {
  assert.equal(SILENT_TOKEN, "NO_REPLY");
  for (const silent of [
    "NO_REPLY",
    "no_reply.",
    "`NO_REPLY`",
    "*NO_REPLY*",
    "[SILENT]",
    " [silent] ",
    "[ SILENT ]\n",
    "HEARTBEAT_OK.",
    "(no reply)",
    "[no reply]",
    "(No reply — this is a thank-you to someone else, and there's nothing for me to add.)",
    "(No reply. This message needs no action.)",
    "_(No reply — nothing to add.)_",
    "[No reply: group banter]",
    "(No response needed — already handled)",
    "(Silent — not addressed to me)",
    "(No reply — note (nested aside).)",
  ]) {
    assert.equal(isSilentReply(silent), true, `expected silent: ${silent}`);
  }
});

test("isSilentReply never suppresses empty text, ordinary prose, or markers followed by real content", () => {
  for (const visible of [
    "",
    "   ",
    "No reply.",
    "No reply from the client yet.",
    "No response yet.",
    "Silent.",
    "[SILENT] except J-2 failed",
    "NO_REPLY except check J-2",
    "(No reply) Wait — actually check this.",
    "(No action needed on your end — I already fixed it.)",
    "Nothing needs the operator, but J-1 is stuck.",
  ]) {
    assert.equal(isSilentReply(visible), false, `expected visible: ${visible}`);
  }
});

test("couldBeSilentReply holds streaming drafts for silence prefixes without blocking normal replies", () => {
  for (const prefix of ["NO", "NO_", "NO_REPLY", "[", "[SI", "[SILENT]", "(", "(No", "(No reply — still typing", "`NO_"]) {
    assert.equal(couldBeSilentReply(prefix), true, `expected silent prefix: ${prefix}`);
  }
  for (const normal of ["", "   ", "Not yet", "Hello world", "(see attached)", "[1] First item", "(No reply) Wait"]) {
    assert.equal(couldBeSilentReply(normal), false, `expected non-silent prefix: ${normal}`);
  }
});
