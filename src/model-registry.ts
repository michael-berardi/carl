// Provider-neutral model & auth registry for Carl (backed by Gauss providers; zero Pi SDK).
// Reads standard models.json and auth.json files (compatible with existing ~/.pi/agent/ layouts)
// plus environment variables and registered local CLI providers (claude-code, agy).
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DEFAULT_CONTEXT_WINDOW,
  createAnthropicProvider,
  createGeminiProvider,
  createOpenAiChatProvider,
  createOpenAiResponsesProvider,
  lookupModelContextWindow,
} from "gauss-harness";
import type { ModelSpec } from "./tool-types.ts";

export interface AuthEntry {
  type?: "api_key" | "oauth";
  key?: string;
  apiKey?: string;
  access?: string;
  accessToken?: string;
  refresh?: string;
  refreshToken?: string;
  expires?: number;
  expiresAt?: number;
  [key: string]: unknown;
}

export interface ProviderAuthMeta {
  oauth?: boolean;
  apiKey?: { env?: string; login?: boolean };
  baseUrl?: string;
  api?: string;
}

export interface RegisteredProvider {
  id: string;
  name?: string;
  api?: string;
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  auth?: ProviderAuthMeta;
  models: ModelSpec[];
  createGaussProvider?: (model: ModelSpec) => any;
}

