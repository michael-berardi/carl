// Google Antigravity CLI (agy) as a native Carl model route, powered by Gauss's AGY ACP shim.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { createAgyProvider } from "gauss-harness";
import { DO_NOT_TRACK_ENV } from "../privacy.ts";
import type { ModelSpec } from "../tool-types.ts";

export const PROVIDER = "agy";
export const API = "agy-acp";
const DEFAULT_CONTEXT_WINDOW = 1_000_000;
const DEFAULT_MAX_TOKENS = 64_000;
const POSITIVE_CACHE_MS = 10 * 60_000;
const MIN_FAIL_BACKOFF_MS = 60_000;

export interface AgyOptions {
  command?: string;
  workdir?: string;
  stateDir?: string;
  configuredModelIds?: string[];
  sessionIdleMs?: number;
  log?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
}

export interface AgyModelInfo {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
}

const activeProviders = new Set<{ close?: () => Promise<void> }>();

export async function closeAgySessions(): Promise<void> {
  const list = [...activeProviders];
  activeProviders.clear();
  await Promise.allSettled(list.map((p) => p.close?.()));
}

export function resolveAgy(command?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const isExe = (p: string): boolean => {
    try {
      const st = statSync(p);
      return st.isFile() && (st.mode & 0o111) !== 0;
    } catch { return false; }
  };
  const explicit = (command || env.CARL_AGY_BIN || "").trim();
  if (explicit) {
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
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  for (const dir of dirs) {
    const candidate = join(dir, "agy");
    if (isExe(candidate)) return candidate;
  }
  return undefined;
}

export function parseAgyModelsOutput(raw: string): AgyModelInfo[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.models) ? parsed.models : [];
    const out: AgyModelInfo[] = [];
    for (const item of list) {
      if (typeof item === "string" && item.trim()) {
        out.push({ id: item.trim(), name: item.trim(), contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS });
      } else if (item && typeof item === "object") {
        const id = String((item as any).id ?? (item as any).model ?? (item as any).name ?? "").trim();
        if (!id) continue;
        const name = String((item as any).displayName ?? (item as any).name ?? id).trim();
        const cw = Number((item as any).contextWindow ?? (item as any).context_window ?? 0);
        const mt = Number((item as any).maxTokens ?? (item as any).max_tokens ?? 0);
        out.push({
          id,
          name,
          contextWindow: cw > 0 ? cw : DEFAULT_CONTEXT_WINDOW,
          maxTokens: mt > 0 ? mt : DEFAULT_MAX_TOKENS,
        });
      }
    }
    return out;
  } catch {
    const out: AgyModelInfo[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean || clean.startsWith("#") || /^available\b/i.test(clean) || /^[-=]+$/.test(clean)) continue;
      const token = clean.split(/\s+/)[0];
      if (/^[a-z0-9][a-z0-9._:/-]{1,120}$/i.test(token)) {
        out.push({ id: token, name: token, contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS });
      }
    }
    return out;
  }
}

interface CacheState {
  models: AgyModelInfo[];
  expiresAt: number;
}
const memCache = new Map<string, CacheState>();
const pendingRefresh = new Set<string>();

export function clearAgyModelCache(): void {
  memCache.clear();
  pendingRefresh.clear();
}

function readDiskCache(stateDir?: string): CacheState | undefined {
  if (!stateDir) return undefined;
  const cacheFile = join(stateDir, "agy-models-cache.json");
  if (!existsSync(cacheFile)) return undefined;
  try {
    const disk = JSON.parse(readFileSync(cacheFile, "utf8")) as CacheState;
    if (disk && Array.isArray(disk.models)) return disk;
  } catch {}
  return undefined;
}

function writeDiskCache(stateDir: string | undefined, next: CacheState): void {
  if (!stateDir) return;
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stateDir, "agy-models-cache.json"), JSON.stringify(next), { mode: 0o600 });
  } catch {}
}

