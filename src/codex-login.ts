// Sign-in to a ChatGPT plan (the openai-codex provider): OAuth with PKCE, as the Codex CLI does it. The browser comes back to
// a page on this machine; on a server without one, the address it ends on is pasted instead.
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { CODEX_CLIENT_ID, codexAccountId, type AuthEntry } from "./model-registry.ts";

const AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize";
const TOKEN_URL = "https://auth.openai.com/oauth/token";
const REDIRECT_URI = "http://localhost:1455/auth/callback";

/** The code in what the browser came back with (an address, a query string, or the bare code); throws when it answers another sign-in. */
export function codeFrom(answer: string, state: string): string | undefined {
  const text = answer.trim();
  if (!text) return undefined;
  const query = text.includes("?") ? text.slice(text.indexOf("?") + 1) : text.includes("=") ? text : "";
  if (!query) return text;
  const params = new URLSearchParams(query.split("#")[0]);
  if (params.get("error")) throw new Error(params.get("error_description") || params.get("error")!);
  if (params.get("state") !== state) throw new Error("that address belongs to another sign-in; start again");
  return params.get("code") || undefined;
}

export async function exchangeCode(code: string, verifier: string): Promise<AuthEntry> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", client_id: CODEX_CLIENT_ID, code, code_verifier: verifier, redirect_uri: REDIRECT_URI }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`the sign-in was refused (HTTP ${res.status})`);
  const body = (await res.json()) as any;
  if (!body?.access_token || !body?.refresh_token) throw new Error("the sign-in returned no tokens");
  const access = String(body.access_token);
  const accountId = codexAccountId(access);
  return { type: "oauth", access, refresh: String(body.refresh_token), expires: Date.now() + Number(body.expires_in || 3600) * 1000, ...(accountId ? { accountId } : {}) };
}

/** Walks the operator through the sign-in and returns the login to save. `ask` reads a line from the terminal until the signal says it is no longer needed. */
export async function codexSignIn(ask: (message: string, signal: AbortSignal) => Promise<string>): Promise<AuthEntry> {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("hex");
  const url = `${AUTHORIZE_URL}?${new URLSearchParams({
    response_type: "code", client_id: CODEX_CLIENT_ID, redirect_uri: REDIRECT_URI, scope: "openid profile email offline_access",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state,
    id_token_add_organizations: "true", codex_cli_simplified_flow: "true", originator: "carl",
  })}`;

  let arrived!: (answer: string) => void;
  const browser = new Promise<string>((resolve) => { arrived = resolve; });
  const server = createServer((req, res) => {
    const at = new URL(req.url ?? "/", REDIRECT_URI);
    const mine = at.pathname === "/auth/callback" && at.searchParams.get("state") === state;
    res.writeHead(mine ? 200 : 404, { "content-type": "text/plain; charset=utf-8", connection: "close" });
    res.end(mine ? "Signed in. You can close this page and go back to the terminal." : "Not found.");
    if (mine) arrived(at.href);
  });
  const listening = await new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false)); // the port is taken: the address is pasted instead
    server.listen(1455, "127.0.0.1", () => resolve(true));
  });
  const answered = new AbortController();
  try {
    console.log(`Open this address to sign in:\n\n${url}\n`);
    if (process.platform === "darwin") spawn("/usr/bin/open", [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
    const pasted = ask(listening ? "Waiting for the browser (or paste the address it ended on):" : "Paste the address the browser ended on:", answered.signal);
    pasted.catch(() => {});
    const code = codeFrom(await (listening ? Promise.race([browser, pasted]) : pasted), state);
    if (!code) throw new Error("no sign-in code was given");
    return await exchangeCode(code, verifier);
  } finally {
    answered.abort();
    server.close();
    server.closeAllConnections();
  }
}
