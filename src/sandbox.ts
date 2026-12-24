// The hard boundary under the pattern guard: every shell command runs inside a kernel sandbox (macOS Seatbelt)
// that keeps the agent out of Carl's own control plane and away from its secrets, however the command is written.
//
//   - no writes anywhere in CARL_HOME except the agent's working areas (workspace, memory, media, spill)
//   - no reads of credential files (CARL_HOME/.env, configured env files, Pi's auth.json, extra secret paths)
//   - no writes to anything else Carl runs or loads, no app launching (Apple Events, LaunchServices, launchd tools)
//   - the environment is an allowlist: Carl's secrets and keys exported in the operator's shell never reach it
//
// Everything else keeps the operator's normal permissions: Carl is an agent that does real work, not a toy box.
// Where Seatbelt is unavailable (Linux, Windows) the environment scrubbing still applies, and the gap is logged.
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import type { BashSpawnContext } from "./tool-types.ts";
import { type CarlConfig, secret as secret_ } from "./config.ts";
import { browserControlDirs } from "./post/key.ts";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

export function sandboxAvailable(): boolean {
  return process.platform === "darwin" && existsSync(SANDBOX_EXEC);
}

/** Seatbelt matches real paths (/var is /private/var on macOS): resolve the deepest existing ancestor. */
export function canonical(p: string): string {
  const known = resolved?.get(p);
  if (known !== undefined) return known;
  const real = canonicalNow(p);
  resolved?.set(p, real);
  return real;
}
/** Paths resolved while one profile is written: it names the same folders hundreds of times. */
let resolved: Map<string, string> | undefined;

function canonicalNow(p: string): string {
  let head = resolve(p);
  try { return realpathSync(head); } catch {}
  const tail: string[] = [];
  while (head !== "/" && !existsSync(head)) {
    tail.unshift(basename(head));
    head = dirname(head);
  }
  try { head = realpathSync(head); } catch {}
  return tail.length ? join(head, ...tail) : head;
}

