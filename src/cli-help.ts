export const POST_HELP = `carl post <command>

  dry-run <draft> [--offline]     render, validate and prove the platform takes the exact text, then discard it (no approval needed; run by the gateway)
  now <draft> [--skip-dry-run]    ask to post it now: a card appears on your operator channel and the gateway posts only when you press it there (needs a live dry run of the text)
  schedule <draft> --at <ISO> [--late post] [--skip-dry-run]
                                  post it at that time (needs a current approval, which lasts 24 h and ends when the gateway restarts); a slot missed by more than the window is skipped unless --late post
  approve <draft>                 ask for your approval: a card with the exact text appears on your operator channel (Telegram); the approval is recorded only when you answer it there
  clear-pending <draft>           same, for: a click was started on a part and never recorded, and that part is NOT live
  record-live <draft> <url>       same, for: the part after the recorded ones is already live at <url> (this account's status)
  status                          drafts, scheduled posts, cards waiting for you, and any session-command problem

<draft> is a name in the drafts folder (post.draftsDir) or a path. Every command except help talks to the running gateway.`;

export const POST_OPTIONS = { offline: { type: "boolean" }, at: { type: "string" }, late: { type: "string" }, "skip-dry-run": { type: "boolean" } } as const;
export const GATEWAY_OPTIONS = { verbose: { type: "boolean", short: "v" } } as const;
export const ASK_OPTIONS = { conversation: { type: "string", short: "c" } } as const;
export const SEND_OPTIONS = { to: { type: "string", short: "t" }, json: { type: "boolean" } } as const;
export const USAGE: Record<string, string> = {
  gateway: "[--verbose]  run the gateway",
  setup: "  interactive first-time setup",
  update: "[--check|--skip|--auto on|off|status|--rollback]  check, install, skip or configure a release",
  init: "  create a starter configuration",
  status: "[--json]  show gateway status",
  doctor: "  check configuration and connections",
  ask: "[-c key] <text>  ask one question",
  send: "-t telegram:<chat> [--json] <text>  send a message",
  "ask-post": "<id>  post an ask's questions",
  reflect: "[--pending|--approve <id>|--decline <id> [reason]|--revert <id>]  run or inspect the individuation pass",
  schedules: "[audit [--days N] [--json]]  list schedules, or flag the wasteful ones",
  post: "<command>  draft posts",
  prompt: "[--full]  inspect the system prompt",
  app: "[--install]  open or install the web app",
  login: "[provider] [--api-key]  list providers or sign in",
  logout: "<provider>  remove credentials",
  version: "  show version",
};
function optionHelp(options: Record<string, { type: string; short?: string }>): string {
  return Object.entries(options).map(([name, o]) => `  --${name}${o.short ? `, -${o.short}` : ""}${o.type === "string" ? " <value>" : ""}`).join("\n");
}
export function commandHelp(cmd: string, args: string[]): string {
  if (cmd === "post") {
    const verb = args[0];
    return verb && !verb.startsWith("-") ? `Usage: carl post ${verb}\n\n${POST_HELP}\n\nOptions:\n${optionHelp(POST_OPTIONS)}` : `Usage: carl post <command>\n\n${POST_HELP}`;
  }
  const reflectVerbs = ["pending", "revert", "approve", "decline", "--pending", "--revert", "--approve", "--decline"];
  const nested = cmd === "update" && ["--rollback", "--check", "--skip", "--auto"].includes(args[0]) || cmd === "reflect" && reflectVerbs.includes(args[0]) ? ` ${args[0]}` : "";
  const options = cmd === "gateway" ? GATEWAY_OPTIONS : cmd === "ask" ? ASK_OPTIONS : cmd === "send" ? SEND_OPTIONS : undefined;
  return `Usage: carl ${cmd}${nested} ${USAGE[cmd]}${options ? `\n\nOptions:\n${optionHelp(options)}` : ""}`;
}
const HELP_FLAGS = new Set(["--help", "-h"]);
/** Help is the first argument, or the one right after a nested verb (`carl post schedule --help`, `carl update --rollback -h`).
 *  A "--help" anywhere else is data: `carl send -t telegram:1 "use --help"` and `carl ask -- --help` must send and ask. */
export function helpRequested(cmd: string, args: string[]): boolean {
  if (args.includes("--")) return HELP_FLAGS.has(args[0]) && args.indexOf("--") > 0;
  if (HELP_FLAGS.has(args[0])) return true;
  const verb = args[0];
  const nested = cmd === "post" ? verb !== undefined && !verb.startsWith("-")
    : cmd === "update" ? ["--rollback", "--check", "--skip", "--auto"].includes(verb ?? "")
    : cmd === "reflect" ? ["pending", "revert", "approve", "decline", "--pending", "--revert", "--approve", "--decline"].includes(verb ?? "")
    : false;
  return nested && HELP_FLAGS.has(args[1]);
}
export function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 0; i < a.length; i++) {
    const next = [i + 1];
    for (let j = 0; j < b.length; j++) next.push(Math.min(next[j] + 1, row[j + 1] + 1, row[j] + (a[i] === b[j] ? 0 : 1)));
    row = next;
  }
  return row[b.length];
}