/** Standard public API endpoints (provider-neutral: zero default models or preferences). */
const BUILTIN_PROVIDERS: Record<string, ProviderAuthMeta & { name: string }> = {
  anthropic: { name: "Anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com", apiKey: { env: "ANTHROPIC_API_KEY", login: true } },
  openai: { name: "OpenAI", api: "openai-responses", baseUrl: "https://api.openai.com/v1", apiKey: { env: "OPENAI_API_KEY", login: true } },
  openrouter: { name: "OpenRouter", api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1", apiKey: { env: "OPENROUTER_API_KEY", login: true } },
  gemini: { name: "Google Gemini", api: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKey: { env: "GEMINI_API_KEY", login: true } },
  google: { name: "Google Gemini", api: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKey: { env: "GEMINI_API_KEY", login: true } },
  "openai-codex": { name: "OpenAI Codex", api: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", oauth: true },
};

/** The public client id of OpenAI's Codex sign-in. */
export const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";

/** The ChatGPT account a Codex access token belongs to (a claim inside the token). */
export function codexAccountId(token: string): string | undefined {
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    const id = claims?.["https://api.openai.com/auth"]?.chatgpt_account_id;
    return typeof id === "string" && id ? id : undefined;
  } catch {
    return undefined;
  }
}

function codexHeaders(token: string): Record<string, string> {
  const account = codexAccountId(token);
  return { ...(account ? { "chatgpt-account-id": account } : {}), "OpenAI-Beta": "responses=experimental", originator: "carl" };
}

/** Global registry for test doubles (registered via test/faux-provider.ts). */
const customApis = new Map<string, (model: ModelSpec) => any>();

export function registerCustomApi(apiName: string, factory: (model: ModelSpec) => any): void {
  customApis.set(apiName, factory);
}

export function unregisterCustomApi(apiName: string): void {
  customApis.delete(apiName);
}

function readJsonSafe<T>(file: string, fallback: T): T {
  try {
    if (!existsSync(file)) return fallback;
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/** The file a path really names: a login shared through a link is written where it lives, not replaced by a private copy. */
function realFile(file: string): string {
  try { return realpathSync(file); } catch { return file; }
}

function writeJsonAtomic(path: string, data: unknown): void {
  const file = realFile(path);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

/** Refreshes under way in this process, per credential file and provider: a rotating refresh token may be spent only once. */
const refreshing = new Map<string, Promise<string>>();
const LOCK_STALE_MS = 30_000;

/** Run `work` while no other process refreshes the logins in this file (the same `<file>.lock` folder Pi-SDK apps take). */
async function withFileLock<T>(path: string, work: () => Promise<T>): Promise<T> {
  const lock = `${realFile(path)}.lock`;
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  const until = Date.now() + LOCK_STALE_MS + 10_000;
  for (;;) {
    try { mkdirSync(lock); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) { rmSync(lock, { recursive: true, force: true }); continue; }
      } catch { continue; } // released just now
      if (Date.now() > until) throw new Error(`${path} is locked by another program`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  try { return await work(); } finally { rmSync(lock, { recursive: true, force: true }); }
}

const commandValues = new Map<string, { value: string | undefined; until: number }>();

/** A value models.json or auth.json gives as a command ("!op read ..."): what the command prints, kept for five minutes. */
function commandValue(command: string): string | undefined {
  const known = commandValues.get(command);
  if (known && known.until > Date.now()) return known.value;
  let value: string | undefined;
  try {
    value = execFileSync("/bin/sh", ["-c", command], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch { /* reported as a missing key */ }
  commandValues.set(command, { value, until: Date.now() + (value ? 5 * 60_000 : 30_000) });
  return value;
}

function resolveEnvRef(val: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (!val) return undefined;
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("!")) return commandValue(trimmed.slice(1));
  const ref = trimmed.match(/^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/);
  if (ref) return env[ref[1] ?? ref[2]] || undefined;
  // Support literal env var names when all-caps identifier exists in env, otherwise literal secret value
  if (/^[A-Z][A-Z0-9_]{2,}$/.test(trimmed) && env[trimmed]) return env[trimmed];
  return trimmed;
}

export class CarlModelRegistry {
  readonly authPath: string;
  readonly modelsPath: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly providers = new Map<string, RegisteredProvider>();
  private readonly virtualModels = new Map<string, ModelSpec>();

  constructor(opts: { authPath: string; modelsPath: string; env?: NodeJS.ProcessEnv }) {
    this.authPath = opts.authPath;
    this.modelsPath = opts.modelsPath;
    this.env = opts.env ?? process.env;
    this.reload();
  }

  static async create(opts: { authPath: string; modelsPath: string; env?: NodeJS.ProcessEnv }): Promise<CarlModelRegistry> {
    return new CarlModelRegistry(opts);
  }

  reload(): void {
    this.providers.clear();
    for (const [id, meta] of Object.entries(BUILTIN_PROVIDERS)) {
      this.providers.set(id, {
        id,
        name: meta.name,
        api: meta.api,
        baseUrl: meta.baseUrl,
        auth: meta,
        models: [],
      });
    }

    const raw = readJsonSafe<any>(this.modelsPath, {});
    const map = raw?.providers && typeof raw.providers === "object" ? raw.providers : raw;
    if (map && typeof map === "object") {
      for (const [id, spec] of Object.entries(map as Record<string, any>)) {
        if (!spec || typeof spec !== "object" || id.startsWith("$")) continue;
        const base = this.providers.get(id);
        const api = spec.api ?? base?.api ?? "openai-completions";
        const baseUrl = spec.baseUrl ?? base?.baseUrl;
        const models: ModelSpec[] = Array.isArray(spec.models)
          ? spec.models
              .filter((m: any) => m && typeof m.id === "string" && m.id)
              .map((m: any) => ({
                provider: id,
                id: m.id,
                name: m.name || m.id,
                api: m.api || api,
                baseUrl: m.baseUrl || baseUrl,
                apiKey: m.apiKey || spec.apiKey,
                headers: { ...(spec.headers || {}), ...(m.headers || {}) },
                reasoning: Boolean(m.reasoning),
                input: Array.isArray(m.input) ? m.input : ["text"],
                cost: m.cost || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: Number(m.contextWindow)
                  || lookupModelContextWindow({ provider: id, model: m.id, baseUrl: m.baseUrl || baseUrl, env: this.contextLookupEnv() })
                  || DEFAULT_CONTEXT_WINDOW,
                maxTokens: Number(m.maxTokens) || 16_384,
              }))
          : base?.models ?? [];
        this.providers.set(id, {
          id,
          name: spec.name || base?.name || id,
          api,
          baseUrl,
          apiKey: spec.apiKey ?? base?.apiKey,
          headers: { ...(base?.headers || {}), ...(spec.headers || {}) },
          auth: base?.auth ?? { apiKey: { login: true } },
          models,
        });
      }
    }
  }

  registerProvider(id: string, cfg: Omit<RegisteredProvider, "id">): void {
    const existing = this.providers.get(id);
    const models = (cfg.models || []).map((m) => ({
      ...m,
      provider: id,
      api: m.api || cfg.api,
      baseUrl: m.baseUrl || cfg.baseUrl,
    }));
    this.providers.set(id, {
      id,
      name: cfg.name || existing?.name || id,
      api: cfg.api || existing?.api,
      baseUrl: cfg.baseUrl || existing?.baseUrl,
      apiKey: cfg.apiKey ?? existing?.apiKey,
      headers: { ...(existing?.headers || {}), ...(cfg.headers || {}) },
      auth: cfg.auth ?? existing?.auth,
      models: models.length ? models : existing?.models ?? [],
      createGaussProvider: cfg.createGaussProvider ?? existing?.createGaussProvider,
    });
  }

  registerVirtualModel(model: ModelSpec): void {
    this.virtualModels.set(`${model.provider}/${model.id}`, model);
  }

  getProviders(): RegisteredProvider[] {
    return [...this.providers.values()];
  }

  getProvider(id: string): RegisteredProvider | undefined {
    return this.providers.get(id);
  }

  getModels(providerId: string): ModelSpec[] {
    return this.providers.get(providerId)?.models ?? [];
  }

  getModel(providerId: string, modelId: string): ModelSpec | undefined {
    const virt = this.virtualModels.get(`${providerId}/${modelId}`);
    if (virt) return virt;
    const prov = this.providers.get(providerId);
    if (!prov) return undefined;
    const found = prov.models.find((m) => m.id === modelId);
    if (found) return found;
    // Allow explicit model IDs for known public API providers (anthropic, openai, openrouter, gemini)
    if (providerId in BUILTIN_PROVIDERS) {
      return {
        provider: providerId,
        id: modelId,
        name: modelId,
        api: prov.api,
        baseUrl: prov.baseUrl,
        apiKey: prov.apiKey,
        headers: prov.headers,
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow:
          lookupModelContextWindow({ provider: providerId, model: modelId, baseUrl: prov.baseUrl, env: this.contextLookupEnv() })
          || DEFAULT_CONTEXT_WINDOW,
        maxTokens: 16_384,
      };
    }
    return undefined;
  }

  private contextLookupEnv(): NodeJS.ProcessEnv {
    if (this.env.PI_CODING_AGENT_DIR || this.env.GAUSS_MODELS_FILE !== undefined) return this.env;
    const dir = dirname(this.modelsPath);
    if (existsSync(join(dir, "models-store.json")) || existsSync(join(dir, "agy", "models-cache.json"))) {
      return { ...this.env, PI_CODING_AGENT_DIR: dir };
    }
    return this.env;
  }

  /** The listed models that can be called now: those of a provider with a login. */
  getAvailableSnapshot(): ModelSpec[] {
    const out: ModelSpec[] = [];
    for (const p of this.providers.values()) {
      if (!p.models.length) continue;
      const signedIn = this.hasConfiguredAuth(p.id);
      for (const m of p.models) if (signedIn || resolveEnvRef(m.apiKey, this.env)) out.push(m);
    }
    return out;
  }

  private readAuthStore(): Record<string, AuthEntry> {
    const raw = readJsonSafe<any>(this.authPath, {});
    return raw && typeof raw === "object" ? raw : {};
  }

  /** The stored logins, for changing them: a file that cannot be read must never be replaced by one holding a single login. */
  private authStoreForWrite(): Record<string, AuthEntry> {
    if (!existsSync(this.authPath)) return {};
    let raw: unknown;
    try { raw = JSON.parse(readFileSync(this.authPath, "utf8")); } catch (e) {
      throw new Error(`cannot read ${this.authPath} (${(e as Error).message}); nothing was changed`);
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${this.authPath} does not hold logins; nothing was changed`);
    return raw as Record<string, AuthEntry>;
  }

  getProviderAuthStatus(providerId: string): { configured: boolean; source?: string } {
    const prov = this.providers.get(providerId);
    if (prov?.apiKey && (prov.apiKey.trim().startsWith("!") || resolveEnvRef(prov.apiKey, this.env))) return { configured: true, source: "models.json" };
    const envVar = prov?.auth?.apiKey?.env;
    if (envVar && this.env[envVar]) return { configured: true, source: `env:${envVar}` };
    const store = this.readAuthStore();
    const entry = store[providerId];
    if (entry && typeof entry === "object") {
      if (entry.key || entry.apiKey) return { configured: true, source: "auth.json" };
      if (entry.access || entry.accessToken || entry.refresh || entry.refreshToken) {
        const exp = entry.expires ?? entry.expiresAt;
        if (typeof exp === "number" && exp > 0 && exp <= Date.now() && !entry.refresh && !entry.refreshToken) {
          return { configured: false };
        }
        return { configured: true, source: "oauth" };
      }
    }
    // Local loopback OpenAI-compatible endpoints (e.g. llama-server / Ollama) need no API key
    if (prov?.baseUrl && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\b/i.test(prov.baseUrl)) {
      return { configured: true, source: "local" };
    }
    return { configured: false };
  }

  hasConfiguredAuth(providerId: string): boolean {
    return this.getProviderAuthStatus(providerId).configured;
  }

  async getAuth(providerId: string, opts: { minOAuthValidityMs?: number } = {}): Promise<{ apiKey?: string; headers?: Record<string, string> } | undefined> {
    const prov = this.providers.get(providerId);
    const store = this.readAuthStore();
    const entry = store[providerId];
    if (entry && typeof entry === "object") {
      const key = entry.key || entry.apiKey;
      if (key) return { apiKey: resolveEnvRef(String(key), this.env) };
      const access = entry.access || entry.accessToken;
      const exp = Number(entry.expires ?? entry.expiresAt ?? 0);
      const minValid = opts.minOAuthValidityMs ?? 60_000;
      if (access && (!exp || exp - Date.now() > minValid)) {
        return { apiKey: String(access) };
      }
      if (entry.refresh || entry.refreshToken) {
        // Attempt OAuth token refresh for OpenAI Codex if refresh token is stored
        if (providerId === "openai-codex") {
          const fresh = await this.refreshLogin(providerId, access ? String(access) : "");
          const until = Number(this.readAuthStore()[providerId]?.expires ?? 0);
          if (opts.minOAuthValidityMs && until && until - Date.now() < opts.minOAuthValidityMs) {
            throw new Error(`OAuth refresh returned a token that expires too soon for ${providerId}`);
          }
          return { apiKey: fresh };
        }
        if (access) return { apiKey: String(access) };
      }
    }
    const envVar = prov?.auth?.apiKey?.env;
    if (envVar && this.env[envVar]) return { apiKey: this.env[envVar] };
    if (prov?.apiKey) return { apiKey: resolveEnvRef(prov.apiKey, this.env) };
    return undefined;
  }

  /**
   * A fresh access token, refreshed once however many turns, schedules or Carl processes need it at the same moment: the
   * provider replaces the refresh token each time, and a second use of the old one signs the account out.
   */
  private refreshLogin(providerId: string, stale: string): Promise<string> {
    const key = `${realFile(this.authPath)}\0${providerId}`;
    let job = refreshing.get(key);
    if (!job) {
      job = withFileLock(this.authPath, async () => {
        const entry = this.authStoreForWrite()[providerId] ?? {};
        const access = String(entry.access || entry.accessToken || "");
        // Another process refreshed it while this one waited.
        if (access && access !== stale && Number(entry.expires ?? entry.expiresAt ?? 0) - Date.now() > 60_000) return access;
        const refreshed = await this.refreshCodexOAuth(String(entry.refresh || entry.refreshToken || ""));
        const store = this.authStoreForWrite();
        store[providerId] = { ...entry, ...refreshed };
        writeJsonAtomic(this.authPath, store);
        return refreshed.access;
      }).finally(() => { refreshing.delete(key); });
      refreshing.set(key, job);
    }
    return job;
  }

  private async refreshCodexOAuth(refreshToken: string): Promise<{ access: string; refresh: string; expires: number }> {
    const res = await fetch("https://auth.openai.com/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: CODEX_CLIENT_ID,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(res.status >= 500 || res.status === 429
        ? `could not refresh the openai-codex sign-in (HTTP ${res.status})`
        : `the openai-codex sign-in has expired or was revoked (HTTP ${res.status}); run \`carl login openai-codex\``);
    }
    const body = (await res.json()) as any;
    if (!body?.access_token) throw new Error("OAuth refresh returned no access_token");
    return {
      access: String(body.access_token),
      refresh: String(body.refresh_token || refreshToken),
      expires: Date.now() + Number(body.expires_in || 3600) * 1000,
    };
  }

  saveApiKey(providerId: string, apiKey: string): void {
    this.saveLogin(providerId, { type: "api_key", key: apiKey });
  }

  saveLogin(providerId: string, entry: AuthEntry): void {
    const store = this.authStoreForWrite();
    store[providerId] = entry;
    writeJsonAtomic(this.authPath, store);
  }

  logout(providerId: string): boolean {
    const store = this.authStoreForWrite();
    if (!(providerId in store)) return false;
    delete store[providerId];
    writeJsonAtomic(this.authPath, store);
    return true;
  }

  /** Build a Gauss provider instance for a resolved ModelSpec. */
  createGaussProviderFor(model: ModelSpec, opts?: { sessionId?: string }): any {
    if (model.api && customApis.has(model.api)) {
      return customApis.get(model.api)!(model);
    }
    const prov = this.providers.get(model.provider);
    if (prov?.createGaussProvider) {
      return prov.createGaussProvider(model);
    }
    const api = model.api || prov?.api || "openai-completions";
    const baseUrl = model.baseUrl || prov?.baseUrl;
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries({ ...(prov?.headers || {}), ...(model.headers || {}) })) {
      const resolved = resolveEnvRef(String(value), this.env);
      if (resolved !== undefined) headers[name] = resolved;
    }
    if (baseUrl && isOpencodeHost(baseUrl)) {
      const keys = new Set(Object.keys(headers).map((k) => k.toLowerCase()));
      if (!keys.has("x-opencode-session")) headers["x-opencode-session"] = opts?.sessionId || randomUUID();
      if (!keys.has("x-opencode-client")) headers["x-opencode-client"] = "carl";
    }
    const apiKeyGetter = async () => {
      const auth = await this.getAuth(model.provider);
      return auth?.apiKey || resolveEnvRef(model.apiKey || prov?.apiKey, this.env) || "";
    };

    switch (api) {
      case "anthropic-messages":
      case "anthropic":
        return createAnthropicProvider({
          baseUrl: baseUrl || "https://api.anthropic.com",
          apiKey: apiKeyGetter,
          headers,
          env: this.env,
        });
      case "openai-responses":
      case "openai":
      case "openai-codex-responses": {
        // A ChatGPT sign-in is served by its own backend, which wants the account named and refuses an output limit.
        const codex = api === "openai-codex-responses" || model.provider === "openai-codex";
        const base = baseUrl || "https://api.openai.com/v1";
        return createOpenAiResponsesProvider({
          baseUrl: codex ? base.replace(/\/backend-api\/?$/, "/backend-api/codex") : base,
          apiKey: apiKeyGetter,
          headers: codex ? (token: string) => ({ ...headers, ...codexHeaders(token) }) : headers,
          env: this.env,
          ...(codex ? { onPayload: (payload: any) => { delete payload.max_output_tokens; } } : {}),
        });
      }
      case "gemini":
      case "google":
      case "google-generative-ai":
        return createGeminiProvider({
          baseUrl: baseUrl || "https://generativelanguage.googleapis.com/v1beta",
          apiKey: apiKeyGetter,
          headers,
          env: this.env,
        });
      default:
        throw new Error(`provider "${model.provider}" uses the API "${api}", which Carl does not support (supported: anthropic-messages, openai-responses, openai-completions, gemini)`);
      case "openai-completions":
      case "openai-chat":
        return createOpenAiChatProvider({
          baseUrl: baseUrl || "https://api.openai.com/v1",
          apiKey: apiKeyGetter,
          headers,
          env: this.env,
        });
    }
  }
}

function isOpencodeHost(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "opencode.ai" || host.endsWith(".opencode.ai");
  } catch {
    return false;
  }
}
