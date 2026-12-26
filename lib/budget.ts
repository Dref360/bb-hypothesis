// Runs and the experiment-hour budget. Pure: no I/O.
import { z } from "zod";
import { RUN_STATES } from "../contract.ts";

export const WARN_THRESHOLDS = [0.75, 0.9] as const;

export const runRecordSchema = z.object({
  runId: z.string(),
  name: z.string(),
  /** The RESEARCH.md command it ran: `train`, `eval`, or another named command. */
  kind: z.string(),
  argv: z.array(z.string()),
  /** Repo-relative run directory, substituted for {run_dir}. */
  runDir: z.string(),
  logPath: z.string(),
  startedAt: z.number(),
  endedAt: z.number().nullable(),
  state: z.enum(RUN_STATES),
  exitCode: z.number().int().nullable(),
  /** GPU indices the run was given; empty without a GPU, and for runs from before multi-GPU claims. */
  gpus: z.array(z.number().int()).default([]),
});
export type RunRecord = z.input<typeof runRecordSchema>;

/** A run waiting for the claim's GPUs. It starts when enough free up and costs nothing until then. */
export const queuedRunSchema = z.object({
  queueId: z.string(),
  name: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  params: z.record(z.string(), z.string()).default({}),
  gpus: z.number().int().min(1),
  queuedAt: z.number(),
});
export type QueuedRun = z.infer<typeof queuedRunSchema>;

/**
 * Experiment-hours spent so far: every run counts from start to end (or now),
 * times the GPUs it holds, so one 4-GPU run costs the same as four 1-GPU runs.
 */
export function usedHours(runs: readonly RunRecord[], now: number): number {
  const ms = runs.reduce((total, run) => total + Math.max(0, (run.endedAt ?? now) - run.startedAt) * Math.max(1, run.gpus?.length ?? 0), 0);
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

/** Placeholders the plugin fills itself; the rest of `{name}` tokens are the agent's `params`. */
export const PLUGIN_PLACEHOLDERS = ["config", "run_dir", "env", "data", "worktree", "subproject"] as const;
const PLACEHOLDER = /\{([a-z][a-z0-9_]*)\}/g;

/** Named placeholders in a command template that the agent fills, in order of appearance. */
export function commandPlaceholders(template: string): string[] {
  const names = [...template.matchAll(PLACEHOLDER)].map((match) => match[1] as string);
  return [...new Set(names.filter((name) => !(PLUGIN_PLACEHOLDERS as readonly string[]).includes(name)))];
}

export interface FillExtras {
  /** Absolute worktree root, for {worktree}. */
  worktree?: string;
  /** Absolute sub-project folder in the worktree, for {subproject}. */
  subproject?: string;
  /** Values for the template's named placeholders, e.g. `{init_ckpt}`. */
  params?: Record<string, string>;
}

/**
 * Fills a command template. A `{config}` token is replaced by the agent's
 * arguments as separate words; `{config}` inside a word becomes plain text.
 * `{run_dir}`, `{env}`, `{data}`, `{worktree}` and `{subproject}` are filled
 * everywhere, the agent's arguments and params included; `{config}` inside an
 * argument is left alone. Every named placeholder needs a param, each one
 * literal word, and a param the template does not use is refused.
 */
export function fillCommand(template: string, config: readonly string[], runDir: string, envDir = "", dataDir = "", extras: FillExtras = {}): string[] {
  const paths = (word: string) =>
    word
      .replaceAll("{run_dir}", runDir)
      .replaceAll("{env}", envDir)
      .replaceAll("{data}", dataDir)
      .replaceAll("{worktree}", extras.worktree ?? "")
      .replaceAll("{subproject}", extras.subproject ?? extras.worktree ?? "");
  const wanted = commandPlaceholders(template);
  const params = extras.params ?? {};
  const missing = wanted.filter((name) => params[name] === undefined);
  if (missing.length > 0) throw new Error(`the command needs params ${missing.map((name) => `\`${name}\``).join(", ")}: ${template}`);
  const unknown = Object.keys(params).filter((name) => !wanted.includes(name));
  if (unknown.length > 0) {
    throw new Error(`the command has no placeholder for ${unknown.map((name) => `\`${name}\``).join(", ")}${wanted.length > 0 ? `; it takes ${wanted.map((name) => `\`${name}\``).join(", ")}` : ""}`);
  }
  const named = (word: string) => word.replace(PLACEHOLDER, (token, name: string) => (params[name] !== undefined ? paths(params[name]) : token));
  const args = config.map(paths);
  const argv: string[] = [];
  for (const word of splitCommand(template)) {
    if (word === "{config}") argv.push(...args);
    else argv.push(named(paths(word.replaceAll("{config}", args.join(" ")))));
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
  /** The GPU (or GPUs) the run may use; null runs without CUDA_VISIBLE_DEVICES. */
  gpu: number | readonly number[] | null;
  wandbProject: string | null;
  wandbEntity: string | null;
  /** RESEARCH.md's `env`, with {worktree} and {run_dir} placeholders. */
  extra?: Record<string, string>;
  worktree?: string;
  /** The experiment environment's directory, for {env}. */
  envDir?: string;
  /** RESEARCH.md's shared data directory, for {data}. */
  dataDir?: string | null;
  /** Absolute sub-project folder, for {subproject}. */
  subproject?: string;
}

/** Fills RESEARCH.md `env` values. */
export function fillEnvValues(extra: Record<string, string>, values: { worktree?: string; runDir?: string; envDir?: string; dataDir?: string | null; subproject?: string }): Record<string, string> {
  const fill = (value: string) =>
    value
      .replaceAll("{worktree}", values.worktree ?? "")
      .replaceAll("{run_dir}", values.runDir ?? "")
      .replaceAll("{env}", values.envDir ?? "")
      .replaceAll("{data}", values.dataDir ?? "")
      .replaceAll("{subproject}", values.subproject ?? values.worktree ?? "");
  return Object.fromEntries(Object.entries(extra).map(([key, value]) => [key, fill(value)]));
}

export function runEnv(input: RunEnvInput): Record<string, string> {
  const env: Record<string, string> = {
    ...fillEnvValues(input.extra ?? {}, { worktree: input.worktree, runDir: input.runDirAbs, envDir: input.envDir, dataDir: input.dataDir, subproject: input.subproject }),
    PYTHONUNBUFFERED: "1",
    HYPOTHESIS_ISSUE: String(input.issue),
    HYPOTHESIS_RUN_ID: input.runId,
    HYPOTHESIS_RUN_DIR: input.runDirAbs,
    WANDB_RUN_GROUP: `issue-${input.issue}`,
    WANDB_TAGS: `hypothesis,issue-${input.issue}`,
    WANDB_NAME: input.runId,
    WANDB_NOTES: `${input.name} · ${input.issueUrl}`,
  };
  const gpus = input.gpu === null ? [] : typeof input.gpu === "number" ? [input.gpu] : input.gpu;
  if (gpus.length > 0) env.CUDA_VISIBLE_DEVICES = gpus.join(",");
  if (input.dataDir) env.HYPOTHESIS_DATA_DIR = input.dataDir;
  if (input.wandbProject !== null) env.WANDB_PROJECT = input.wandbProject;
  if (input.wandbEntity !== null) env.WANDB_ENTITY = input.wandbEntity;
  return env;
}
