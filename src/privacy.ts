// Private by default. Carl itself sends nothing anywhere except to the model providers and chat platforms you configure,
// plus one daily look at its own latest GitHub release (src/update.ts; turn it off with update.check false or CARL_OFFLINE=1).
// This module switches off nonessential checks in the engine and subprocesses underneath. Imported first by src/main.ts.

/** Environment that keeps the Gauss engine from running its own background release check inside Carl. */
export const GAUSS_PRIVATE_ENV = { GAUSS_NO_UPDATE_CHECK: "1" } as const;

/** The common opt-out for subprocesses Carl starts (npm, shell tools, local helpers). Operators can still override it. */
export const DO_NOT_TRACK_ENV = { DO_NOT_TRACK: "1" } as const;

/** Claude Code's documented switches for usage metrics, error reports, surveys, update checks and other nonessential traffic. */
export const CLAUDE_PRIVATE_ENV = {
  DISABLE_TELEMETRY: "1",
  DISABLE_ERROR_REPORTING: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
  DISABLE_AUTOUPDATER: "1",
  DISABLE_FEEDBACK_COMMAND: "1",
} as const;

export function applyPrivateDefaults(env: NodeJS.ProcessEnv = process.env): void {
  env.GAUSS_NO_UPDATE_CHECK ??= GAUSS_PRIVATE_ENV.GAUSS_NO_UPDATE_CHECK;
  env.DO_NOT_TRACK ??= DO_NOT_TRACK_ENV.DO_NOT_TRACK;
}

applyPrivateDefaults();
