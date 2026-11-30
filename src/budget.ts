// Context budget guard: oversized tool results are cut to head + tail before they reach the model.
// The full text is spilled to a file the model can read in ranges, so nothing is lost, only deferred.
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";

export const DEFAULT_SPILL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_SPILL_MAX_BYTES = 50 * 1024 * 1024;
export const DEFAULT_SPILL_CAP_MIN_AGE_MS = 60 * 60 * 1000;
export const DEFAULT_SCRATCH_TMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_SCRATCH_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_SCRATCH_CACHE_MAX_BYTES = 100 * 1024 * 1024;
const MAX_TREE_ENTRIES = 10_000;

function insideRealRoot(parentPath: string, realRoot: string): boolean {
  try {
    const realParent = realpathSync(parentPath);
    return realParent === realRoot || realParent.startsWith(realRoot + "/");
  } catch {
    return false;
  }
}

/** Unlink a regular non-symlink file only after re-verifying its parent resolves inside `realRoot`. */
function safeUnlink(filePath: string, realRoot: string): boolean {
  try {
    if (!insideRealRoot(dirname(filePath), realRoot)) return false;
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Remove an empty non-symlink directory only if it is inside `realRoot` and was older than `maxAgeMs` before the sweep. */
function safeRmdir(dir: { path: string; mtimeMs: number }, realRoot: string, maxAgeMs: number, now: number): void {
  try {
    if (now - dir.mtimeMs <= maxAgeMs) return;
    if (!insideRealRoot(dirname(dir.path), realRoot)) return;
    const st = lstatSync(dir.path);
    if (st.isSymbolicLink() || !st.isDirectory()) return;
    rmdirSync(dir.path);
  } catch {}
}

/** Walk a scratch subtree (never following symlinks, bounded entry count), returning regular files and subdirectories. */
function collectTree(
  root: string,
  depth = 0,
  budget = { remaining: MAX_TREE_ENTRIES },
): { files: { path: string; size: number; mtimeMs: number }[]; dirs: { path: string; mtimeMs: number }[] } {
  const files: { path: string; size: number; mtimeMs: number }[] = [];
  const dirs: { path: string; mtimeMs: number }[] = [];
  if (depth > 12 || budget.remaining <= 0) return { files, dirs };
  let names: string[];
  try {
    const st = lstatSync(root);
    if (st.isSymbolicLink() || !st.isDirectory()) return { files, dirs };
    names = readdirSync(root);
  } catch {
    return { files, dirs };
  }
  for (const name of names) {
    if (budget.remaining <= 0) break;
    budget.remaining--;
    const full = join(root, name);
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isFile()) files.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
      else if (st.isDirectory()) {
        const sub = collectTree(full, depth + 1, budget);
        files.push(...sub.files);
        dirs.push(...sub.dirs, { path: full, mtimeMs: st.mtimeMs });
      }
    } catch {
      continue;
    }
  }
  return { files, dirs };
}

function sweepFiles(
  files: { path: string; size: number; mtimeMs: number }[],
  opts: { maxAgeMs: number; maxBytes?: number; minCapAgeMs: number; now: number; realRoot: string },
): { removed: number; freedBytes: number } {
  let removed = 0;
  let freedBytes = 0;
  const kept: typeof files = [];
  for (const f of files) {
    if (opts.now - f.mtimeMs > opts.maxAgeMs) {
      if (safeUnlink(f.path, opts.realRoot)) {
        removed++;
        freedBytes += f.size;
      }
    } else {
      kept.push(f);
    }
  }
  if (opts.maxBytes !== undefined) {
    let total = kept.reduce((acc, f) => acc + f.size, 0);
    if (total > opts.maxBytes) {
      kept.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const f of kept) {
        if (total <= opts.maxBytes) break;
        if (opts.now - f.mtimeMs < opts.minCapAgeMs) continue;
        if (safeUnlink(f.path, opts.realRoot)) {
          removed++;
          freedBytes += f.size;
          total -= f.size;
        }
      }
    }
  }
  return { removed, freedBytes };
}

