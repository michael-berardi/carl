// Zero-dependency test double for Carl tests (replaces Pi's faux provider).
import { registerCustomApi, unregisterCustomApi } from "../src/model-registry.ts";

export function fauxText(text: string) {
  return { type: "text" as const, text };
}

export function fauxToolCall(name: string, input: Record<string, unknown> = {}, id?: string) {
  return {
    type: "tool_use" as const,
    id: id ?? `tc_${Math.random().toString(36).slice(2, 10)}`,
    name,
    input,
  };
}

export function fauxAssistantMessage(
  content: any | any[],
  opts: { stopReason?: string; errorMessage?: string; usage?: any } = {},
) {
  const blocks = typeof content === "string"
    ? (content ? [{ type: "text" as const, text: content }] : [])
    : Array.isArray(content) ? content : [content];
  return {
    content: blocks,
    stopReason: opts.stopReason ?? (blocks.some((b) => b?.type === "tool_use") ? "tool_use" : "end_turn"),
    errorMessage: opts.errorMessage,
    usage: opts.usage ?? { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0 },
  };
}

let seq = 0;

export function registerFauxProvider(opts: { provider?: string; models?: any[] } = {}) {
  const api = `faux-gauss-${++seq}`;
  let queue: any[] = [];
  const calls: any[] = [];

  registerCustomApi(api, (model) => ({
    name: model.provider,
    async complete(req: any) {
      calls.push({ ...req, provider: model.provider, model: model.id });
      const next = queue.shift();
      if (!next) {
        return {
          content: [{ type: "text", text: "" }],
          stopReason: "end_turn",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          model: model.id,
          provider: model.provider,
        };
      }
      const step = typeof next === "function" ? await next(req, model) : next;
      if (step instanceof Error) throw step;
      if (step.stopReason === "error") {
        // Emit any partial text before throwing if step has text
        for (const b of step.content ?? []) {
          if (b?.type === "text" && b.text) req.onDelta?.({ kind: "text", text: b.text });
        }
        throw new Error(step.errorMessage || "faux error");
      }
      for (const b of step.content ?? []) {
        if (b?.type === "text" && b.text) req.onDelta?.({ kind: "text", text: b.text });
      }
      return {
        content: step.content ?? [],
        stopReason: step.stopReason ?? "end_turn",
        usage: step.usage ?? { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
        model: model.id,
        provider: model.provider,
      };
    },
  }));

  return {
    api,
    calls,
    state: {
      get callCount() {
        return calls.length;
      },
    },
    setResponses(steps: any[]) {
      queue = [...steps];
    },
    clearCalls() {
      calls.length = 0;
    },
    unregister() {
      unregisterCustomApi(api);
    },
  };
}
