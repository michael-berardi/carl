// Claude as a native Carl model route, powered by Gauss's Claude Code compatibility shim
// (loopback Anthropic Messages turn-relay + inert MCP inventory + pre-warmed worker pool).
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createClaudeCodeProvider } from "gauss-harness";
import { CLAUDE_PRIVATE_ENV } from "../privacy.ts";
import { OAUTH_DISALLOWED } from "../router.ts";
import type { ModelSpec } from "../tool-types.ts";

export const PROVIDER = "claude-code";
export const API = "claude-code-cli";

/** Known Claude Code subscription model routes (plain Carl ids -> CLI ids). */
export const CLAUDE_MODELS: { id: string; name: string; native: string; contextWindow: number; maxTokens: number }[] = [
  { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", native: "claude-sonnet-5-6", contextWindow: 1_000_000, maxTokens: 64_000 },
  { id: "claude-opus-5-6", name: "Claude Opus 5.6", native: "claude-opus-5-6", contextWindow: 1_000_000, maxTokens: 64_000 },
  { id: "claude-fable-5-2", name: "Claude Fable 5.2", native: "claude-fable-5-2", contextWindow: 1_000_000, maxTokens: 64_000 },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", native: "claude-haiku-5-5", contextWindow: 200_000, maxTokens: 32_000 },
  { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", native: "claude-haiku-4-5-20251001", contextWindow: 200_000, maxTokens: 32_000 },
];

/** Ids no longer offered, each with the current model of the same line: a config or caller that still names one keeps working. */
const RETIRED_CLAUDE_MODELS: Record<string, string> = {
  "claude-sonnet-5-5": "claude-sonnet-5-6",
  "claude-sonnet-5": "claude-sonnet-5-6",
  "claude-opus-5-5": "claude-opus-5-6",
  "claude-opus-5": "claude-opus-5-6",
  "claude-fable-5-1": "claude-fable-5-2",
};

/** The ref to use for a "provider/model" ref: a retired Claude Code id becomes its replacement, anything else is unchanged. */
export function currentClaudeRef(ref: string): string {
  const id = ref.startsWith(`${PROVIDER}/`) ? ref.slice(PROVIDER.length + 1) : "";
  return Object.hasOwn(RETIRED_CLAUDE_MODELS, id) ? `${PROVIDER}/${RETIRED_CLAUDE_MODELS[id]}` : ref;
}

export interface ClaudeCodeOptions {
  command?: string;
  configDirs?: () => string[];
  idleTimeoutMs?: number;
  workdir?: string;
  tmpRoot?: string;
  log?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
}

export class ClaudeCodeError extends Error {
  override name = "ClaudeCodeError";
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

const AUTH_REFUSAL_TEXT = /\b(?:authentication_failed|not logged in|oauth[^.\n]{0,40}expired|invalid.?token|token.?expired)\b/i;
const ACCOUNT_REFUSAL_TEXT = /\b(?:rate.?limit|usage limit|session limit|weekly limit|limit reached|too many requests|hit your limit|exceed(?:s|ed)? your account'?s? rate limit|insufficient_quota|credit balance|billing_error)\b/i;

export function isAccountRefusal(err: Pick<ClaudeCodeError, "status" | "message">): boolean {
  if (err.status === 401 || err.status === 402 || err.status === 429) return true;
  if (err.status !== undefined && err.status !== 403) return false;
  return ACCOUNT_REFUSAL_TEXT.test(err.message) || AUTH_REFUSAL_TEXT.test(err.message) || OAUTH_DISALLOWED.test(err.message);
}

const activeProviders = new Set<{ close?: () => Promise<void> }>();

export function clearLoginCooldown(): void {
  // Handled per-provider in Gauss; kept for API compatibility.
}

/** Ends every Claude Code process and relay. A turn still using one fails, so shutdown calls this after the turns have settled. */
export async function closeSpares(): Promise<void> {
  const list = [...activeProviders];
  activeProviders.clear();
  await Promise.allSettled(list.map((p) => p.close?.()));
}

export function defaultWorkdir(): string {
  return join(tmpdir(), `carl-claude-cwd-${process.getuid?.() ?? "user"}`);
}

/** Remove stale per-call folders older than maxAgeMs (default 1 hour) left behind by an earlier process. */
export function sweepCallFolders(tmpRoot: string, maxAgeMs = 3_600_000, now = Date.now()): number {
  if (!existsSync(tmpRoot)) return 0;
  let removed = 0;
  for (const name of readdirSync(tmpRoot)) {
    if (!name.startsWith("gauss-cc-") && !name.startsWith("carl-cc-") && !name.startsWith("carl-claude-")) continue;
    const full = join(tmpRoot, name);
    try {
      const st = statSync(full);
      if (now - st.mtimeMs < maxAgeMs) continue;
      rmSync(full, { recursive: true, force: true });
      removed++;
    } catch {}
  }
  return removed;
}

/** Resolve the `claude` binary from explicit command, PATH, or standard install folders. */
export function resolveClaude(command?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const isExe = (p: string): boolean => {
    try {
      const st = statSync(p);
      return st.isFile() && (st.mode & 0o111) !== 0;
    } catch { return false; }
  };
  const explicit = (command || env.CARL_CLAUDE_BIN || "").trim();
  if (explicit && explicit !== "claude") {
    if (explicit.includes("/")) return isExe(explicit) ? explicit : undefined;
    for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
      const candidate = join(dir, explicit);
      if (isExe(candidate)) return candidate;
    }
    return undefined;
  }
  const home = homedir();
  const dirs = [
    ...(env.PATH ?? "").split(delimiter).filter(Boolean),
    join(home, ".local", "bin"),
    join(home, ".claude", "local"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  for (const dir of dirs) {
    const candidate = join(dir, "claude");
    if (isExe(candidate)) return candidate;
  }
  return undefined;
}

export function claudeCodeProviderConfig(opts: ClaudeCodeOptions) {
  const models: ModelSpec[] = CLAUDE_MODELS.map((m) => ({
    provider: PROVIDER,
    id: m.id,
    name: m.name,
    api: API,
    baseUrl: "process://claude-code",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
  }));

  return {
    name: "Claude (Claude Code login via Gauss)",
    api: API,
    baseUrl: "process://claude-code",
    apiKey: "claude-code-login",
    models,
    createGaussProvider: () => {
      const provider = createClaudeCodeProvider({
        command: opts.command,
        workdir: opts.workdir ?? defaultWorkdir(),
        tmpRoot: opts.tmpRoot,
        configDirs: opts.configDirs,
        idleTimeoutMs: opts.idleTimeoutMs,
        extraEnv: CLAUDE_PRIVATE_ENV,
        log: opts.log,
      });
      // Forgotten once closed: a gateway that runs for weeks opens a provider for every one-off run.
      const close = provider.close?.bind(provider);
      provider.close = async () => { activeProviders.delete(provider); await close?.(); };
      activeProviders.add(provider);
      return provider;
    },
  };
}
