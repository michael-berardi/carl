/**
 * Reply text helpers:
 * - Strip reasoning-tag fragments that a model sometimes leaks into its visible reply (`</think:6124c78e>`).
 *   Text inside fenced code blocks and inline code spans is left alone.
 * - Detect explicit silence markers (`NO_REPLY`, `[SILENT]`, `HEARTBEAT_OK`) and parenthesized/bracketed
 *   no-reply stage directions (`(No reply — ...)`) so channels, schedules and webhooks deliver nothing.
 * - UTF-16 surrogate-safe slicing and splitting.
 * Provider-neutral: this knows only the tag and silence shapes.
 */

/** Canonical silence token: when a model outputs only this, Carl delivers nothing to chat. */
export const SILENT_TOKEN = "NO_REPLY";

const MACHINE_SILENT_TOKENS = ["NO_REPLY", "HEARTBEAT_OK"] as const;
const WRAPPED_SILENT_HEADS = [
  "NO_REPLY",
  "NO REPLY",
  "NO-REPLY",
  "NO RESPONSE",
  "NO RESPONSE NEEDED",
  "SILENT",
  "SILENCE",
  "HEARTBEAT_OK",
] as const;
const WRAPPED_SILENT_RE = /^(?:NO[_\s-]?REPLY|NO\s+RESPONSE(?:\s+NEEDED)?|SILENT|SILENCE|HEARTBEAT_OK)(?:$|[\s.,;:—–-][\s\S]*$)/i;

/** Strip matching outer inline-code/emphasis markers and trailing whitespace/punctuation. */
function unwrapSilentDecorators(raw: string): string {
  let s = raw.trim().replace(/[\s.!]+$/u, "").trim();
  for (let i = 0; i < 4; i++) {
    const prev = s;
    for (const mark of ["**", "__", "`", "*", "_"]) {
      if (s.length > mark.length * 2 && s.startsWith(mark) && s.endsWith(mark)) {
        s = s.slice(mark.length, -mark.length).trim().replace(/[\s.!]+$/u, "").trim();
        break;
      }
    }
    if (s === prev) break;
  }
  return s;
}

/** If `s` is one balanced `(...)` or `[...]` spanning the entire string, return its trimmed inner text. */
function unwrapSingleBracket(s: string): string | undefined {
  const open = s[0];
  const close = open === "(" ? ")" : open === "[" ? "]" : undefined;
  if (!close || !s.endsWith(close)) return undefined;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === open) depth++;
    else if (s[i] === close) {
      depth--;
      if (depth === 0) return i === s.length - 1 ? s.slice(1, -1).trim() : undefined;
    }
  }
  return undefined;
}

/**
 * True when a reply means "stay silent — deliver nothing to chat".
 * Matches exact machine markers (`NO_REPLY`, `[SILENT]`, `HEARTBEAT_OK`, optionally wrapped in code/emphasis or
 * trailing punctuation) and single parenthesized/bracketed stage-direction asides (`(No reply — nothing to add.)`,
 * `[No reply: banter]`). Never matches empty text, unbracketed prose ("No reply from the client yet."), or a marker
 * followed by real content ("[SILENT] except J-2 failed", "(No reply) Wait: check this").
 */
export function isSilentReply(text: string): boolean {
  const core = unwrapSilentDecorators(text ?? "");
  if (!core) return false;
  if ((MACHINE_SILENT_TOKENS as readonly string[]).includes(core.toUpperCase())) return true;
  const inner = unwrapSingleBracket(core);
  return inner !== undefined && WRAPPED_SILENT_RE.test(inner);
}

/**
 * True while a streaming draft is already a silent reply or still a valid prefix of one, so live drafts in
 * Telegram, Slack and Discord never flash `NO_REPLY`, `[SILENT]` or `(No reply — ...)` mid-stream.
 */
export function couldBeSilentReply(text: string): boolean {
  if (!text || !text.trim()) return false;
  if (isSilentReply(text)) return true;
  const s = text.trimStart().replace(/^(?:\*\*|__|`|\*|_)/, "").trimStart();
  if (!s) return true;
  const upper = s.toUpperCase();
  if (MACHINE_SILENT_TOKENS.some((tok) => tok.startsWith(upper))) return true;
  const open = s[0];
  const close = open === "(" ? ")" : open === "[" ? "]" : undefined;
  if (!close) return false;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === open) depth++;
    else if (s[i] === close) {
      depth--;
      if (depth === 0) {
        const rest = s.slice(i + 1).trim();
        return rest === "" || /^[.!`*_]+$/.test(rest) ? WRAPPED_SILENT_RE.test(s.slice(1, i).trim()) : false;
      }
    }
  }
  const inner = s.slice(1).trimStart();
  if (!inner) return true;
  const innerUpper = inner.toUpperCase();
  return WRAPPED_SILENT_HEADS.some((h) => h.startsWith(innerUpper)) || WRAPPED_SILENT_RE.test(inner);
}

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

/** Whether a reasoning tag may begin in this text (cheap; stripReasoningTags decides). */
export function mayHoldReasoningTag(text: string): boolean {
  return FAST_THINK_TAG.test(text);
}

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