/** Refresh the agy model cache without blocking the event loop (used on gateway startup). */
export function refreshAgyModelsAsync(opts: AgyOptions = {}): void {
  const bin = resolveAgy(opts.command, process.env);
  if (!bin) return;
  const key = bin;
  if (pendingRefresh.has(key)) return;
  pendingRefresh.add(key);
  const child = execFile(
    bin,
    ["models"],
    {
      env: { ...process.env, ...DO_NOT_TRACK_ENV },
      encoding: "utf8",
      timeout: 15_000,
    },
    (err, stdout) => {
      pendingRefresh.delete(key);
      const now = Date.now();
      if (err) {
        opts.log?.("warn", "agy models probe failed", { error: err.message });
        if (!memCache.has(key)) memCache.set(key, { models: [], expiresAt: now + MIN_FAIL_BACKOFF_MS });
        return;
      }
      const models = parseAgyModelsOutput(stdout ?? "");
      const next: CacheState = { models, expiresAt: now + POSITIVE_CACHE_MS };
      memCache.set(key, next);
      writeDiskCache(opts.stateDir, next);
    },
  );
  // Never keep a short-lived CLI process or test runner alive waiting for background model discovery.
  child.unref();
}

export function listAgyModelsSync(opts: AgyOptions = {}): AgyModelInfo[] {
  const bin = resolveAgy(opts.command, process.env);
  const key = bin ?? opts.command ?? "agy";
  const now = Date.now();
  const cached = memCache.get(key);
  if (cached && cached.expiresAt > now) return cached.models;

  const disk = readDiskCache(opts.stateDir);
  if (disk && Number(disk.expiresAt) > now) {
    memCache.set(key, disk);
    return disk.models;
  }

  if (!bin) return [];
  try {
    const raw = execFileSync(bin, ["models"], {
      env: { ...process.env, ...DO_NOT_TRACK_ENV },
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const models = parseAgyModelsOutput(raw);
    const next: CacheState = { models, expiresAt: now + POSITIVE_CACHE_MS };
    memCache.set(key, next);
    writeDiskCache(opts.stateDir, next);
    return models;
  } catch (err) {
    opts.log?.("warn", "agy models probe failed", { error: (err as Error).message });
    memCache.set(key, { models: [], expiresAt: now + MIN_FAIL_BACKOFF_MS });
    return [];
  }
}

export function agyProviderConfig(opts: AgyOptions = {}) {
  const bin = resolveAgy(opts.command, process.env);
  const key = bin ?? opts.command ?? "agy";
  const now = Date.now();
  const cached = memCache.get(key);
  let discovered: AgyModelInfo[];
  if (cached && cached.expiresAt > now) {
    discovered = cached.models;
  } else {
    const disk = readDiskCache(opts.stateDir);
    if (disk && Number(disk.expiresAt) > now) {
      memCache.set(key, disk);
      discovered = disk.models;
    } else if (disk || (opts.configuredModelIds && opts.configuredModelIds.length > 0)) {
      // Avoid stalling gateway startup for several seconds on `agy models`: serve stale cache
      // plus explicitly configured models immediately and refresh the cache asynchronously.
      discovered = disk?.models ?? [];
      refreshAgyModelsAsync(opts);
    } else {
      discovered = listAgyModelsSync(opts);
    }
  }

  const byId = new Map<string, AgyModelInfo>(discovered.map((m) => [m.id, m]));
  for (const ref of opts.configuredModelIds ?? []) {
    const id = ref.startsWith(`${PROVIDER}/`) ? ref.slice(PROVIDER.length + 1) : ref;
    if (id && !byId.has(id)) {
      byId.set(id, { id, name: id, contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS });
    }
  }
  const models: ModelSpec[] = [...byId.values()].map((m) => ({
    provider: PROVIDER,
    id: m.id,
    name: m.name,
    api: API,
    baseUrl: "process://agy",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
  }));

  return {
    name: "Antigravity (agy CLI via Gauss)",
    api: API,
    baseUrl: "process://agy",
    apiKey: "agy-login",
    models,
    createGaussProvider: () => {
      const provider = createAgyProvider({
        command: opts.command,
        env: { ...process.env, ...DO_NOT_TRACK_ENV },
      });
      // Forgotten once closed: a gateway that runs for weeks opens a provider for every one-off run.
      const close = provider.close?.bind(provider);
      provider.close = async () => { activeProviders.delete(provider); await close?.(); };
      activeProviders.add(provider);
      return provider;
    },
  };
}
