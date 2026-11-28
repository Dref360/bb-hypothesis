// Runs and the experiment-hour budget. Pure: no I/O.
import { z } from "zod";
import { RUN_STATES } from "../contract.ts";

export const WARN_THRESHOLDS = [0.75, 0.9] as const;

export const runRecordSchema = z.object({
  runId: z.string(),
  name: z.string(),
  kind: z.enum(["train", "eval"]),
  argv: z.array(z.string()),
  /** Repo-relative run directory, substituted for {run_dir}. */
  runDir: z.string(),
  logPath: z.string(),
  startedAt: z.number(),
  endedAt: z.number().nullable(),
  state: z.enum(RUN_STATES),
  exitCode: z.number().int().nullable(),
});
export type RunRecord = z.infer<typeof runRecordSchema>;

/** Hours spent so far: every run counts from start to end (or now). */
export function usedHours(runs: readonly RunRecord[], now: number): number {
  const ms = runs.reduce((total, run) => total + Math.max(0, (run.endedAt ?? now) - run.startedAt), 0);
  return ms / 3_600_000;
}

/** Thresholds crossed now that have not been announced yet. */
export function newWarnings(used: number, budget: number, announced: readonly number[]): number[] {
  return WARN_THRESHOLDS.filter((threshold) => used >= threshold * budget && !announced.includes(threshold));
}

export function formatHours(hours: number): string {
  if (hours < 1) return `${Math.round(hours * 60)}m`;
  return `${hours.toFixed(hours < 10 ? 1 : 0)}h`;
}

/**
 * Splits a RESEARCH.md command into argv the way a POSIX shell would for
 * plain words and quotes. Anything that needs a real shell is refused: the
 * plugin never runs commands through one.
 */
export function splitCommand(command: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let started = false;
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i] as string;
    if (quote !== null) {
      if (char === quote) quote = null;
      else if (char === "\\" && quote === '"' && i + 1 < command.length) current += command[++i];
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) out.push(current);
      current = "";
      started = false;
    } else if (/[|&;<>()$`]/.test(char)) {
      throw new Error(`commands run without a shell, so \`${char}\` is not allowed: ${command}`);
    } else if (char === "\\" && i + 1 < command.length) {
      current += command[++i];
      started = true;
    } else {
      current += char;
      started = true;
    }
  }
  if (quote !== null) throw new Error(`unterminated quote in: ${command}`);
  if (started) out.push(current);
  return out;
}

/**
 * Fills a command template. A `{config}` token is replaced by the agent's
 * arguments as separate words; `{config}` inside a word becomes plain text.
 * `{run_dir}`, `{env}` and `{data}` are filled everywhere, the agent's arguments
 * included; `{config}` inside an argument is left alone.
 */
export function fillCommand(template: string, config: readonly string[], runDir: string, envDir = "", dataDir = ""): string[] {
  const paths = (word: string) => word.replaceAll("{run_dir}", runDir).replaceAll("{env}", envDir).replaceAll("{data}", dataDir);
  const args = config.map(paths);
  const argv: string[] = [];
  for (const word of splitCommand(template)) {
    if (word === "{config}") argv.push(...args);
    else argv.push(paths(word.replaceAll("{config}", args.join(" "))));
  }
  if (argv.length === 0) throw new Error("the command is empty");
  return argv;
}

export function runId(issue: number, index: number, name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "run";
  return `i${issue}-${String(index).padStart(3, "0")}-${slug}`.slice(0, 64).replace(/-+$/, "");
}

export interface RunEnvInput {
  issue: number;
  issueUrl: string;
  runId: string;
  name: string;
  runDirAbs: string;
  gpu: number | null;
  wandbProject: string | null;
  wandbEntity: string | null;
  /** RESEARCH.md's `env`, with {worktree} and {run_dir} placeholders. */
  extra?: Record<string, string>;
  worktree?: string;
  /** The experiment environment's directory, for {env}. */
  envDir?: string;
  /** RESEARCH.md's shared data directory, for {data}. */
  dataDir?: string | null;
}

export function runEnv(input: RunEnvInput): Record<string, string> {
  const fill = (value: string) =>
    value
      .replaceAll("{worktree}", input.worktree ?? "")
      .replaceAll("{run_dir}", input.runDirAbs)
      .replaceAll("{env}", input.envDir ?? "")
      .replaceAll("{data}", input.dataDir ?? "");
  const env: Record<string, string> = {
    ...Object.fromEntries(Object.entries(input.extra ?? {}).map(([key, value]) => [key, fill(value)])),
    PYTHONUNBUFFERED: "1",
    HYPOTHESIS_ISSUE: String(input.issue),
    HYPOTHESIS_RUN_ID: input.runId,
    HYPOTHESIS_RUN_DIR: input.runDirAbs,
    WANDB_RUN_GROUP: `issue-${input.issue}`,
    WANDB_TAGS: `hypothesis,issue-${input.issue}`,
    WANDB_NAME: input.runId,
    WANDB_NOTES: `${input.name} · ${input.issueUrl}`,
  };
  if (input.gpu !== null) env.CUDA_VISIBLE_DEVICES = String(input.gpu);
  if (input.dataDir) env.HYPOTHESIS_DATA_DIR = input.dataDir;
  if (input.wandbProject !== null) env.WANDB_PROJECT = input.wandbProject;
  if (input.wandbEntity !== null) env.WANDB_ENTITY = input.wandbEntity;
  return env;
}
