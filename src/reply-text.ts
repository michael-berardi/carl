/**
 * Reasoning-tag fragments that a model sometimes leaks into its visible reply, such as a stray
 * `</think:6124c78e>` after the answer. They are removed before any reply text is delivered.
 * Text inside fenced code blocks and inline code spans is left alone, so a reply that quotes the
 * tag literally still reads correctly. Provider-neutral: this knows only the tag shapes.
 */

// `<think>`, `</think>`, `<think:ID>`, `</think:ID>`, and the same with `thinking`.
const TAG = /<\/?think(?:ing)?(?::[A-Za-z0-9_-]+)?\s*>/gi;
// A complete reasoning block, `<think ...>...</think ...>`, removed with its contents.
const BLOCK = /<think(?:ing)?(?::[A-Za-z0-9_-]+)?\s*>[\s\S]*?<\/think(?:ing)?(?::[A-Za-z0-9_-]+)?\s*>/gi;
// Fenced code (``` or ~~~) and inline code spans: kept verbatim.
const CODE = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`)/;

function stripOutsideCode(segment: string): string {
  return segment.replace(BLOCK, "").replace(TAG, "");
}

// Fast-path prefix shared with BLOCK and TAG above (both strictly begin with <think or </think).
const FAST_THINK_TAG = /<\/?think/i;

export function stripReasoningTags(text: string): string {
  if (!text || !FAST_THINK_TAG.test(text)) return text;
  // Splitting with a capture group puts the code parts at odd indexes.
  return text
    .split(CODE)
    .map((part, i) => (i % 2 === 1 ? part : stripOutsideCode(part)))
    .join("");
}

const HIGH_SURROGATE_MIN = 0xd800;
const HIGH_SURROGATE_MAX = 0xdbff;
const LOW_SURROGATE_MIN = 0xdc00;
const LOW_SURROGATE_MAX = 0xdfff;

/** Adjust a split index so it never lands between a UTF-16 high and low surrogate. */
export function safeSplitIndex(text: string, index: number, minIndex = 0): number {
  if (index <= 0 || index >= text.length) return index;
  const prev = text.charCodeAt(index - 1);
  const next = text.charCodeAt(index);
  if (prev >= HIGH_SURROGATE_MIN && prev <= HIGH_SURROGATE_MAX && next >= LOW_SURROGATE_MIN && next <= LOW_SURROGATE_MAX) {
    return index - 1 >= minIndex ? index - 1 : Math.min(index + 1, text.length);
  }
  return index;
}

/** Prefix of at most `maxChars` UTF-16 code units that never ends with an unpaired high surrogate. */
export function safeSliceHead(text: string, maxChars: number): string {
  if (!text || maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const code = text.charCodeAt(end - 1);
  if (code >= HIGH_SURROGATE_MIN && code <= HIGH_SURROGATE_MAX) end -= 1;
  return text.slice(0, end);
}

/** Suffix of at most `maxChars` UTF-16 code units that never starts with an unpaired low surrogate. */
export function safeSliceTail(text: string, maxChars: number): string {
  if (!text || maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const code = text.charCodeAt(start);
  if (code >= LOW_SURROGATE_MIN && code <= LOW_SURROGATE_MAX) start += 1;
  return text.slice(start);
}