/** Remove expired or excess spill files (and aged agent scratch tmp/cache under spill/). Skips symlinks. */
export function sweepSpillDir(
  spillDir: string,
  opts?: { maxAgeMs?: number; maxBytes?: number; minCapAgeMs?: number; tmpMaxAgeMs?: number; cacheMaxAgeMs?: number; cacheMaxBytes?: number; now?: number },
): { removed: number; freedBytes: number } {
  const maxAgeMs = opts?.maxAgeMs ?? DEFAULT_SPILL_MAX_AGE_MS;
  const maxBytes = opts?.maxBytes ?? DEFAULT_SPILL_MAX_BYTES;
  const minCapAgeMs = opts?.minCapAgeMs ?? DEFAULT_SPILL_CAP_MIN_AGE_MS;
  const now = opts?.now ?? Date.now();
  let names: string[];
  let realSpill: string;
  try {
    const dirSt = lstatSync(spillDir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return { removed: 0, freedBytes: 0 };
    realSpill = realpathSync(spillDir);
    names = readdirSync(spillDir);
  } catch {
    return { removed: 0, freedBytes: 0 };
  }
  const files: { path: string; size: number; mtimeMs: number }[] = [];
  for (const name of names) {
    if (!name.endsWith(".txt")) continue;
    const full = join(spillDir, name);
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      files.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
    } catch {
      continue;
    }
  }
  const main = sweepFiles(files, { maxAgeMs, maxBytes, minCapAgeMs, now, realRoot: realSpill });
  let removed = main.removed;
  let freedBytes = main.freedBytes;
  // Also bound the agent's scratch tmp/ and cache/ subdirs created by agentScratchEnv() inside spill/.
  for (const [sub, ageMs, byteCap] of [
    ["tmp", opts?.tmpMaxAgeMs ?? DEFAULT_SCRATCH_TMP_MAX_AGE_MS, undefined],
    ["cache", opts?.cacheMaxAgeMs ?? DEFAULT_SCRATCH_CACHE_MAX_AGE_MS, opts?.cacheMaxBytes ?? DEFAULT_SCRATCH_CACHE_MAX_BYTES],
  ] as const) {
    const subDir = join(spillDir, sub);
    let realSub: string;
    try {
      const subSt = lstatSync(subDir);
      if (subSt.isSymbolicLink() || !subSt.isDirectory()) continue;
      realSub = realpathSync(subDir);
      if (!realSub.startsWith(realSpill + "/")) continue;
    } catch {
      continue;
    }
    const tree = collectTree(subDir);
    if (!tree.files.length && !tree.dirs.length) continue;
    const r = sweepFiles(tree.files, { maxAgeMs: ageMs, maxBytes: byteCap, minCapAgeMs, now, realRoot: realSub });
    removed += r.removed;
    freedBytes += r.freedBytes;
    for (const d of tree.dirs) safeRmdir(d, realSub, ageMs, now);
  }
  return { removed, freedBytes };
}

export function capText(text: string, max: number, spillPath: string): string {
  if (text.length <= max) return text;
  const head = text.slice(0, Math.floor(max * 0.6));
  const tail = text.slice(-Math.floor(max * 0.3));
  const omitted = text.length - head.length - tail.length;
  return `${head}\n\n[… ${omitted.toLocaleString()} characters omitted to protect the context. Full output: ${spillPath} (read it with offset/limit, or grep it).]\n\n${tail}`;
}

export function resultBudget(spillDir: string, maxChars: number): InlineExtension {
  return {
    name: "carl-result-budget",
    factory: (pi: ExtensionAPI) => {
      pi.on("tool_result", (event: any) => {
        if (event.parentToolCallId) return undefined; // nested calls inside a codemode script never reach the model
        const texts = (event.content ?? []).filter((c: any) => c.type === "text");
        const total = texts.reduce((n: number, c: any) => n + c.text.length, 0);
        if (total <= maxChars) return undefined;
        mkdirSync(spillDir, { recursive: true, mode: 0o700 });
        const file = join(spillDir, `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}-${String(event.toolCallId).replace(/[^\w-]/g, "_").slice(0, 40)}.txt`);
        const full = texts.map((c: any) => c.text).join("\n");
        // The spill folder is agent-writable: create the file exclusively so a planted link is never followed.
        writeFileSync(file, full, { mode: 0o600, flag: "wx" });
        const images = (event.content ?? []).filter((c: any) => c.type !== "text");
        return { content: [{ type: "text", text: capText(full, maxChars, file) }, ...images], isError: event.isError };
      });
    },
  };
}
