// Model routing: the primary model first; the next model in the chain only when the primary provably cannot answer.
// "Provably" means the provider said so: out of quota or credits (a plan, usage or session limit, HTTP 402/429), the
// route has no endpoints (OpenRouter's 404 "No endpoints available"), or a 5xx outage before any output. Anything
// else (a bad login, a malformed request, an unknown error) fails with its own named cause instead of quietly
// moving the work to another model. A model that failed stays benched for its reset hint, or a short cooldown when
// it gave none. A provider's content-filter refusal (an HTTP 400 naming a content-inspection code) judges the input,
// not the model: the next model answers that turn and the model is not benched. A local model server that is down or
// refused by its manager (see isLocalUnavailable) is an outage of that model: benched for 2 minutes, the next model answers.
import type { AssistantMessage, ModelSpec } from "./tool-types.ts";
type Model = ModelSpec;

// Status-anchored 402/429 avoids matching bare numbers inside ordinary errors ("processed 429 rows").
const QUOTA = /(?:^|(?:http(?:\/\d(?:\.\d)?)?|status|code)\s*[:=]?\s*|\(|:\s*)\b(?:402|429)\b|\b(?:402\s+payment required|429\s+too many requests)\b|too many requests|throttl|resource_exhausted|rate.?limit|usage limit|session limit|weekly limit|limit reached|hit your limit|quota|insufficient_quota|insufficient credits|billing|credit balance|resets? (?:at|in)\b|resets? \d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i;
// 5xx only when the message names a status: "HTTP 503", "status 502", "code 500", "5xx". A bare number in a reset
// hint ("resets in 500 seconds") is not an outage.
const OUTAGE = /(?:http(?:\/\d(?:\.\d)?)?|status|code)\s*[:=]?\s*5\d\d\b|\b5xx\b|bad gateway|(?:service|temporarily) unavailable|gateway time-?out|internal server error|overloaded|\b(?:upstream_error|model_backend_error)\b/i;
const NO_ENDPOINTS = /no endpoints? (?:available|found)|no available (?:endpoints?|providers?)|no provider (?:available|found)/i;
// An organization that has stopped allowing subscription (OAuth) sign-in, e.g. Claude's HTTP 403 "OAuth authentication is
// currently not allowed for this organization." Scoped to the OAuth wording so other org-policy errors are not matched.
export const OAUTH_DISALLOWED = /\boauth(?: authentication)? is (?:currently )?not allowed\b/i;
// A workspace/account subscription or plan has ended, expired, been cancelled, or had billing suspended
// (e.g. OpenCode Go HTTP 403 permission_error: "The OpenCode Go subscription for this API key's workspace has ended.").
// Distinct from model-only deprecation because every model sharing that provider/workspace fails together.
export const SUBSCRIPTION_ENDED = /\b(?:subscription|plan|workspace\s+subscription|entitlement)\b[^\n]{0,80}\b(?:has\s+ended|ended|has\s+expired|expired|was\s+cancell?ed|has\s+been\s+cancell?ed|cancell?ed|is\s+inactive|inactive|suspended)\b|\bbilling\s+(?:is\s+)?(?:suspended|inactive|disabled|ended)\b/i;
// The signed-in account's plan cannot run this model, or the provider retired/removed it (410 ModelDeprecated,
// "Model X isn't included in ...", OpenRouter 404 "This model is unavailable for free"). Like a quota refusal it is
// the provider saying no before any output, so the next model in the chain answers instead of every run failing.
const PLAN_REFUSED_TEXT = /(?:^|(?:http(?:\/\d(?:\.\d)?)?|status|code)\s*[:=]?\s*|\()\b410\b|\bModelDeprecated\b|model[^\n]{0,80}(?:has been|is)\s+deprecated|model[^\n]{0,80}(?:isn['’]t|is not)\s+included\s+in\b|\b(?:this\s+)?model\s+is\s+unavailable\s+for\s+free\b|provider is not configured\b|model is not supported when using \w+ with a [\w ]+account|not (?:available|supported) (?:on|for) (?:your|this) (?:plan|account)|requires? a (?:paid|pro|plus|team) (?:plan|subscription)/i;
const PLAN_REFUSED = { test: (text: string) => PLAN_REFUSED_TEXT.test(text) || OAUTH_DISALLOWED.test(text) || SUBSCRIPTION_ENDED.test(text) };

/** True when a provider error applies to the entire provider/workspace entitlement, not only one model slug. */
/** True when a free-tier model slug was retired / made paid-only (e.g. OpenRouter 404 "This model is unavailable for free"). */
export function isModelUnavailableForFree(message: string | undefined): boolean {
  return typeof message === "string" && /\b(?:this\s+)?model\s+is\s+unavailable\s+for\s+free\b/i.test(message);
}

export function isProviderEntitlementFailure(message: string | undefined): boolean {
  if (typeof message !== "string") return false;
  return SUBSCRIPTION_ENDED.test(message) || OAUTH_DISALLOWED.test(message);
}

/**
 * Record a model cooldown in `exhaustedUntil`. When the failure is a workspace/provider-wide entitlement
 * refusal (e.g. ended subscription), sibling models sharing the same provider prefix in `chain` are benched
 * together so failover skips straight past every dead model on that provider.
 */
export function benchModelCooldown(
  exhaustedUntil: Map<string, number>,
  failedRef: string,
  errorMessage: string,
  chain: readonly string[],
  now = Date.now(),
): { ms: number; until: number; benched: string[] } {
  const ms = cooldownMs(errorMessage, now);
  const until = now + ms;
  if (ms <= 0) return { ms, until, benched: [] };
  const benched: string[] = [failedRef];
  exhaustedUntil.set(failedRef, until);
  if (isProviderEntitlementFailure(errorMessage)) {
    const slash = failedRef.indexOf("/");
    if (slash > 0) {
      const prefix = failedRef.slice(0, slash + 1);
      for (const ref of chain) {
        if (ref !== failedRef && ref.startsWith(prefix)) {
          const prev = exhaustedUntil.get(ref) ?? 0;
          if (until > prev) exhaustedUntil.set(ref, until);
          benched.push(ref);
        }
      }
    }
  }
  return { ms, until, benched };
}
// A provider's input inspection refused the request before output: an HTTP 400 whose error code or type names content
// inspection, moderation or safety filtering (data_inspection_failed, content_policy_violation, ...). Matched by that
// shape only, never by provider name.
const CONTENT_FILTER_CODE = /\b(?:data_inspection_failed|content_filter|content_policy_violation|content_moderation|moderation_blocked|safety_filter|safety_violation|responsible_ai_policy_violation)\b/i;

// A local model server (llama-server started on demand by a local-model manager) that cannot answer before any output:
// either the manager refused to start it (`steak-pi local: REFUSED (on-hold|quiet-day|insufficient-memory|other-server|...)`)
// or nothing listens on a loopback address (ECONNREFUSED 127.0.0.1 / ::1 / localhost). A refusal to connect to a remote
// host is not matched: only a server on this machine counts as a local outage.
const LOCAL_REFUSED = /\bsteak-pi local: REFUSED \([\w-]+\)/i;
// The address right after ECONNREFUSED (Node prints `connect ECONNREFUSED <addr>:<port>`), as a whole address: `::1` at
// the end of a remote IPv6 address or a loopback-looking word later on the line does not count.
const LOOPBACK_REFUSED = /\bECONNREFUSED\s+(?:127\.\d+\.\d+\.\d+|::1|\[::1\]|localhost)(?=:\d|[\s)\]]|$)/i;
const LOCAL_DOWN = /\blocal server at \S+ is not answering\b/i;
const BARE_CONNECTION_ERROR = /^\s*(?:connection error|fetch failed|network error|unable to connect)\.?\s*$/i;
const LOOPBACK_URL = /^https?:\/\/(?:127\.\d+\.\d+\.\d+|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;

/** True when the failure says the local model server cannot answer: a local-manager refusal or a refused loopback connection. */
export function isLocalUnavailable(message: string | undefined, baseUrl?: string): boolean {
  if (typeof message !== "string") return false;
  if (LOCAL_REFUSED.test(message) || LOOPBACK_REFUSED.test(message) || LOCAL_DOWN.test(message)) return true;
  return !!baseUrl && LOOPBACK_URL.test(baseUrl) && BARE_CONNECTION_ERROR.test(message);
}

/**
 * A bare connection error from a model whose baseUrl is loopback gets its cause named; any other message is unchanged.
 * Every loopback provider counts (a local-model manager's server, or a gateway or proxy you run on this machine): a bare
 * connection error from one is a server that is down on this machine, and the next model answers.
 */
export function nameLocalCause(message: string, baseUrl?: string): string {
  return baseUrl && LOOPBACK_URL.test(baseUrl) && BARE_CONNECTION_ERROR.test(message) && !LOCAL_DOWN.test(message)
    ? `${message.trim()} (local server at ${baseUrl} is not answering)` : message;
}

/**
 * What a failed model call says. The engine reports a refusal as "OpenAI Chat API 503: ..." with the status on the error, and
 * a dead connection as a bare "fetch failed" with its reason in `cause`. Both are spelled out ("... API HTTP 503", "fetch
 * failed (getaddrinfo ENOTFOUND host)"), or failover, the scheduler's network retry and the login checks would not know them.
 */
export function providerErrorText(error: unknown): string {
  const e = error as { message?: unknown; status?: unknown; cause?: any } | undefined;
  let text = String(e?.message || error || "").trim() || "the model call failed without a message";
  const status = Number(e?.status);
  if (Number.isInteger(status) && status >= 400 && status < 600 && !new RegExp(`(?:http|status|code)\\s*[:=]?\\s*${status}\\b|\\(${status}\\)`, "i").test(text)) {
    const bare = new RegExp(`\\b${status}\\b`);
    text = bare.test(text) ? text.replace(bare, `HTTP ${status}`) : `HTTP ${status}: ${text}`;
  }
  const cause = Array.isArray(e?.cause?.errors) ? e.cause.errors[0] ?? e.cause : e?.cause;
  const code = typeof cause?.code === "string" && /^[A-Z][A-Z0-9_]+$/.test(cause.code) ? cause.code : "";
  if (!code || text.includes(code)) return text;
  const why = String(cause.message ?? "");
  return `${text} (${why.includes(code) ? why : `${code}${why ? `: ${why}` : ""}`})`;
}

const TRANSIENT = /(?:http|status|code)\s*[:=]?\s*(?:408|429|5\d\d)\b|overloaded|rate.?limit|too many requests|service unavailable|bad gateway|gateway time-?out|internal server error|network error|connection error|fetch failed|terminated|other side closed|socket hang up|ECONN(?:RESET|REFUSED|ABORTED)|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|UND_ERR_/i;
const LASTING = /usage limit|session limit|weekly limit|limit reached|hit your limit|quota|billing|insufficient|credit balance|resets? (?:at|in)\b/i;

/** True when the same call may well succeed in a few seconds (an outage, a dropped connection, a burst limit), unlike a used-up plan. */
export function isTransientFailure(text: string): boolean {
  return TRANSIENT.test(text) && !LASTING.test(text) && !PLAN_REFUSED.test(text) && !LOCAL_REFUSED.test(text) && !isContentFilter(text);
}

/** True when the message is an HTTP 400 that names a content-inspection, moderation or safety-filter code or type. */
export function isContentFilter(message: string | undefined): boolean {
  return typeof message === "string" && /\b400\b/.test(message) && CONTENT_FILTER_CODE.test(message);
}

/**
 * True when an assistant message emitted visible output or a tool call.
 * Streaming providers can open an empty thinking or text block before failing with an outage;
 * a message with no visible text and no tool calls produced nothing for the caller and can move to a fallback.
 */
export function hasAssistantOutput(message: Pick<AssistantMessage, "content"> | undefined): boolean {
  if (!message?.content?.length) return false;
  for (const block of message.content as Array<{ type?: string; text?: string }>) {
    if (block.type === "thinking") continue;
    if (block.type === "text") {
      if (typeof block.text === "string" && block.text.trim().length > 0) return true;
      continue;
    }
    return true;
  }
  return false;
}

export function isExhaustion(message: Pick<AssistantMessage, "stopReason" | "errorMessage"> | undefined): boolean {
  if (!message || message.stopReason !== "error") return false;
  const text = message.errorMessage ?? "";
  return QUOTA.test(text) || OUTAGE.test(text) || NO_ENDPOINTS.test(text) || PLAN_REFUSED.test(text) || isContentFilter(text) || isLocalUnavailable(text);
}

/** True when the failure is a provider outage or a route with no endpoints, not a quota refusal. */
export function isOutage(message: Pick<AssistantMessage, "stopReason" | "errorMessage"> | undefined): boolean {
  if (!message || message.stopReason !== "error") return false;
  const text = message.errorMessage ?? "";
  return !QUOTA.test(text) && (OUTAGE.test(text) || NO_ENDPOINTS.test(text) || isLocalUnavailable(text));
}

/**
 * How long to bench the failed model: the provider's own reset hint when it gave one, 2 minutes after a 5xx outage,
 * 10 minutes for a route with no endpoints (the model or its provider set is unavailable), else the default.
 */
export function cooldownMs(errorMessage: string, now = Date.now(), fallbackMs = 30 * 60_000): number {
  // An input refusal says nothing about the model: the next turn may be served by it, so nothing is benched.
  if (isContentFilter(errorMessage)) return 0;
  const relHM = errorMessage.match(/resets? in (\d+)\s*(?:h|hours?)\s*(\d+)\s*(?:m|min|minutes?)/i);
  if (relHM) return Number(relHM[1]) * 3_600_000 + Number(relHM[2]) * 60_000;
  const rel = errorMessage.match(/resets? in (\d+)\s*(s|sec|seconds?|m|min|minutes?|h|hours?)/i);
  if (rel) {
    const unit = rel[2][0].toLowerCase();
    return Number(rel[1]) * (unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : 1_000);
  }
  const abs = errorMessage.match(/resets? (?:at )?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (abs && (abs[2] || abs[3] || /resets? at /i.test(abs[0]))) {
    const rawH = Number(abs[1]);
    const min = Number(abs[2] ?? 0);
    if (min <= 59 && (abs[3] ? rawH >= 1 && rawH <= 12 : rawH <= 23)) {
      const h = abs[3] ? (rawH % 12) + (abs[3].toLowerCase() === "pm" ? 12 : 0) : rawH;
      const at = new Date(now);
      at.setHours(h, min, 0, 0);
      if (at.getTime() <= now) at.setDate(at.getDate() + 1);
      return at.getTime() - now;
    }
  }
  if (PLAN_REFUSED.test(errorMessage)) return 6 * 3_600_000;  // a plan does not change by itself: re-test in a few hours
  if (NO_ENDPOINTS.test(errorMessage)) return 10 * 60_000;
  if (OUTAGE.test(errorMessage) || isLocalUnavailable(errorMessage)) return 2 * 60_000;
  return fallbackMs;
}

export interface RouterEvents {
  /** `metered` is true when the model taken on is pay-per-use (see carl.json meteredFallbackModels). */
  onFallback(from: string, to: string, reason: string, untilMs: number, metered: boolean): void;
}

/** Route definition for CarlModelRegistry.registerVirtualModel. */
export function createRouter(opts: { primary: string | (() => string); fallbacks: string[] | (() => string[]); resolve: (ref: string) => Model; events: RouterEvents;
  /** Whether a model is pay-per-use. Absent means none is. */
  metered?: (ref: string) => boolean;
  /** Whether a model can be called at all (its provider has a login). A model without one is skipped, never routed to:
   * 2026-10-29 the primary had no Codex login and every turn failed with "has no credentials" while Sonnet sat unused. */
  usable?: (ref: string) => boolean }) {
  const exhaustedUntil = new Map<string, number>();
  const ref = (m: Model) => `${m.provider}/${m.id}`;
  const usable = (r: string) => { try { return opts.usable ? opts.usable(r) : true; } catch { return true; } };
  const available = (r: string) => (exhaustedUntil.get(r) ?? 0) <= Date.now() && usable(r);
  const primaryOf = () => (typeof opts.primary === "function" ? opts.primary() : opts.primary);
  const fallbacksOf = () => (typeof opts.fallbacks === "function" ? opts.fallbacks() : opts.fallbacks);
  return {
    exhaustedUntil,
    /** The model a new user turn would start on now: the first available link of the chain,
     *  or if every link is cooling down, the usable link whose cooldown expires soonest. */
    current(): string {
      const chain = [primaryOf(), ...fallbacksOf().filter((f) => f !== primaryOf())];
      const ready = chain.find(available);
      if (ready) return ready;
      const usableChain = chain.filter(usable);
      if (usableChain.length) {
        return usableChain.reduce((best, r) => ((exhaustedUntil.get(r) ?? 0) < (exhaustedUntil.get(best) ?? 0) ? r : best), usableChain[0]);
      }
      return primaryOf();
    },
    route(request: any) {
      const chain = [primaryOf(), ...fallbacksOf().filter((f) => f !== primaryOf())];
      if (request.reason === "retry" && request.failed && isExhaustion({ stopReason: "error", errorMessage: nameLocalCause(request.failed.message.errorMessage ?? "", request.failed.model.baseUrl) })) {
        const failed = ref(request.failed.model);
        const named = nameLocalCause(request.failed.message.errorMessage ?? "", request.failed.model.baseUrl);
        // Move the work only when the failure produced nothing: a partial answer or a started tool call belongs to
        // the model that wrote it. A failed retry arrives here with the failed message stripped from `messages`.
        const silent = !hasAssistantOutput(request.failed.message);
        const { until } = benchModelCooldown(exhaustedUntil, failed, named, chain);
        const next = silent ? chain.find((r) => r !== failed && available(r)) : undefined;
        if (next) {
          opts.events.onFallback(failed, next, named.slice(0, 200), until, opts.metered?.(next) ?? false);
          return { model: opts.resolve(next), thinkingLevel: request.thinkingLevel };
        }
        // The failure came after output: finish this turn on the model that started it (its caches and tool calls
        // belong to it). The model is benched either way, so the next turn starts on the next tier.
        if (!silent) return { model: request.failed.model, thinkingLevel: request.thinkingLevel };
      }
      // Tool follow-ups and ordinary retries stay on the model that handled the turn (caches, signatures).
      const sticky = request.reason === "retry" ? request.failed : request.previous;
      if (request.reason !== "user" && sticky && available(ref(sticky.model))) {
        return { model: sticky.model, thinkingLevel: request.thinkingLevel };
      }
      const usableChain = chain.filter(usable);
      const pick = chain.find(available)
        ?? (usableChain.length
          ? usableChain.reduce((best, r) => ((exhaustedUntil.get(r) ?? 0) < (exhaustedUntil.get(best) ?? 0) ? r : best), usableChain[0])
          : primaryOf());
      return { model: opts.resolve(pick), thinkingLevel: request.thinkingLevel };
    },
  };
}
