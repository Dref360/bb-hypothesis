// Experiment environments: built by RESEARCH.md's `setup` commands, either
// once per machine (shared) or once per experiment worktree. Pure: no I/O.
import { createHash } from "node:crypto";
import { z } from "zod";
import { fillCommand } from "./budget.ts";

export const ENV_MODES = ["shared", "per-worktree"] as const;
export type EnvMode = (typeof ENV_MODES)[number];
/** A failed per-worktree build is retried this many times in total. */
export const MAX_ENV_ATTEMPTS = 3;

export const envStateSchema = z.object({
  dir: z.string(),
  /** Where the setup commands run, and the host run-id prefix for their steps. */
  hostId: z.string(),
  cwd: z.string(),
  prefix: z.string(),
  setupHash: z.string(),
  state: z.enum(["building", "ready", "failed"]),
  /** Index of the step running (building) or that failed. */
  step: z.number().int(),
  steps: z.array(z.array(z.string())),
  /** Host run id of each step started so far. */
  stepRunIds: z.array(z.string()),
  attempts: z.number().int(),
  error: z.string().nullable(),
  startedAt: z.number(),
  readyAt: z.number().nullable(),
  /** RESEARCH.md `env` for the setup steps (cache directories and the like), already filled in. */
  env: z.record(z.string(), z.string()).default({}),
});
export type EnvState = z.infer<typeof envStateSchema>;

export function setupHash(setup: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(setup)).digest("hex").slice(0, 10);
}

/** The setup commands as argv lists, with `{env}` filled in. */
export function setupSteps(setup: readonly string[], envDir: string): string[][] {
  return setup.map((command) => fillCommand(command, [], "", envDir));
}

export interface BuildSite {
  hostId: string;
  cwd: string;
  /** Lowercase run-id prefix, e.g. `env-1a2b3c` or `i42-env`. */
  prefix: string;
}

export function newBuild(setup: readonly string[], envDir: string, site: BuildSite, now: number, attempts = 1, env: Record<string, string> = {}): EnvState {
  return {
    dir: envDir,
    ...site,
    setupHash: setupHash(setup),
    state: "building",
    step: 0,
    steps: setupSteps(setup, envDir),
    stepRunIds: [],
    attempts,
    error: null,
    startedAt: now,
    readyAt: null,
    env,
  };
}

export type StepOutcome =
  | { kind: "running" }
  | { kind: "exited"; exitCode: number | null; logTail: string }
  | { kind: "gone"; logTail: string };

/**
 * Moves a build forward given what the current step did. `start` is the
 * index of the step to launch next, if any.
 */
export function advance(env: EnvState, outcome: StepOutcome, now: number): { env: EnvState; start: number | null } {
  if (env.state !== "building") return { env, start: null };
  if (env.stepRunIds.length <= env.step) return { env, start: env.step }; // not started yet
  if (outcome.kind === "running") return { env, start: null };
  if (outcome.kind === "exited" && outcome.exitCode === 0) {
    const next = env.step + 1;
    if (next >= env.steps.length) return { env: { ...env, state: "ready", readyAt: now, error: null }, start: null };
    return { env: { ...env, step: next }, start: next };
  }
  const why = outcome.kind === "exited" ? `exit ${outcome.exitCode}` : "stopped";
  const command = (env.steps[env.step] ?? []).join(" ");
  return {
    env: { ...env, state: "failed", error: `setup step ${env.step + 1}/${env.steps.length} (\`${command}\`) failed: ${why}\n${outcome.logTail.trim().slice(-1_500)}` },
    start: null,
  };
}

export function describeEnv(env: EnvState | null, mode: EnvMode): string {
  if (env === null) return `${mode} environment: not built yet`;
  const where = `${mode} environment at ${env.dir}`;
  if (env.state === "ready") return `${where}: ready`;
  if (env.state === "failed") return `${where}: FAILED\n${env.error ?? ""}`;
  const command = (env.steps[env.step] ?? []).join(" ");
  return `${where}: building, step ${env.step + 1}/${env.steps.length}: ${command}`;
}
