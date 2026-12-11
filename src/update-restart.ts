// A restart for an installed update waits for running work, and it never kills that work.
//
// The gateway drains its schedulers (no new runs start) and polls until every chat turn and schedule run has finished.
// Past the wait limit the restart is *deferred*, not forced: the draining flag is cleared so the process keeps working
// normally, and the update plugin asks again on a later tick once the gateway is idle. Kept apart from cli-main.ts
// (which runs the CLI when imported) so tests drive the same decisions without a real gateway or real timers.
import { UPDATE_RESTART_MAX_WAIT_MS } from "./shutdown.ts";

/** Counts of the work a restart must not interrupt: active chat turns and running schedule runs. */
export interface RunningWork { chats: number; schedules: number }

export interface UpdateRestartLog {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
}

export interface UpdateRestartDeps {
  log: UpdateRestartLog;
  /** Active turns and running schedules, summed over every agent the gateway hosts. */
  busy(): RunningWork;
  /** Hold new scheduled runs in every agent while the restart waits. */
  drain(): void;
  /** Clear that hold: a deferred restart leaves the gateway running exactly as before. */
  undrain(): void;
  /** Restart on the installed code. Only ever called when nothing is running. */
  restart(): void | Promise<void>;
  now?(): number;
  maxWaitMs?: number;
  pollMs?: number;
  setInterval?(fn: () => void | Promise<void>, ms: number): unknown;
  clearInterval?(handle: unknown): void;
}

export interface UpdateRestartController {
  /** Ask for a restart; false when one is already waiting. */
  request(): boolean;
  pending(): boolean;
  cancel(): void;
}

export function createUpdateRestart(deps: UpdateRestartDeps): UpdateRestartController {
  const now = deps.now ?? (() => Date.now());
  const maxWaitMs = deps.maxWaitMs ?? UPDATE_RESTART_MAX_WAIT_MS;
  const pollMs = deps.pollMs ?? 2_000;
  const setIntervalFn = deps.setInterval ?? ((fn, ms) => {
    const timer = setInterval(() => void fn(), ms);
    timer.unref();
    return timer;
  });
  const clearIntervalFn = deps.clearInterval ?? ((handle) => clearInterval(handle as NodeJS.Timeout));
  let handle: unknown;
  let waiting = false;
  let giveUpAt = 0;

  const stopWaiting = (): void => {
    if (handle !== undefined) clearIntervalFn(handle);
    handle = undefined;
    waiting = false;
  };

  const tick = async (): Promise<void> => {
    if (!waiting) return;
    const { chats, schedules } = deps.busy();
    const busy = chats + schedules;
    if (busy && now() < giveUpAt) return;
    if (busy) {
      // Never force-exit under running work: drop this restart and let the gateway keep serving. The update plugin
      // asks again on a later tick once the work is done.
      stopWaiting();
      deps.undrain();
      deps.log.warn("update restart deferred: active work still running", {
        waitedMinutes: Math.round(maxWaitMs / 60_000), chats, schedules,
      });
      return;
    }
    stopWaiting();
    deps.log.info("restart for an update: nothing is running");
    await deps.restart();
  };

  return {
    request(): boolean {
      if (waiting) return false;
      waiting = true;
      giveUpAt = now() + maxWaitMs;
      deps.log.info("restart for an update requested; waiting until nothing is running");
      deps.drain();
      handle = setIntervalFn(tick, pollMs);
      return true;
    },
    pending: () => waiting,
    cancel(): void {
      if (!waiting) return;
      stopWaiting();
      deps.undrain();
    },
  };
}
