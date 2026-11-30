import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = new URL("..", import.meta.url);
const rootPath = fileURLToPath(root);

export const VERSION: string = JSON.parse(readFileSync(new URL("package.json", root), "utf8")).version;

/** Fast git HEAD lookup without spawning git for standard checkouts; falls back to `git rev-parse --short HEAD`. */
function gitShortHead(): string | undefined {
  try {
    const head = readFileSync(join(rootPath, ".git", "HEAD"), "utf8").trim();
    if (/^[0-9a-f]{40}$/i.test(head)) return head.slice(0, 7);
    const m = head.match(/^ref:\s*(.+)$/);
    if (m) {
      const refName = m[1].trim();
      if (!refName || refName.startsWith("/") || refName.includes("..")) return undefined;
      try {
        const ref = readFileSync(join(rootPath, ".git", refName), "utf8").trim();
        if (/^[0-9a-f]{40}$/i.test(ref)) return ref.slice(0, 7);
      } catch {}
    }
  } catch {}
  return undefined;
}

/** Commit of the running code: COMMIT written by the release install, else the git checkout's HEAD, else "unknown". */
export const COMMIT: string = (() => {
  try {
    return readFileSync(new URL("COMMIT", root), "utf8").trim();
  } catch {}
  const fast = gitShortHead();
  if (fast) return fast;
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).trim();
  } catch {
    return "unknown";
  }
})();
