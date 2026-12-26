// Experiment surface: `claim`, `release`, `status`, `poll`, the agent tools,
// and the two schedules (budget monitor, auto-claim poller).
//
// The plugin's kv store is the source of truth for every claim. Thread
// metadata mirrors it for UI, but any API client (including the agent) can
// write thread metadata, so guards never read their inputs from there.
import {
  PluginCliError,
  cliCommand,
  type BbPluginApi,
  type PluginCliCommand,
  type PluginCliContext,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { RunInfo } from "./contract.ts";
import type { HostClient } from "./host-client.ts";
import {
  commandPlaceholders,
  fillCommand,
  fillEnvValues,
  formatHours,
  newWarnings,
  runEnv,
  runId as makeRunId,
  usedHours,
  type QueuedRun,
  type RunRecord,
} from "./lib/budget.ts";
import {
  MAX_ENV_ATTEMPTS,
  advance,
  describeEnv,
  envStateSchema,
  newBuild,
  setupHash,
  type EnvMode,
  type EnvState,
  type StepOutcome,
} from "./lib/envsetup.ts";
import {
  ExperimentError,
  VERDICTS,
  chooseProfile,
  claimOnGithub,
  commandsOf,
  experimentBranch,
  experimentPrompt,
  gpuPhrase,
  heldGpus,
  metadataSchema,
  planClaim,
  profilesAtCommit,
  releaseOnGithub,
  reportInputSchema,
  submitReport,
  type ExperimentDeps,
  type ReportInput,
  type ExperimentMetadata,
} from "./lib/experiment.ts";
import { parseGithubRemote } from "./lib/parse.ts";
import { failureExpired, newlyEnded, onIdle } from "./lib/watchdog.ts";
import { MACHINE_MODES, buildSlots, pickSlots, preferredMachine, slotKey, type MachineMode, type Slot, type Source } from "./lib/slots.ts";
import { issueBodyFrom, parseIssueBody } from "./lib/issue.ts";
import { buildCards } from "./lib/board.ts";
import { profileNames, type Profile } from "./lib/profiles.ts";
import { newHypothesisSchema, rpcContract, type Board, type NewHypothesis, type ThreadExperiment } from "./rpc-contract.ts";
import { RESEARCH_FILE } from "./lib/research.ts";
import { quickstartPrompt, quickstartTitle, setupPrompt, setupTitle, type AssistantKind } from "./lib/setup.ts";
import { resolveGpus, type RepoDeps, type RepoTarget } from "./lib/workspace.ts";

export const SECTION_NAME = "Experiments";
/** Runs a single issue may launch, as a backstop against loops. */
export const MAX_RUNS_PER_ISSUE = 200;
/** Runs that may wait in one issue's queue. */
export const MAX_QUEUED_RUNS = 100;

const recordSchema = metadataSchema.extend({
  threadId: z.string(),
  hostId: z.string(),
  projectId: z.string(),
});
export type ClaimRecord = z.infer<typeof recordSchema>;

export interface ExperimentSettings {
  baseBranch: string;
  model: string;
  permissionMode: "auto" | "accept-edits" | "full";
  /** Runs that may be active at once on one GPU slot, across all experiments. */
  maxRunsPerGpu: number;
  /** Most GPUs one issue may hold (its GPUs field). */
  maxGpusPerExperiment: number;
  envMode: EnvMode;
  /** Shared environment directory; empty means `<repo>/.venv`. */
  sharedEnvDir: string;
}

export interface ExperimentSurfaceOptions {
  bb: BbPluginApi;
  host: HostClient;
  resolveTarget(project: string | undefined, ctx: PluginCliContext): Promise<RepoTarget>;
  resolveSources(project: string | undefined, ctx: PluginCliContext): Promise<{ target: RepoTarget; sources: Source[] }>;
  setMachineMode(machine: string, mode: MachineMode): Promise<Record<string, MachineMode>>;
  repoDeps(target: RepoTarget, signal?: AbortSignal): Promise<RepoDeps>;
  experimentSettings(): Promise<ExperimentSettings>;
  /** Every tracked research project id, the active one included. */
  researchProjects(): Promise<string[]>;
  /** The project the board shows and the CLI defaults to. */
  activeProject(): Promise<string | null>;
  /** Make a project active (and tracked). */
  useProject(projectId: string): Promise<RepoTarget>;
  /** Stop tracking a project; returns the active project afterwards. */
  dropProject(projectId: string): Promise<string | null>;
}

const threadKey = (threadId: string) => `claim/${threadId}`;
const issueKey = (repo: string, issue: number) => `issue/${repo}#${issue}`;
const skipKey = (repo: string, issue: number) => `skip/${repo}#${issue}`;

const json = { type: "boolean", description: "Print machine-readable JSON" } as const;
const projectOption = {
  type: "string",
  description: "bb project id of the research repo; defaults to the plugin's project setting",
  placeholder: "proj_id",
} as const;

function issueNumber(raw: string): number {
  const match = /^#?(\d{1,7})$/.exec(raw.trim());
  if (match === null) {
    throw new PluginCliError(`"${raw}" is not an issue number.`, { code: "invalid_issue", hint: "Pass the number, e.g. `bb hypothesis claim 42`." });
  }
  return Number(match[1]);
}

function toCliError(error: unknown): never {
  if (error instanceof ExperimentError) throw new PluginCliError(error.message, { code: error.code, hint: error.hint });
  throw error;
}

function toolError(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}

const activeRuns = (record: Pick<ClaimRecord, "runs">) => record.runs.filter((run) => run.state === "running");
/** The physical GPU behind one of the claim's GPU indices; records from before multi-machine support use host + index. */
function cardKey(record: Pick<ClaimRecord, "gpuKey" | "gpuKeys" | "gpus" | "hostId" | "gpu">, gpu: number): string {
  const at = record.gpus.indexOf(gpu);
  if (at >= 0 && record.gpuKeys[at]) return record.gpuKeys[at] as string;
  if (gpu === record.gpu && record.gpuKey) return record.gpuKey;
  return slotKey(record.hostId, gpu, null);
}
/** Every physical GPU a claim holds. */
const cardsOf = (record: Pick<ClaimRecord, "gpuKey" | "gpuKeys" | "gpus" | "hostId" | "gpu">): string[] => heldGpus(record).map((gpu) => cardKey(record, gpu));
/** GPU indices a run uses; runs from before multi-GPU claims used the claim's GPU. */
const runGpus = (record: Pick<ClaimRecord, "gpus" | "gpu">, run: RunRecord): number[] => (run.gpus && run.gpus.length > 0 ? run.gpus : heldGpus(record).slice(0, 1));

export function registerExperiments(options: ExperimentSurfaceOptions): Record<string, PluginCliCommand> {
  const { bb, host } = options;
  const kv = bb.storage.kv;

  function depsFor(hostId: string, signal?: AbortSignal): ExperimentDeps {
    return {
      exec: (input) => host.call("exec", input, { hostId, signal }),
      sizes: async (root, paths) => (await host.call("sizes", { root, paths }, { hostId, signal })).sizes,
      now: () => Date.now(),
      nonce: () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36),
    };
  }

  async function readRecord(threadId: string): Promise<ClaimRecord | null> {
    const parsed = recordSchema.safeParse(await kv.get(threadKey(threadId)));
    return parsed.success ? parsed.data : null;
  }

  async function writeRecord(record: ClaimRecord): Promise<void> {
    await kv.set(threadKey(record.threadId), record);
    await kv.set(issueKey(record.repo, record.issue), record.threadId);
    touchIssue(record.repo, record.issue);
    const { threadId, hostId: _host, projectId: _project, ...meta } = record;
    await bb.sdk.threads.updatePluginMetadata({ threadId, set: meta }).catch((error: unknown) => {
      bb.log.warn(`could not mirror metadata to ${threadId}: ${(error as Error).message}`);
    });
    invalidateBoard(threadId);
  }

  // The board's GitHub view is cached briefly, per project; any change we make drops it.
  const boardCache = new Map<string, { at: number; board: Board }>();
  const BOARD_TTL_MS = 30_000;
  // GitHub's issue list lags a few seconds behind writes, so an issue the
  // plugin just created or relabelled is re-read by number for a while.
  const RECENT_ISSUE_MS = 3 * 60_000;
  /** `owner/name#number` → until when it is re-read. */
  const recentIssues = new Map<string, number>();
  function touchIssue(repo: string, issue: number): void {
    recentIssues.set(`${repo}#${issue}`, Date.now() + RECENT_ISSUE_MS);
  }
  function invalidateProjects(): void {
    boardCache.clear();
    bb.rpc.experimental_invalidate(["board", "projects"]);
  }
  function invalidateBoard(threadId?: string): void {
    boardCache.clear();
    bb.rpc.experimental_invalidate(["board", ...(threadId ? [`thread:${threadId}`] : [])]);
  }

  // Tools, the monitor and the CLI all rewrite records and environment
  // builds: serialize per key.
  const locks = new Map<string, Promise<unknown>>();
  function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    locks.set(key, next);
    void next.finally(() => {
      if (locks.get(key) === next) locks.delete(key);
    }).catch(() => undefined);
    return next;
  }
  function withRecord<T>(threadId: string, fn: (record: ClaimRecord | null) => Promise<T>): Promise<T> {
    return withLock(`claim:${threadId}`, async () => fn(await readRecord(threadId)));
  }

  async function allRecords(): Promise<ClaimRecord[]> {
    const keys = await kv.list("claim/");
    const records = await Promise.all(keys.map((key) => readRecord(key.slice("claim/".length))));
    return records.filter((record): record is ClaimRecord => record !== null).sort((a, b) => b.claimedAt - a.claimedAt);
  }

  async function githubRepo(deps: ExperimentDeps, cwd: string): Promise<string> {
    const remote = await deps.exec({ tool: "git", args: ["remote", "get-url", "origin"], cwd });
    const repo = remote.exitCode === 0 ? parseGithubRemote(remote.stdout) : null;
    if (repo === null) throw new PluginCliError("The research repo has no GitHub origin.", { code: "no_github", hint: "Run `bb hypothesis doctor`." });
    return repo;
  }

  async function ensureSection(): Promise<string | null> {
    try {
      const sections = await bb.sdk.threadSections.list();
      const existing = sections.find((section) => section.name === SECTION_NAME);
      return existing?.id ?? (await bb.sdk.threadSections.create({ name: SECTION_NAME })).id;
    } catch (error) {
      bb.log.warn(`could not prepare the ${SECTION_NAME} section: ${(error as Error).message}`);
      return null;
    }
  }

  async function worktreeOf(threadId: string, signal?: AbortSignal): Promise<string | null> {
    const thread = await bb.sdk.threads.get({ threadId, signal });
    if (thread.environmentId === null) return null;
    const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId, signal });
    return environment.path ?? null;
  }

  async function notify(threadId: string, text: string): Promise<void> {
    await bb.sdk.threads
      .send({ threadId, mode: "auto", input: [{ type: "text", text, mentions: [] }] })
      .catch((error: unknown) => bb.log.warn(`could not message ${threadId}: ${(error as Error).message}`));
  }

  // -------------------------------------------------------------------------
  // Runs and the budget.

  /** Pulls the host's view of every unfinished run into the record. */
  async function refreshRuns(record: ClaimRecord, signal?: AbortSignal): Promise<ClaimRecord> {
    return (await refreshRunsWithTails(record, 0, signal)).record;
  }

  async function refreshRunsWithTails(record: ClaimRecord, tailBytes: number, signal?: AbortSignal): Promise<{ record: ClaimRecord; tails: Record<string, string> }> {
    const open = activeRuns(record).map((run) => run.runId);
    if (open.length === 0) return { record, tails: {} };
    const { runs } = await host.call("runStatus", { runIds: open, tailBytes }, { hostId: record.hostId, signal });
    const tails = Object.fromEntries(Object.entries(runs).map(([id, info]) => [id, info?.logTail ?? ""]));
    return { tails, record: {
      ...record,
      runs: record.runs.map((run) => {
        const info: RunInfo | null | undefined = runs[run.runId];
        if (info === undefined || info === null || info.state === "running") return run;
        return { ...run, state: info.state, exitCode: info.exitCode, endedAt: info.endedAt ?? Date.now() };
      }),
    } };
  }

  /** Warns at 75% and 90%; at 100% stops every run and tells the agent to report. */
  async function enforceBudget(record: ClaimRecord): Promise<ClaimRecord> {
    if (record.status !== "running") return record;
    const now = Date.now();
    const used = usedHours(record.runs, now);
    let next = record;
    if (used >= record.budgetHours && record.exhaustedAt === null) {
      const open = activeRuns(record).map((run) => run.runId);
      if (open.length > 0) await host.call("runKill", { runIds: open }, { hostId: record.hostId });
      next = {
        ...record,
        exhaustedAt: now,
        warned: [...new Set([...record.warned, 0.75, 0.9])],
        runs: record.runs.map((run) => (open.includes(run.runId) ? { ...run, state: "killed" as const, endedAt: now } : run)),
        queue: [],
      };
      await notify(
        record.threadId,
        `⏱️ Budget exhausted: ${formatHours(used)} of ${record.budgetHours}h used.${open.length > 0 ? ` Stopped ${open.length} running run(s): ${open.join(", ")}.` : ""}${record.queue.length > 0 ? ` Cancelled ${record.queue.length} queued run(s).` : ""} No new runs can start. Report now with hypothesis_report: use the evidence you have, and say \`inconclusive\` unless the success bar is already clearly met or clearly missed.`,
      );
      bb.log.info(`#${record.issue} budget exhausted`);
      return next;
    }
    const warnings = newWarnings(used, record.budgetHours, record.warned);
    if (warnings.length > 0) {
      next = { ...record, warned: [...record.warned, ...warnings] };
      await notify(
        record.threadId,
        `⏱️ Budget: ${formatHours(used)} of ${record.budgetHours}h used (${Math.round((used / record.budgetHours) * 100)}%). ${formatHours(record.budgetHours - used)} left. Plan the remaining runs so you can still report; at 100% running runs are stopped.`,
      );
    }
    return next;
  }

  // -------------------------------------------------------------------------
  // Experiment environments (RESEARCH.md `setup`). Setup steps run as host
  // runs like experiments do, but never count against a budget.

  const sharedEnvKey = (hostId: string, dir: string) => `env/shared/${hostId}:${dir}`;

  async function readSharedEnv(key: string): Promise<EnvState | null> {
    const parsed = envStateSchema.safeParse(await kv.get(key));
    return parsed.success ? parsed.data : null;
  }

  async function stepOutcome(env: EnvState, signal?: AbortSignal): Promise<StepOutcome> {
    const runId = env.stepRunIds[env.step];
    if (runId === undefined) return { kind: "running" };
    const info = (await host.call("runStatus", { runIds: [runId], tailBytes: 2_000 }, { hostId: env.hostId, signal })).runs[runId];
    if (info === null || info === undefined) return { kind: "gone", logTail: "" };
    if (info.state === "running") return { kind: "running" };
    if (info.state === "exited") return { kind: "exited", exitCode: info.exitCode, logTail: info.logTail };
    return { kind: "gone", logTail: info.logTail };
  }

  /** Checks the current setup step and starts the next one when it is due. */
  async function stepBuild(env: EnvState, signal?: AbortSignal): Promise<EnvState> {
    if (env.state !== "building") return env;
    const { env: next, start } = advance(env, await stepOutcome(env, signal), Date.now());
    if (start === null) return next;
    const argv = next.steps[start];
    if (argv === undefined || argv.length === 0) return { ...next, state: "failed", error: `setup step ${start + 1} is empty` };
    const id = `${next.prefix}-${start + 1}-${Date.now().toString(36)}`.slice(0, 64);
    await host.call(
      "runStart",
      { runId: id, cwd: next.cwd, argv, env: { ...next.env, PYTHONUNBUFFERED: "1", HYPOTHESIS_ENV: next.dir } },
      { hostId: next.hostId, signal },
    );
    return { ...next, stepRunIds: [...next.stepRunIds.slice(0, start), id] };
  }

  const joinDir = (root: string, dir: string) => (dir ? `${root.replace(/\/+$/, "")}/${dir}` : root);

  /**
   * Where a claim's environment lives. Profiles that share the root file's
   * setup share the base directory; a profile with its own setup gets
   * `<base>-<suffix>`, so identical setups (same commands, same folder) share one.
   */
  function envDirOf(settings: Pick<ExperimentSettings, "envMode" | "sharedEnvDir">, repoPath: string, worktree: string, envSuffix: string | null): { mode: EnvMode; dir: string } {
    const base = settings.envMode === "per-worktree" ? `${worktree}/.venv` : settings.sharedEnvDir.trim().replace(/\/+$/, "") || `${repoPath}/.venv`;
    return { mode: settings.envMode, dir: envSuffix ? `${base}-${envSuffix}` : base };
  }

  async function envDirFor(record: Pick<ClaimRecord, "repoPath" | "envSuffix">, worktree: string): Promise<{ mode: EnvMode; dir: string }> {
    return envDirOf(await options.experimentSettings(), record.repoPath, worktree, record.envSuffix);
  }

  /** RESEARCH.md `env` for the setup steps of a build in `checkout`. */
  function setupEnv(extra: Record<string, string>, checkout: string, dir: string, envDir: string, dataDir: string | null): Record<string, string> {
    return fillEnvValues(extra, { worktree: checkout, runDir: "", envDir, dataDir, subproject: joinDir(checkout, dir) });
  }

  type EnvCheck = { ready: true; dir: string; note: string | null } | { ready: false; message: string };

  function toCheck(env: EnvState, mode: EnvMode, note: string | null): EnvCheck {
    if (env.state === "ready") return { ready: true, dir: env.dir, note };
    if (env.state === "building") {
      return { ready: false, message: `${describeEnv(env, mode)}\nSetup time does not count against the budget. Call hypothesis_run again in a few minutes; hypothesis_runs shows progress.` };
    }
    const next =
      mode === "shared"
        ? "A human has to fix RESEARCH.md's setup (or the machine) and run `bb hypothesis env --rebuild`."
        : `Gave up after ${env.attempts} attempt(s).`;
    return { ready: false, message: `${describeEnv(env, mode)}\n${next} If no environment can be built, report \`inconclusive\` and say why.` };
  }

  /** Makes sure the run environment exists, starting or advancing its build. */
  async function ensureEnv(record: ClaimRecord, worktree: string, signal?: AbortSignal): Promise<{ check: EnvCheck; record: ClaimRecord }> {
    const { mode, dir } = await envDirFor(record, worktree);
    if (record.setup.length === 0) return { check: { ready: true, dir, note: null }, record };
    if (mode === "per-worktree") {
      const fresh = (attempts: number) =>
        newBuild(
          record.setup,
          dir,
          { hostId: record.hostId, cwd: joinDir(worktree, record.setupDir), prefix: `i${record.issue}-env${attempts}` },
          Date.now(),
          attempts,
          setupEnv(record.runEnv, worktree, record.dir, dir, record.dataDir),
        );
      let env = record.envState ?? fresh(1);
      env = await stepBuild(env, signal);
      // A failure noticed now is retried at once, up to MAX_ENV_ATTEMPTS builds.
      if (env.state === "failed" && env.attempts < MAX_ENV_ATTEMPTS) env = await stepBuild(fresh(env.attempts + 1), signal);
      return { check: toCheck(env, mode, null), record: { ...record, envState: env } };
    }
    if (record.repoPath === "" && (await options.experimentSettings()).sharedEnvDir.trim() === "") {
      return { check: { ready: false, message: "This claim predates environment support. Set the plugin's sharedEnvDir, or release and re-claim the issue." }, record };
    }
    const hash = setupHash(record.setup);
    return withLock(`env:${record.hostId}:${dir}`, async () => {
      const key = sharedEnvKey(record.hostId, dir);
      let env = await readSharedEnv(key);
      env ??= newBuild(
        record.setup,
        dir,
        { hostId: record.hostId, cwd: joinDir(record.repoPath, record.setupDir), prefix: `env-${hash}` },
        Date.now(),
        1,
        setupEnv(record.runEnv, record.repoPath, record.dir, dir, record.dataDir),
      );
      env = await stepBuild(env, signal);
      await kv.set(key, env);
      const note =
        env.state === "ready" && env.setupHash !== hash
          ? "Note: the shared environment was built from different setup commands than this claim's RESEARCH.md. Mention it in the report if it could matter."
          : null;
      return { check: toCheck(env, mode, note), record };
    });
  }

  /** Advances shared builds; returns the directories whose build finished or failed this time. */
  async function advanceSharedBuilds(): Promise<Map<string, EnvState>> {
    const settled = new Map<string, EnvState>();
    for (const key of await kv.list("env/shared/")) {
      const env = await readSharedEnv(key);
      if (env?.state !== "building") continue;
      await withLock(`env:${env.hostId}:${env.dir}`, async () => {
        const current = await readSharedEnv(key);
        if (current?.state !== "building") return;
        const next = await stepBuild(current);
        await kv.set(key, next);
        if (next.state !== "building") settled.set(`${next.hostId}:${next.dir}`, next);
      }).catch((error: unknown) => bb.log.warn(`shared environment build failed to advance: ${(error as Error).message}`));
    }
    return settled;
  }

  async function threadStatus(threadId: string): Promise<string | null> {
    return bb.sdk.threads.get({ threadId }).then((thread) => thread.status, () => null);
  }

  function endedMessage(ended: RunRecord[], tails: Record<string, string>, record: ClaimRecord): string {
    const now = Date.now();
    return [
      `🏁 ${ended.length === 1 ? "A run finished" : `${ended.length} runs finished`}:`,
      ...ended.map((run) => {
        const outcome = run.state === "exited" ? `exit ${run.exitCode}` : run.state;
        const tail = (tails[run.runId] ?? "").trim().split("\n").slice(-8).join("\n");
        return `- ${run.runId} (${run.name}): ${outcome} after ${formatHours(((run.endedAt ?? now) - run.startedAt) / 3_600_000)}${tail ? `\n  last log lines:\n${tail.replace(/^/gm, "    ")}` : ""}`;
      }),
      `${activeRuns(record).length} run(s) still active. Budget: ${formatHours(usedHours(record.runs, now))} of ${record.budgetHours}h used.`,
    ].join("\n");
  }

  async function monitorOnce(): Promise<void> {
    const settledShared = await advanceSharedBuilds();
    const settings = await options.experimentSettings();
    for (const candidate of await allRecords()) {
      if (candidate.status !== "running") continue;
      await withRecord(candidate.threadId, async (record) => {
        if (record === null || record.status !== "running") return;
        const refreshed = await refreshRunsWithTails(record, 1_500);
        let next = refreshed.record;
        const ended = newlyEnded(record.runs, next.runs);
        const envBefore = next.envState?.state;
        if (next.envState?.state === "building") next = { ...next, envState: await stepBuild(next.envState) };
        let envSettled: EnvState | null = envBefore === "building" && next.envState?.state !== "building" ? next.envState : null;
        if (envSettled === null && settings.envMode === "shared" && next.setup.length > 0) {
          envSettled = settledShared.get(`${next.hostId}:${envDirOf(settings, next.repoPath, "", next.envSuffix).dir}`) ?? null;
        }
        next = await enforceBudget(next);
        let startedFromQueue: RunRecord[] = [];
        if (next.status === "running" && next.queue.length > 0) {
          const drained = await drainQueue(next).catch((error: unknown) => {
            bb.log.warn(`could not start queued runs for #${next.issue}: ${(error as Error).message}`);
            return { record: next, started: [] as RunRecord[] };
          });
          next = drained.record;
          startedFromQueue = drained.started;
        }
        if (next.status === "running" && (ended.length > 0 || envSettled !== null || next.failedAt !== null)) {
          const status = await threadStatus(next.threadId);
          if (failureExpired(next.failedAt, status ?? "", Date.now())) {
            await writeRecord(next);
            await closeOut(next, "failure");
            return;
          }
          // Wake an idle agent; a busy one sees it through hypothesis_runs.
          if (status === "idle") {
            const parts: string[] = [];
            if (ended.length > 0) parts.push(endedMessage(ended, refreshed.tails, next));
            if (startedFromQueue.length > 0) parts.push(`▶️ Started from the queue: ${startedFromQueue.map((run) => `${run.runId} (${run.name}, ${gpuPhrase(run.gpus ?? [])})`).join(", ")}.${next.queue.length > 0 ? ` ${next.queue.length} still queued.` : ""}`);
            if (envSettled !== null) parts.push(envSettled.state === "ready" ? "🧰 The experiment environment is ready. Launch your runs with hypothesis_run." : `🧰 The experiment environment failed to build:\n${envSettled.error ?? ""}`);
            if (parts.length > 0) await notify(next.threadId, parts.join("\n\n"));
          }
        }
        if (next !== record) await writeRecord(next);
      }).catch((error: unknown) => bb.log.warn(`budget monitor failed for #${candidate.issue}: ${(error as Error).message}`));
    }
  }

  // -------------------------------------------------------------------------
  // Watchdog: an agent that goes quiet, or a thread that fails.

  async function envBuildingFor(record: ClaimRecord): Promise<boolean> {
    if (record.setup.length === 0) return false;
    const settings = await options.experimentSettings();
    if (settings.envMode === "per-worktree") return record.envState?.state === "building";
    const env = await readSharedEnv(sharedEnvKey(record.hostId, envDirOf(settings, record.repoPath, "", record.envSuffix).dir));
    return env?.state === "building";
  }

  const CLOSE_OUT_REASONS = {
    watchdog:
      "The agent ended its turn without calling hypothesis_report and with no runs going, then did it again after a reminder. The plugin closed the issue as inconclusive. Whatever evidence the agent produced is committed on the branch for a human to judge.",
    failure:
      "The experiment thread failed and did not recover within 15 minutes, so the plugin closed the issue as inconclusive. Whatever evidence the agent produced is committed on the branch for a human to judge.",
  } as const;

  /** Posts an `inconclusive` verdict on the agent's behalf and frees the GPU. */
  async function closeOut(record: ClaimRecord, by: "watchdog" | "failure"): Promise<void> {
    const open = activeRuns(record).map((run) => run.runId);
    if (open.length > 0) await host.call("runKill", { runIds: open }, { hostId: record.hostId }).catch(() => undefined);
    const now = Date.now();
    const runs = record.runs.map((run) => (open.includes(run.runId) ? { ...run, state: "killed" as const, endedAt: now } : run));
    const exited = runs.filter((run) => run.state === "exited" && run.exitCode === 0).length;
    const report: ReportInput = {
      verdict: "inconclusive",
      result: `**Closed automatically by the plugin (${by === "watchdog" ? "no report from the agent" : "the experiment thread failed"}).** ${runs.length} tracked run(s), ${exited} of them exited cleanly; see the table below. No verdict was reasoned from them.`,
      reasoning: by === "failure" && record.failureMessage ? `${CLOSE_OUT_REASONS.failure}\n\nLast error: ${record.failureMessage}` : CLOSE_OUT_REASONS[by],
      runs: [],
    };
    const worktree = await worktreeOf(record.threadId).catch(() => null);
    const deps = depsFor(record.hostId);
    let commentUrl: string | null = null;
    let pushedBranch: string | null = null;
    if (worktree !== null) {
      const outcome = await submitReport(deps, { meta: { ...record, runs }, worktree, threadId: record.threadId, runs }, report);
      commentUrl = outcome.commentUrl;
      pushedBranch = outcome.pushedBranch;
    } else {
      const body = `<!-- bb-hypothesis:verdict verdict=inconclusive -->\n## 🤖 Verdict: ➖ **inconclusive**\n\n${report.result}\n\n${report.reasoning}\n\nThe worktree could not be found, so nothing was committed.`;
      commentUrl = (await deps.exec({ tool: "gh", args: ["issue", "comment", String(record.issue), "--repo", record.repo, "--body-file", "-"], cwd: record.repoPath || "/", stdin: body })).stdout.trim() || null;
      await deps.exec({ tool: "gh", args: ["issue", "edit", String(record.issue), "--repo", record.repo, "--remove-label", "in-progress", "--add-label", "inconclusive"], cwd: record.repoPath || "/" });
    }
    await writeRecord({ ...record, runs, queue: [], status: "reported", verdict: "inconclusive", closedBy: by, reportedAt: now, commentUrl, pushedBranch });
    bb.log.info(`#${record.issue} closed out as inconclusive (${by})`);
  }

  bb.events.on("thread.idle", async ({ thread }) => {
    if ((await readRecord(thread.id)) === null) return;
    await withRecord(thread.id, async (current) => {
      if (current === null || current.status !== "running") return;
      const record = await refreshRuns(current);
      const action = onIdle({ status: record.status, runs: record.runs, queued: record.queue.length, envBuilding: await envBuildingFor(record), nudgedAt: record.nudgedAt });
      if (action.kind === "ignore") {
        if (record !== current) await writeRecord(record);
        return;
      }
      if (action.kind === "nudge") {
        await writeRecord({ ...record, nudgedAt: Date.now() });
        await notify(
          record.threadId,
          "⏰ You ended your turn with no runs going and no verdict. Either launch the next run with hypothesis_run, or call hypothesis_report now. If this turn also ends without either, the plugin will close the issue as `inconclusive`.",
        );
        return;
      }
      await closeOut(record, "watchdog");
    }).catch((error: unknown) => bb.log.warn(`watchdog failed for ${thread.id}: ${(error as Error).message}`));
  });

  bb.events.on("thread.failed", async ({ thread, error }) => {
    if ((await readRecord(thread.id)) === null) return;
    await withRecord(thread.id, async (record) => {
      if (record === null || record.status !== "running" || record.failedAt !== null) return;
      await writeRecord({ ...record, failedAt: Date.now(), failureMessage: error });
    });
  });

  bb.events.on("thread.active", async ({ thread }) => {
    if ((await readRecord(thread.id)) === null) return;
    await withRecord(thread.id, async (record) => {
      if (record === null || record.failedAt === null) return;
      await writeRecord({ ...record, failedAt: null, failureMessage: null });
    });
  });

  bb.background.schedule("budget-monitor", "* * * * *", monitorOnce);

  // -------------------------------------------------------------------------
  // Agent tools: only experiment threads get them.

  const notExperiment = () => toolError("This thread is not a hypothesis experiment.");

  bb.agents.registerTool({
    name: "hypothesis_spec",
    description: "Re-read the pre-registered hypothesis, success bar, budget, GPUs, commands and their placeholders, and the editable and protected paths for this experiment thread.",
    presentation: { label: { pending: "Reading the hypothesis spec", completed: "Read the hypothesis spec" } },
    parameters: z.object({}),
    async execute(_params, { threadId }) {
      const record = await readRecord(threadId);
      if (record === null) return notExperiment();
      const commands = commandsOf(record);
      return JSON.stringify(
        {
          issue: `#${record.issue} ${record.issueUrl}`,
          status: record.status,
          subproject: record.subproject,
          runsStartIn: record.dir || ".",
          spec: record.spec,
          budget: { hours: record.budgetHours, used: Number(usedHours(record.runs, Date.now()).toFixed(3)), exhausted: record.exhaustedAt !== null, unit: "GPU-hours: each run's wall-clock time times its GPUs" },
          seeds: record.seeds,
          gpus: heldGpus(record),
          commands: Object.fromEntries(Object.entries(commands).map(([name, template]) => [name, { template, params: commandPlaceholders(template) }])),
          queued: record.queue.map((item) => ({ queueId: item.queueId, name: item.name, command: item.command, gpus: item.gpus })),
          editable: record.editable,
          protected: record.protected,
          base: `${record.baseBranch}@${record.baseSha.slice(0, 10)}`,
          branchOnReport: experimentBranch(record),
        },
        null,
        2,
      );
    },
  });

  interface RunRequest {
    name: string;
    command: string;
    args: string[];
    params: Record<string, string>;
    gpus: number;
  }

  /** Held GPUs that can take another run, least loaded first. Every experiment's runs on a card count. */
  async function freeGpus(record: ClaimRecord): Promise<number[]> {
    const held = heldGpus(record);
    if (held.length === 0) return [];
    const { maxRunsPerGpu } = await options.experimentSettings();
    const others = (await allRecords()).filter((other) => other.threadId !== record.threadId && other.status === "running");
    const load = (gpu: number) => {
      const key = cardKey(record, gpu);
      const mine = activeRuns(record).filter((run) => runGpus(record, run).includes(gpu)).length;
      const theirs = others.flatMap((other) => activeRuns(other).filter((run) => runGpus(other, run).some((index) => cardKey(other, index) === key))).length;
      return mine + theirs;
    };
    return held
      .map((gpu, order) => ({ gpu, order, load: load(gpu) }))
      .filter((slot) => slot.load < maxRunsPerGpu)
      .sort((a, b) => a.load - b.load || a.order - b.order)
      .map((slot) => slot.gpu);
  }

  /** Builds a run's argv, or the reason it cannot run. Pure apart from the paths it is given. */
  function buildArgv(record: ClaimRecord, request: RunRequest, paths: { runDir: string; envDir: string; worktree: string }): { argv: string[] } | { error: string } {
    const commands = commandsOf(record);
    const template = commands[request.command];
    if (template === undefined) {
      if (request.command === "eval" && commands.eval === undefined) return { error: "RESEARCH.md has no eval_cmd (or commands.eval); evaluation happens inside the training command." };
      return { error: `RESEARCH.md has no \`${request.command}\` command. Commands: ${Object.keys(commands).map((name) => `\`${name}\``).join(", ") || "none"}.` };
    }
    try {
      return {
        argv: fillCommand(template, request.args, paths.runDir, paths.envDir, record.dataDir ?? "", {
          worktree: paths.worktree,
          subproject: joinDir(paths.worktree, record.dir),
          params: request.params,
        }),
      };
    } catch (error) {
      return { error: `Cannot build the command: ${(error as Error).message}` };
    }
  }

  /** Starts one run on `gpus` (the caller checked capacity and the environment). */
  async function startRun(record: ClaimRecord, request: RunRequest, gpus: number[], worktree: string, envDir: string, signal?: AbortSignal): Promise<{ record: ClaimRecord; run: RunRecord } | { error: string }> {
    const id = makeRunId(record.issue, record.runs.length + 1, request.name);
    const runDir = `hypothesis/${record.issue}/runs/${id}`;
    const built = buildArgv(record, request, { runDir, envDir, worktree });
    if ("error" in built) return built;
    const env = runEnv({
      issue: record.issue,
      issueUrl: record.issueUrl,
      runId: id,
      name: request.name,
      runDirAbs: `${worktree}/${runDir}`,
      gpu: gpus,
      wandbProject: record.wandbProject,
      wandbEntity: record.wandbEntity,
      extra: record.runEnv,
      worktree,
      envDir,
      dataDir: record.dataDir,
      subproject: joinDir(worktree, record.dir),
    });
    const logPath = `${worktree}/${runDir}/output.log`;
    const started = await host.call("runStart", { runId: id, cwd: joinDir(worktree, record.dir), argv: built.argv, env, logPath }, { hostId: record.hostId, signal });
    const run: ClaimRecord["runs"][number] = {
      runId: id,
      name: request.name,
      kind: request.command,
      argv: built.argv,
      runDir,
      logPath,
      startedAt: started.startedAt,
      endedAt: null,
      state: "running",
      exitCode: null,
      gpus,
    };
    return { record: { ...record, runs: [...record.runs, run] }, run };
  }

  /** Starts queued runs, oldest first, while GPUs are free. Stops at the first run that does not fit. */
  async function drainQueue(record: ClaimRecord, signal?: AbortSignal): Promise<{ record: ClaimRecord; started: RunRecord[] }> {
    let next = record;
    const started: RunRecord[] = [];
    if (next.queue.length === 0 || next.status !== "running") return { record: next, started };
    if (next.exhaustedAt !== null || usedHours(next.runs, Date.now()) >= next.budgetHours) return { record: { ...next, queue: [] }, started };
    const worktree = await worktreeOf(next.threadId, signal);
    if (worktree === null) return { record: next, started };
    const ensured = await ensureEnv(next, worktree, signal);
    next = ensured.record;
    if (!ensured.check.ready) return { record: next, started };
    while (next.queue.length > 0 && next.runs.length < MAX_RUNS_PER_ISSUE) {
      const head = next.queue[0] as QueuedRun;
      const free = await freeGpus(next);
      if (free.length < head.gpus) break;
      const result = await startRun(next, head, free.slice(0, head.gpus), worktree, ensured.check.dir, signal);
      const rest = next.queue.slice(1);
      if ("error" in result) {
        // Checked when it was queued, so this only happens if the claim changed; drop it rather than block the queue.
        bb.log.warn(`#${next.issue}: dropped queued run ${head.queueId}: ${result.error}`);
        next = { ...next, queue: rest };
        continue;
      }
      next = { ...result.record, queue: rest };
      started.push(result.run);
    }
    return { record: next, started };
  }

  bb.agents.registerTool({
    name: "hypothesis_run",
    description:
      "Launch one experiment run in the background: fills one of RESEARCH.md's commands (default `train`) with your arguments in place of {config} and your params in its named placeholders, and runs it without a shell in your sub-project folder on your GPU(s). When no GPU is free the run is queued and starts by itself. Returns at once; poll with hypothesis_runs. Every run counts against the budget.",
    instructions: "In a hypothesis experiment thread, launch every training or evaluation run, smoke tests included, with hypothesis_run.",
    presentation: { label: { pending: "Launching an experiment run", completed: "Launched an experiment run" } },
    parameters: z.object({
      name: z.string().trim().min(1).max(80).describe("Short label, e.g. `it10-seed0` or `smoke`"),
      args: z.array(z.string().max(4_096)).max(200).default([]).describe("Arguments that replace {config}, one word per item, e.g. [\"experiments/mlp.py\", \"--seed\", \"0\", \"--output\", \"{run_dir}/result.json\"]. {run_dir} (this run's results directory), {env}, {data}, {worktree} and {subproject} are filled in."),
      command: z.string().trim().min(1).max(32).optional().describe("Which RESEARCH.md command to run: `train` (default), `eval`, or another name from hypothesis_spec"),
      kind: z.enum(["train", "eval"]).optional().describe("Older name for `command`"),
      params: z.record(z.string().regex(/^[a-z][a-z0-9_]*$/), z.string().max(4_096)).default({}).describe("Values for the command's named placeholders, e.g. {\"init_ckpt\": \"{data}/rtmpose-l.pth\"}; hypothesis_spec lists them"),
      gpus: z.number().int().min(1).max(64).default(1).describe("GPUs this run uses (for multi-GPU training); at most the GPUs the experiment holds"),
    }),
    async execute(params, { threadId, signal }) {
      return withRecord(threadId, async (current) => {
        if (current === null) return notExperiment();
        if (current.status !== "running") return toolError(`Issue #${current.issue} is ${current.status}; no more runs.`);
        let record = await refreshRuns(current, signal);
        const save = async () => {
          if (record !== current) await writeRecord(record);
        };
        const used = usedHours(record.runs, Date.now());
        if (record.exhaustedAt !== null || used >= record.budgetHours) {
          await save();
          return toolError(`Budget exhausted (${formatHours(used)} of ${record.budgetHours}h). Report now with hypothesis_report.`);
        }
        if (record.runs.length + record.queue.length >= MAX_RUNS_PER_ISSUE) {
          await save();
          return toolError(`This issue already launched or queued ${MAX_RUNS_PER_ISSUE} runs, the limit.`);
        }
        const request: RunRequest = { name: params.name, command: params.command ?? params.kind ?? "train", args: params.args, params: params.params, gpus: params.gpus };
        const held = heldGpus(record);
        if (held.length > 0 && request.gpus > held.length) {
          await save();
          return toolError(`This experiment holds ${gpuPhrase(held)}, so a run cannot use ${request.gpus}. Ask for at most ${held.length}.`);
        }
        // Catch a missing command or param now, not when a queued run would start.
        const check = buildArgv(record, request, { runDir: "{run_dir}", envDir: "{env}", worktree: "{worktree}" });
        if ("error" in check) {
          await save();
          return toolError(check.error);
        }
        const worktree = await worktreeOf(threadId, signal);
        if (worktree === null) return toolError("Could not find this thread's worktree.");
        const ensured = await ensureEnv(record, worktree, signal);
        record = ensured.record;
        if (!ensured.check.ready) {
          await save();
          return ensured.check.message;
        }
        // Earlier queued runs go first.
        const drained = await drainQueue(record, signal);
        record = drained.record;
        const free = held.length === 0 ? [] : await freeGpus(record);
        if (held.length > 0 && (record.queue.length > 0 || free.length < request.gpus)) {
          if (record.queue.length >= MAX_QUEUED_RUNS) {
            await save();
            return toolError(`${MAX_QUEUED_RUNS} runs are already queued. Wait for some to start, or cancel some with hypothesis_stop_run.`);
          }
          const queueId = `q${record.queueSeq + 1}`;
          record = {
            ...record,
            queueSeq: record.queueSeq + 1,
            queue: [...record.queue, { queueId, name: request.name, command: request.command, args: request.args, params: request.params, gpus: request.gpus, queuedAt: Date.now() }],
          };
          await save();
          const busy = activeRuns(record).map((run) => run.runId);
          return [
            `Queued ${queueId} (${request.name}), position ${record.queue.length}: ${gpuPhrase(held)} ${held.length === 1 ? "is" : "are"} busy${busy.length > 0 ? ` with ${busy.join(", ")}` : ""}.`,
            drained.started.length > 0 ? `Started from the queue first: ${drained.started.map((run) => run.runId).join(", ")}.` : null,
            "It starts by itself when a GPU frees up, and costs nothing until then. End your turn; you are messaged when runs finish. Cancel it with hypothesis_stop_run.",
          ]
            .filter(Boolean)
            .join("\n");
        }
        const result = await startRun(record, request, free.slice(0, request.gpus), worktree, ensured.check.dir, signal);
        if ("error" in result) {
          await save();
          return toolError(result.error);
        }
        record = result.record;
        await save();
        return [
          drained.started.length > 0 ? `Started from the queue first: ${drained.started.map((run) => run.runId).join(", ")}.` : null,
          `Started ${result.run.runId}${(result.run.gpus ?? []).length > 0 ? ` on ${gpuPhrase(result.run.gpus ?? [])}` : ""}.`,
          `Command: ${result.run.argv.join(" ")}${record.dir ? ` (in ${record.dir}/)` : ""}`,
          `Log: ${result.run.runDir}/output.log · results dir: ${result.run.runDir} ($HYPOTHESIS_RUN_DIR)`,
          `Budget: ${formatHours(used)} of ${record.budgetHours}h used before this run; ${activeRuns(record).length} run(s) active.`,
          "Poll with hypothesis_runs.",
          ensured.check.note,
        ]
          .filter(Boolean)
          .join("\n");
      });
    },
  });

  bb.agents.registerTool({
    name: "hypothesis_runs",
    description: "Show this experiment's runs (state, duration, exit code, GPUs), the queue, the tail of their logs, and the budget used.",
    presentation: { label: { pending: "Checking experiment runs", completed: "Checked experiment runs" }, suppress: true },
    parameters: z.object({
      runId: z.string().optional().describe("Only this run; omit for all"),
      tailBytes: z.number().int().min(0).max(16_000).default(1_500).describe("Log bytes to show per active or selected run"),
    }),
    async execute(params, { threadId, signal }) {
      return withRecord(threadId, async (current) => {
        if (current === null) return notExperiment();
        let record = await refreshRuns(current, signal);
        if (record.status === "running" && record.queue.length > 0) record = (await drainQueue(record, signal)).record;
        if (record !== current) await writeRecord(record);
        const selected = params.runId === undefined ? record.runs : record.runs.filter((run) => run.runId === params.runId);
        if (params.runId !== undefined && selected.length === 0 && !record.queue.some((item) => item.queueId === params.runId)) return toolError(`No run ${params.runId}.`);
        const showTail = selected.filter((run) => params.runId !== undefined || run.state === "running" || run === record.runs.at(-1));
        const tails =
          params.tailBytes > 0 && showTail.length > 0
            ? (await host.call("runStatus", { runIds: showTail.map((run) => run.runId), tailBytes: params.tailBytes }, { hostId: record.hostId, signal })).runs
            : {};
        const now = Date.now();
        let envLine: string | null = null;
        if (record.setup.length > 0) {
          const worktree = await worktreeOf(threadId, signal);
          const { mode, dir } = await envDirFor(record, worktree ?? "");
          const env = mode === "per-worktree" ? record.envState : await readSharedEnv(sharedEnvKey(record.hostId, dir));
          envLine = describeEnv(env, mode);
        }
        const queue = params.runId === undefined ? record.queue : record.queue.filter((item) => item.queueId === params.runId);
        const lines = [
          ...(envLine ? [envLine] : []),
          `Budget: ${formatHours(usedHours(record.runs, now))} of ${record.budgetHours}h used${record.exhaustedAt !== null ? " (exhausted)" : ""}.`,
          ...selected.map((run) => {
            const duration = formatHours(((run.endedAt ?? now) - run.startedAt) / 3_600_000);
            const outcome = run.state === "exited" ? `exit ${run.exitCode}` : run.state;
            const tail = tails[run.runId]?.logTail;
            const gpus = runGpus(record, run);
            return [`- ${run.runId} (${run.name}${run.kind !== "train" ? `, ${run.kind}` : ""}): ${outcome}, ${duration}${gpus.length > 0 ? `, ${gpuPhrase(gpus)}` : ""}`, tail ? `  log tail:\n${tail.replace(/^/gm, "    ")}` : null].filter(Boolean).join("\n");
          }),
          ...queue.map((item, index) => `- ${item.queueId} (${item.name}${item.command !== "train" ? `, ${item.command}` : ""}): queued #${index + 1}, needs ${item.gpus} GPU${item.gpus === 1 ? "" : "s"}`),
        ];
        return selected.length === 0 && queue.length === 0 ? `${lines.join("\n")}\nNo runs yet. Launch one with hypothesis_run.` : lines.join("\n");
      });
    },
  });

  bb.agents.registerTool({
    name: "hypothesis_stop_run",
    description: "Stop a running experiment run, or cancel a queued one. A stopped run's time still counts against the budget; a cancelled queued run costs nothing.",
    presentation: { label: { pending: "Stopping an experiment run", completed: "Stopped an experiment run" } },
    parameters: z.object({ runId: z.string().describe("A run id, or a queue id like `q3`") }),
    async execute({ runId }, { threadId, signal }) {
      return withRecord(threadId, async (record) => {
        if (record === null) return notExperiment();
        const queued = record.queue.find((item) => item.queueId === runId);
        if (queued !== undefined) {
          await writeRecord({ ...record, queue: record.queue.filter((item) => item.queueId !== runId) });
          return `Cancelled queued run ${runId} (${queued.name}).`;
        }
        const run = record.runs.find((item) => item.runId === runId);
        if (run === undefined) return toolError(`No run ${runId}.`);
        if (run.state !== "running") return `${runId} is already ${run.state}.`;
        await host.call("runKill", { runIds: [runId] }, { hostId: record.hostId, signal });
        const now = Date.now();
        await writeRecord({ ...record, runs: record.runs.map((item) => (item.runId === runId ? { ...item, state: "killed" as const, endedAt: now } : item)) });
        return `Stopped ${runId}.`;
      });
    },
  });

  bb.agents.registerTool({
    name: "hypothesis_report",
    description:
      "Report the experiment's verdict exactly once, when you are done. Stops runs still going, checks protected paths, commits the worktree, pushes the experiment branch, comments on the GitHub issue with the run table and budget, and sets the verdict label. Stop working after it succeeds.",
    instructions:
      "In a hypothesis experiment thread, finish by calling hypothesis_report once. Never push, comment on GitHub or change issue labels yourself.",
    presentation: { label: { pending: "Reporting the verdict", completed: "Reported the verdict" } },
    parameters: reportInputSchema,
    async execute(report, { threadId, signal }) {
      return withRecord(threadId, async (current) => {
        if (current === null) return notExperiment();
        if (current.status !== "running") {
          return toolError(`Issue #${current.issue} is already ${current.status} (${current.verdict ?? "no verdict"}). Do not report again.`);
        }
        const worktree = await worktreeOf(threadId, signal);
        if (worktree === null) return toolError("Could not find this thread's worktree.");
        let record = await refreshRuns(current, signal);
        const open = activeRuns(record).map((run) => run.runId);
        if (open.length > 0) {
          await host.call("runKill", { runIds: open }, { hostId: record.hostId, signal });
          const now = Date.now();
          record = { ...record, runs: record.runs.map((run) => (open.includes(run.runId) ? { ...run, state: "killed" as const, endedAt: now } : run)) };
        }
        await writeRecord(record);
        try {
          const outcome = await submitReport(depsFor(record.hostId, signal), { meta: record, worktree, threadId, runs: record.runs }, report);
          await writeRecord({
            ...record,
            queue: [],
            status: "reported",
            verdict: outcome.verdict,
            closedBy: "agent",
            reportedAt: Date.now(),
            commentUrl: outcome.commentUrl,
            pushedBranch: outcome.pushedBranch,
          });
          bb.log.info(`#${record.issue} reported ${outcome.verdict} from ${threadId}`);
          return [
            `Reported #${record.issue}: ${outcome.verdict}.`,
            open.length > 0 ? `Stopped ${open.length} run(s) that were still going.` : null,
            record.queue.length > 0 ? `Cancelled ${record.queue.length} queued run(s).` : null,
            outcome.violations.length > 0 ? `Protected files were changed, so the verdict is void: ${outcome.violations.join(", ")}.` : null,
            outcome.barEdited ? "Note: the issue's spec was edited after the claim; the comment flags it." : null,
            outcome.pushedBranch ? `Pushed ${outcome.pushedBranch} @ ${outcome.commitSha.slice(0, 10)}.` : `Push failed (${outcome.pushError}); the commit stays in the worktree.`,
            outcome.commentUrl ? `Comment: ${outcome.commentUrl}` : null,
            "The experiment is finished. Stop here.",
          ]
            .filter(Boolean)
            .join("\n");
        } catch (error) {
          const message = error instanceof ExperimentError ? error.message : (error as Error).message;
          bb.log.error(`report for #${record.issue} failed: ${message}`);
          return toolError(`Reporting failed: ${message}. Fix the cause if it is in your worktree, then call hypothesis_report again.`);
        }
      });
    },
  });

  const EXPERIMENT_TOOLS = ["hypothesis_spec", "hypothesis_run", "hypothesis_runs", "hypothesis_stop_run", "hypothesis_report"];
  bb.agents.configure((context) => {
    const issue = (context.pluginMetadata as { issue?: unknown }).issue;
    return { tools: typeof issue === "number" ? EXPERIMENT_TOOLS : [], skills: [] };
  });

  // -------------------------------------------------------------------------
  // Claiming, shared by the CLI and the poller.

  async function baseBranchFor(deps: ExperimentDeps, repo: string, target: RepoTarget): Promise<string> {
    const settings = await options.experimentSettings();
    const baseBranch =
      settings.baseBranch.trim() ||
      (await deps.exec({ tool: "gh", args: ["repo", "view", repo, "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"], cwd: target.path })).stdout.trim();
    if (baseBranch === "") throw new PluginCliError("Could not determine the base branch.", { code: "no_base_branch", hint: "bb plugin config hypothesis set baseBranch <branch>" });
    return baseBranch;
  }

  /** GPU slots on every connected checkout. The gpus setting applies to the default checkout only. */
  async function slotsFor(target: RepoTarget, sources: Source[], signal?: AbortSignal): Promise<Slot[]> {
    const perSource = await Promise.all(
      sources.map(async (source) => {
        if (!source.connected) return { source, gpus: [] };
        const deps = await options.repoDeps({ ...target, hostId: source.hostId, path: source.path }, signal);
        const { gpus } = await resolveGpus(source.isDefault ? deps : { ...deps, gpuSetting: "" }).catch(() => ({ gpus: [] }));
        return { source, gpus };
      }),
    );
    return buildSlots(perSource);
  }

  async function busyCards(): Promise<Set<string>> {
    return new Set(
      (await allRecords())
        .filter((record) => record.status === "running")
        .flatMap(cardsOf),
    );
  }

  interface ClaimResult {
    summary: string[];
    warnings: string[];
    metadata: ExperimentMetadata;
    prompt: string;
    threadId: string | null;
  }

  /** `automatic`: started by auto-claim, so only machines in auto mode may take it. */
  async function claimIssue(target: RepoTarget, number: number, dryRun: boolean, signal?: AbortSignal, automatic = false): Promise<ClaimResult> {
    const deps = depsFor(target.hostId, signal);
    const repo = await githubRepo(deps, target.path);
    const settings = await options.experimentSettings();

    const existing = await kv.get<string>(issueKey(repo, number));
    const existingRecord = typeof existing === "string" ? await readRecord(existing) : null;
    if (existingRecord?.status === "running") {
      throw new PluginCliError(`#${number} is already running in thread ${existingRecord.threadId}.`, { code: "already_running", hint: `bb hypothesis release ${number}` });
    }

    // Pick GPU slots across every machine with a checkout; a `runs-on:<machine>` label restricts it.
    const viewed = await deps.exec({ tool: "gh", args: ["issue", "view", String(number), "--repo", repo, "--json", "labels,body"], cwd: target.path });
    const issueView =
      viewed.exitCode === 0
        ? z.object({ labels: z.array(z.object({ name: z.string() })), body: z.string().default("") }).safeParse(JSON.parse(viewed.stdout || "{}")).data
        : undefined;
    const labelNames = (issueView?.labels ?? []).map((label) => label.name);
    const asked = issueView ? parseIssueBody(issueView.body) : null;
    const wantGpus = asked?.ok ? (asked.spec.gpus ?? 1) : 1;
    if (wantGpus > settings.maxGpusPerExperiment) {
      throw new PluginCliError(`#${number} asks for ${wantGpus} GPUs; at most ${settings.maxGpusPerExperiment} are allowed per experiment.`, {
        code: "too_many_gpus",
        hint: "Lower the issue's GPUs field, or raise the limit: bb plugin config hypothesis set maxGpusPerExperiment <n>",
      });
    }
    const preferred = preferredMachine(labelNames);
    const { sources } = await options.resolveSources(target.projectId, { signal });
    const slots = await slotsFor(target, sources, signal);
    const choice = pickSlots(slots, await busyCards(), preferred, wantGpus, { automatic });
    let held: Slot[] = [];
    if (choice.ok) {
      held = choice.slots;
    } else if (choice.reason !== "no-gpus" || preferred !== null || wantGpus > 1) {
      const code = {
        "all-busy": "gpus_busy",
        "machine-busy": "machine_busy",
        "machine-unknown": "machine_unknown",
        "no-gpus": "machine_unknown",
        "no-auto-machine": "no_auto_machine",
        "machine-not-auto": "machine_not_auto",
        "machine-off": "machine_off",
        "too-few-gpus": "too_few_gpus",
      }[choice.reason];
      throw new PluginCliError(choice.message, { code, hint: "Wait for a running experiment to report, or `bb hypothesis release <issue>`. `bb hypothesis machines` lists every machine and GPU." });
    }
    const slot = held[0] ?? null;
    // Without any GPU anywhere, a 1-GPU experiment runs on the default checkout with no GPU pinned.
    const work = slot === null ? target : { ...target, hostId: slot.hostId, path: slot.path };
    const workDeps = depsFor(work.hostId, signal);
    const machine = slot?.machine ?? sources.find((source) => source.isDefault)?.machine ?? null;

    const baseBranch = await baseBranchFor(deps, repo, target);

    const plan = await planClaim(workDeps, {
      repo,
      repoPath: work.path,
      issue: number,
      baseBranch,
      gpu: slot?.gpu ?? null,
      gpus: held.map((item) => item.gpu),
      maxGpus: settings.maxGpusPerExperiment,
      requireApproval: true,
      dryRun,
    }).catch(toCliError);
    const meta = { ...plan.metadata, machine, gpuKey: slot?.key ?? null, gpuKeys: held.map((item) => item.key) };
    const prompt = experimentPrompt(meta, plan.research.body, { maxRunsPerGpu: settings.maxRunsPerGpu });
    const summary = [
      `#${meta.issue} ${meta.title}`,
      `  author       ${meta.author.login}${meta.author.coAuthor ? ` (co-author: ${meta.author.coAuthor})` : ""}`,
      `  success bar  ${meta.spec.successBar.split("\n")[0]}`,
      `  base         ${meta.baseBranch} @ ${meta.baseSha.slice(0, 10)}`,
      ...(meta.subproject !== null ? [`  sub-project  ${meta.subproject}${meta.dir ? ` (runs in ${meta.dir}/)` : ""}`] : []),
      `  machine      ${machine ?? "?"}${slot ? ` · ${gpuPhrase(held.map((item) => item.gpu))}${slot.name ? ` (${slot.name})` : ""}` : " · no GPU"}${preferred ? ` (runs-on:${preferred})` : ""}`,
      `  budget       ${meta.budgetHours}h · seeds ${meta.seeds}`,
      `  runs         ${meta.trainCmd}${meta.wandbProject ? ` · W&B ${meta.wandbEntity ? `${meta.wandbEntity}/` : ""}${meta.wandbProject}` : ""}`,
      ...Object.entries(meta.commands).filter(([name]) => name !== "train").map(([name, template]) => `               ${name}: ${template}`),
      `  agent        claude-code${settings.model ? ` (${settings.model})` : ""} · permission ${settings.permissionMode}`,
      `  branch       ${experimentBranch(meta)} (on report)`,
    ];
    if (dryRun) return { summary, warnings: plan.warnings, metadata: meta, prompt, threadId: null };

    await claimOnGithub(workDeps, work.path, meta).catch(toCliError);
    let threadId: string;
    try {
      const sectionId = await ensureSection();
      const thread = await bb.sdk.threads.spawn({
        projectId: target.projectId,
        environment: {
          type: "host",
          hostId: work.hostId,
          workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: baseBranch } },
        },
        providerId: "claude-code",
        ...(settings.model ? { model: settings.model } : {}),
        permissionMode: settings.permissionMode,
        title: `#${meta.issue} ${meta.title.replace(/^\s*\[H\]\s*/i, "")}`.slice(0, 120),
        prompt,
        pluginMetadata: meta,
        ...(sectionId ? { sectionId } : {}),
      });
      threadId = thread.id;
    } catch (error) {
      await releaseOnGithub(workDeps, work.path, meta, `Starting the experiment thread failed: ${(error as Error).message}`).catch(() => undefined);
      throw new PluginCliError(`Claimed #${number} but could not start the thread, so the claim was released: ${(error as Error).message}`, { code: "spawn_failed" });
    }
    await writeRecord({ ...meta, threadId, hostId: work.hostId, projectId: target.projectId });
    return { summary, warnings: plan.warnings, metadata: meta, prompt, threadId };
  }

  // -------------------------------------------------------------------------
  // Auto-claim: approved, unclaimed issues, oldest first, while GPUs are free.

  const listedIssueSchema = z.array(
    z.object({ number: z.number(), updatedAt: z.string(), createdAt: z.string().optional(), labels: z.array(z.object({ name: z.string() })) }),
  );
  const BLOCKING_LABELS = new Set(["in-progress", ...VERDICTS, "eval-violation"]);

  interface PollResult {
    /** More than one project was polled: output names each issue's repo. */
    multiProject: boolean;
    claimed: { repo: string; issue: number; threadId: string | null }[];
    skipped: { repo: string; issue: number; reason: string }[];
    /** Why claiming stopped, per project that ran out of machines or GPUs. */
    stopped: { repo: string; reason: string }[];
    /** Projects that could not be polled. */
    errors: { project: string; reason: string }[];
  }

  /**
   * One auto-claim cycle over `targets`: approved, unclaimed issues from every
   * project, merged oldest first. A project whose machines are busy (or not in
   * auto mode) stops; the others keep claiming.
   */
  async function pollOnce(targets: RepoTarget[], dryRun: boolean, signal?: AbortSignal): Promise<PollResult> {
    const result: PollResult = { multiProject: targets.length > 1, claimed: [], skipped: [], stopped: [], errors: [] };
    const candidates: { target: RepoTarget; repo: string; number: number; updatedAt: string; createdAt: string }[] = [];
    for (const target of targets) {
      try {
        const deps = depsFor(target.hostId, signal);
        const repo = await githubRepo(deps, target.path);
        const listed = await deps.exec({
          tool: "gh",
          args: ["issue", "list", "--repo", repo, "--state", "open", "--label", "hypothesis", "--label", "approved", "--limit", "100", "--json", "number,updatedAt,createdAt,labels"],
          cwd: target.path,
        });
        if (listed.exitCode !== 0) throw new PluginCliError(`gh issue list failed: ${listed.stderr.trim().split("\n")[0]}`, { code: "gh_failed" });
        for (const issue of listedIssueSchema.parse(JSON.parse(listed.stdout))) {
          if (issue.labels.some((label) => BLOCKING_LABELS.has(label.name))) continue;
          candidates.push({ target, repo, number: issue.number, updatedAt: issue.updatedAt, createdAt: issue.createdAt ?? "" });
        }
      } catch (error) {
        if (targets.length === 1) throw error;
        result.errors.push({ project: target.projectName, reason: (error as Error).message });
      }
    }
    candidates.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.repo.localeCompare(b.repo) || a.number - b.number);

    const stoppedProjects = new Set<string>();
    for (const issue of candidates) {
      const { target, repo } = issue;
      if (stoppedProjects.has(target.projectId)) continue;
      // An issue that failed validation is retried only after someone edits it.
      const skip = await kv.get<{ updatedAt: string; reason: string }>(skipKey(repo, issue.number));
      if (skip !== null && skip !== undefined && skip.updatedAt === issue.updatedAt) {
        result.skipped.push({ repo, issue: issue.number, reason: `${skip.reason} (unchanged since)` });
        continue;
      }
      try {
        const claim = await claimIssue(target, issue.number, dryRun, signal, true);
        result.claimed.push({ repo, issue: issue.number, threadId: claim.threadId });
        await kv.delete(skipKey(repo, issue.number));
      } catch (error) {
        const code = error instanceof PluginCliError ? error.code : "error";
        if (code === "gpus_busy" || code === "no_auto_machine") {
          result.stopped.push({ repo, reason: (error as Error).message });
          stoppedProjects.add(target.projectId);
          if (stoppedProjects.size === targets.length) break;
          continue;
        }
        if (code === "already_running" || code === "already_claimed" || code === "claim_lost" || code === "machine_busy" || code === "machine_unknown" || code === "machine_not_auto" || code === "machine_off" || code === "too_few_gpus") {
          result.skipped.push({ repo, issue: issue.number, reason: (error as Error).message });
          continue;
        }
        result.skipped.push({ repo, issue: issue.number, reason: (error as Error).message });
        if (!dryRun) await kv.set(skipKey(repo, issue.number), { updatedAt: issue.updatedAt, reason: (error as Error).message });
      }
      if (dryRun) break; // a dry run cannot reserve a GPU, so it previews only the next claim
    }
    return result;
  }

  /** The tracked research projects that have a connected machine in auto mode. */
  async function autoClaimTargets(): Promise<RepoTarget[]> {
    const targets: RepoTarget[] = [];
    for (const projectId of await options.researchProjects()) {
      try {
        const { target, sources } = await options.resolveSources(projectId, {});
        if (sources.some((source) => source.mode === "auto" && source.connected)) targets.push(target);
      } catch (error) {
        bb.log.warn(`auto-claim: skipping project ${projectId}: ${(error as Error).message}`);
      }
    }
    return targets;
  }

  /** Every tracked research project that resolves to a checkout; the configuration error when there is none. */
  async function trackedTargets(ctx: PluginCliContext): Promise<RepoTarget[]> {
    const targets: RepoTarget[] = [];
    for (const projectId of await options.researchProjects()) {
      try {
        targets.push(await options.resolveTarget(projectId, ctx));
      } catch (error) {
        bb.log.warn(`skipping research project ${projectId}: ${(error as Error).message}`);
      }
    }
    return targets.length > 0 ? targets : [await options.resolveTarget(undefined, ctx)];
  }

  bb.background.schedule("auto-claim", "*/5 * * * *", async () => {
    invalidateBoard(); // picks up approvals and edits made on GitHub
    // Auto-claim covers every tracked project with a machine in auto mode, and only fills those machines.
    const targets = await autoClaimTargets();
    if (targets.length === 0) return;
    const result = await pollOnce(targets, false);
    for (const claim of result.claimed) bb.log.info(`auto-claimed ${claim.repo}#${claim.issue} → ${claim.threadId}`);
    for (const skip of result.skipped) bb.log.info(`auto-claim skipped ${skip.repo}#${skip.issue}: ${skip.reason}`);
    for (const error of result.errors) bb.log.warn(`auto-claim could not poll ${error.project}: ${error.reason}`);
  });

  // -------------------------------------------------------------------------
  // Cleanup: once a human closes a reported issue, its thread is archived and
  // its worktree removed. Branch, commit and comment stay on GitHub.

  interface CleanupResult {
    cleaned: number[];
    waiting: number[];
    failed: { issue: number; reason: string }[];
  }

  async function cleanupOnce(dryRun: boolean, includeReleased: boolean): Promise<CleanupResult> {
    const result: CleanupResult = { cleaned: [], waiting: [], failed: [] };
    for (const candidate of await allRecords()) {
      if (candidate.cleanedAt !== null) continue;
      const eligibleStatus = candidate.status === "reported" || (includeReleased && candidate.status === "released");
      if (!eligibleStatus) continue;
      try {
        if (candidate.status === "reported") {
          const view = await depsFor(candidate.hostId).exec({
            tool: "gh",
            args: ["issue", "view", String(candidate.issue), "--repo", candidate.repo, "--json", "state", "--jq", ".state"],
            cwd: candidate.repoPath || "/",
          });
          if (view.exitCode !== 0) throw new Error(view.stderr.trim().split("\n")[0] || "gh issue view failed");
          if (view.stdout.trim() !== "CLOSED") {
            result.waiting.push(candidate.issue);
            continue;
          }
        }
        if (!dryRun) {
          await withRecord(candidate.threadId, async (record) => {
            if (record === null || record.cleanedAt !== null) return;
            const thread = await bb.sdk.threads.get({ threadId: record.threadId }).catch(() => null);
            if (thread !== null) {
              await bb.sdk.threads.archive({ threadId: record.threadId }).catch(() => undefined);
              if (thread.environmentId !== null) {
                await bb.sdk.environments.experimental_cleanup({ environmentId: thread.environmentId }).catch((error: unknown) => {
                  bb.log.warn(`worktree cleanup for #${record.issue} failed: ${(error as Error).message}`);
                });
              }
            }
            await writeRecord({ ...record, cleanedAt: Date.now() });
          });
        }
        result.cleaned.push(candidate.issue);
      } catch (error) {
        result.failed.push({ issue: candidate.issue, reason: (error as Error).message });
      }
    }
    return result;
  }

  bb.background.schedule("cleanup", "*/10 * * * *", async () => {
    const result = await cleanupOnce(false, false);
    for (const issue of result.cleaned) bb.log.info(`cleaned up #${issue}: thread archived, worktree removed`);
  });

  // -------------------------------------------------------------------------
  // Actions shared by the CLI and the Experiments board.

  async function releaseIssue(target: RepoTarget, number: number, reason: string, signal?: AbortSignal) {
    const deps = depsFor(target.hostId, signal);
    const repo = await githubRepo(deps, target.path);
    const threadId = await kv.get<string>(issueKey(repo, number));
    const known = typeof threadId === "string" ? await readRecord(threadId) : null;
    if (known?.status === "reported") {
      throw new PluginCliError(`#${number} already has a verdict (${known.verdict}).`, { code: "already_reported" });
    }
    await releaseOnGithub(deps, target.path, { repo, issue: number }, reason).catch(toCliError);
    let stoppedRuns = 0;
    if (known !== null) {
      await withRecord(known.threadId, async (record) => {
        if (record === null) return;
        const open = activeRuns(record).map((run) => run.runId);
        if (open.length > 0) await host.call("runKill", { runIds: open }, { hostId: record.hostId });
        stoppedRuns = open.length;
        const now = Date.now();
        await writeRecord({
          ...record,
          queue: [],
          status: "released",
          runs: record.runs.map((run) => (open.includes(run.runId) ? { ...run, state: "killed" as const, endedAt: now } : run)),
        });
      });
      await bb.sdk.threads.stop({ threadId: known.threadId }).catch(() => undefined);
    }
    invalidateBoard();
    const message = `Released #${number}${known ? ` and stopped thread ${known.threadId}${stoppedRuns > 0 ? ` and ${stoppedRuns} run(s)` : ""}` : " (no local thread was recorded)"}.`;
    return { released: number, threadId: known?.threadId ?? null, stoppedRuns, message };
  }

  const boardIssueSchema = z.array(
    z.object({
      number: z.number(),
      title: z.string(),
      state: z.string(),
      url: z.string(),
      author: z.object({ login: z.string() }),
      labels: z.array(z.object({ name: z.string() })),
      body: z.string(),
    }),
  );

  /** Every profile on the base branch of the project's default checkout. */
  async function profilesFor(target: RepoTarget, signal?: AbortSignal): Promise<{ baseBranch: string; result: Awaited<ReturnType<typeof profilesAtCommit>> }> {
    const deps = depsFor(target.hostId, signal);
    const repo = await githubRepo(deps, target.path);
    const baseBranch = await baseBranchFor(deps, repo, target);
    const result = await profilesAtCommit(deps, target.path, baseBranch).catch((error: unknown) => ({ ok: false as const, errors: [(error as Error).message], warnings: [] }));
    return { baseBranch, result };
  }

  /** The Sub-project names the board's New hypothesis form offers; empty for a repo with one RESEARCH.md. */
  async function subprojectNames(target: RepoTarget): Promise<string[]> {
    const { result } = await profilesFor(target);
    return result.ok && !result.implicit ? profileNames(result.profiles) : [];
  }

  async function loadBoard(refresh: boolean): Promise<Board> {
    const active = await options.activeProject();
    const cached = active === null ? undefined : boardCache.get(active);
    if (!refresh && cached !== undefined && Date.now() - cached.at < BOARD_TTL_MS) return cached.board;
    const empty = (error: string | null, configured: boolean, repo: string | null = null): Board => ({
      configured, projectId: active, repo, error, autoClaim: false, machines: [], gpus: [], cards: [], subprojects: [], fetchedAt: Date.now(),
    });
    let target: RepoTarget;
    try {
      target = await options.resolveTarget(undefined, {});
    } catch (error) {
      return empty((error as Error).message, false);
    }
    const deps = depsFor(target.hostId);
    let repo: string;
    try {
      repo = await githubRepo(deps, target.path);
    } catch (error) {
      return empty((error as Error).message, true);
    }
    const listed = await deps.exec({
      tool: "gh",
      args: ["issue", "list", "--repo", repo, "--state", "all", "--label", "hypothesis", "--limit", "100", "--json", "number,title,state,url,author,labels,body"],
      cwd: target.path,
    });
    if (listed.exitCode !== 0) return empty(`gh issue list failed: ${listed.stderr.trim().split("\n")[0]}`, true, repo);
    const issues = boardIssueSchema.parse(JSON.parse(listed.stdout));
    const now = Date.now();
    for (const [key, until] of recentIssues) {
      if (until < now) {
        recentIssues.delete(key);
        continue;
      }
      if (!key.startsWith(`${repo}#`)) continue;
      const number = Number(key.slice(repo.length + 1));
      const viewed = await deps.exec({
        tool: "gh",
        args: ["issue", "view", String(number), "--repo", repo, "--json", "number,title,state,url,author,labels,body"],
        cwd: target.path,
      });
      if (viewed.exitCode !== 0) continue;
      const fresh = boardIssueSchema.element.safeParse(JSON.parse(viewed.stdout));
      if (!fresh.success) continue;
      const index = issues.findIndex((issue) => issue.number === number);
      const isHypothesis = fresh.data.labels.some((label) => label.name === "hypothesis");
      if (index >= 0) issues.splice(index, 1, ...(isHypothesis ? [fresh.data] : []));
      else if (isHypothesis) issues.push(fresh.data);
    }
    const everyRecord = await allRecords();
    const records = everyRecord.filter((record) => record.repo === repo);
    const cards = buildCards(issues, records, Date.now());
    const { sources } = await options.resolveSources(target.projectId, {});
    const slots = await slotsFor(target, sources);
    // Machines are shared between research projects, so a card may be held by another project's experiment.
    const running = everyRecord.filter((record) => record.status === "running");
    const cards_ = new Map<string, Board["gpus"][number]>();
    for (const slot of slots) {
      const entry = cards_.get(slot.key);
      if (entry) {
        if (!entry.machines.includes(slot.machine)) entry.machines.push(slot.machine);
        continue;
      }
      const holder = running.find((record) => cardsOf(record).includes(slot.key));
      cards_.set(slot.key, {
        index: slot.gpu,
        name: slot.name,
        issue: holder?.issue ?? null,
        repo: holder !== undefined && holder.repo !== repo ? holder.repo : null,
        machines: [slot.machine],
      });
    }
    const board: Board = {
      configured: true,
      projectId: target.projectId,
      repo,
      error: null,
      autoClaim: sources.some((source) => source.mode === "auto" && source.connected),
      machines: sources.map((source) => ({ name: source.machine, mode: source.mode, connected: source.connected, isDefault: source.isDefault })),
      gpus: [...cards_.values()],
      cards,
      subprojects: await subprojectNames(target).catch(() => []),
      fetchedAt: Date.now(),
    };
    boardCache.set(target.projectId, { at: Date.now(), board });
    return board;
  }

  async function envDescription(record: ClaimRecord): Promise<string | null> {
    if (record.setup.length === 0) return null;
    const worktree = await worktreeOf(record.threadId).catch(() => null);
    const { mode, dir } = await envDirFor(record, worktree ?? "");
    const env = mode === "per-worktree" ? record.envState : await readSharedEnv(sharedEnvKey(record.hostId, dir));
    return describeEnv(env, mode);
  }

  // -------------------------------------------------------------------------
  // Filing a hypothesis (board form and `bb hypothesis new`).

  async function fileHypothesis(
    target: RepoTarget,
    input: Omit<NewHypothesis, "projectId">,
    dryRun: boolean,
  ): Promise<{ issue: number | null; url: string | null; title: string; body: string; subproject: string | null }> {
    const deps = depsFor(target.hostId);
    const repo = await githubRepo(deps, target.path);
    const { result: profiles } = await profilesFor(target);
    let subproject: string | null = null;
    if (profiles.ok && !profiles.implicit) subproject = chooseProfile(profiles, input.subproject?.trim() || null, "The hypothesis").name;
    const { maxGpusPerExperiment } = await options.experimentSettings();
    if (input.gpus !== undefined && input.gpus > maxGpusPerExperiment) throw new Error(`At most ${maxGpusPerExperiment} GPUs per experiment.`);
    const body = issueBodyFrom({
      subproject,
      hypothesis: input.hypothesis,
      metric: input.metric,
      successBar: input.successBar,
      baseline: input.baseline || null,
      budgetHours: input.budgetHours ?? null,
      gpus: input.gpus ?? null,
      notes: input.notes || null,
    });
    const title = /^\s*\[H\]/i.test(input.title) ? input.title : `[H] ${input.title}`;
    if (dryRun) return { issue: null, url: null, title, body, subproject };
    const result = await deps.exec({
      tool: "gh",
      args: ["issue", "create", "--repo", repo, "--title", title, "--label", "hypothesis", "--body-file", "-"],
      cwd: target.path,
      stdin: body,
    });
    if (result.exitCode !== 0) throw new Error(`Could not create the issue: ${result.stderr.trim().split("\n")[0]}`);
    const url = result.stdout.trim().split("\n").at(-1) ?? "";
    const number = Number(/\/issues\/(\d+)/.exec(url)?.[1] ?? NaN);
    if (!Number.isFinite(number)) throw new Error(`gh did not return an issue URL: ${url}`);
    touchIssue(repo, number);
    invalidateBoard();
    return { issue: number, url, title, body, subproject };
  }

  // -------------------------------------------------------------------------
  // Assistant threads: Setup and Quick Start, one per project and kind.

  async function startAssistant(kind: AssistantKind, target: RepoTarget): Promise<{ ok: true; message: string; threadId: string; reused: boolean }> {
    const key = `${kind}/${target.projectId}`;
    const label = kind === "setup" ? "Setup" : "Quick Start";
    // Reopen the thread while it is still around.
    const previous = await kv.get(key);
    if (typeof previous === "string") {
      const thread = await bb.sdk.threads.get({ threadId: previous }).catch(() => null);
      if (thread !== null && thread.archivedAt === null && thread.deletedAt === null) {
        return { ok: true, message: `${label} for ${target.projectName} is already running; opening its thread.`, threadId: previous, reused: true };
      }
    }
    const settings = await options.experimentSettings();
    const sectionId = await ensureSection();
    const brief = { projectId: target.projectId, projectName: target.projectName, path: target.path };
    const thread = await bb.sdk.threads
      .spawn({
        projectId: target.projectId,
        // The main checkout: the folder doctor, init and check work on.
        environment: { type: "host", hostId: target.hostId, workspace: { type: "unmanaged", path: target.path } },
        providerId: "claude-code",
        ...(settings.model ? { model: settings.model } : {}),
        permissionMode: settings.permissionMode,
        title: kind === "setup" ? setupTitle(target.projectName) : quickstartTitle(target.projectName),
        prompt: kind === "setup" ? setupPrompt(brief) : quickstartPrompt(brief),
        ...(sectionId ? { sectionId } : {}),
      })
      .catch((error: unknown) => {
        throw new Error(`Could not start the ${label} thread: ${(error as Error).message}`);
      });
    await kv.set(key, thread.id);
    return { ok: true, message: `Started ${kind === "setup" ? "setup" : "Quick Start"} for ${target.projectName}.`, threadId: thread.id, reused: false };
  }

  const rpcError = (error: unknown): never => {
    throw new Error(error instanceof Error ? error.message : String(error));
  };

  bb.rpc.register(rpcContract, {
    board: ({ refresh }) => loadBoard(refresh),
    experiments_by_thread: async ({ keys }) => {
      const out: Record<string, ThreadExperiment | null> = {};
      const now = Date.now();
      for (const threadId of keys) {
        const record = await readRecord(threadId);
        out[threadId] =
          record === null
            ? null
            : {
                issue: record.issue,
                title: record.title.replace(/^\s*\[H\]\s*/i, ""),
                url: record.issueUrl,
                status: record.status,
                verdict: record.verdict,
                closedBy: record.closedBy,
                metric: record.spec.metric,
                successBar: record.spec.successBar,
                budgetHours: record.budgetHours,
                usedHours: Number(usedHours(record.runs, now).toFixed(3)),
                activeRuns: activeRuns(record).length,
                totalRuns: record.runs.length,
                queuedRuns: record.queue.length,
                gpu: record.gpu,
                gpus: heldGpus(record),
                subproject: record.subproject,
                environment: record.status === "running" ? await envDescription(record).catch(() => null) : null,
                commentUrl: record.commentUrl,
                pushedBranch: record.pushedBranch,
              };
      }
      return out;
    },
    approve: async ({ issue, projectId }) => {
      const target = await options.resolveTarget(projectId, {});
      const deps = depsFor(target.hostId);
      const repo = await githubRepo(deps, target.path);
      const result = await deps.exec({ tool: "gh", args: ["issue", "edit", String(issue), "--repo", repo, "--add-label", "approved"], cwd: target.path });
      if (result.exitCode !== 0) rpcError(`Could not approve #${issue}: ${result.stderr.trim().split("\n")[0]}`);
      touchIssue(repo, issue);
      invalidateBoard();
      return { ok: true as const, message: `Approved #${issue}.` };
    },
    claim: async ({ issue, projectId }) => {
      const target = await options.resolveTarget(projectId, {});
      const result = await claimIssue(target, issue, false).catch(rpcError);
      invalidateBoard();
      return { ok: true as const, message: `Claimed #${issue} → thread ${result.threadId}.` };
    },
    release: async ({ issue, reason, projectId }) => {
      const target = await options.resolveTarget(projectId, {});
      touchIssue(await githubRepo(depsFor(target.hostId), target.path), issue);
      const result = await releaseIssue(target, issue, reason ?? "Released from the Experiments board.").catch(rpcError);
      return { ok: true as const, message: result.message };
    },
    accept: async ({ issue, projectId }) => {
      const target = await options.resolveTarget(projectId, {});
      const deps = depsFor(target.hostId);
      const repo = await githubRepo(deps, target.path);
      const me = (await deps.exec({ tool: "gh", args: ["api", "user", "--jq", ".login"], cwd: target.path })).stdout.trim();
      const result = await deps.exec({
        tool: "gh",
        args: ["issue", "close", String(issue), "--repo", repo, "--comment", `Verdict accepted${me ? ` by @${me}` : ""} from the bb Experiments board.`],
        cwd: target.path,
      });
      if (result.exitCode !== 0) rpcError(`Could not close #${issue}: ${result.stderr.trim().split("\n")[0]}`);
      touchIssue(repo, issue);
      invalidateBoard();
      void cleanupOnce(false, false).catch(() => undefined);
      return { ok: true as const, message: `Accepted #${issue}; its thread and worktree are being cleaned up.` };
    },
    set_machine_mode: async ({ machine, mode }) => {
      await options.setMachineMode(machine, mode);
      invalidateBoard();
      return { ok: true as const, message: `${machine} is now in ${mode} mode.` };
    },
    projects: async () => {
      const tracked = await options.researchProjects();
      const all = (await bb.sdk.projects.list().catch(() => [])) as { id: string; name: string; kind: string; sources: unknown[] }[];
      const nameOf = (id: string) => all.find((project) => project.id === id)?.name ?? id;
      return {
        active: await options.activeProject(),
        tracked: tracked.map((id) => ({ id, name: nameOf(id) })),
        others: all
          .filter((project) => project.kind === "standard" && project.sources.length > 0 && !tracked.includes(project.id))
          .map((project) => ({ id: project.id, name: project.name })),
      };
    },
    select_project: async ({ projectId }) => {
      const target = await options.useProject(projectId).catch(rpcError);
      invalidateProjects();
      return { ok: true as const, message: `Showing ${target.projectName}.` };
    },
    forget_project: async ({ projectId }) => {
      const running = (await allRecords()).filter((record) => record.projectId === projectId && record.status === "running").length;
      await options.dropProject(projectId);
      invalidateProjects();
      return {
        ok: true as const,
        message: `No longer tracking that project${running > 0 ? `; its ${running} running experiment(s) keep going until they report` : ""}.`,
      };
    },
    create_hypothesis: async ({ projectId, ...input }) => {
      const target = await options.resolveTarget(projectId, {});
      const filed = await fileHypothesis(target, input, false).catch(rpcError);
      return { issue: filed.issue as number, url: filed.url as string };
    },
    start_setup: async ({ projectId }) => startAssistant("setup", await options.resolveTarget(projectId, {})).catch(rpcError),
    start_quickstart: async ({ projectId }) => startAssistant("quickstart", await options.resolveTarget(projectId, {})).catch(rpcError),
  });

  // -------------------------------------------------------------------------
  // CLI.

  function formatPoll(result: PollResult, dryRun: boolean): string {
    // With one project the issue number is enough; with several, name the repo.
    const ref = (repo: string, issue: number) => (result.multiProject ? `${repo}#${issue}` : `#${issue}`);
    const lines = [
      ...result.claimed.map((claim) => (dryRun ? `would claim ${ref(claim.repo, claim.issue)}` : `claimed ${ref(claim.repo, claim.issue)} → ${claim.threadId}`)),
      ...result.skipped.map((skip) => `skipped ${ref(skip.repo, skip.issue)}: ${skip.reason}`),
      ...result.stopped.map((stop) => `stopped${result.multiProject ? ` ${stop.repo}` : ""}: ${stop.reason}`),
      ...result.errors.map((error) => `could not poll ${error.project}: ${error.reason}`),
    ];
    return lines.length === 0 ? "Nothing to claim: no approved, unclaimed hypothesis issues." : lines.join("\n");
  }

  return {
    claim: cliCommand({
      summary: "Claim an approved hypothesis issue and start a Claude Code experiment thread for it",
      description:
        "Checks the issue, RESEARCH.md on the base branch and a free GPU, labels and comments on the issue, then spawns the thread in its own worktree. --dry-run checks everything without touching GitHub.",
      positionals: [{ name: "issue", description: "Issue number, e.g. 42", required: true }],
      options: {
        project: projectOption,
        "dry-run": { type: "boolean", description: "Validate and print the plan; change nothing" },
        json,
      },
      async run(input, ctx) {
        const number = issueNumber(input.positionals.issue);
        const target = await options.resolveTarget(input.options.project, ctx);
        const dryRun = input.options["dry-run"];
        const result = await claimIssue(target, number, dryRun, ctx.signal);
        if (input.options.json) {
          return { exitCode: 0, stdout: JSON.stringify({ dryRun, threadId: result.threadId, metadata: result.metadata, warnings: result.warnings, ...(dryRun ? { prompt: result.prompt } : {}) }) };
        }
        const tail = dryRun
          ? [...result.warnings.map((warning) => `  ! ${warning}`), "", `Dry run: nothing changed. The agent's brief is ${result.prompt.length} characters.`]
          : ["", `Claimed. Experiment thread: ${result.threadId}`];
        return { exitCode: 0, stdout: [...result.summary, ...tail].join("\n") };
      },
    }),

    new: cliCommand({
      summary: "File a hypothesis issue in the issue form's format",
      description:
        "Files a GitHub issue labelled `hypothesis` with the same body the issue form and the board's New hypothesis form produce. It waits in To approve until a human adds `approved`. Repos with sub-projects need --subproject. --dry-run prints the title and body without filing.",
      options: {
        project: projectOption,
        title: { type: "string", description: "Short title; `[H] ` is added when missing" },
        hypothesis: { type: "string", description: "One falsifiable claim: what change, and what effect" },
        metric: { type: "string", description: "The metric and the evaluation slice it is measured on" },
        "success-bar": { type: "string", description: "What counts as confirmed: comparison, threshold, seeds" },
        baseline: { type: "string", description: "The run, branch or config to compare against" },
        budget: { type: "string", description: "Budget in GPU-hours (default: RESEARCH.md's default_budget_hours)" },
        gpus: { type: "string", description: "GPUs the experiment holds, on one machine (default 1)" },
        subproject: { type: "string", description: "Sub-project, when the repo has several" },
        notes: { type: "string", description: "Pointers, prior issues, things not to try" },
        "dry-run": { type: "boolean", description: "Print the issue; do not file it" },
        json,
      },
      async run(input, ctx) {
        const o = input.options;
        const number = (value: string | undefined, flag: string) => {
          if (value === undefined || value.trim() === "") return undefined;
          const parsed = Number(value);
          if (!Number.isFinite(parsed)) throw new PluginCliError(`--${flag} must be a number, not "${value}".`, { code: "bad_input" });
          return parsed;
        };
        const parsed = newHypothesisSchema.omit({ projectId: true }).safeParse({
          title: o.title,
          hypothesis: o.hypothesis,
          metric: o.metric,
          successBar: o["success-bar"],
          ...(o.baseline ? { baseline: o.baseline } : {}),
          ...(number(o.budget, "budget") !== undefined ? { budgetHours: number(o.budget, "budget") } : {}),
          ...(number(o.gpus, "gpus") !== undefined ? { gpus: number(o.gpus, "gpus") } : {}),
          ...(o.subproject ? { subproject: o.subproject } : {}),
          ...(o.notes ? { notes: o.notes } : {}),
        });
        if (!parsed.success) {
          const flag: Record<string, string> = { successBar: "success-bar", budgetHours: "budget" };
          const problems = parsed.error.issues.map((issue) => {
            const key = String(issue.path[0] ?? "");
            return `--${flag[key] ?? key}: ${issue.code === "invalid_type" ? "required" : issue.message}`;
          });
          throw new PluginCliError(`Not a complete hypothesis. ${problems.join("; ")}.`, { code: "bad_input", hint: "bb hypothesis new --help" });
        }
        const target = await options.resolveTarget(o.project, ctx);
        const dryRun = o["dry-run"];
        const filed = await fileHypothesis(target, parsed.data, dryRun).catch((error: unknown) => {
          if (error instanceof ExperimentError) toCliError(error);
          throw new PluginCliError((error as Error).message, { code: "file_failed" });
        });
        if (o.json) return { exitCode: 0, stdout: JSON.stringify({ dryRun, ...filed }) };
        const head = dryRun ? ["Dry run: nothing filed.", "", filed.title, "", filed.body] : [`Filed #${filed.issue}: ${filed.url}`, "It waits in To approve until someone adds the `approved` label (Approve on the board)."];
        return { exitCode: 0, stdout: head.join("\n") };
      },
    }),

    poll: cliCommand({
      summary: "Claim approved, unclaimed hypothesis issues now, oldest first across research projects, while GPUs are free",
      description: "The same cycle the auto-claim schedule runs every 5 minutes while a machine is in auto mode; it only fills auto machines. Without --project it covers every tracked research project (`bb hypothesis projects`), oldest issue first. Issues that fail validation are skipped until they are edited.",
      options: {
        project: projectOption,
        "dry-run": { type: "boolean", description: "Show the next issue that would be claimed; change nothing" },
        json,
      },
      async run(input, ctx) {
        const targets = input.options.project !== undefined ? [await options.resolveTarget(input.options.project, ctx)] : await trackedTargets(ctx);
        const result = await pollOnce(targets, input.options["dry-run"], ctx.signal);
        return { exitCode: 0, stdout: input.options.json ? JSON.stringify(result) : formatPoll(result, input.options["dry-run"]) };
      },
    }),

    release: cliCommand({
      summary: "Release a claim: unlabel and comment on the issue, stop its runs and its experiment thread",
      positionals: [{ name: "issue", description: "Issue number", required: true }],
      options: {
        project: projectOption,
        reason: { type: "string", description: "Why the claim is released; posted on the issue", default: "Released manually." },
        json,
      },
      async run(input, ctx) {
        const target = await options.resolveTarget(input.options.project, ctx);
        const result = await releaseIssue(target, issueNumber(input.positionals.issue), input.options.reason, ctx.signal);
        return { exitCode: 0, stdout: input.options.json ? JSON.stringify(result) : result.message };
      },
    }),

    env: cliCommand({
      summary: "Show the experiment environments, or build them now (shared mode)",
      description:
        "Reads `setup` from every RESEARCH.md on the base branch. In shared mode each distinct setup (the root file's, and each sub-project's own) is built once and reused; in per-worktree mode each experiment builds its own on its first run. Setup commands should be safe to re-run.",
      options: {
        project: projectOption,
        build: { type: "boolean", description: "Start building every shared environment that is missing or failed" },
        rebuild: { type: "boolean", description: "Re-run every setup step, even for shared environments that are ready" },
        json,
      },
      async run(input, ctx) {
        const settings = await options.experimentSettings();
        const target = await options.resolveTarget(input.options.project, ctx);
        if (settings.envMode === "per-worktree") {
          const builds = (await allRecords()).filter((record) => record.status === "running" && record.setup.length > 0);
          const lines = ["Mode: per-worktree. Each experiment builds its own environment on its first run.", ...builds.map((record) => `#${record.issue}: ${describeEnv(record.envState, "per-worktree")}`)];
          return { exitCode: 0, stdout: input.options.json ? JSON.stringify({ mode: "per-worktree", builds: builds.map((record) => ({ issue: record.issue, env: record.envState })) }) : lines.join("\n") };
        }
        const { baseBranch, result } = await profilesFor(target, ctx.signal);
        if (!result.ok) {
          const missing = result.errors.length === 1 && result.errors[0] === `${RESEARCH_FILE} not found.`;
          throw new PluginCliError(missing ? `${RESEARCH_FILE} is not committed on ${baseBranch}.` : `${RESEARCH_FILE} is invalid: ${result.errors.join(" ")}`, { code: missing ? "research_missing" : "research_invalid" });
        }
        // One shared environment per distinct setup; profiles that inherit the root file's setup share one.
        const wanted = new Map<string, { dir: string; cwd: string; setup: string[]; env: Record<string, string>; profiles: (string | null)[] }>();
        for (const profile of result.profiles as Profile[]) {
          if (profile.setup.length === 0) continue;
          const { dir } = envDirOf(settings, target.path, "", profile.envSuffix);
          const dataDir = profile.dataDir === null ? null : profile.dataDir.startsWith("/") ? profile.dataDir : `${target.path}/${profile.dataDir}`;
          const entry = wanted.get(dir) ?? { dir, cwd: joinDir(target.path, profile.setupDir), setup: profile.setup, env: setupEnv(profile.env, target.path, profile.dir, dir, dataDir), profiles: [] };
          entry.profiles.push(profile.name);
          wanted.set(dir, entry);
        }
        if (wanted.size === 0) {
          return { exitCode: 0, stdout: `${RESEARCH_FILE} on ${baseBranch} has no \`setup\`, so runs use the machine's environment as is.` };
        }
        const built: { dir: string; setupHash: string; subprojects: string[]; setup: string[]; env: EnvState | null }[] = [];
        for (const entry of wanted.values()) {
          const hash = setupHash(entry.setup);
          const env = await withLock(`env:${target.hostId}:${entry.dir}`, async () => {
            const key = sharedEnvKey(target.hostId, entry.dir);
            let current = await readSharedEnv(key);
            const fresh = () => newBuild(entry.setup, entry.dir, { hostId: target.hostId, cwd: entry.cwd, prefix: `env-${hash}` }, Date.now(), 1, entry.env);
            if (input.options.rebuild || ((current === null || current.state === "failed") && input.options.build)) current = fresh();
            if (current !== null) {
              current = await stepBuild(current, ctx.signal);
              await kv.set(key, current);
            }
            return current;
          });
          built.push({ dir: entry.dir, setupHash: hash, subprojects: entry.profiles.filter((name): name is string => name !== null), setup: entry.setup, env });
        }
        const failed = built.some((item) => item.env?.state === "failed");
        if (input.options.json) return { exitCode: failed ? 1 : 0, stdout: JSON.stringify({ mode: "shared", envs: built }) };
        const lines: string[] = [];
        for (const item of built) {
          if (lines.length > 0) lines.push("");
          lines.push(describeEnv(item.env, "shared").replace("shared environment: not built yet", `shared environment at ${item.dir}: not built yet`));
          if (item.subprojects.length > 0) lines.push(`  sub-projects: ${item.subprojects.join(", ")}`);
          lines.push(...item.setup.map((command, index) => `  ${index + 1}. ${command}`));
          if (item.env !== null && item.env.setupHash !== item.setupHash) lines.push(`  ! built from different setup commands than ${baseBranch}'s ${RESEARCH_FILE}; run with --rebuild to refresh it.`);
        }
        if (built.some((item) => item.env === null || item.env.state === "failed")) lines.push("", "Build with `bb hypothesis env --build`, or let the first experiment run start it.");
        if (built.some((item) => item.env?.state === "building")) lines.push("", "Building in the background; setup time does not count against any budget.");
        return { exitCode: failed ? 1 : 0, stdout: lines.join("\n") };
      },
    }),

    ledger: cliCommand({
      summary: "Search hypotheses that already have a verdict: what has the team tested?",
      description: "Searches GitHub issues labelled `hypothesis` (open and closed) by title and body. Run it before filing a new hypothesis.",
      positionals: [{ name: "query", description: "Words to search for; omit to list everything", variadic: true }],
      options: {
        project: projectOption,
        verdict: { type: "enum", values: [...VERDICTS, "eval-violation"], description: "Only this verdict" },
        all: { type: "boolean", description: "Include hypotheses without a verdict yet" },
        limit: { type: "integer", min: 1, max: 200, default: 50, description: "Most issues to show (1-200)" },
        json,
      },
      async run(input, ctx) {
        const target = await options.resolveTarget(input.options.project, ctx);
        const deps = depsFor(target.hostId, ctx.signal);
        const repo = await githubRepo(deps, target.path);
        const query = input.positionals.query.join(" ").trim();
        const listed = await deps.exec({
          tool: "gh",
          args: [
            "issue", "list", "--repo", repo, "--state", "all", "--label", "hypothesis",
            "--limit", String(input.options.limit), "--json", "number,title,state,url,labels,body",
            ...(query ? ["--search", `${query} in:title,body`] : []),
          ],
          cwd: target.path,
        });
        if (listed.exitCode !== 0) throw new PluginCliError(`gh issue list failed: ${listed.stderr.trim().split("\n")[0]}`, { code: "gh_failed" });
        const issues = z
          .array(z.object({ number: z.number(), title: z.string(), state: z.string(), url: z.string(), labels: z.array(z.object({ name: z.string() })), body: z.string() }))
          .parse(JSON.parse(listed.stdout));
        const VERDICT_SET = new Set<string>([...VERDICTS, "eval-violation"]);
        const rows = issues
          .map((issue) => {
            const verdict = issue.labels.map((label) => label.name).find((name) => VERDICT_SET.has(name)) ?? null;
            const spec = parseIssueBody(issue.body);
            return { number: issue.number, title: issue.title, state: issue.state.toLowerCase(), url: issue.url, verdict, subproject: spec.ok ? spec.spec.subproject : null, successBar: spec.ok ? spec.spec.successBar : null };
          })
          .filter((row) => (input.options.verdict ? row.verdict === input.options.verdict : input.options.all || row.verdict !== null))
          .sort((a, b) => b.number - a.number);
        if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(rows) };
        if (rows.length === 0) return { exitCode: 0, stdout: query ? `No tested hypotheses match "${query}".` : "No hypotheses have a verdict yet." };
        const GLYPH: Record<string, string> = { confirmed: "✓", refuted: "✗", inconclusive: "~", "eval-violation": "!" };
        return {
          exitCode: 0,
          stdout: rows
            .map((row) => {
              const bar = row.successBar ? row.successBar.replace(/\s+/g, " ").slice(0, 140) + (row.successBar.length > 140 ? "…" : "") : "(no success bar)";
              return `${row.verdict ? GLYPH[row.verdict] : " "} ${(row.verdict ?? "untested").padEnd(14)} #${row.number} (${row.state})${row.subproject ? ` [${row.subproject}]` : ""} ${row.title}\n    bar: ${bar}\n    ${row.url}`;
            })
            .join("\n"),
        };
      },
    }),

    cleanup: cliCommand({
      summary: "Archive threads and remove worktrees of experiments whose issue a human has closed",
      description: "The same cycle runs every 10 minutes. Worktrees of released claims hold unpushed work, so they are only removed with --include-released.",
      options: {
        "dry-run": { type: "boolean", description: "List what would be cleaned up; change nothing" },
        "include-released": { type: "boolean", description: "Also remove worktrees of released claims (their work was never pushed)" },
        json,
      },
      async run(input) {
        const result = await cleanupOnce(input.options["dry-run"], input.options["include-released"]);
        if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(result) };
        const verb = input.options["dry-run"] ? "would clean up" : "cleaned up";
        const lines = [
          ...result.cleaned.map((issue) => `${verb} #${issue}: thread archived, worktree removed`),
          ...result.waiting.map((issue) => `waiting on #${issue}: reported, but the issue is still open`),
          ...result.failed.map((item) => `failed #${item.issue}: ${item.reason}`),
        ];
        return { exitCode: result.failed.length > 0 ? 1 : 0, stdout: lines.length === 0 ? "Nothing to clean up." : lines.join("\n") };
      },
    }),

    machines: cliCommand({
      summary: "List the machines with a checkout of the research repo: connection, GPUs and who holds them, GitHub login, base branch",
      description: "Experiments run on any connected machine that has a checkout (`bb project source add <project> --machine <name> --clone`). Label an issue `runs-on:<machine>` to pin it to one machine.",
      options: { project: projectOption, json },
      async run(input, ctx) {
        const { target, sources } = await options.resolveSources(input.options.project, ctx);
        const deps = depsFor(target.hostId, ctx.signal);
        const repo = await githubRepo(deps, target.path);
        const baseBranch = await baseBranchFor(deps, repo, target);
        const slots = await slotsFor(target, sources, ctx.signal);
        const holders = new Map(
          (await allRecords()).filter((record) => record.status === "running").flatMap((record) => cardsOf(record).map((card) => [card, record] as const)),
        );
        const rows = await Promise.all(
          sources.map(async (source) => {
            const checks: Record<string, string> = {};
            if (source.connected) {
              const on = depsFor(source.hostId, ctx.signal);
              const login = await on.exec({ tool: "gh", args: ["api", "user", "--jq", ".login"], cwd: source.path }).catch(() => null);
              checks.github = login?.exitCode === 0 ? `logged in as ${login.stdout.trim()}` : "NOT logged in (run `gh auth login` there)";
              const base = await on.exec({ tool: "git", args: ["rev-parse", "--verify", "--quiet", `${baseBranch}^{commit}`], cwd: source.path }).catch(() => null);
              checks.base = base?.exitCode === 0 ? `${baseBranch} @ ${base.stdout.trim().slice(0, 10)}` : `${baseBranch} MISSING (git fetch origin ${baseBranch} && git branch --track ${baseBranch} origin/${baseBranch})`;
            }
            const gpus = slots
              .filter((slot) => slot.hostId === source.hostId && slot.path === source.path)
              .map((slot) => ({ gpu: slot.gpu, name: slot.name, key: slot.key, issue: holders.get(slot.key)?.issue ?? null, heldBy: holders.get(slot.key)?.machine ?? null }));
            return { ...source, checks, gpus };
          }),
        );
        if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(rows) };
        const lines = rows.flatMap((row) => [
          `${row.machine.padEnd(16)} ${(row.connected ? "connected" : "OFFLINE").padEnd(10)} ${row.mode.padEnd(7)} ${row.isDefault ? "(default) " : ""}${row.path}`,
          ...row.gpus.map((gpu) => `  GPU ${gpu.gpu} ${gpu.name ?? ""}: ${gpu.issue === null ? "free" : `#${gpu.issue}${gpu.heldBy && gpu.heldBy !== row.machine ? ` (running on ${gpu.heldBy}, same card)` : ""}`}`),
          ...(row.connected && row.gpus.length === 0 ? ["  no GPUs reported"] : []),
          ...Object.entries(row.checks).map(([name, value]) => `  ${name.padEnd(7)} ${value}`),
        ]);
        return { exitCode: 0, stdout: lines.join("\n") };
      },
    }),

    "machines set": cliCommand({
      summary: "Set a machine's mode: auto (runs approved issues unattended), manual (only experiments you start) or off",
      description: "Auto-claim runs while any machine is in auto mode and only fills auto machines. Experiments already running are not stopped by a mode change.",
      positionals: [
        { name: "machine", description: "Machine name, as `bb hypothesis machines` shows it", required: true },
        { name: "mode", description: "auto, manual or off", required: true },
      ],
      options: { project: projectOption, json },
      async run(input, ctx) {
        const mode = input.positionals.mode as MachineMode;
        if (!(MACHINE_MODES as readonly string[]).includes(mode)) {
          throw new PluginCliError(`"${input.positionals.mode}" is not a mode.`, { code: "invalid_mode", hint: `Use one of: ${MACHINE_MODES.join(", ")}.` });
        }
        // Modes are per machine, shared by every research project: accept a machine with a checkout of any of them.
        const projectIds = input.options.project !== undefined ? [input.options.project] : await options.researchProjects();
        const known = new Set<string>();
        for (const projectId of projectIds.length > 0 ? projectIds : [undefined]) {
          const { sources } = await options.resolveSources(projectId, ctx);
          for (const source of sources) known.add(source.machine);
        }
        if (!known.has(input.positionals.machine)) {
          throw new PluginCliError(`No checkout of the research repo on "${input.positionals.machine}".`, {
            code: "unknown_machine",
            hint: `Machines with a checkout: ${[...known].join(", ") || "none"}.`,
          });
        }
        const modes = await options.setMachineMode(input.positionals.machine, mode);
        invalidateBoard();
        const running = (await allRecords()).filter((record) => record.status === "running" && record.machine === input.positionals.machine).length;
        const text = [
          `${input.positionals.machine} is now in ${mode} mode.`,
          mode === "auto" ? "Approved issues will start there unattended (auto-claim checks every 5 minutes)." : null,
          running > 0 && mode !== "auto" ? `${running} experiment(s) already running there keep going.` : null,
        ].filter(Boolean).join(" ");
        return { exitCode: 0, stdout: input.options.json ? JSON.stringify(modes) : text };
      },
    }),

    projects: cliCommand({
      summary: "List the tracked research projects; the active one (marked *) is what the board shows and commands default to",
      description:
        "Every tracked project is auto-claimed and monitored. Switch with `bb hypothesis projects use <project-id>` or the switcher on the Experiments board.",
      options: { json },
      async run(input) {
        const tracked = await options.researchProjects();
        const active = await options.activeProject();
        const rows = await Promise.all(
          tracked.map(async (id) => {
            const project = await bb.sdk.projects.get({ projectId: id }).catch(() => null);
            const running = (await allRecords()).filter((record) => record.projectId === id && record.status === "running").length;
            return { id, name: project?.name ?? null, active: id === active, running };
          }),
        );
        if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(rows) };
        if (rows.length === 0) return { exitCode: 0, stdout: "No research project yet. Add one with `bb hypothesis projects use <project-id>`." };
        return {
          exitCode: 0,
          stdout: rows
            .map((row) => `${row.active ? "*" : " "} ${row.id.padEnd(24)} ${(row.name ?? "(project not found)").padEnd(20)} ${row.running} running`)
            .join("\n"),
        };
      },
    }),

    "projects use": cliCommand({
      summary: "Make a project the active research project (and track it): the board shows it and commands default to it",
      positionals: [{ name: "project", description: "bb project id (`bb project list`)", required: true }],
      options: { json },
      async run(input) {
        const target = await options.useProject(input.positionals.project);
        invalidateProjects();
        return {
          exitCode: 0,
          stdout: input.options.json ? JSON.stringify(target) : `Active research project: ${target.projectName} (${target.projectId}). Other tracked projects stay live.`,
        };
      },
    }),

    "projects remove": cliCommand({
      summary: "Stop tracking a research project: no more auto-claim there. Its running experiments keep going until they report",
      positionals: [{ name: "project", description: "bb project id", required: true }],
      options: { json },
      async run(input) {
        const tracked = await options.researchProjects();
        if (!tracked.includes(input.positionals.project)) {
          throw new PluginCliError(`${input.positionals.project} is not a tracked research project.`, {
            code: "not_tracked",
            hint: `Tracked: ${tracked.join(", ") || "none"}.`,
          });
        }
        const active = await options.dropProject(input.positionals.project);
        invalidateProjects();
        return {
          exitCode: 0,
          stdout: input.options.json ? JSON.stringify({ active }) : `No longer tracking ${input.positionals.project}. Active project: ${active ?? "none"}.`,
        };
      },
    }),

    status: cliCommand({
      summary: "List experiments: status or verdict, GPU, budget used, active runs and thread",
      options: { json, all: { type: "boolean", description: "Include released claims" } },
      async run(input) {
        const records = (await allRecords()).filter((record) => input.options.all || record.status !== "released");
        if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(records) };
        if (records.length === 0) return { exitCode: 0, stdout: "No experiments yet. Claim one with `bb hypothesis claim <issue>`." };
        const now = Date.now();
        const manyRepos = new Set(records.map((record) => record.repo)).size > 1;
        return {
          exitCode: 0,
          stdout: records
            .map((record) =>
              [
                manyRepos ? `${record.repo}#${record.issue}`.padEnd(30) : `#${record.issue}`.padEnd(6),
                `${record.verdict ?? record.status}${record.closedBy === "watchdog" || record.closedBy === "failure" ? `(${record.closedBy})` : ""}`.padEnd(14),
                (heldGpus(record).length > 1 ? `GPUs ${heldGpus(record).join(",")}` : `GPU ${record.gpu ?? "-"}`).padEnd(6),
                `${formatHours(usedHours(record.runs, now))}/${record.budgetHours}h`.padEnd(10),
                `${activeRuns(record).length} active${record.queue.length > 0 ? ` +${record.queue.length} queued` : ""}`.padEnd(9),
                record.threadId,
                `${record.subproject ? `[${record.subproject}] ` : ""}${record.title}`,
              ].join("  "),
            )
            .join("\n"),
        };
      },
    }),
  };
}

export type { ExperimentMetadata };
