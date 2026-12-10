import { test } from "node:test";
import assert from "node:assert/strict";
import { createOpenAiChatProvider } from "gauss-harness";

// Reasoning models expect their earlier thinking back on every agent step. A harness that drops it on
// OpenAI-compatible endpoints makes the model redo work. Carl relies on Gauss replaying it; this fails
// if a Gauss upgrade stops doing so.

const THOUGHT = "Plan: read config.ts first, then patch the parser. ".repeat(80); // ~4 KB

async function nextRequest(modelId: string, assistant: any) {
  let captured: any;
  const provider = createOpenAiChatProvider({
    baseUrl: "https://llm.example.test/v1",
    apiKey: "test",
    onPayload: (p: any) => {
      captured = p;
      throw new Error("captured");
    },
  });
  await assert.rejects(
    () => provider.complete({
      systemPrompt: "",
      messages: [
        { role: "user", content: [{ type: "text", text: "fix the parser" }] },
        assistant,
        { role: "tool", tool_use_id: "call_1", name: "read", content: "file body", is_error: false },
      ],
      tools: [],
      model: modelId,
    }),
    /captured/,
  );
  assert.ok(captured, "request body was not built");
  return captured.messages.find((m: any) => m.role === "assistant");
}

function turn(modelId: string, signature: string) {
  return {
    role: "assistant",
    model: modelId,
    content: [
      { type: "thinking", thinking: THOUGHT, signature },
      { type: "tool_use", id: "call_1", name: "read", input: { path: "config.ts" } },
    ],
  };
}

for (const field of ["reasoning_content", "reasoning", "reasoning_text"]) {
  test(`a custom OpenAI-compatible endpoint gets its earlier ${field} back without any compat flag`, async () => {
    const sent = await nextRequest("reasoner", turn("reasoner", field));
    assert.equal(sent[field], THOUGHT, `${field} was not replayed in full`);
  });
}

test("thinking from a different model is not replayed (signatures are model-specific)", async () => {
  const sent = await nextRequest("reasoner", turn("another-model", "reasoning_content"));
  assert.equal(sent.reasoning_content, undefined);
});

test("structured reasoning_details (OpenRouter) are replayed verbatim", async () => {
  const details = [{ type: "reasoning.text", text: THOUGHT, format: "unknown", index: 0 }];
  const sent = await nextRequest("reasoner", turn("reasoner", JSON.stringify(details)));
  assert.deepEqual(sent.reasoning_details, details);
});
