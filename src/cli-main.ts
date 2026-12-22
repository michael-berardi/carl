// carl <command>: gateway | setup | update | init | status | doctor | ask | send | reflect | schedules
import "./privacy.ts"; // first: private defaults before any SDK module loads
import { shutdownHardTimeoutMs } from "./shutdown.ts";
import { createUpdateRestart } from "./update-restart.ts";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { execFile, spawnSync } from "node:child_process";
import { carlHome, ConfigError, ensureHome, loadConfig, mcpFile, secret } from "./config.ts";
import { Log } from "./log.ts";
import { COMMIT, VERSION } from "./version.ts";
import type { Job } from "./scheduler.ts";
import { GATEWAY_OPTIONS, ASK_OPTIONS, SEND_OPTIONS, USAGE, distance } from "./cli-help.ts";

const HELP = `carl ${VERSION}: the minimal bot gateway

  carl gateway [--verbose]          run the gateway (channels, API, webhooks, schedules)
  carl setup                        interactive first-time setup
  carl update [--check|--skip|--auto on|off|status|--rollback]
                                    check, install, skip or configure a release
  carl init                         create CARL_HOME (${carlHome()}) with a starter carl.json
  carl status [--json]              the running gateway's status
  carl doctor                       check config, model, credentials and channels
  carl ask [-c key] <text>          one turn without channels (default conversation cli:default)
  carl send -t telegram:<chat> [--json] <text>
                                    send a message (Hermes-compatible output with --json)
  carl ask-post <id>                post an ask's questions to its chat (asks module; CARL_HOME/asks/<id>.json)
  carl reflect                      run the individuation pass once and print it
  carl reflect --pending            list adopted procedures and proposals waiting for you
  carl reflect --approve <id>       approve a queued proposal into a standing procedure
  carl reflect --decline <id> [why] decline a queued proposal so it is not asked again
  carl reflect --revert <id>        undo a procedure the pass adopted
  carl schedules [audit [--days N] [--json]]
                                    list schedules, or flag the wasteful ones
  carl post <command>               draft posts: dry-run, now, schedule, approve, record-live, status (carl post help)
  carl prompt [--full]              the system prompt and tools a new conversation gets, with sizes
  carl app [--install]              open the web app in its own window; --install adds Carl.app (macOS)
  carl login [provider] [--api-key] list model providers, or sign in to one (Claude: claude auth login)
  carl logout <provider>            remove a provider's stored credentials
  carl version                      show the version

Environment: CARL_HOME (default ~/.carl).`;

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return 0;
    case "--version":
    case "version":
      console.log(`${VERSION} (${COMMIT})`);
      return 0;
    case "gateway":
      return gateway(rest);
    case "init":
      if (process.stdin.isTTY && process.stdout.isTTY) return (await import("./setup.ts")).setup({ init, doctor });
      return init();
    case "setup":
      return (await import("./setup.ts")).setup({ init, doctor });
    case "update":
      return (await import("./update.ts")).updateCommand(rest);
    case "status":
      return status(rest);
    case "doctor":
      return doctor();
    case "ask":
      return ask(rest);
    case "send":
      return send(rest);
    case "ask-post":
      return askPost(rest);
    case "reflect":
      return reflect(rest);
    case "schedules":
      return schedules(rest);
    case "post":
      return (await import("./post/cli.ts")).postCommand(rest);
    case "prompt":
      return prompt(rest);
    case "app":
      return app(rest);
    case "login":
      return (await import("./login.ts")).login(loadConfig(), rest);
    case "logout":
      return (await import("./login.ts")).logout(loadConfig(), rest);
  }
  const closest = Object.keys(USAGE).map((name) => ({ name, d: distance(cmd!, name) })).sort((a, b) => a.d - b.d).slice(0, 3).map((x) => x.name);
  console.error(`carl: unknown command "${cmd}". Did you mean ${closest.join(", ")}?\n\n${HELP}`);
  return 64;
}


