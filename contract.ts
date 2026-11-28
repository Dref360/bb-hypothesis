// Shared between server.ts and host.ts. The host entry runs on the machine
// that holds the research repo (the project's default source), so gh, git and
// nvidia-smi run where the GPUs and the worktrees are.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** Tools the host entry may launch. Nothing else is executable through it. */
export const HOST_TOOLS = ["gh", "git", "nvidia-smi"] as const;
export type HostTool = (typeof HOST_TOOLS)[number];

/** Per-stream cap on captured output; longer output is cut and flagged. */
export const HOST_OUTPUT_CAP_BYTES = 1_000_000;

const absolutePath = z.string().min(1).startsWith("/");

export const execInputSchema = z
  .object({
    tool: z.enum(HOST_TOOLS),
    args: z.array(z.string().max(16_384)).max(256),
    /** Absolute working directory on the host. */
    cwd: absolutePath,
    /** Optional stdin, e.g. a comment body for `gh ... --body-file -`. */
    stdin: z.string().max(1_000_000).optional(),
    timeoutMs: z.number().int().min(1_000).max(25_000).default(20_000),
  })
  .strict();
export type ExecInput = z.input<typeof execInputSchema>;

export const execOutputSchema = z
  .object({
    /** null when the process did not exit normally (timeout, signal, not found). */
    exitCode: z.number().int().nullable(),
    stdout: z.string(),
    stderr: z.string(),
    timedOut: z.boolean(),
    /** The tool is not on the host's PATH. */
    notFound: z.boolean(),
    truncated: z.boolean(),
  })
  .strict();
export type ExecOutput = z.infer<typeof execOutputSchema>;

export const sizesInputSchema = z
  .object({
    root: absolutePath,
    /** Paths relative to `root`; entries escaping it are reported as null. */
    paths: z.array(z.string().min(1).max(4_096)).max(5_000),
  })
  .strict();
export const sizesOutputSchema = z
  .object({ sizes: z.record(z.string(), z.number().int().nullable()) })
  .strict();

// Experiment runs: detached processes the plugin launches, times and can stop.
// argv is executed directly (no shell); exit codes and times are kept on disk
// on the host, so they survive the host worker restarting.
const runId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);

export const runStartInputSchema = z
  .object({
    runId,
    cwd: absolutePath,
    argv: z.array(z.string().max(16_384)).min(1).max(256),
    env: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.string().max(4_096)),
    /** Absolute path of the combined stdout/stderr log; default: the host's state dir. */
    logPath: absolutePath.optional(),
  })
  .strict();
export type RunStartInput = z.infer<typeof runStartInputSchema>;

export const RUN_STATES = ["running", "exited", "killed", "lost"] as const;
export const runInfoSchema = z
  .object({
    state: z.enum(RUN_STATES),
    pid: z.number().int().nullable(),
    exitCode: z.number().int().nullable(),
    startedAt: z.number(),
    /** null while running; for `lost` runs, the moment the host noticed. */
    endedAt: z.number().nullable(),
    logTail: z.string(),
  })
  .strict();
export type RunInfo = z.infer<typeof runInfoSchema>;

export const runStatusInputSchema = z
  .object({ runIds: z.array(runId).max(500), tailBytes: z.number().int().min(0).max(65_536).default(2_000) })
  .strict();
export const runStatusOutputSchema = z
  .object({ runs: z.record(z.string(), runInfoSchema.nullable()) })
  .strict();

export const hostContract = defineRpcContract({
  exec: { input: execInputSchema, output: execOutputSchema },
  runStart: {
    input: runStartInputSchema,
    output: z.object({ pid: z.number().int(), startedAt: z.number() }).strict(),
  },
  runStatus: { input: runStatusInputSchema, output: runStatusOutputSchema, experimental_retryable: true },
  runKill: {
    input: z.object({ runIds: z.array(runId).max(500) }).strict(),
    output: z.object({ killed: z.array(z.string()) }).strict(),
  },
  sizes: { input: sizesInputSchema, output: sizesOutputSchema, experimental_retryable: true },
});
