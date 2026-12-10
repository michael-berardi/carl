// Gateway shutdown timing, kept apart from cli-main.ts (which runs the CLI when imported) so tests can import it.
/** Hard exit ceiling on shutdown: 8 s by default (below a 10 s supervisor SIGKILL), or 5 s past the longest active job's stopGraceSeconds. */
export function shutdownHardTimeoutMs(maxJobGraceMs: number): number {
  return Math.max(8_000, Math.max(0, Number.isFinite(maxJobGraceMs) ? maxJobGraceMs : 0) + 5_000);
}

/** The longest an installed update waits for running chats and schedules before restarting anyway. */
export const UPDATE_RESTART_MAX_WAIT_MS = 30 * 60_000;