async function gateway(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: GATEWAY_OPTIONS });
  const [{ Gateway }, { loadPlugins }] = await Promise.all([import("./gateway.ts"), import("./plugins.ts")]);
  const cfg = loadConfig();
  const gw = new Gateway(cfg, { verbose: values.verbose });
  for (const plugin of await loadPlugins(cfg)) gw.use(plugin);
  // One gateway, many agents: each home listed in `agents` runs here as its own Gateway (own bot, persona, schedules, API port).
  // The first is the lead: it updates the process, owns its working directory and answers signals for all of them.
  const gateways: InstanceType<typeof Gateway>[] = [gw];
  for (const home of cfg.agents) {
    // A broken extra agent is logged and left out; it never keeps the lead agent from starting.
    try {
      const extra = loadConfig(home);
      if (gateways.some((g) => g.cfg.home === extra.home)) throw new ConfigError(`${home} is listed twice or is the lead agent's own home`);
      const other = new Gateway(extra, { verbose: values.verbose, secondary: true });
      for (const plugin of await loadPlugins(extra, { secondary: true })) other.use(plugin);
      gateways.push(other);
    } catch (e) {
      gw.log.error("agent not loaded; the gateway runs without it", { home, error: (e as Error).message });
    }
  }
  const maxStopGrace = () => Math.max(...gateways.map((g) => g.scheduler.maxStopGraceMs()));
  const stopAll = async (reason: string) => {
    await Promise.all(gateways.map((g) => g.stop(reason).catch((e) => console.error(`carl: stop failed (${g.cfg.name}): ${(e as Error).message}`))));
  };
  const exitCode = () => Math.max(...gateways.map((g) => g.exitCode));
  let exiting = false;
  const shutdown = async (signal: string) => {
    if (exiting) return;
    exiting = true;
    const hard = setTimeout(() => process.exit(exitCode() || 1), shutdownHardTimeoutMs(maxStopGrace()));
    hard.unref();
    await stopAll(signal);
    process.exit(exitCode());
  };
  // SIGUSR2 (sent by `carl update` and /update): restart on the installed code once nothing is running in any agent. The process
  // re-executes its launcher in place, so the pid a supervisor watches stays the same; failing that, it exits 75 to be restarted.
  // A restart that is still waiting for running work past the wait limit is deferred, never forced: active runs are not killed.
  const updateRestart = createUpdateRestart({
    log: gw.log,
    busy: () => ({
      chats: gateways.reduce((n, g) => n + g.brain.busyCount(), 0),
      // Only non-resumable schedules (such as live social posts) hold an update restart;
      // resumable command/builtin schedules are cleanly paused with stopGraceSeconds and resumed after restart.
      schedules: gateways.reduce((n, g) => n + g.scheduler.blockingCount(), 0),
    }),
    // Without the drain, back-to-back schedules keep the gateway busy and the restart never happens.
    drain: () => { for (const g of gateways) g.scheduler.drain(); },
    undrain: () => { for (const g of gateways) g.scheduler.undrain(); },
    restart: async () => {
      if (exiting) return;
      exiting = true;
      // Same ceiling as a normal shutdown: a wedged turn or open stream cannot keep the old version running.
      setTimeout(() => process.exit(75), shutdownHardTimeoutMs(maxStopGrace())).unref();
      await stopAll("restart for an update");
      const entry = process.env.CARL_ENTRY;
      try {
        if (entry && existsSync(entry)) process.execve!("/bin/sh", ["/bin/sh", entry, "gateway", ...args], process.env);
      } catch (e) {
        console.error(`carl: cannot re-execute ${entry}: ${(e as Error).message}`);
      }
      process.exit(75);
    },
  });
  for (const g of gateways) g.requestUpdateRestart = () => updateRestart.request();
  process.on("SIGUSR2", () => {
    if (exiting) return;
    updateRestart.request();
  });
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGHUP", () => void shutdown("SIGHUP"));
  process.on("unhandledRejection", (e) => gw.log.error("unhandled rejection", { error: (e as Error)?.stack ?? String(e) }));
  process.on("uncaughtException", (e) => {
    // State may be inconsistent: record why, then exit so the supervisor restarts a clean process.
    gw.log.error("uncaught exception; exiting for a clean restart", { error: e.stack ?? String(e) });
    gw.exitCode = 70;
    void shutdown("uncaught exception");
  });
  try {
    await gw.start();
  } catch (e) {
    gw.log.error("carl failed to start", { error: (e as Error).message });
    await stopAll(`startup failed: ${(e as Error).message}`);
    return 78;
  }
  if (exiting) await new Promise(() => {}); // stopped while waiting for the network: shutdown() ends the process
  gateways[0].log.info("agents", { hosted: gateways.map((g) => g.cfg.name) });
  // An extra agent that cannot start is logged and left out; it never takes the lead agent down with it.
  for (const other of gateways.slice(1)) {
    other.updates = gw.updates;
    try {
      await other.start();
    } catch (e) {
      other.log.error("agent failed to start; the gateway keeps running without it", { error: (e as Error).message });
      await other.stop(`startup failed: ${(e as Error).message}`).catch(() => {});
    }
  }
  await new Promise(() => {}); // run until a signal
  return 0;
}

