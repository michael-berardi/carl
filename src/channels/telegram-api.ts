// Minimal Telegram Bot API client: fetch, bounded retries, 429 back-off. No dependencies.
import { channel as diagnosticsChannel } from "node:diagnostics_channel";
import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { downloadCapped, MAX_FILE_BYTES } from "./attachment.ts";
import { htmlToPlain } from "./format.ts";
import { safeSliceHead } from "../reply-text.ts";

function blobOf(data: Uint8Array): Blob {
  return new Blob([data.buffer instanceof ArrayBuffer ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data)]);
}

/*
 * Node's fetch (undici) reports only a generic "fetch failed"; the interesting failure is its cause. Observing the
 * request lifecycle tells whether that error happened strictly before HTTP headers were written (DNS, TCP connect,
 * TLS handshake) or after the request may already have reached Telegram. Fail closed: an error tied to a request
 * that did send headers is never treated as unsent, and neither is one we did not see created.
 */
const createdRequests = new WeakSet<object>();
const sentHeaders = new WeakSet<object>();
const unsentErrors = new WeakSet<object>();
const maybeSentErrors = new WeakSet<object>();

diagnosticsChannel("undici:request:create").subscribe((message: unknown) => {
  const request = (message as { request?: object } | null)?.request;
  if (request && typeof request === "object") createdRequests.add(request);
});
diagnosticsChannel("undici:client:sendHeaders").subscribe((message: unknown) => {
  const request = (message as { request?: object } | null)?.request;
  if (request && typeof request === "object") sentHeaders.add(request);
});
diagnosticsChannel("undici:request:error").subscribe((message: unknown) => {
  const { request, error } = (message as { request?: object; error?: object } | null) ?? {};
  if (!error || typeof error !== "object") return;
  if (request && typeof request === "object" && createdRequests.has(request) && !sentHeaders.has(request)) unsentErrors.add(error);
  else maybeSentErrors.add(error);
});

/** Error codes that prove a request never reached the server: it was not sent, so retrying cannot duplicate it. */
const PRE_CONNECT_CODES = new Set([
  "ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_FAIL",
  "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN", "EHOSTDOWN", "EADDRNOTAVAIL",
  "UND_ERR_CONNECT_TIMEOUT", "ERR_SOCKET_CONNECTION_TIMEOUT", "ERR_TLS_HANDSHAKE_TIMEOUT",
  "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
  "ERR_SSL_WRONG_VERSION_NUMBER", "ERR_SSL_NO_PROTOCOLS_AVAILABLE", "ERR_SSL_UNSUPPORTED_PROTOCOL",
]);

/** Node's TLS client emits this message only before a secure connection exists: no HTTP bytes were written. */
const TLS_PRE_HANDSHAKE_RE = /disconnected before secure TLS connection was established/i;

/** Syscalls that fail strictly before a connection exists. */
const PRE_CONNECT_SYSCALLS = new Set(["connect", "getaddrinfo"]);

function directPreConnectCause(e: any): string | undefined {
  if (!e || typeof e !== "object") return undefined;
  const code = typeof e.code === "string" && e.code ? e.code : undefined;
  const syscall = typeof e.syscall === "string" ? e.syscall : undefined;
  const tlsBeforeHandshake = typeof e.message === "string" && TLS_PRE_HANDSHAKE_RE.test(e.message);
  // A read/write failure may have reached the server; only an explicit pre-handshake TLS message overrides that.
  if (syscall && !PRE_CONNECT_SYSCALLS.has(syscall)) return tlsBeforeHandshake ? "TLS_HANDSHAKE_DISCONNECTED" : undefined;
  if (tlsBeforeHandshake) return "TLS_HANDSHAKE_DISCONNECTED";
  if (code && PRE_CONNECT_CODES.has(code)) return code;
  if (syscall && PRE_CONNECT_SYSCALLS.has(syscall)) return code ? `${syscall}:${code}` : syscall;
  return undefined;
}

/** The pre-connect error code behind a fetch failure, or undefined when the request may have reached the server. */
export function preConnectCause(error: unknown): string | undefined {
  if (provenMaybeSent(error)) return undefined; // fail closed, even if a nested code looks pre-connect
  return classifyPreConnect(error, 0, new Set<object>());
}