const sbQuote = (p: string) => `"${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const sbString = (p: string) => sbQuote(canonical(p));
/** Literal rules for a path that may itself be a symlink: the link (folder resolved, last step not) and its target. */
const sbLiterals = (p: string) => [...new Set([join(canonical(dirname(p)), basename(p)), canonical(p)])].map((x) => `(literal ${sbQuote(x)})`).join(" ");

export function writablePaths(cfg: CarlConfig): string[] {
  return [cfg.workspace, join(cfg.home, "memory"), join(cfg.home, "media"), join(cfg.home, "spill")];
}

/**
 * Scratch space: devices and the agent's own temp and cache folders under spill/. The shared temp folders and
 * caches (/tmp, the user temp dir, ~/.npm) stay closed: other programs read and run what is there.
 */
export function scratchPaths(): string[] {
  return ["/dev"];
}

/** The agent's own temp and cache folders (inside spill, so already writable), handed to tools through the env. */
export function agentScratchEnv(cfg: CarlConfig): Record<string, string> {
  const base = join(cfg.home, "spill");
  const dirs = { TMPDIR: join(base, "tmp"), XDG_CACHE_HOME: join(base, "cache"), npm_config_cache: join(base, "cache", "npm"), PIP_CACHE_DIR: join(base, "cache", "pip") };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true, mode: 0o700 });
  return dirs;
}

/** Well-known credential stores of the operator's tools: unreadable to the agent (read-denied subpaths). */
export function credentialStores(cfg: CarlConfig): string[] {
  const h = homedir();
  const claudeDirs = [join(h, ".claude"), ...cfg.claude.configDirs];
  return [
    join(h, ".ssh"), join(h, ".aws"), join(h, ".gnupg"), join(h, ".netrc"), join(h, ".npmrc"), join(h, ".pypirc"),
    join(h, ".docker", "config.json"), join(h, ".kube"), join(h, ".config", "gh"), join(h, ".config", "gcloud"),
    join(h, ".codex", "auth.json"), join(h, ".git-credentials"), join(h, "Library", "Keychains"),
    join(h, ".config", "cloudflare"), join(h, "Library", "Preferences", "cloudflare"), join(h, "Library", "Preferences", ".wrangler"),
    ...claudeDirs.map((d) => join(d, ".credentials.json")),
  ];
}

export function secretFiles(cfg: CarlConfig): string[] {
  return [
    join(cfg.home, ".env"), join(cfg.agentDir, "auth.json"), join(cfg.agentDir, "mcp-auth.json"), join(cfg.home, "engine", "mcp-auth.json"), ...cfg.envFiles,
    ...(cfg.ultraterm ? [join(cfg.ultraterm.home, ".env"), join(cfg.ultraterm.home, "auth.json"),
      // Files the operator names (ultraterm.secretFiles), such as a control server's local HTTP token.
      ...cfg.ultraterm.secretFiles] : []),
  ];
}

/**
 * Folders (not single files) the agent may not read: the browser relay's control socket, token and CLI runtime (post.browser)
 * whenever posting is configured. With them a sandboxed command could drive the operator's signed-in browser and post
 * straight past the approval gate. Posting runs from the gateway, which is not sandboxed; the agent's own browser, if it has
 * one through a trusted MCP server, is not affected.
 */
export function secretDirs(cfg: CarlConfig): string[] {
  return browserControlDirs(cfg.post.browser);
}

/** Do the relay denies apply? Whenever any post.browser setting is present (accounts or not), or posting accounts exist. */
export function browserConfigured(cfg: CarlConfig): boolean {
  const b = cfg.post.browser;
  return !!(Object.keys(cfg.post.accounts).length || b.controlDirs.length || b.descriptors.length || b.descriptorEnv.length || b.runtimeEnv.length || b.socketPattern || b.commandPattern);
}

/** Unix sockets of programs that run commands outside the sandbox on request (tmux servers, Docker). */
function controlSockets(cfg: CarlConfig): string[] {
  const uid = process.getuid?.() ?? 0;
  const out = [join(homedir(), ".ultraterm"), `/private/tmp/tmux-${uid}`, join(homedir(), ".colima"), join(homedir(), ".docker", "run"), "/private/var/run/docker.sock"];
  for (const sock of [process.env.TMUX?.split(",")[0], process.env.ULTRATERM_TMUX_SOCKET]) if (sock) out.push(dirname(sock));
  if (cfg.ultraterm) out.push(cfg.ultraterm.home);
  out.push(...secretDirs(cfg));
  return out;
}

/**
 * Every folder above a path (not "/"), both as written and as resolved: renaming any of them, or swapping a
 * symlinked folder on the way, would move the path somewhere unprotected.
 */
export function ancestors(p: string): string[] {
  const out = new Set<string>();
  for (let d = dirname(resolve(p)); d !== "/"; d = dirname(d)) out.add(d);
  for (let d = canonical(dirname(p)); d !== "/"; d = dirname(d)) out.add(d);
  return [...out];
}

/**
 * A program Carl starts by path: the path itself, every symlink hop to the real file, and the folders above each,
 * so none of them can be replaced or moved aside.
 */
export function executableChain(p: string): string[] {
  const out = new Set<string>();
  let cur = resolve(p);
  for (let hop = 0; hop < 16; hop++) {
    out.add(cur);
    for (const a of ancestors(cur)) out.add(a);
    let st;
    try { st = lstatSync(cur); } catch { break; }
    if (!st.isSymbolicLink()) break;
    cur = resolve(dirname(cur), readlinkSync(cur));
  }
  return [...out];
}

/** Environment names a sandboxed command may inherit from Carl (plus the operator's shellEnv list). */
const ENV_ALLOW = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "TERM_PROGRAM", "COLORTERM", "LANG", "TZ", "TMPDIR",
  "PWD", "EDITOR", "VISUAL", "PAGER", "CARL_HOME", "NO_COLOR", "FORCE_COLOR", "DO_NOT_TRACK"]);
const ENV_ALLOW_PREFIX = ["LC_", "XDG_", "HOMEBREW_", "ULTRATERM_"];
const ENV_ALLOW_NETWORK = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE"];
for (const n of ENV_ALLOW_NETWORK) ENV_ALLOW.add(n);
/** Names that look like credentials never pass on a prefix match (HOMEBREW_GITHUB_API_TOKEN, say); only shellEnv admits them. */
export const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSW|AUTH|CRED|COOKIE|SESSION)/i;
/** Names that really hold credentials (for the startup warning; SECRET_NAME is deliberately broader for dropping). */
export const CREDENTIAL_NAME = /(API_KEY|_KEY|_TOKEN|_SECRET|PASSWORD|PASSWD|CREDENTIALS?)(_[A-Z0-9]+)?$/;

/** The PATH the operator's shell had: the agent's commands keep it, while Carl's own children use a trusted one. */
let agentPath: string | undefined;
/** Carefully kept across an in-place restart (`carl update` re-executes with Carl's environment, whose PATH is the trusted one). */
const OPERATOR_PATH_ENV = "CARL_OPERATOR_PATH";

/**
 * Give Carl's unsandboxed children (Claude Code, UltraTerm helpers, UltraCompress) a PATH made only of folders the
 * agent cannot write: a private bin folder of links to programs resolved once now, UltraTerm's helper folder and the
 * system folders. Returns the resolved programs so their link chains can be pinned.
 *
 * Every link points at the program's real file, resolved before the folder is rebuilt: a program found through the
 * folder itself (a restart that inherited the trusted PATH) would otherwise be linked to itself and vanish. The
 * operator's PATH is kept in CARL_OPERATOR_PATH so a restart in place starts from it, never from the trusted one.
 */
export function adoptTrustedPath(binDir: string, programs: Record<string, string | undefined>, extraDirs: string[] = []): Record<string, string> {
  // Recomputed on every call: CARL_OPERATOR_PATH (set below) keeps a later call from reading the trusted PATH.
  agentPath = operatorPathFrom(process.env, binDir);
  const found: Record<string, string> = {}, target: Record<string, string> = {};
  for (const [name, given] of Object.entries(programs)) {
    const candidates = given ? [given] : agentPath.split(delimiter).filter(Boolean).map((d) => join(d, name));
    for (const candidate of candidates) {
      try { target[name] = realpathSync(candidate); found[name] = candidate; break; } catch { /* missing or a broken link: try the next */ }
    }
  }
  rmSync(binDir, { recursive: true, force: true });
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  for (const [name, path] of Object.entries(target)) symlinkSync(path, join(binDir, name));
  process.env[OPERATOR_PATH_ENV] = agentPath;
  process.env.PATH = [binDir, ...extraDirs, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter);
  return found;
}

/** The operator's PATH: the one a restart in place carried over, else this process's, without Carl's own bin folder. */
export function operatorPathFrom(env: NodeJS.ProcessEnv, binDir: string): string {
  const path = env[OPERATOR_PATH_ENV] || env.PATH || "";
  return path.split(delimiter).filter((d) => d && d !== binDir).join(delimiter);
}

/** The operator's PATH (Carl's own PATH once adoptTrustedPath ran is the trusted one). */
export function operatorPath(): string {
  return agentPath ?? process.env[OPERATOR_PATH_ENV] ?? process.env.PATH ?? "";
}

/** Folders of the operator's PATH (where a planted `node` would win at Carl's next start). */
export function operatorPathDirs(): string[] {
  return operatorPath().split(delimiter).filter((d) => d.startsWith("/"));
}

/** The environment for anything the agent can influence: allowlisted names only, so no key reaches it by accident. */
export function cleanEnv(cfg: CarlConfig, env: NodeJS.ProcessEnv = process.env, keep: Record<string, string> = {}): Record<string, string> {
  return { ...allowedEnv(cfg, env), ...agentScratchEnv(cfg), ...keep };
}

/**
 * The environment of a command schedule the operator runs outside the sandbox: the same allowlist, without the agent's own
 * package caches. The redirects exist because the sandbox closes the shared caches. Outside it they only change how the
 * operator's tools behave (a deploy script refused an inherited npm_config_cache) and hand them a cache the agent can write.
 */
export function operatorJobEnv(cfg: CarlConfig, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return { ...allowedEnv(cfg, env), TMPDIR: agentScratchEnv(cfg).TMPDIR };
}

function allowedEnv(cfg: CarlConfig, env: NodeJS.ProcessEnv): Record<string, string> {
  const secret = new Set(secretEnvNames(cfg));
  const extra = new Set(cfg.shellEnv);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || secret.has(k)) continue;
    if (extra.has(k) || ENV_ALLOW.has(k) || (ENV_ALLOW_PREFIX.some((p) => k.startsWith(p)) && !SECRET_NAME.test(k))) out[k] = v;
  }
  // Names the operator chose to hand the agent may live in the env files rather than Carl's environment.
  for (const k of extra) if (out[k] === undefined && !secret.has(k)) { const v = secret_(cfg.home, k, cfg.envFiles); if (v !== undefined) out[k] = v; }
  out.PATH = operatorPath();
  return out;
}

/** Read a file Carl did not create safely: refuses a symlink at the last step and anything but a plain file. */
export function readNoFollow(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${path} is not a regular file`);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** Read a file inside the sandbox (for files in the agent's areas that Carl itself loads): links resolve as the agent's would. */
export function readSandboxed(profile: string, path: string, maxBytes = 1 << 20): string {
  const r = spawnSync(SANDBOX_EXEC, ["-f", profile, "/bin/cat", path], { maxBuffer: maxBytes, timeout: 3_000, env: { PATH: "/usr/bin:/bin" } });
  if (r.error) throw new Error(`cannot read ${path}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`cannot read ${path}: ${String(r.stderr).trim() || `exit ${r.status}`}`);
  return String(r.stdout);
}

/** Read bounded binary data under the shell profile, or directly when no profile is available. */
export function readSandboxedBytes(profile: string | undefined, path: string, maxBytes: number): Buffer {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error("invalid file size limit");
  const tooLarge = () => new Error(`file ${path} exceeds ${maxBytes} byte limit`);
  if (profile) {
    const r = spawnSync(SANDBOX_EXEC, ["-f", profile, "/bin/cat", path], { maxBuffer: Math.max(maxBytes + 1, 65536), timeout: 3_000, env: { PATH: "/usr/bin:/bin" } });
    if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS" || r.stdout?.length > maxBytes) throw tooLarge();
    if (r.error) throw new Error(`cannot read ${path}: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`cannot read ${path}: ${String(r.stderr).trim() || `exit ${r.status}`}`);
    return r.stdout;
  }
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    if (!fstatSync(fd).isFile()) throw new Error("not a regular file");
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= maxBytes) {
      const chunk = Buffer.allocUnsafe(Math.min(65536, maxBytes + 1 - total));
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (!n) break;
      total += n;
      if (total > maxBytes) throw tooLarge();
      chunks.push(chunk.subarray(0, n));
    }
    return Buffer.concat(chunks, total);
  } catch (e) {
    if ((e as Error).message === `file ${path} exceeds ${maxBytes} byte limit`) throw e;
    throw new Error(`cannot read ${path}: ${(e as Error).message}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** argv that runs a program under the profile (or as-is where Seatbelt is unavailable). */
export function sandboxArgv(profile: string | undefined, argv: string[]): string[] {
  return profile ? [SANDBOX_EXEC, "-f", profile, ...argv] : argv;
}

/** Programs that hand work to processes outside the sandbox (apps, launchd, cron). */
export const NO_EXEC = ["/usr/bin/osascript", "/usr/bin/open", "/bin/launchctl", "/usr/bin/crontab", "/usr/bin/at", "/usr/bin/batch",
  "/usr/bin/automator", "/usr/bin/shortcuts", "/usr/bin/sudo", "/usr/bin/su", "/usr/bin/login"];

const LAUNCH_SERVICES = ["com.apple.coreservices.launchservicesd", "com.apple.coreservices.quarantine-resolver", "com.apple.lsd.mapdb",
  "com.apple.lsd.modifydb", "com.apple.lsd.open"];

export interface ProfileInput {
  /** Files and directories Carl executes or loads (written only by the operator). */
  controlPlane: string[];
  /** Exact paths that must not be replaced or moved (program links and the folders above them). */
  pinned?: string[];
  /** Loopback ports of Carl's own API. */
  apiPorts: number[];
}

/** Seatbelt profile text. Later rules win, so the working areas are re-allowed after CARL_HOME is denied. */
export function buildProfile(cfg: CarlConfig, input: ProfileInput = { controlPlane: [], apiPorts: [] }): string {
  resolved = new Map();
  try { return profileText(cfg, input); } finally { resolved = undefined; }
}

function profileText(cfg: CarlConfig, input: ProfileInput): string {
  const secrets = secretFiles(cfg);
  const startup = [".zshrc", ".zshenv", ".zprofile", ".zlogin", ".zlogout", ".bashrc", ".bash_profile", ".bash_login", ".bash_logout", ".profile"].map((f) => join(homedir(), f));
  // The working areas stay writable inside, but cannot themselves be renamed or swapped for a symlink.
  const roots = writablePaths(cfg);
  // Folders above protected paths cannot be renamed either (that would swap in a folder the agent wrote).
  const pinned = [...new Set([...roots, ...roots.flatMap(ancestors), ...(input.pinned ?? []), ...input.controlPlane.flatMap(ancestors)])];
  const lines = [
    "(version 1)",
    "(allow default)",
    // Writes go only to the working areas, scratch space and folders the operator adds; everything else (Carl's own
    // files, programs on PATH, shell startup files, other projects) is read-only to the agent.
    "(deny file-write*)",
    `(allow file-write* ${[...scratchPaths(), ...cfg.agentWritable].map((p) => `(subpath ${sbString(p)})`).join(" ")})`,
    // CARL_HOME stays closed even when it sits inside one of those folders; then its working areas open again.
    `(deny file-write* (subpath ${sbString(cfg.home)}))`,
    `(allow file-write* ${writablePaths(cfg).map((p) => `(subpath ${sbString(p)})`).join(" ")})`,
    // Code Carl itself runs or loads, wherever it lives; the workspace never holds agent extensions.
    `(deny file-write* (subpath ${sbString(join(cfg.workspace, ".pi"))}) ${input.controlPlane.map((p) => `(subpath ${sbString(p)})`).join(" ")})`,
    // A protected path that is itself a link: the link cannot be repointed either.
    ...(input.controlPlane.length ? [`(deny file-write* ${input.controlPlane.map(sbLiterals).join(" ")})`] : []),
    `(deny file-write* ${startup.map(sbLiterals).join(" ")})`,
    `(deny file-write* ${pinned.map(sbLiterals).join(" ")})`,
    `(deny file-write* (subpath ${sbString(join(homedir(), "Library", "LaunchAgents"))}) (subpath "/Library/LaunchAgents") (subpath "/Library/LaunchDaemons"))`,
    // UltraTerm's bot folder holds the old gateway's secrets, config and backups: closed, except its scripts
    // (speech-to-text runs from there inside the sandbox). Before the secret denies, so those still win.
    ...(cfg.ultraterm ? [`(deny file-read* (subpath ${sbString(cfg.ultraterm.home)}))`, `(allow file-read* (subpath ${sbString(join(cfg.ultraterm.home, "scripts"))}))`] : []),
    // Secrets: unreadable, and neither they nor any folder above them can be moved somewhere readable.
    `(deny file-read* ${secrets.map((p) => `(literal ${sbString(p)})`).join(" ")})`,
    ...(secretDirs(cfg).length ? [`(deny file-read* ${secretDirs(cfg).map((p) => `(subpath ${sbString(p)})`).join(" ")})`] : []),
    `(deny file-write* ${[...secrets, ...secrets.flatMap(ancestors)].map(sbLiterals).join(" ")})`,
    `(deny process-exec ${NO_EXEC.map((p) => `(literal ${sbString(p)})`).join(" ")})`,
    "(deny appleevent-send)",
    // No signals to processes outside this command (Carl itself, the operator's programs); its own children are fine.
    "(deny signal)",
    "(allow signal (target same-sandbox))",
    `(deny network-outbound ${controlSockets(cfg).map((p) => `(remote unix-socket (subpath ${sbString(p)}))`).join(" ")})`,
    // ...and their socket folders cannot be changed (a socket swapped for the agent's own would answer real clients).
    `(deny file-write* ${controlSockets(cfg).map((p) => `(subpath ${sbString(p)})`).join(" ")})`,
    // LaunchServices starts apps (and their helpers) outside the sandbox; the Keychain holds the operator's
    // credentials (HTTPS certificate checks use trustd, which stays reachable).
    `(deny mach-lookup ${[...LAUNCH_SERVICES, "com.apple.SecurityServer", "com.apple.securityd.xpc"].map((n) => `(global-name "${n}")`).join(" ")})`,
    // The operator's SSH agents (their keys reach every server the operator can log in to): launchd's, GnuPG's
    // and app agents such as 1Password's. The Keychain files themselves are unreadable too.
    ...[`#"^(/private)?/(var/run|tmp)/com\\.apple\\.launchd\\.[^/]+/Listeners$"`, `#"/ssh-[^/]+/agent\\.[0-9]+$"`, `#"(ssh|agent)[^/]*\\.sock$"`]
      .map((re) => `(deny network-outbound (remote unix-socket (path-regex ${re})))`),
    // The browser relay's control socket (post.browser.socketPattern), wherever its runtime lives: refused by name, so a descriptor
    // that points somewhere new, or a copy of the socket, gains nothing. Whenever post.browser is set, with or without accounts.
    ...(browserConfigured(cfg) ? [
      ...(cfg.post.browser.socketPattern ? [`(deny network-outbound (remote unix-socket (path-regex #"${cfg.post.browser.socketPattern.replace(/"/g, '\\"')}")))`] : []),
      `(deny network-outbound (remote ip "localhost:9222"))`] : []),
    ...["/.gnupg", "/.ssh", "/Library/Group Containers", "/Library/Containers", "/.orbstack", "/.local/share/containers", "/.lima", "/.rd"]
      .map((d) => `(deny network-outbound (remote unix-socket (subpath ${sbString(homedir() + d)})))`),
    `(deny file-read* ${credentialStores(cfg).map((p) => `(subpath ${sbString(p)})`).join(" ")})`,
    // ...and cannot be changed or moved aside either (matters when agentWritable covers the home folder).
    `(deny file-write* ${credentialStores(cfg).map((p) => `(subpath ${sbString(p)})`).join(" ")} ${[...credentialStores(cfg), ...credentialStores(cfg).flatMap(ancestors)].map(sbLiterals).join(" ")})`,
    ...(input.apiPorts.length ? [`(deny network-outbound ${input.apiPorts.map((p) => `(remote ip "*:${p}")`).join(" ")})`] : []),
  ];
  return lines.join("\n") + "\n";
}