async function init(): Promise<number> {
  const home = carlHome();
  const file = join(home, "carl.json");
  if (existsSync(file)) {
    console.log(`${file} already exists; nothing changed.`);
    return 0;
  }
  const { Psyche } = await import("./psyche.ts");
  const cfg = loadConfig(home);
  ensureHome(cfg);
  new Psyche(home).seed();
  writeFileSync(
    file,
    JSON.stringify(
      {
        name: "Carl",
        model: "",
        fallbackModels: [],
        meteredFallbackModels: [],
        thinking: "medium",
        contextBudget: 96000,
        tools: ["read", "bash"],
        telegram: { enabled: true, allowFrom: [], homeChat: null, tokenEnv: "TELEGRAM_BOT_TOKEN" },
        api: { enabled: true, port: 8642, keyEnv: "CARL_API_KEY" },
        contextFiles: [],
        skills: [],
        extensions: [],
      },
      null,
      2,
    ).replace('"homeChat": null', '"homeChat": 0') + "\n",
    { mode: 0o600 },
  );
  console.log(`Created ${home}.
Next:
  1. Put TELEGRAM_BOT_TOKEN and CARL_API_KEY (16+ chars) in ${join(home, ".env")} (mode 600).
  2. Add your Telegram user id to telegram.allowFrom and telegram.homeChat in ${file}.
  3. Choose your model: sign in with \`carl login <provider>\` (\`carl login\` lists providers; for Claude, install Claude
     Code and run \`claude auth login\`), then set "model": "provider/model" in ${file}, and optionally
     "fallbackModels" (tried in order when the model cannot answer).
  3b. Recommended: plan first, pay-per-use last. A subscription plan stops answering when it is used up, so end the chain
     with a pay-per-use model, list it in "meteredFallbackModels", and sign in with \`carl login <provider> --api-key\`.
     For example: "fallbackModels": ["provider-a/plan-model", "provider-b/metered-model"],
     "meteredFallbackModels": ["provider-b/metered-model"].
  4. Edit ${join(home, "psyche", "persona.md")} and self.md, then run \`carl doctor\` and \`carl gateway\`.`);
  return 0;
}

async function status(args: string[]): Promise<number> {
  const cfg = loadConfig();
  const file = join(cfg.home, "state", "status.json");
  if (!existsSync(file)) {
    console.log("Carl has not run on this home yet.");
    return 3;
  }
  const s = JSON.parse(readFileSync(file, "utf8"));
  let alive = false;
  try {
    process.kill(s.pid, 0);
    alive = true;
  } catch {}
  if (args.includes("--json")) {
    console.log(JSON.stringify({ ...s, alive }, null, 2));
  } else {
    const age = Math.round((Date.now() - Date.parse(s.updatedAt)) / 1000);
    console.log(`${alive && s.state === "running" ? "running" : "not running"} (pid ${s.pid}, updated ${age}s ago)
model ${s.model} · runs ${s.activeRuns} · conversations ${s.conversations}
telegram ${s.telegram?.state}${s.telegram?.error ? ` (${s.telegram.error})` : ""} · api ${s.api?.state}${s.api?.port ? ` :${s.api.port}` : ""}`);
    const { availableUpdate } = await import("./update.ts");
    const next = availableUpdate(cfg.home);
    if (next) console.log(`update available: ${next} (you run ${s.version}); install with carl update`);
  }
  return alive && s.state === "running" ? 0 : 3;
}