/** Any error in the chain whose request had already written HTTP headers: the request may have reached Telegram. */
function provenMaybeSent(error: unknown): boolean {
  const seen = new Set<object>();
  const walk = (e: any, depth: number): boolean => {
    if (!e || typeof e !== "object" || depth >= 5 || seen.has(e)) return false;
    seen.add(e);
    if (maybeSentErrors.has(e)) return true;
    if (Array.isArray(e.errors) && e.errors.some((x: any) => walk(x, depth + 1))) return true;
    return walk(e.cause, depth + 1);
  };
  return walk(error, 0);
}

function classifyPreConnect(error: unknown, depth: number, seen: Set<object>): string | undefined {
  const e: any = error;
  if (!e || typeof e !== "object" || depth >= 5 || seen.has(e)) return undefined;
  seen.add(e);
  if (Array.isArray(e.errors) && e.errors.length > 0) {
    // Happy Eyeballs reports every attempt: pre-connect only when ALL of them are (any other may have been sent).
    const subCauses = e.errors.map((x: any) => classifyPreConnect(x, depth + 1, seen));
    return subCauses.every((c: string | undefined): c is string => typeof c === "string") ? subCauses[0] : undefined;
  }
  const direct = directPreConnectCause(e);
  if (direct) return direct;
  if (unsentErrors.has(e)) return typeof e.code === "string" && e.code ? `PRE_SEND_${e.code}` : "PRE_SEND";
  return classifyPreConnect(e.cause, depth + 1, seen);
}

// Only classified codes belong in diagnostics. Transport messages (even JSON parse errors)
// can include request URLs, credentials or response bodies. A post-send code is NOT proof of non-delivery.
const NETWORK_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNABORTED", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);
function networkCauseCode(error: unknown, unsent?: string): string | undefined {
  if (unsent) {
    if (PRE_CONNECT_CODES.has(unsent) || unsent === "TLS_HANDSHAKE_DISCONNECTED") return unsent;
    const code = unsent.replace(/^(?:connect:|getaddrinfo:|PRE_SEND_)/, "");
    return NETWORK_CODES.has(code) ? unsent : "PRE_SEND";
  }
  for (let e: any = error, depth = 0; e && depth < 5; e = e.cause, depth++) {
    if (NETWORK_CODES.has(e.code)) return e.code;
  }
  return undefined;
}

export class TelegramError extends Error {
  override name = "TelegramError";
  readonly method: string;
  readonly code: number;
  readonly description: string;
  readonly retryAfter?: number;
  readonly status: "failed" | "unknown";
  /** Diagnostics only: only status (not this code) tells whether a mutation may be replayed. */
  readonly causeCode?: string;
  requestId?: string;
  constructor(method: string, code: number, description: string, retryAfter?: number,
    status: "failed" | "unknown" = code === 0 || code >= 500 ? "unknown" : "failed", causeCode?: string) {
    super(`Telegram ${method} failed (${code}): ${description}`);
    this.method = method;
    this.code = code;
    this.description = description;
    this.retryAfter = retryAfter;
    this.status = status;
    this.causeCode = causeCode;
  }
}

/** Shared gateway logs and status must not echo transport exceptions or Telegram response text. */
export function telegramErrorSummary(error: unknown): string {
  if (!(error instanceof TelegramError)) return "unexpected error";
  return `Telegram ${error.method} failed (${error.code})${error.causeCode ? `: ${error.causeCode}` : ""}`;
}

export interface TgUser { id: number; is_bot: boolean; first_name?: string; last_name?: string; username?: string }
export interface TgChat { id: number; type: string; title?: string; username?: string }
export interface TgPhotoSize { file_id: string; width: number; height: number; file_size?: number }
export interface TgFile { file_id: string; file_path?: string; file_size?: number }
export interface TgMessage {
  message_id: number;
  date: number;
  chat: TgChat;
  from?: TgUser;
  text?: string;
  caption?: string;
  photo?: TgPhotoSize[];
  voice?: { file_id: string; duration: number; mime_type?: string };
  audio?: { file_id: string; duration: number; mime_type?: string; file_name?: string };
  document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
  reply_to_message?: TgMessage;
  message_thread_id?: number;
}
export interface TgCallbackQuery { id: string; from: TgUser; message?: TgMessage; data?: string }
export interface TgUpdate { update_id: number; message?: TgMessage; edited_message?: TgMessage; callback_query?: TgCallbackQuery }
export interface InlineButton { text: string; callback_data?: string; url?: string }