/** Names of environment variables that hold Carl's own secrets. */
export function secretEnvNames(cfg: CarlConfig): string[] {
  return [
    cfg.telegram.tokenEnv, cfg.api.keyEnv, cfg.slack.appTokenEnv, cfg.slack.botTokenEnv, cfg.discord.tokenEnv,
    ...Object.values(cfg.hooks).map((h) => h.secretEnv).filter((x): x is string => !!x),
    "CARL_API_KEY", "TELEGRAM_BOT_TOKEN", "API_SERVER_KEY",
  ];
}

const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The bash tool's spawn hook: allowlisted environment, then (on macOS) run the command inside the profile. */
export function sandboxSpawnHook(cfg: CarlConfig, profilePath: string | undefined): (ctx: BashSpawnContext) => BashSpawnContext {
  return (ctx) => {
    // Variables set for this command alone are kept; everything inherited from Carl goes through the allowlist.
    // PATH is the operator's, not Carl's own trusted one.
    const own = Object.fromEntries(Object.entries(ctx.env ?? {}).filter(([k, v]) => k !== "PATH" && v !== undefined && process.env[k] !== v && !secretEnvNames(cfg).includes(k))) as Record<string, string>;
    const env = cleanEnv(cfg, ctx.env, own);
    if (!profilePath) return { ...ctx, env };
    return { ...ctx, env, command: `exec ${SANDBOX_EXEC} -f ${shQuote(profilePath)} /bin/bash -c ${shQuote(ctx.command)}` };
  };
}

/** Write the profile into CARL_HOME/state (itself write-protected from the agent) and return its path. */
export function installProfile(cfg: CarlConfig, input: ProfileInput, path = join(cfg.home, "state", "sandbox.sb")): string | undefined {
  if (!sandboxAvailable()) return undefined;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, buildProfile(cfg, input), { mode: 0o600 });
  return path;
}

/**
 * Wrap an MCP stdio server so it runs under the same profile with only its own configured environment plus the
 * allowlist. `env -i` makes that hold however the MCP client merges environments.
 */
export function sandboxMcpServer(cfg: CarlConfig, profile: string | undefined, server: { command: string; args?: string[]; env?: Record<string, string>; cwd?: string }) {
  const env = cleanEnv(cfg, process.env, server.env ?? {});
  const argv = ["/usr/bin/env", "-i", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), ...sandboxArgv(profile, [server.command, ...(server.args ?? [])])];
  return { ...server, command: argv[0], args: argv.slice(1), env };
}