async function doctor(): Promise<number> {
  let failed = 0;
  // Most checks wait for a network or another program: they all start at once, and are printed in the order written here.
  const lines: (string | Promise<string>)[] = [];
  const say = (line: string) => { lines.push(line); };
  const print = async () => { for (let line; (line = lines.shift()) !== undefined;) console.log(await line); };
  // A fallback's login is reported but does not fail the check; the primary model's login must work.
  const check = async (name: string, fn: () => Promise<string> | string, soft = false) => {
    const line = (async () => {
      try {
        return `ok    ${name}: ${await fn()}`;
      } catch (e) {
        if (!soft) failed++;
        return `${soft ? "warn " : "FAIL "} ${name}: ${(e as Error).message}`;
      }
    })();
    lines.push(line);
    await line;
  };
  let cfg: ReturnType<typeof loadConfig> | undefined;
  await check("config", () => {
    cfg = loadConfig();
    return `${cfg.home}/carl.json`;
  });
  await print();
  if (!cfg) return 1;
  const c = cfg;
  const [{ Brain }, { Psyche }, { TelegramApi }, { resolveClaude }, { probeProvider }, { checkLocalModel, LOCAL_PROVIDER }] = await Promise.all([
    import("./brain.ts"),
    import("./psyche.ts"),
    import("./channels/telegram-api.ts"),
    import("./providers/claude-code.ts"),
    import("./login.ts"),
    import("./local-check.ts"),
  ]);
  const log = new Log(undefined);
  const brain = new Brain(c, new Psyche(c.home, c.learning), log, () => []);
  await check("model", async () => {
    await brain.init();
    const m = brain.model(c.model);
    return `${c.model} (window ${m.contextWindow.toLocaleString()} tokens; Carl compacts at ${Math.min(c.contextBudget, m.contextWindow).toLocaleString()})`;
  });
  await print();
  /** Per provider: two of its models in the chain share one login, checked once. */
  const logins = new Map<string, Promise<string>>();
  const login = (provider: string, fn: () => Promise<string>) => {
    const known = logins.get(provider) ?? fn();
    logins.set(provider, known);
    return known;
  };
  for (const [i, ref] of [c.model, ...c.fallbackModels].entries()) {
    const metered = c.meteredFallbackModels.includes(ref);
    const provider = ref.split("/")[0].trim();
    if (!provider) {
      if (i === 0) say('skip  login: set "model" first; then sign in with `carl login <provider>`');
      else say(`warn  login: fallbackModels[${i - 1}] has no provider`);
      continue;
    }
    void check(`login ${provider}${metered ? " (pay-per-use)" : ""}`, () => login(provider, async () => {
      if (provider === "claude-code") {
        const dirs = c.claude.configDirs.length ? c.claude.configDirs : [undefined];
        const accounts = await Promise.allSettled(dirs.map(async (dir) => {
          const env: NodeJS.ProcessEnv = { ...process.env };
          const isDefault = !dir || dir.replace(/\/+$/, "") === join(process.env.HOME ?? "", ".claude");
          if (isDefault) delete env.CLAUDE_CONFIG_DIR; else env.CLAUDE_CONFIG_DIR = dir;
          const bin = resolveClaude(c.claude.command, env);
          if (!bin) throw new Error("the claude CLI is not installed (npm install -g @anthropic-ai/claude-code)");
          const out = await new Promise<{ ok: boolean; stdout: string }>((done) => {
            execFile(bin, ["auth", "status"], { env, encoding: "utf8", timeout: 20_000 }, (e, stdout) => done({ ok: !e, stdout })).stdin?.end();
          });
          let status: any = {};
          try { status = JSON.parse(out.stdout); } catch {}
          if (!out.ok || status.loggedIn === false) throw new Error(`${dir ?? "default"}: not logged in (run \`${isDefault ? "" : `CLAUDE_CONFIG_DIR=${dir} `}claude auth login\`)`);
          return `${dir ?? "default"}${status.subscriptionType ? ` (${status.subscriptionType})` : ""}`;
        }));
        return `Claude Code logged in: ${accounts.map((a) => { if (a.status === "rejected") throw a.reason; return a.value; }).join(", ")}`;
      }
      // Codex grants rotate: a saved login can parse yet its refresh token is dead.
      // Refresh through the SDK here so doctor reports the broken account by name.
      if (provider === "openai-codex") {
        await probeProvider(c, provider);
        return `${provider} signed in (credential refresh verified)`;
      }
      const available = brain.listModels().filter((m) => m.startsWith(provider + "/"));
      if (!available.length) throw new Error(`no credentials for ${provider} in ${c.agentDir}/auth.json (sign in with \`carl login ${provider}\`)`);
      return `${provider} signed in`;
    }), i > 0);
    if (provider === LOCAL_PROVIDER) {
      // A local model is up only when its manager lets it start: say whether it would now. Never fails the check (a hold is routine).
      const id = ref.slice(provider.length + 1);
      const r = checkLocalModel(id);
      say(`${r.ok ? "ok  " : "warn"}  local ${ref}: ${r.detail}`);
    }
  }
  // A chain of plans alone stops answering when every plan is used up: say so, and how to add a paid last link.
  if (c.model && !c.meteredFallbackModels.length)
    say('warn  fallbacks: every model is a subscription plan; when all are used up Carl stops answering. Add a pay-per-use fallback last (`carl login <provider> --api-key`) and list it in "meteredFallbackModels".');
  if (c.telegram.enabled) {
    void check("telegram", async () => {
      const token = secret(c.home, c.telegram.tokenEnv, c.envFiles);
      if (!token) throw new Error(`${c.telegram.tokenEnv} is not set`);
      const me = await new TelegramApi(token, c.telegram.apiBase).getMe();
      if (!c.telegram.allowFrom.length) throw new Error(`bot @${me.username} reachable, but telegram.allowFrom is empty`);
      return `@${me.username} via ${new URL(c.telegram.apiBase).host}, ${c.telegram.allowFrom.length} allowed user(s)`;
    });
  }
  if (c.slack.enabled) {
    void check("slack", async () => {
      const token = secret(c.home, c.slack.botTokenEnv, c.envFiles);
      if (!token) throw new Error(`${c.slack.botTokenEnv} is not set`);
      const app = secret(c.home, c.slack.appTokenEnv, c.envFiles);
      if (!app) throw new Error(`${c.slack.appTokenEnv} is not set`);
      const { slackCall } = await import("./setup.ts");
      await slackCall(c.slack.apiBase, "auth.test", token);
      await slackCall(c.slack.apiBase, "apps.connections.open", app);
      return "tokens valid";
    });
  }
  if (c.discord.enabled) {
    void check("discord", async () => {
      const token = secret(c.home, c.discord.tokenEnv, c.envFiles);
      if (!token) throw new Error(`${c.discord.tokenEnv} is not set`);
      const { discordMe } = await import("./setup.ts");
      await discordMe(c.discord.apiBase, token);
      return "token valid";
    });
  }
  void check("updates", async () => {
    const { checksEnabled, latestRelease, isNewer } = await import("./update.ts");
    if (!checksEnabled(c)) return "checks off (update.check false, CARL_OFFLINE or CARL_NO_UPDATE_CHECK)";
    const rel = await latestRelease();
    return isNewer(rel.version, VERSION) ? `${rel.version} available (you run ${VERSION}): carl update` : `${VERSION} is the latest`;
  }, true);
  if (c.api.enabled) {
    void check("api key", () => {
      const key = secret(c.home, c.api.keyEnv, c.envFiles);
      if (!key) throw new Error(`${c.api.keyEnv} is not set`);
      if (key.length < 16) throw new Error(`${c.api.keyEnv} must be at least 16 characters`);
      return `${c.api.keyEnv} set; listening on ${c.api.host}:${c.api.port}`;
    });
  }
  for (const f of c.contextFiles) void check("context file", () => { if (!existsSync(f)) throw new Error(`${f} is missing`); return f; });
  for (const d of c.skills) void check("skills dir", () => { if (!existsSync(d)) throw new Error(`${d} is missing`); return d; });
  if (c.stt) void check("speech-to-text", () => { if (!existsSync(c.stt![0])) throw new Error(`${c.stt![0]} is missing`); return c.stt!.join(" "); });
  if (c.ultravox) void check("ultravox", async () => {
    const { Ultravox } = await import("./ultravox.ts");
    const uv = new Ultravox(c, () => brain.shellSandbox);
    const { control, version } = await uv.ready();
    return `${control} ${version}, model ${uv.model()}`;
  });
  void check("mcp", () => (existsSync(mcpFile(c)) ? mcpFile(c) : "no mcp.json (no MCP servers)"));
  await print();
  await brain.shutdown(); // removes its state/run/<pid> folder
  return failed ? 1 : 0;
}