export interface SendOptions {
  parseMode?: "HTML";
  replyTo?: number;
  threadId?: number;
  buttons?: InlineButton[][];
  silent?: boolean;
}

export interface TelegramOutcome {
  requestId: string;
  status: "delivered" | "failed" | "unknown";
  error: string | null;
  unchanged?: true;
  /** A transport error was already summarized before the receipt writer saw it. */
  errorMasked?: true;
}

// Internal signal: Telegram has confirmed that this edit's requested state already exists.
class UnchangedEdit extends Error {}
const IDEMPOTENT_EDIT_METHODS = new Set(["editMessageText", "editMessageReplyMarkup", "editMessageCaption"]);

// Fail closed for unknown methods: only explicitly listed read-only methods can replay an ambiguous request.
const READ_METHODS = new Set([
  "getMe", "getUpdates", "getFile", "getChat", "getChatAdministrators", "getChatMemberCount", "getChatMember",
  "getWebhookInfo", "getMyCommands", "getMyName", "getMyDescription", "getMyShortDescription",
  "getUserProfilePhotos", "getChatMenuButton", "getMyDefaultAdministratorRights", "getBusinessConnection",
  "getStickerSet", "getCustomEmojiStickers", "getForumTopicIconStickers", "getUserChatBoosts",
]);
export const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  if (signal?.aborted) done();
  else signal?.addEventListener("abort", done, { once: true });
});

export class TelegramApi {
  private readonly base: string;
  private readonly fileBase: string;
  /** Historical name: observes every completed mutation, including refusals and unknown outcomes, once per call. */
  onDelivered?: (method: string, body: Record<string, unknown>, result: unknown, outcome?: TelegramOutcome) => void;
  constructor(token: string, apiBase = "https://api.telegram.org") {
    if (!/^\d+:[\w-]{20,}$/.test(token)) throw new Error("Telegram bot token is malformed (expected <digits>:<secret>)");
    this.base = `${apiBase}/bot${token}`;
    this.fileBase = `${apiBase}/file/bot${token}`;
  }

  async call<T>(method: string, body: Record<string, unknown> = {}, opts: { signal?: AbortSignal; timeoutMs?: number; retries?: number } = {}): Promise<T> {
    return this.observed(method, body, () => this.request<T>(method, body, opts));
  }

  private async observed<T>(method: string, body: Record<string, unknown>, request: () => Promise<T>): Promise<T> {
    const requestId = randomUUID();
    let result: T | undefined;
    let outcome: TelegramOutcome;
    try {
      result = await request();
      outcome = { requestId, status: "delivered", error: null };
      return result;
    } catch (e) {
      if (e instanceof UnchangedEdit) {
        result = true as T; // Telegram edit methods may return true for inline messages.
        outcome = { requestId, status: "delivered", error: null, unchanged: true };
        return result;
      }
      if (e instanceof TelegramError) e.requestId = requestId;
      outcome = e instanceof TelegramError
        ? { requestId, status: e.status, error: e.message, ...(e.code === 0 ? { errorMasked: true } : {}) }
        : { requestId, status: "unknown", error: "unexpected error", errorMasked: true };
      throw e;
    } finally {
      if (!READ_METHODS.has(method)) {
        try { this.onDelivered?.(method, body, result, outcome!); } catch {}
      }
    }
  }

