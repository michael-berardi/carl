// `carl login` / `carl logout`: model-provider sign-in from the terminal, stored in Carl's own agent folder
// (agentDir, default CARL_HOME/agent). Claude uses the Claude Code CLI's own login and is not handled here.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { codexSignIn } from "./codex-login.ts";
import { CarlModelRegistry } from "./model-registry.ts";
import type { CarlConfig } from "./config.ts";

async function runtime(cfg: CarlConfig): Promise<CarlModelRegistry> {
  mkdirSync(cfg.agentDir, { recursive: true, mode: 0o700 });
  return CarlModelRegistry.create({ authPath: join(cfg.agentDir, "auth.json"), modelsPath: cfg.modelsPath });
}

/** The smallest registry surface a credential probe needs; injectable for hermetic tests. */
export type CredentialProbeRuntime = Pick<CarlModelRegistry, "getAuth" | "getProviderAuthStatus">;

/**
 * Prove a credential can still refresh, not merely that auth.json parses.
 * Refreshes and persists rotated OAuth tokens inside getAuth(); a
 * revoked/rotated-away refresh token rejects here. Errors never include the
 * credential itself.
 */
export async function probeProvider(
  cfg: CarlConfig,
  provider: string,
  makeRuntime: (config: CarlConfig) => Promise<CredentialProbeRuntime> = runtime,
): Promise<void> {
  const rt = await makeRuntime(cfg);
  try {
    await rt.getAuth(provider, { minOAuthValidityMs: 365 * 24 * 3_600_000 });
  } catch (error) {
    if (!(error instanceof Error) || !/expires too soon/i.test(error.message)) {
      const name = error instanceof Error && error.name ? error.name : "error";
      throw new Error(`${provider} credential refresh failed (${name}); run \`carl login ${provider}\``);
    }
  }
  if (!rt.getProviderAuthStatus(provider).configured) {
    throw new Error(`${provider} grant is expired or revoked; run \`carl login ${provider}\``);
  }
}

/** Providers that already have a login, for setup's model step. */
export async function configuredProviders(cfg: CarlConfig): Promise<string[]> {
  const rt = await runtime(cfg);
  return rt.getProviders().map((p) => p.id).filter((id) => rt.getProviderAuthStatus(id).configured).sort();
}

/** Model ids one provider offers (from the local catalog; nothing is fetched). */
export async function providerModels(cfg: CarlConfig, provider: string): Promise<string[]> {
  const rt = await runtime(cfg);
  return rt.getModels(provider).map((model) => model.id);
}

function ask(message: string, secret: boolean, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (secret) (rl as any)._writeToOutput = (s: string) => { if (s.includes(message)) process.stdout.write(s); };
    rl.question(`${message} `, (answer) => { rl.close(); if (secret) process.stdout.write("\n"); resolve(answer.trim()); });
    rl.on("SIGINT", () => { rl.close(); reject(new Error("cancelled")); });
    signal?.addEventListener("abort", () => { rl.close(); reject(new Error("no longer needed")); }, { once: true }); // an open prompt keeps the command running
  });
}

export async function login(cfg: CarlConfig, args: string[]): Promise<number> {
  const rt = await runtime(cfg);
  const providers = rt.getProviders().map((p) => p.id).sort();
  const providerId = args.find((a) => !a.startsWith("-"));
  if (!providerId) {
    console.log(`Providers (credentials in ${join(cfg.agentDir, "auth.json")}):`);
    for (const id of providers) {
      const auth = rt.getProvider(id)?.auth ?? {};
      const kinds = [auth.oauth ? "sign-in" : "", auth.apiKey?.login ? "api key" : ""].filter(Boolean).join(", ");
      const status = rt.getProviderAuthStatus(id);
      console.log(`  ${status.configured ? "✓" : " "} ${id.padEnd(28)} ${kinds || "ambient"}${status.configured && status.source ? ` (${status.source})` : ""}`);
    }
    console.log("\nSign in: carl login <provider> [--api-key]. Claude uses Claude Code's own login: claude auth login.");
    return 0;
  }
  if (!providers.includes(providerId)) {
    console.error(`unknown provider "${providerId}"; run \`carl login\` for the list`);
    return 1;
  }
  const auth = rt.getProvider(providerId)?.auth ?? {};
  // A sign-in provider takes no API key: saving one would replace a working login with something it refuses.
  if (auth.oauth && (!args.includes("--api-key") || !auth.apiKey?.login)) {
    if (args.includes("--api-key")) {
      console.error(`${providerId} takes a sign-in, not an API key: run \`carl login ${providerId}\``);
      return 1;
    }
    try {
      rt.saveLogin(providerId, await codexSignIn((message, signal) => ask(message, false, signal)));
    } catch (e) {
      console.error(`not signed in: ${(e as Error).message}`);
      return 1;
    }
    console.log(`Signed in to ${providerId}.`);
    return 0;
  }
  const key = await ask(`API key for ${providerId}:`, true);
  if (!key) {
    console.error("cancelled: no API key entered");
    return 1;
  }
  try { rt.saveApiKey(providerId, key); } catch (e) { console.error((e as Error).message); return 1; }
  console.log(`Signed in to ${providerId}.`);
  return 0;
}

export async function logout(cfg: CarlConfig, args: string[]): Promise<number> {
  const providerId = args.find((a) => !a.startsWith("-"));
  if (!providerId) {
    console.error("usage: carl logout <provider>");
    return 1;
  }
  const rt = await runtime(cfg);
  try {
    console.log(rt.logout(providerId) ? `Signed out of ${providerId}.` : `${providerId} had no saved login.`);
  } catch (e) { console.error((e as Error).message); return 1; }
  return 0;
}