async function ask(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: ASK_OPTIONS });
  const text = positionals.join(" ").trim();
  if (!text) {
    console.error("carl ask: give the message as arguments");
    return 64;
  }
  const [{ Brain }, { Psyche }, { Scheduler }, { carlTools }, { moduleAskTools }] = await Promise.all([
    import("./brain.ts"),
    import("./psyche.ts"),
    import("./scheduler.ts"),
    import("./tools.ts"),
    import("./asks.ts"),
  ]);
  const cfg = loadConfig();
  ensureHome(cfg);
  const log = new Log(join(cfg.home, "logs", "carl.log"));
  const psyche = new Psyche(cfg.home, cfg.learning);
  psyche.seed();
  const scheduler = new Scheduler(cfg.home, log, { prompt: async () => "", builtin: {}, deliver: async () => {} }, { passive: true });
  const brain = new Brain(cfg, psyche, log, () => [...carlTools(psyche, scheduler, { send: async () => "Not delivered: carl ask has no channels." }), ...moduleAskTools(cfg)]);
  await brain.init();
  let shown = 0;
  const result = await brain.ask(values.conversation ?? "cli:default", { text, source: "cli" }, {
    onMessageStart: () => {
      if (shown > 0) process.stdout.write("\n\n");
      shown = 0;
    },
    onText: (t) => {
      process.stdout.write(t.slice(shown));
      shown = t.length;
    },
    onTool: (name, detail) => process.stderr.write(`\n⚙ ${name} ${detail}\n`),
  });
  process.stdout.write("\n");
  process.stderr.write(`[${result.model} · ${(result.ms / 1000).toFixed(1)}s · in ${result.usage.input} (+${result.usage.cacheRead} cached) out ${result.usage.output} · tools ${result.toolCalls}]\n`);
  await brain.shutdown();
  if (!result.ok) console.error(`carl: ${result.error ?? "stopped"}`);
  return result.ok ? 0 : 1;
}