  /** Replay ambiguous outcomes only for reads; retry explicit 429 refusals within a finite budget. */
  private async request<T>(method: string, body: Record<string, unknown>, opts: { signal?: AbortSignal; timeoutMs?: number; retries?: number } = {}, form?: FormData): Promise<T> {
    const retries = Math.max(0, Math.min(5, Math.trunc(opts.retries ?? 2) || 0));
    const read = READ_METHODS.has(method);
    for (let attempt = 0; ; attempt++) {
      if (opts.signal?.aborted) throw new TelegramError(method, 0, "cancelled before request", undefined, "failed", "ABORTED");
      let res: Response | undefined;
      let json: { ok?: boolean; result?: T; error_code?: number; description?: string; parameters?: { retry_after?: number } };
      const timeout = AbortSignal.timeout(opts.timeoutMs ?? 30_000);
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
      try {
        res = await fetch(`${this.base}/${method}`, {
          method: "POST",
          headers: form ? undefined : { "content-type": "application/json" },
          body: form ?? JSON.stringify(body),
          signal,
        });
        const value: unknown = await res.json();
        json = value && typeof value === "object" ? value : {};
      } catch (e) {
        // A token Telegram does not know is refused with 401 or 404. That is an answer, also when it comes without JSON.
        if (method === "getMe" && e instanceof SyntaxError && (res?.status === 401 || res?.status === 404)) {
          throw new TelegramError(method, res.status, `the token was refused (HTTP ${res.status} without JSON)`);
        }
        // A failure before the request left this machine (DNS, refused or unreachable connection, TLS handshake, or
        // any undici failure before HTTP headers were written) means Telegram never saw it: that is a plain failure,
        // safe to retry, not an "unknown delivery" to hold for the operator. Only a failure after the request may have
        // reached Telegram (reset after headers, timeout, bad body) is unknown.
        const cause = preConnectCause(e);
        const retryable = read || cause !== undefined; // reads may be replayed; a write only when provably not sent
        if (!retryable || opts.signal?.aborted || attempt >= retries) {
          // Check the winning signal, not the exception name: callers can supply their own timeout.
          const causeCode = signal.aborted
            ? (timeout.aborted && signal.reason === timeout.reason ? "TIMEOUT" : "ABORTED")
            : networkCauseCode(e, cause);
          let detail = cause ? `${causeCode}: not sent` : causeCode;
          if (causeCode === "UND_ERR_SOCKET" && e instanceof Error && e.cause instanceof Error && e.cause.message === "other side closed") {
            detail = "UND_ERR_SOCKET: other side closed";
          }
          const reason = e instanceof SyntaxError ? "invalid response" : "fetch failed";
          throw new TelegramError(method, 0, `network or response error: ${reason}${detail ? ` (${detail})` : ""}`, undefined, cause ? "failed" : "unknown", causeCode);
        }
        await sleep(1_000 * 2 ** attempt, opts.signal);
        continue;
      }
      if (res.ok && json.ok === true) return json.result as T;
      const code = Number.isInteger(json.error_code) ? json.error_code! : res.status;
      if (res.status === 400 && json.ok === false && code === 400 && IDEMPOTENT_EDIT_METHODS.has(method)
          && typeof json.description === "string" && /^(?:bad request:\s*)?message is not modified(?:\b|$)/i.test(json.description)) {
        throw new UnchangedEdit();
      }
      const retryAfter = json.parameters?.retry_after;
      if (res.status < 500 && json.ok === false && code === 429 && Number.isFinite(retryAfter) && retryAfter! >= 0 && retryAfter! <= 60 && attempt < retries + 2) {
        await sleep(retryAfter! * 1_000 + 250, opts.signal);
        continue;
      }
      if (read && (res.status >= 500 || code >= 500 || json.ok === undefined) && attempt < retries) {
        await sleep(1_000 * 2 ** attempt, opts.signal);
        continue;
      }
      const unknown = res.status >= 500 || code >= 500 || (res.ok && json.ok !== false);
      const description = typeof json.description === "string"
        ? json.description.replace(/https?:\/\/\S+|\d+:[\w-]{20,}/gi, "[REDACTED]") : `unclear response (HTTP ${res.status})`;
      throw new TelegramError(method, code, description, retryAfter, unknown ? "unknown" : "failed");
    }
  }

  getMe(signal?: AbortSignal) { return this.call<TgUser>("getMe", {}, { signal }); }

  getUpdates(offset: number, signal: AbortSignal, opts: { timeout?: number; timeoutMs?: number } = {}) {
    return this.call<TgUpdate[]>("getUpdates", {
      offset, timeout: opts.timeout ?? 50, allowed_updates: ["message", "edited_message", "callback_query"],
    }, { signal, timeoutMs: opts.timeoutMs ?? 65_000, retries: 0 });
  }

