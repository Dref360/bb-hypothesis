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
  fillCommand,
  formatHours,
  newWarnings,
  runEnv,
  runId as makeRunId,
  usedHours,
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
  claimOnGithub,
  experimentBranch,
  experimentPrompt,
  metadataSchema,
  planClaim,
  releaseOnGithub,
  reportInputSchema,
  submitReport,
  type ExperimentDeps,
  type ReportInput,
  type ExperimentMetadata,
} from "./lib/experiment.ts";
import { parseGithubRemote } from "./lib/parse.ts";
import { failureExpired, newlyEnded, onIdle } from "./lib/watchdog.ts";
import { MACHINE_MODES, buildSlots, pickSlot, preferredMachine, slotKey, type MachineMode, type Slot, type Source } from "./lib/slots.ts";
import { issueBodyFrom, parseIssueBody } from "./lib/issue.ts";
import { buildCards } from "./lib/board.ts";
import { rpcContract, type Board, type ThreadExperiment } from "./rpc-contract.ts";
import { RESEARCH_FILE, parseResearchFile } from "./lib/research.ts";
import { resolveGpus, type RepoDeps, type RepoTarget } from "./lib/workspace.ts";

export const SECTION_NAME = "Experiments";
/** Runs a single issue may launch, as a backstop against loops. */
export const MAX_RUNS_PER_ISSUE = 200;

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
/** The physical GPU a claim holds; records from before multi-machine support use host + index. */
const cardOf = (record: Pick<ClaimRecord, "gpuKey" | "hostId" | "gpu">): string | null =>
  record.gpuKey ?? (record.gpu === null ? null : slotKey(record.hostId, record.gpu, null));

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
      };
      await notify(
        record.threadId,
        `⏱️ Budget exhausted: ${formatHours(used)} of ${record.budgetHours}h used.${open.length > 0 ? ` Stopped ${open.length} running run(s): ${open.join(", ")}.` : ""} No new runs can start. Report now with hypothesis_report: use the evidence you have, and say \`inconclusive\` unless the success bar is already clearly met or clearly missed.`,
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
      { runId: id, cwd: next.cwd, argv, env: { PYTHONUNBUFFERED: "1", HYPOTHESIS_ENV: next.dir } },
      { hostId: next.hostId, signal },
    );
    return { ...next, stepRunIds: [...next.stepRunIds.slice(0, start), id] };
  }

  async function envDirFor(record: Pick<ClaimRecord, "repoPath">, worktree: string): Promise<{ mode: EnvMode; dir: string }> {
    const settings = await options.experimentSettings();
    if (settings.envMode === "per-worktree") return { mode: "per-worktree", dir: `${worktree}/.venv` };
    return { mode: "shared", dir: settings.sharedEnvDir.trim() || `${record.repoPath}/.venv` };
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
        newBuild(record.setup, dir, { hostId: record.hostId, cwd: worktree, prefix: `i${record.issue}-env${attempts}` }, Date.now(), attempts);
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
      env ??= newBuild(record.setup, dir, { hostId: record.hostId, cwd: record.repoPath, prefix: `env-${hash}` }, Date.now());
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
    const { envMode, sharedEnvDir } = await options.experimentSettings();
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
        if (envSettled === null && envMode === "shared" && next.setup.length > 0) {
          envSettled = settledShared.get(`${next.hostId}:${sharedEnvDir.trim() || `${next.repoPath}/.venv`}`) ?? null;
        }
        next = await enforceBudget(next);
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
    const { envMode, sharedEnvDir } = await options.experimentSettings();
    if (envMode === "per-worktree") return record.envState?.state === "building";
    const env = await readSharedEnv(sharedEnvKey(record.hostId, sharedEnvDir.trim() || `${record.repoPath}/.venv`));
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
    await writeRecord({ ...record, runs, status: "reported", verdict: "inconclusive", closedBy: by, reportedAt: now, commentUrl, pushedBranch });
    bb.log.info(`#${record.issue} closed out as inconclusive (${by})`);
  }

  bb.events.on("thread.idle", async ({ thread }) => {
    if ((await readRecord(thread.id)) === null) return;
    await withRecord(thread.id, async (current) => {
      if (current === null || current.status !== "running") return;
      const record = await refreshRuns(current);
      const action = onIdle({ status: record.status, runs: record.runs, envBuilding: await envBuildingFor(record), nudgedAt: record.nudgedAt });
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
    description: "Re-read the pre-registered hypothesis, success bar, budget, GPU, commands, and the editable and protected paths for this experiment thread.",
    presentation: { label: { pending: "Reading the hypothesis spec", completed: "Read the hypothesis spec" } },
    parameters: z.object({}),
    async execute(_params, { threadId }) {
      const record = await readRecord(threadId);
      if (record === null) return notExperiment();
      return JSON.stringify(
        {
          issue: `#${record.issue} ${record.issueUrl}`,
          status: record.status,
          spec: record.spec,
          budget: { hours: record.budgetHours, used: Number(usedHours(record.runs, Date.now()).toFixed(3)), exhausted: record.exhaustedAt !== null },
          seeds: record.seeds,
          gpu: record.gpu,
          commands: { train: record.trainCmd, eval: record.evalCmd },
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

  bb.agents.registerTool({
    name: "hypothesis_run",
    description:
      "Launch one experiment run in the background: fills RESEARCH.md's train_cmd (or eval_cmd) with your arguments in place of {config}, runs it without a shell in your worktree on your GPU, and logs it. Returns at once; poll with hypothesis_runs. Every run counts against the budget.",
    instructions: "In a hypothesis experiment thread, launch every training or evaluation run, smoke tests included, with hypothesis_run.",
    presentation: { label: { pending: "Launching an experiment run", completed: "Launched an experiment run" } },
    parameters: z.object({
      name: z.string().trim().min(1).max(80).describe("Short label, e.g. `it10-seed0` or `smoke`"),
      args: z.array(z.string().max(4_096)).max(200).describe("Arguments that replace {config}, one word per item, e.g. [\"experiments/mlp.py\", \"--seed\", \"0\", \"--output\", \"{run_dir}/result.json\"]. {run_dir} (this run's results directory) and {env} are filled in."),
      kind: z.enum(["train", "eval"]).default("train"),
    }),
    async execute(params, { threadId, signal }) {
      return withRecord(threadId, async (current) => {
        if (current === null) return notExperiment();
        if (current.status !== "running") return toolError(`Issue #${current.issue} is ${current.status}; no more runs.`);
        const record = await refreshRuns(current, signal);
        const used = usedHours(record.runs, Date.now());
        if (record.exhaustedAt !== null || used >= record.budgetHours) {
          await writeRecord(record);
          return toolError(`Budget exhausted (${formatHours(used)} of ${record.budgetHours}h). Report now with hypothesis_report.`);
        }
        if (record.runs.length >= MAX_RUNS_PER_ISSUE) return toolError(`This issue already launched ${MAX_RUNS_PER_ISSUE} runs, the limit.`);
        if (record.gpu !== null) {
          const { maxRunsPerGpu } = await options.experimentSettings();
          // Every running experiment on this GPU counts, this one included.
          const onGpu = [
            ...activeRuns(record),
            ...(await allRecords())
              .filter((other) => other.threadId !== record.threadId && other.status === "running" && cardOf(other) === cardOf(record))
              .flatMap((other) => activeRuns(other)),
          ];
          if (onGpu.length >= maxRunsPerGpu) {
            if (record !== current) await writeRecord(record);
            return toolError(
              `GPU ${record.gpu} is busy: ${onGpu.map((run) => run.runId).join(", ")} ${onGpu.length === 1 ? "is" : "are"} running, and only ${maxRunsPerGpu} run${maxRunsPerGpu === 1 ? "" : "s"} may share a GPU. ` +
                "Launch this run after one finishes: end your turn and you will be messaged when it does (or check hypothesis_runs). Stop a run with hypothesis_stop_run if it is no longer needed.",
            );
          }
        }
        const template = params.kind === "eval" ? record.evalCmd : record.trainCmd;
        if (!template) return toolError(params.kind === "eval" ? "RESEARCH.md has no eval_cmd; evaluation happens inside train_cmd." : "RESEARCH.md has no train_cmd.");
        const worktree = await worktreeOf(threadId, signal);
        if (worktree === null) return toolError("Could not find this thread's worktree.");
        const ensured = await ensureEnv(record, worktree, signal);
        if (!ensured.check.ready) {
          if (ensured.record !== current) await writeRecord(ensured.record);
          return ensured.check.message;
        }
        const envDir = ensured.check.dir;
        const envNote = ensured.check.note;

        const id = makeRunId(record.issue, record.runs.length + 1, params.name);
        const runDir = `hypothesis/${record.issue}/runs/${id}`;
        let argv: string[];
        try {
          argv = fillCommand(template, params.args, runDir, envDir, record.dataDir ?? "");
        } catch (error) {
          return toolError(`Cannot build the command: ${(error as Error).message}`);
        }
        const env = runEnv({
          issue: record.issue,
          issueUrl: record.issueUrl,
          runId: id,
          name: params.name,
          runDirAbs: `${worktree}/${runDir}`,
          gpu: record.gpu,
          wandbProject: record.wandbProject,
          wandbEntity: record.wandbEntity,
          extra: record.runEnv,
          worktree,
          envDir,
          dataDir: record.dataDir,
        });
        const logPath = `${worktree}/${runDir}/output.log`;
        const started = await host.call("runStart", { runId: id, cwd: worktree, argv, env, logPath }, { hostId: record.hostId, signal });
        const run: RunRecord = {
          runId: id,
          name: params.name,
          kind: params.kind,
          argv,
          runDir,
          logPath,
          startedAt: started.startedAt,
          endedAt: null,
          state: "running",
          exitCode: null,
        };
        await writeRecord({ ...ensured.record, runs: [...record.runs, run] });
        return [
          `Started ${id} (pid ${started.pid}).`,
          `Command: ${argv.join(" ")}`,
          `Log: ${runDir}/output.log · results dir: ${runDir} ($HYPOTHESIS_RUN_DIR)`,
          `Budget: ${formatHours(used)} of ${record.budgetHours}h used before this run; ${activeRuns(record).length + 1} run(s) active.`,
          "Poll with hypothesis_runs.",
          envNote,
        ]
          .filter(Boolean)
          .join("\n");
      });
    },
  });

  bb.agents.registerTool({
    name: "hypothesis_runs",
    description: "Show this experiment's runs (state, duration, exit code), the tail of their logs, and the budget used.",
    presentation: { label: { pending: "Checking experiment runs", completed: "Checked experiment runs" }, suppress: true },
    parameters: z.object({
      runId: z.string().optional().describe("Only this run; omit for all"),
      tailBytes: z.number().int().min(0).max(16_000).default(1_500).describe("Log bytes to show per active or selected run"),
    }),
    async execute(params, { threadId, signal }) {
      return withRecord(threadId, async (current) => {
        if (current === null) return notExperiment();
        const record = await refreshRuns(current, signal);
        if (record !== current) await writeRecord(record);
        const selected = params.runId === undefined ? record.runs : record.runs.filter((run) => run.runId === params.runId);
        if (params.runId !== undefined && selected.length === 0) return toolError(`No run ${params.runId}.`);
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
        const lines = [
          ...(envLine ? [envLine] : []),
          `Budget: ${formatHours(usedHours(record.runs, now))} of ${record.budgetHours}h used${record.exhaustedAt !== null ? " (exhausted)" : ""}.`,
          ...selected.map((run) => {
            const duration = formatHours(((run.endedAt ?? now) - run.startedAt) / 3_600_000);
            const outcome = run.state === "exited" ? `exit ${run.exitCode}` : run.state;
            const tail = tails[run.runId]?.logTail;
            return [`- ${run.runId} (${run.name}): ${outcome}, ${duration}`, tail ? `  log tail:\n${tail.replace(/^/gm, "    ")}` : null].filter(Boolean).join("\n");
          }),
        ];
        return selected.length === 0 ? `${lines.join("\n")}\nNo runs yet. Launch one with hypothesis_run.` : lines.join("\n");
      });
    },
  });

  bb.agents.registerTool({
    name: "hypothesis_stop_run",
    description: "Stop a running experiment run. The time it ran still counts against the budget.",
    presentation: { label: { pending: "Stopping an experiment run", completed: "Stopped an experiment run" } },
    parameters: z.object({ runId: z.string() }),
    async execute({ runId }, { threadId, signal }) {
      return withRecord(threadId, async (record) => {
        if (record === null) return notExperiment();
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
        .map(cardOf)
        .filter((key): key is string => key !== null),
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

    // Pick a GPU slot across every machine with a checkout; a `runs-on:<machine>` label restricts it.
    const viewed = await deps.exec({ tool: "gh", args: ["issue", "view", String(number), "--repo", repo, "--json", "labels"], cwd: target.path });
    const labelNames =
      viewed.exitCode === 0
        ? (z.object({ labels: z.array(z.object({ name: z.string() })) }).safeParse(JSON.parse(viewed.stdout || "{}")).data?.labels ?? []).map((label) => label.name)
        : [];
    const preferred = preferredMachine(labelNames);
    const { sources } = await options.resolveSources(target.projectId, { signal });
    const slots = await slotsFor(target, sources, signal);
    const choice = pickSlot(slots, await busyCards(), preferred, { automatic });
    let slot: Slot | null = null;
    if (choice.ok) {
      slot = choice.slot;
    } else if (choice.reason !== "no-gpus" || preferred !== null) {
      const code = {
        "all-busy": "gpus_busy",
        "machine-busy": "machine_busy",
        "machine-unknown": "machine_unknown",
        "no-gpus": "machine_unknown",
        "no-auto-machine": "no_auto_machine",
        "machine-not-auto": "machine_not_auto",
        "machine-off": "machine_off",
      }[choice.reason];
      throw new PluginCliError(choice.message, { code, hint: "Wait for a running experiment to report, or `bb hypothesis release <issue>`. `bb hypothesis machines` lists every machine and GPU." });
    }
    // Without any GPU anywhere, the experiment runs on the default checkout with no GPU pinned.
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
      requireApproval: true,
      dryRun,
    }).catch(toCliError);
    const meta = { ...plan.metadata, machine, gpuKey: slot?.key ?? null };
    const prompt = experimentPrompt(meta, plan.research.body, { maxRunsPerGpu: settings.maxRunsPerGpu });
    const summary = [
      `#${meta.issue} ${meta.title}`,
      `  author       ${meta.author.login}${meta.author.coAuthor ? ` (co-author: ${meta.author.coAuthor})` : ""}`,
      `  success bar  ${meta.spec.successBar.split("\n")[0]}`,
      `  base         ${meta.baseBranch} @ ${meta.baseSha.slice(0, 10)}`,
      `  machine      ${machine ?? "?"}${slot ? ` · GPU ${slot.gpu}${slot.name ? ` (${slot.name})` : ""}` : " · no GPU"}${preferred ? ` (runs-on:${preferred})` : ""}`,
      `  budget       ${meta.budgetHours}h · seeds ${meta.seeds}`,
      `  runs         ${meta.trainCmd}${meta.wandbProject ? ` · W&B ${meta.wandbEntity ? `${meta.wandbEntity}/` : ""}${meta.wandbProject}` : ""}`,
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
        if (code === "already_running" || code === "already_claimed" || code === "claim_lost" || code === "machine_busy" || code === "machine_unknown" || code === "machine_not_auto" || code === "machine_off") {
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

  async function loadBoard(refresh: boolean): Promise<Board> {
    const active = await options.activeProject();
    const cached = active === null ? undefined : boardCache.get(active);
    if (!refresh && cached !== undefined && Date.now() - cached.at < BOARD_TTL_MS) return cached.board;
    const empty = (error: string | null, configured: boolean, repo: string | null = null): Board => ({
      configured, projectId: active, repo, error, autoClaim: false, machines: [], gpus: [], cards: [], fetchedAt: Date.now(),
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
      const holder = running.find((record) => cardOf(record) === slot.key);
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
                gpu: record.gpu,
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
    create_hypothesis: async (input) => {
      const target = await options.resolveTarget(input.projectId, {});
      const deps = depsFor(target.hostId);
      const repo = await githubRepo(deps, target.path);
      const body = issueBodyFrom({
        hypothesis: input.hypothesis,
        metric: input.metric,
        successBar: input.successBar,
        baseline: input.baseline || null,
        budgetHours: input.budgetHours ?? null,
        notes: input.notes || null,
      });
      const title = /^\s*\[H\]/i.test(input.title) ? input.title : `[H] ${input.title}`;
      const result = await deps.exec({
        tool: "gh",
        args: ["issue", "create", "--repo", repo, "--title", title, "--label", "hypothesis", "--body-file", "-"],
        cwd: target.path,
        stdin: body,
      });
      if (result.exitCode !== 0) rpcError(`Could not create the issue: ${result.stderr.trim().split("\n")[0]}`);
      const url = result.stdout.trim().split("\n").at(-1) ?? "";
      const number = Number(/\/issues\/(\d+)/.exec(url)?.[1] ?? NaN);
      if (!Number.isFinite(number)) rpcError(`gh did not return an issue URL: ${url}`);
      touchIssue(repo, number);
      invalidateBoard();
      return { issue: number, url };
    },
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
      summary: "Show the experiment environment, or build it now (shared mode)",
      description:
        "Reads `setup` from RESEARCH.md on the base branch. In shared mode the environment is built once and reused; in per-worktree mode each experiment builds its own on its first run. Setup commands should be safe to re-run.",
      options: {
        project: projectOption,
        build: { type: "boolean", description: "Start building the shared environment if it is missing or failed" },
        rebuild: { type: "boolean", description: "Re-run every setup step, even if the shared environment is ready" },
        json,
      },
      async run(input, ctx) {
        const settings = await options.experimentSettings();
        const target = await options.resolveTarget(input.options.project, ctx);
        const deps = depsFor(target.hostId, ctx.signal);
        if (settings.envMode === "per-worktree") {
          const builds = (await allRecords()).filter((record) => record.status === "running" && record.setup.length > 0);
          const lines = ["Mode: per-worktree. Each experiment builds its own environment on its first run.", ...builds.map((record) => `#${record.issue}: ${describeEnv(record.envState, "per-worktree")}`)];
          return { exitCode: 0, stdout: input.options.json ? JSON.stringify({ mode: "per-worktree", builds: builds.map((record) => ({ issue: record.issue, env: record.envState })) }) : lines.join("\n") };
        }
        const repo = await githubRepo(deps, target.path);
        const baseBranch = await baseBranchFor(deps, repo, target);
        const text = await deps.exec({ tool: "git", args: ["show", `${baseBranch}:${RESEARCH_FILE}`], cwd: target.path });
        if (text.exitCode !== 0) throw new PluginCliError(`${RESEARCH_FILE} is not committed on ${baseBranch}.`, { code: "research_missing" });
        const research = parseResearchFile(text.stdout);
        if (!research.ok) throw new PluginCliError(`${RESEARCH_FILE} is invalid: ${research.errors.join(" ")}`, { code: "research_invalid" });
        const setup = research.config.setup;
        if (setup.length === 0) {
          return { exitCode: 0, stdout: `${RESEARCH_FILE} on ${baseBranch} has no \`setup\`, so runs use the machine's environment as is.` };
        }
        const dir = settings.sharedEnvDir.trim() || `${target.path}/.venv`;
        const hash = setupHash(setup);
        const env = await withLock(`env:${target.hostId}:${dir}`, async () => {
          const key = sharedEnvKey(target.hostId, dir);
          let current = await readSharedEnv(key);
          const fresh = () => newBuild(setup, dir, { hostId: target.hostId, cwd: target.path, prefix: `env-${hash}` }, Date.now());
          if (input.options.rebuild || ((current === null || current.state === "failed") && input.options.build)) current = fresh();
          if (current !== null) {
            current = await stepBuild(current, ctx.signal);
            await kv.set(key, current);
          }
          return current;
        });
        if (input.options.json) return { exitCode: 0, stdout: JSON.stringify({ mode: "shared", dir, setupHash: hash, env }) };
        const lines = [
          describeEnv(env, "shared").replace("shared environment: not built yet", `shared environment at ${dir}: not built yet`),
          ...setup.map((command, index) => `  ${index + 1}. ${command}`),
        ];
        if (env !== null && env.setupHash !== hash) lines.push(`  ! built from different setup commands than ${baseBranch}'s ${RESEARCH_FILE}; run with --rebuild to refresh it.`);
        if (env === null || env.state === "failed") lines.push("", "Build it with `bb hypothesis env --build`, or let the first experiment run start it.");
        if (env?.state === "building") lines.push("", "Building in the background; setup time does not count against any budget.");
        return { exitCode: env?.state === "failed" ? 1 : 0, stdout: lines.join("\n") };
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
            return { number: issue.number, title: issue.title, state: issue.state.toLowerCase(), url: issue.url, verdict, successBar: spec.ok ? spec.spec.successBar : null };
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
              return `${row.verdict ? GLYPH[row.verdict] : " "} ${(row.verdict ?? "untested").padEnd(14)} #${row.number} (${row.state}) ${row.title}\n    bar: ${bar}\n    ${row.url}`;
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
          (await allRecords()).filter((record) => record.status === "running").flatMap((record) => {
            const card = cardOf(record);
            return card === null ? [] : [[card, record] as const];
          }),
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
                `GPU ${record.gpu ?? "-"}`.padEnd(6),
                `${formatHours(usedHours(record.runs, now))}/${record.budgetHours}h`.padEnd(10),
                `${activeRuns(record).length} active`.padEnd(9),
                record.threadId,
                record.title,
              ].join("  "),
            )
            .join("\n"),
        };
      },
    }),
  };
}

export type { ExperimentMetadata };