/** Hermes-compatible: `send -t telegram:<chat_id> [--json] <text>` → {"success":true,"message_id":N}. */
async function send(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: SEND_OPTIONS });
  const out = (o: Record<string, unknown>, code: number) => {
    if (values.json) console.log(JSON.stringify(o));
    else if (o.success) console.log(`sent (message ${o.message_id})`);
    else console.error(`carl send: ${o.error}`);
    return code;
  };
  const target = values.to ?? "";
  const m = target.match(/^telegram:(-?\d+)$/);
  if (!m) return out({ success: false, error: `target must be telegram:<chat_id>, got "${target}"` }, 64);
  const text = positionals.join(" ") || (!process.stdin.isTTY ? readFileSync(0, "utf8") : "");
  if (!text.trim()) return out({ success: false, error: "no message text" }, 64);
  try {
    const [{ refuseUnconfiguredChat }, { TelegramApi }, { chunkMarkdown, markdownToTelegramHtml }, { recordDeliveries, sendLogOrigin }] = await Promise.all([
      import("./send-target.ts"),
      import("./channels/telegram-api.ts"),
      import("./channels/format.ts"),
      import("./message-log.ts"),
    ]);
    const cfg = loadConfig();
    // Refused before any token is read or request is made: `carl send` is not a way around the gateway's chat checks.
    const refusal = refuseUnconfiguredChat(cfg, Number(m[1]));
    if (refusal) return out({ success: false, error: refusal }, 1);
    const token = secret(cfg.home, cfg.telegram.tokenEnv, cfg.envFiles);
    if (!token) throw new Error(`${cfg.telegram.tokenEnv} is not set`);
    const api = new TelegramApi(token, cfg.telegram.apiBase);
    // A `carl send` lands in the operator's chat like any other send: record it for `utp ultrabot audit` too.
    recordDeliveries(api, !!cfg.ultraterm, (msg, data) => console.error(`carl: ${msg} ${JSON.stringify(data ?? {})}`), sendLogOrigin(process.env, (msg) => console.error(`carl: ${msg}`)));
    const ids: number[] = [];
    for (const chunk of chunkMarkdown(text)) {
      const html = markdownToTelegramHtml(chunk);
      const sent = await api.sendHtmlMessage(Number(m[1]), html);
      ids.push(sent.message_id);
    }
    return out({ success: true, message_id: ids[0], message_ids: ids }, 0);
  } catch (e) {
    return out({ success: false, error: (e as Error).message }, 1);
  }
}

/** Post an ask's questions to its chat and open it: the gateway's agent then records the answers. */
async function askPost(args: string[]): Promise<number> {
  const id = args[0];
  if (!id) { console.error("carl ask-post: give the ask id (CARL_HOME/asks/<id>.json)"); return 64; }
  try {
    const cfg = loadConfig();
    if (!cfg.asks) throw new Error(`the asks module is off: set "asks": true in ${join(cfg.home, "carl.json")} and restart the gateway`);
    const [{ Asks }, { TelegramApi }, { chunkMarkdown, markdownToTelegramHtml }, { recordDeliveries }] = await Promise.all([
      import("./asks.ts"),
      import("./channels/telegram-api.ts"),
      import("./channels/format.ts"),
      import("./message-log.ts"),
    ]);
    const asks = new Asks(cfg.home);
    const a = asks.load(id);
    if (a.status === "done") throw new Error(`ask ${id} is already done`);
    if (!cfg.telegram.groups.some((g) => g.chat === a.chat) && !cfg.telegram.allowFrom.includes(a.chat) && a.chat !== cfg.telegram.homeChat)
      throw new Error(`chat ${a.chat} is not a configured group, allowed user or home chat: the answers would never reach Carl`);
    const token = secret(cfg.home, cfg.telegram.tokenEnv, cfg.envFiles);
    if (!token) throw new Error(`${cfg.telegram.tokenEnv} is not set`);
    const api = new TelegramApi(token, cfg.telegram.apiBase);
    recordDeliveries(api, !!cfg.ultraterm, (msg, data) => console.error(`carl: ${msg} ${JSON.stringify(data ?? {})}`));
    let first: number | undefined;
    for (const chunk of chunkMarkdown(Asks.message(a))) {
      const sent = await api.sendHtmlMessage(a.chat, markdownToTelegramHtml(chunk));
      first ??= sent.message_id;
    }
    asks.save({ ...a, status: "open", postedMessageId: first });
    console.log(`posted ask ${id} to chat ${a.chat} (message ${first}); it is open`);
    return 0;
  } catch (e) {
    console.error(`carl ask-post: ${(e as Error).message}`);
    return 1;
  }
}