  sendMessage(chatId: number, text: string, o: SendOptions = {}) {
    return this.call<TgMessage>("sendMessage", {
      chat_id: chatId,
      text,
      parse_mode: o.parseMode,
      link_preview_options: { is_disabled: true },
      reply_parameters: o.replyTo ? { message_id: o.replyTo, allow_sending_without_reply: true } : undefined,
      message_thread_id: o.threadId,
      reply_markup: o.buttons ? { inline_keyboard: o.buttons } : undefined,
      disable_notification: o.silent,
    });
  }

  /** Formatting fallback is safe only after an explicit refusal, never a timeout/5xx. */
  async sendHtmlMessage(chatId: number, html: string, o: SendOptions = {}) {
    try { return await this.sendMessage(chatId, html, { ...o, parseMode: "HTML" }); }
    catch (e) {
      if (!(e instanceof TelegramError) || e.code !== 400 || e.status !== "failed") throw e;
      return this.sendMessage(chatId, safeSliceHead(htmlToPlain(html), 4096), { ...o, parseMode: undefined });
    }
  }

  editMessageText(chatId: number, messageId: number, text: string, o: SendOptions = {}) {
    return this.call<TgMessage | true>("editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: o.parseMode,
      link_preview_options: { is_disabled: true },
      reply_markup: o.buttons ? { inline_keyboard: o.buttons } : undefined,
    });
  }

  deleteMessage(chatId: number, messageId: number) {
    return this.call<true>("deleteMessage", { chat_id: chatId, message_id: messageId }, { retries: 0 });
  }

  sendChatAction(chatId: number, action: "typing" | "upload_document" = "typing", threadId?: number) {
    return this.call<true>("sendChatAction", { chat_id: chatId, action, message_thread_id: threadId }, { retries: 0, timeoutMs: 10_000 });
  }

  answerCallbackQuery(id: string, text?: string) {
    return this.call<true>("answerCallbackQuery", { callback_query_id: id, text }, { retries: 0 });
  }

  setMyCommands(commands: { command: string; description: string }[]) {
    return this.call<true>("setMyCommands", { commands });
  }

  async sendDocument(chatId: number, fileName: string, data: Uint8Array, caption?: string, threadId?: number): Promise<TgMessage> {
    const form = new FormData();
    form.set("chat_id", String(chatId));
    if (caption) form.set("caption", safeSliceHead(caption, 1024));
    if (threadId !== undefined) form.set("message_thread_id", String(threadId));
    form.set("document", blobOf(data), fileName);
    const body = { chat_id: chatId, caption: caption ? safeSliceHead(caption, 1024) : undefined, message_thread_id: threadId, document: { file_name: fileName } };
    return this.observed("sendDocument", body, () => this.request<TgMessage>("sendDocument", body, { timeoutMs: 120_000 }, form));
  }

  /** Send a photo, mirroring sendDocument (same observed()/audit path). */
  async sendPhoto(chatId: number, fileName: string, data: Uint8Array, caption?: string, threadId?: number): Promise<TgMessage> {
    const form = new FormData();
    form.set("chat_id", String(chatId));
    if (caption) form.set("caption", safeSliceHead(caption, 1024));
    if (threadId !== undefined) form.set("message_thread_id", String(threadId));
    form.set("photo", blobOf(data), fileName);
    const body = { chat_id: chatId, caption: caption ? safeSliceHead(caption, 1024) : undefined, message_thread_id: threadId, photo: { file_name: fileName } };
    return this.observed("sendPhoto", body, () => this.request<TgMessage>("sendPhoto", body, { timeoutMs: 120_000 }, form));
  }

  /**
   * Download a file by id to `dest` and return its bytes. Bot API downloads are capped at 20 MB by Telegram.
   * The file is created exclusively: a name planted in advance (a symlink, say) fails instead of being followed.
   */
  async download(fileId: string, dest: string): Promise<Buffer> {
    const file = await this.call<TgFile>("getFile", { file_id: fileId });
    if (!file.file_path) throw new Error("Telegram returned no file_path (file too large for the Bot API?)");
    const data = await downloadCapped(`${this.fileBase}/${file.file_path}`, MAX_FILE_BYTES);
    writeFileSync(dest, data, { mode: 0o600, flag: "wx" });
    return data;
  }
}
