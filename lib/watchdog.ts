// What to do when an experiment thread goes quiet. Pure: no I/O.
import type { RunRecord } from "./budget.ts";

/** How long a thread may sit in `error` (bb retries first) before the issue is closed out. */
export const FAILURE_GRACE_MS = 15 * 60_000;

export interface QuietState {
  status: "running" | "reported" | "released";
  runs: readonly RunRecord[];
  envBuilding: boolean;
  /** Runs waiting for a GPU; they start by themselves, so the agent may wait. */
  queued?: number;
  /** When the agent was last reminded to report; null if never. */
  nudgedAt: number | null;
}

export type IdleAction =
  | { kind: "ignore"; reason: string }
  | { kind: "nudge" }
  | { kind: "close-out" };

/**
 * The thread finished a turn. Waiting on runs or on the environment is
 * fine: the plugin wakes the agent when they finish. Going quiet with nothing
 * running gets one reminder; going quiet again without starting anything new
 * closes the issue out as inconclusive.
 */
export function onIdle(state: QuietState): IdleAction {
  if (state.status !== "running") return { kind: "ignore", reason: `already ${state.status}` };
  if (state.runs.some((run) => run.state === "running")) return { kind: "ignore", reason: "runs are active" };
  if ((state.queued ?? 0) > 0) return { kind: "ignore", reason: "runs are queued" };
  if (state.envBuilding) return { kind: "ignore", reason: "the environment is building" };
  if (state.nudgedAt === null) return { kind: "nudge" };
  const nudgedAt = state.nudgedAt;
  const progressed = state.runs.some((run) => run.startedAt > nudgedAt);
  return progressed ? { kind: "nudge" } : { kind: "close-out" };
}

/** Whether a thread that failed at `failedAt` should be closed out now. */
export function failureExpired(failedAt: number | null, threadStatus: string, now: number): boolean {
  return failedAt !== null && threadStatus === "error" && now - failedAt >= FAILURE_GRACE_MS;
}

/** Runs that were running in `before` and have ended in `after`. */
export function newlyEnded(before: readonly RunRecord[], after: readonly RunRecord[]): RunRecord[] {
  const wasRunning = new Set(before.filter((run) => run.state === "running").map((run) => run.runId));
  return after.filter((run) => wasRunning.has(run.runId) && run.state !== "running");
}