async function reflect(args: string[] = []): Promise<number> {
  const { Gateway } = await import("./gateway.ts");
  const cfg = loadConfig();
  const gw = new Gateway({ ...cfg, telegram: { ...cfg.telegram, enabled: false }, api: { ...cfg.api, enabled: false } });
  const sub = args[0]?.replace(/^--/, "");
  if (sub === "revert" || sub === "pending" || sub === "approve" || sub === "decline") {
    if (sub !== "pending" && !args[1]) { console.error(`carl reflect --${sub} <id>`); return 64; }
    const cmd = sub === "pending" ? "pending" : [sub, ...args.slice(1)].join(" ");
    const out = await gw.reflectCommand(cmd);
    console.log(out);
    if (sub === "revert") return out.startsWith("Reverted") ? 0 : 1;
    if (sub === "approve") return out.startsWith("Approved") ? 0 : 1;
    if (sub === "decline") return out.startsWith("Declined") ? 0 : 1;
    return 0;
  }
  await gw.brain.init();
  const report = await gw.individuate();
  console.log(report || "Nothing to flag. Lessons:\n\n" + gw.psyche.read("integrated.md"));
  await gw.brain.shutdown();
  return 0;
}

async function prompt(args: string[]): Promise<number> {
  const [{ Brain }, { Psyche }, { Scheduler }, { carlTools }, { moduleAskTools }] = await Promise.all([
    import("./brain.ts"),
    import("./psyche.ts"),
    import("./scheduler.ts"),
    import("./tools.ts"),
    import("./asks.ts"),
  ]);
  const cfg = loadConfig();
  ensureHome(cfg);
  const psyche = new Psyche(cfg.home, cfg.learning);
  psyche.seed();
  const log = new Log(undefined);
  const scheduler = new Scheduler(cfg.home, log, { prompt: async () => "", builtin: {}, deliver: async () => {} }, { passive: true });
  const brain = new Brain(cfg, psyche, log, () => [...carlTools(psyche, scheduler, { send: async () => "" }), ...moduleAskTools(cfg)]);
  await brain.init();
  const { systemPrompt, tools } = await brain.inspect();
  if (args.includes("--full")) console.log(systemPrompt + "\n");
  const sections = [...systemPrompt.matchAll(/^<([a-z_]+)>$/gm)].map((m) => m[1]);
  const toolChars = tools.reduce((n, t) => n + t.chars, 0);
  console.log(`system prompt: ${systemPrompt.length.toLocaleString()} chars (~${Math.round(systemPrompt.length / 4).toLocaleString()} tokens); sections: preamble ${sections.join(" ")}`);
  for (const s of ["project_context", "skills"]) {
    const m = systemPrompt.match(new RegExp(`<${s}>([\\s\\S]*?)</${s}>`));
    if (m) console.log(`  ${s}: ${m[1].length.toLocaleString()} chars`);
  }
  console.log(`tools: ${tools.length} active, ${toolChars.toLocaleString()} chars of schema (~${Math.round(toolChars / 4).toLocaleString()} tokens)`);
  for (const t of tools) console.log(`  ${t.name.padEnd(28)} ${t.chars.toLocaleString()} chars`);
  console.log(`fixed overhead per call: ~${Math.round((systemPrompt.length + toolChars) / 4).toLocaleString()} tokens`);
  await brain.shutdown();
  return 0;
}

