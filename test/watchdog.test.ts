import { describe, expect, it } from "vitest";
import type { RunRecord } from "../lib/budget.ts";
import { FAILURE_GRACE_MS, failureExpired, newlyEnded, onIdle } from "../lib/watchdog.ts";

const run = (runId: string, state: RunRecord["state"], startedAt = 0): RunRecord => ({
  runId, name: runId, kind: "train", argv: [], runDir: "d", logPath: "/l", startedAt, endedAt: state === "running" ? null : startedAt + 1, state, exitCode: state === "exited" ? 0 : null,
});

describe("watchdog", () => {
  const base = { status: "running" as const, runs: [] as RunRecord[], envBuilding: false, nudgedAt: null };

  it("leaves an agent alone while runs train or the environment builds", () => {
    expect(onIdle({ ...base, runs: [run("a", "running")] }).kind).toBe("ignore");
    expect(onIdle({ ...base, envBuilding: true }).kind).toBe("ignore");
    expect(onIdle({ ...base, status: "reported" }).kind).toBe("ignore");
  });

  it("reminds once, then closes out unless the agent made progress after the reminder", () => {
    expect(onIdle(base).kind).toBe("nudge");
    expect(onIdle({ ...base, nudgedAt: 100, runs: [run("a", "exited", 50)] }).kind).toBe("close-out");
    expect(onIdle({ ...base, nudgedAt: 100, runs: [run("a", "exited", 150)] }).kind).toBe("nudge");
  });

  it("closes out a failed thread only after the grace period, and only if it is still failed", () => {
    expect(failureExpired(null, "error", 1e9)).toBe(false);
    expect(failureExpired(0, "error", FAILURE_GRACE_MS - 1)).toBe(false);
    expect(failureExpired(0, "error", FAILURE_GRACE_MS)).toBe(true);
    expect(failureExpired(0, "idle", FAILURE_GRACE_MS)).toBe(false);
  });

  it("finds runs that just ended", () => {
    expect(newlyEnded([run("a", "running"), run("b", "exited")], [run("a", "exited"), run("b", "exited")]).map((r) => r.runId)).toEqual(["a"]);
  });
});