/** The web app as a desktop window: Chrome's app mode when present, else the default browser. */
async function app(args: string[]): Promise<number> {
  const cfg = loadConfig();
  const host = cfg.api.host === "0.0.0.0" ? "127.0.0.1" : cfg.api.host;
  const url = `http://${host}:${cfg.api.port}/`;
  if (args.includes("--install")) {
    if (process.platform !== "darwin") {
      console.error("carl app --install creates a macOS app; elsewhere, open the web app and use the browser's Install menu.");
      return 64;
    }
    const self = realpathSync(process.argv[1]).replace(/(?:src|dist)\/main\.[tj]s$/, "bin/carl");
    const dir = join(process.env.HOME ?? "", "Applications", "Carl.app", "Contents");
    mkdirSync(join(dir, "MacOS"), { recursive: true });
    writeFileSync(join(dir, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>Carl</string><key>CFBundleIdentifier</key><string>dev.carl.app</string>
<key>CFBundleExecutable</key><string>Carl</string><key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>${VERSION}</string><key>LSUIElement</key><true/>
</dict></plist>
`);
    const launcher = join(dir, "MacOS", "Carl");
    const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    writeFileSync(launcher, `#!/bin/zsh\nexport PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"\n${process.env.CARL_HOME ? `export CARL_HOME=${sq(process.env.CARL_HOME)}\n` : ""}exec ${sq(self)} app\n`, { mode: 0o755 });
    console.log(`Installed ${join(process.env.HOME ?? "", "Applications", "Carl.app")}. It opens ${url}; the gateway must be running.`);
    return 0;
  }
  const up = await fetch(url, { signal: AbortSignal.timeout(3_000) }).then((r) => r.ok).catch(() => false);
  if (!up) {
    console.error(`Carl is not answering at ${url}. Start it with \`carl gateway\` (or check api.enabled and api.port in carl.json).`);
    return 69;
  }
  const chrome = ["/Applications/Google Chrome.app", join(process.env.HOME ?? "", "Applications", "Google Chrome.app")].find((p) => existsSync(p));
  const [cmd, cmdArgs] =
    process.platform === "darwin"
      ? chrome ? ["open", ["-na", chrome, "--args", `--app=${url}`]] : ["open", [url]]
      : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  const r = spawnSync(cmd as string, cmdArgs as string[], { stdio: "inherit" });
  return r.status ?? 1;
}

async function schedules(args: string[] = []): Promise<number> {
  const { Scheduler } = await import("./scheduler.ts");
  const cfg = loadConfig();
  if (args[0] === "audit") {
    const { values } = parseArgs({ args: args.slice(1), options: { days: { type: "string" }, json: { type: "boolean" } } });
    const days = values.days === undefined ? 7 : Number(values.days);
    if (!Number.isFinite(days) || days <= 0) {
      console.error("carl schedules audit: --days takes a positive number of days");
      return 64;
    }
    const { analyzeWaste, auditRows, collectRuns, formatWasteReport } = await import("./schedule-waste.ts");
    const file = join(cfg.home, "schedules.json");
    if (!existsSync(file)) console.error(`carl schedules audit: no ${file}; auditing the recorded run history only`);
    const jobs: Job[] = (() => {
      try {
        const raw = JSON.parse(readFileSync(file, "utf8"));
        return Array.isArray(raw.jobs) ? raw.jobs : [];
      } catch (e) {
        if (existsSync(file)) console.error(`carl schedules audit: cannot read ${file}: ${(e as Error).message}`);
        return [];
      }
    })();
    const now = Date.now();
    // Recorded runs plus, for the time before the run file existed, runs derived from the gateway log.
    const report = analyzeWaste(collectRuns(cfg.home, now - days * 86_400_000), jobs, { days, now });
    console.log(values.json ? JSON.stringify({ ...report, rows: auditRows(report, jobs) }, null, 2) : formatWasteReport(report, jobs));
    return 0;
  }
  if (args.length) {
    console.error(`carl schedules: unknown subcommand "${args[0]}". Try: carl schedules audit [--days N] [--json]`);
    return 64;
  }
  const s = new Scheduler(cfg.home, new Log(undefined), { prompt: async () => "", builtin: {}, deliver: async () => {} }, { passive: true });
  console.log(s.describe());
  return 0;
}

// The update notice is looked up while the command runs (cached; at most one 4 s request a day) and printed on stderr
// after it. update.ts decides when it stays quiet: no TTY, CI, agent sessions, --json, opt-outs.
const notice = process.stdout.isTTY && process.stderr.isTTY
  ? import("./update.ts").then((u) => u.commandNotice(process.argv.slice(2))).catch(() => undefined)
  : undefined;

main(process.argv.slice(2)).then(
  async (code) => {
    const text = await notice;
    if (text) process.stderr.write(`${text}\n`);
    if (code !== 0 || !["gateway"].includes(process.argv[2] ?? "")) process.exit(code);
  },
  (e) => {
    console.error(e instanceof ConfigError ? `carl: config error: ${e.message}` : `carl: ${(e as Error).stack ?? e}`);
    process.exit(e instanceof ConfigError ? 78 : 1);
  },
);
