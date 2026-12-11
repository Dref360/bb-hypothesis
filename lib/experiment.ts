// P1: claim an issue, brief the agent, and post its verdict.
// Everything that touches GitHub or git goes through `deps.exec` (the host
// entry), so this module runs unchanged under tests.
import { createHash } from "node:crypto";
import { z } from "zod";
import type { ExecInput, ExecOutput } from "../contract.ts";
import { formatHours, runRecordSchema, usedHours, type RunRecord } from "./budget.ts";
import { envStateSchema } from "./envsetup.ts";
import { matchesAny } from "./glob.ts";
import { parseIssueBody, type HypothesisSpec } from "./issue.ts";
import { RESEARCH_FILE, parseResearchFile, type ResearchConfig } from "./research.ts";

export const VERDICTS = ["confirmed", "refuted", "inconclusive"] as const;
export type Verdict = (typeof VERDICTS)[number];

export const CLAIM_MARKER = "bb-hypothesis:claim";
export const RELEASE_MARKER = "bb-hypothesis:release";
export const VERDICT_MARKER = "bb-hypothesis:verdict";
/** Untracked files larger than this are left out of the experiment commit. */
export const MAX_COMMIT_FILE_BYTES = 2_000_000;

export interface ExperimentDeps {
  exec(input: ExecInput): Promise<ExecOutput>;
  sizes(root: string, paths: string[]): Promise<Record<string, number | null>>;
  now(): number;
  nonce(): string;
}

export class ExperimentError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly hint?: string,
  ) {
    super(message);
  }
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/)[0] ?? "";
}

async function run(
  deps: ExperimentDeps,
  tool: ExecInput["tool"],
  cwd: string,
  args: string[],
  stdin?: string,
): Promise<string> {
  const result = await deps.exec(stdin === undefined ? { tool, args, cwd } : { tool, args, cwd, stdin });
  if (result.exitCode !== 0) {
    const why = result.notFound
      ? `${tool} is not on PATH`
      : result.timedOut
        ? "timed out"
        : firstLine(result.stderr || result.stdout) || `exit ${result.exitCode}`;
    throw new ExperimentError(`${tool} ${args.slice(0, 3).join(" ")} failed: ${why}`, `${tool}_failed`);
  }
  return result.stdout;
}

// ---------------------------------------------------------------------------
// Thread metadata: the link between an issue, its thread and its verdict.

export const metadataSchema = z.object({
  v: z.literal(1),
  repo: z.string(),
  issue: z.number().int().positive(),
  issueUrl: z.string(),
  title: z.string(),
  author: z.object({ login: z.string(), coAuthor: z.string().nullable() }),
  spec: z.object({
    hypothesis: z.string(),
    metric: z.string(),
    successBar: z.string(),
    baseline: z.string().nullable(),
    budgetHours: z.number().nullable(),
    notes: z.string().nullable(),
  }),
  specHash: z.string(),
  baseBranch: z.string(),
  baseSha: z.string(),
  budgetHours: z.number(),
  seeds: z.number().int(),
  editable: z.array(z.string()),
  protected: z.array(z.string()),
  gpu: z.number().int().nullable(),
  claimNonce: z.string(),
  claimedAt: z.number(),
  claimedBy: z.string(),
  status: z.enum(["running", "reported", "released"]),
  verdict: z.enum([...VERDICTS, "eval-violation"]).nullable(),
  reportedAt: z.number().nullable(),
  commentUrl: z.string().nullable(),
  pushedBranch: z.string().nullable(),
  // P2. Defaults keep records written before P2 readable.
  trainCmd: z.string().default(""),
  evalCmd: z.string().nullable().default(null),
  wandbProject: z.string().nullable().default(null),
  wandbEntity: z.string().nullable().default(null),
  runEnv: z.record(z.string(), z.string()).default({}),
  setup: z.array(z.string()).default([]),
  /** The main checkout on the host; shared environments are built there. */
  repoPath: z.string().default(""),
  /** Per-worktree environment build, when envMode is per-worktree. */
  envState: envStateSchema.nullable().default(null),
  // P3.
  /** Absolute shared data directory ({data}), or null. */
  dataDir: z.string().nullable().default(null),
  nudgedAt: z.number().nullable().default(null),
  failedAt: z.number().nullable().default(null),
  failureMessage: z.string().nullable().default(null),
  /** Who posted the verdict: the agent, the idle watchdog, or the failure handler. */
  closedBy: z.enum(["agent", "watchdog", "failure"]).nullable().default(null),
  /** When the thread was archived and its worktree removed after the issue closed. */
  cleanedAt: z.number().nullable().default(null),
  // Multi-machine.
  /** bb name of the machine the experiment runs on. */
  machine: z.string().nullable().default(null),
  /** Identity of the physical GPU (uuid, or hostId:index), so a card shared by two machines counts once. */
  gpuKey: z.string().nullable().default(null),
  runs: z.array(runRecordSchema).default([]),
  /** Budget fractions already announced to the agent (0.75, 0.9). */
  warned: z.array(z.number()).default([]),
  exhaustedAt: z.number().nullable().default(null),
});
export type ExperimentMetadata = z.infer<typeof metadataSchema>;

export function specHash(spec: HypothesisSpec): string {
  const canonical = JSON.stringify([spec.hypothesis, spec.metric, spec.successBar].map((part) => part.trim()));
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

export function slugify(title: string): string {
  return (
    title
      .replace(/^\s*\[H\]\s*/i, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/g, "") || "experiment"
  );
}

export function experimentBranch(meta: Pick<ExperimentMetadata, "issue" | "title">): string {
  return `hypothesis/${meta.issue}-${slugify(meta.title)}`;
}

// ---------------------------------------------------------------------------
// Reading an issue.

const issueViewSchema = z.object({
  number: z.number(),
  title: z.string(),
  body: z.string(),
  state: z.string(),
  url: z.string(),
  author: z.object({ login: z.string() }),
  labels: z.array(z.object({ name: z.string() })),
  comments: z.array(z.object({ body: z.string(), createdAt: z.string(), url: z.string().optional() })),
});
export type IssueView = z.infer<typeof issueViewSchema>;

export async function viewIssue(deps: ExperimentDeps, cwd: string, repo: string, issue: number): Promise<IssueView> {
  const stdout = await run(deps, "gh", cwd, [
    "issue", "view", String(issue), "--repo", repo,
    "--json", "number,title,body,state,url,author,labels,comments",
  ]);
  return issueViewSchema.parse(JSON.parse(stdout));
}

/**
 * The nonce of the claim that currently holds the issue: the first claim
 * marker after the most recent release marker, or null.
 */
export function currentClaim(comments: IssueView["comments"]): string | null {
  let holder: string | null = null;
  for (const comment of comments) {
    if (comment.body.includes(`<!-- ${RELEASE_MARKER}`)) holder = null;
    const claim = new RegExp(`<!-- ${CLAIM_MARKER} nonce=([a-z0-9]+) -->`).exec(comment.body);
    if (claim !== null && holder === null) holder = claim[1] ?? null;
  }
  return holder;
}

// ---------------------------------------------------------------------------
// Claim.

export interface ClaimInput {
  repo: string;
  /** The research repo checkout on the host (for gh and `git show`). */
  repoPath: string;
  issue: number;
  baseBranch: string;
  gpu: number | null;
  requireApproval: boolean;
  dryRun: boolean;
}

export interface ClaimPlan {
  metadata: ExperimentMetadata;
  research: { config: ResearchConfig; body: string };
  issue: IssueView;
  /** Problems that block a real claim but not a dry run. */
  warnings: string[];
}

const VERDICT_LABELS = new Set<string>([...VERDICTS, "eval-violation"]);

async function coAuthorFor(
  deps: ExperimentDeps,
  cwd: string,
  login: string,
  me: string,
  overrides: Record<string, string>,
): Promise<string | null> {
  if (overrides[login] !== undefined) return overrides[login];
  if (login === me) return null; // your own commits need no co-author trailer
  const stdout = await run(deps, "gh", cwd, ["api", `users/${login}`, "--jq", "{id: .id, name: .name}"]);
  const user = z.object({ id: z.number(), name: z.string().nullable() }).parse(JSON.parse(stdout));
  return `${user.name?.trim() || login} <${user.id}+${login}@users.noreply.github.com>`;
}

/** Validates the issue and the repo without changing anything on GitHub. */
export async function planClaim(deps: ExperimentDeps, input: ClaimInput): Promise<ClaimPlan> {
  const { repo, repoPath: cwd } = input;
  const issue = await viewIssue(deps, cwd, repo, input.issue);
  const labels = new Set(issue.labels.map((label) => label.name));
  const where = `#${issue.number} (${issue.url})`;
  if (issue.state !== "OPEN") throw new ExperimentError(`${where} is closed.`, "issue_closed");
  if (!labels.has("hypothesis")) {
    throw new ExperimentError(`${where} is not labelled \`hypothesis\`.`, "not_hypothesis", "File it with the Hypothesis issue template.");
  }
  const warnings: string[] = [];
  if (input.requireApproval && !labels.has("approved")) {
    if (!input.dryRun) {
      throw new ExperimentError(`${where} is not approved yet.`, "not_approved", "A human adds the `approved` label after triage.");
    }
    warnings.push("not approved yet: a real claim needs the `approved` label.");
  }
  const verdict = [...labels].find((label) => VERDICT_LABELS.has(label));
  if (verdict !== undefined) throw new ExperimentError(`${where} already has a verdict: ${verdict}.`, "already_reported");
  if (labels.has("in-progress") || currentClaim(issue.comments) !== null) {
    throw new ExperimentError(`${where} is already claimed.`, "already_claimed", `Run \`bb hypothesis release ${issue.number}\` first if that claim is stale.`);
  }
  const parsed = parseIssueBody(issue.body);
  if (!parsed.ok) {
    throw new ExperimentError(`${where} does not follow the template: ${parsed.errors.join(" ")}`, "bad_issue", "Edit the issue so the three required sections are filled in.");
  }

  const baseSha = (await run(deps, "git", cwd, ["rev-parse", "--verify", `${input.baseBranch}^{commit}`])).trim();
  const researchText = await deps.exec({ tool: "git", args: ["show", `${baseSha}:${RESEARCH_FILE}`], cwd });
  if (researchText.exitCode !== 0) {
    throw new ExperimentError(`${RESEARCH_FILE} is not committed on ${input.baseBranch}.`, "research_missing", "Commit it, or set the plugin's baseBranch to the branch that has it.");
  }
  const research = parseResearchFile(researchText.stdout);
  if (!research.ok) {
    throw new ExperimentError(`${RESEARCH_FILE} on ${input.baseBranch} is invalid: ${research.errors.join(" ")}`, "research_invalid");
  }

  const me = (await run(deps, "gh", cwd, ["api", "user", "--jq", ".login"])).trim();
  const coAuthor = await coAuthorFor(deps, cwd, issue.author.login, me, research.config.authors);
  const spec = parsed.spec;
  const metadata: ExperimentMetadata = {
    v: 1,
    repo,
    issue: issue.number,
    issueUrl: issue.url,
    title: issue.title,
    author: { login: issue.author.login, coAuthor },
    spec,
    specHash: specHash(spec),
    baseBranch: input.baseBranch,
    baseSha,
    budgetHours: spec.budgetHours ?? research.config.default_budget_hours,
    seeds: research.config.seeds,
    editable: research.config.editable,
    protected: research.config.protected,
    gpu: input.gpu,
    claimNonce: deps.nonce(),
    claimedAt: deps.now(),
    claimedBy: me,
    status: "running",
    verdict: null,
    reportedAt: null,
    commentUrl: null,
    pushedBranch: null,
    trainCmd: research.config.train_cmd,
    evalCmd: research.config.eval_cmd ?? null,
    wandbProject: research.config.wandb_project,
    wandbEntity: research.config.wandb_entity ?? null,
    runEnv: research.config.env,
    setup: research.config.setup,
    repoPath: input.repoPath,
    envState: null,
    dataDir: research.config.data_dir === undefined ? null : research.config.data_dir.startsWith("/") ? research.config.data_dir : `${input.repoPath.replace(/\/+$/, "")}/${research.config.data_dir}`,
    nudgedAt: null,
    failedAt: null,
    failureMessage: null,
    closedBy: null,
    cleanedAt: null,
    machine: null,
    gpuKey: null,
    runs: [],
    warned: [],
    exhaustedAt: null,
  };
  return { metadata, research: { config: research.config, body: research.body }, issue, warnings };
}

/**
 * Claims on GitHub: label, assign, and post a claim comment, then re-read
 * the issue. The first claim comment after the last release wins.
 */
export async function claimOnGithub(deps: ExperimentDeps, cwd: string, meta: ExperimentMetadata): Promise<void> {
  const number = String(meta.issue);
  await run(deps, "gh", cwd, ["issue", "edit", number, "--repo", meta.repo, "--add-label", "in-progress", "--add-assignee", "@me"]);
  const body = [
    `<!-- ${CLAIM_MARKER} nonce=${meta.claimNonce} -->`,
    `🤖 **Claimed by an experiment agent** (bb Hypothesis plugin, on behalf of @${meta.claimedBy}).`,
    "",
    `- Success bar locked at claim (spec hash \`${meta.specHash}\`): edits after this point are flagged in the verdict.`,
    `- Base: \`${meta.baseBranch}\` @ \`${meta.baseSha.slice(0, 10)}\``,
    `- Budget: ${meta.budgetHours} experiment-hours${meta.gpu === null ? "" : ` · GPU ${meta.gpu}`}`,
  ].join("\n");
  await run(deps, "gh", cwd, ["issue", "comment", number, "--repo", meta.repo, "--body-file", "-"], body);
  const after = await viewIssue(deps, cwd, meta.repo, meta.issue);
  const holder = currentClaim(after.comments);
  if (holder !== meta.claimNonce) {
    throw new ExperimentError(`Lost the claim race on #${meta.issue}: another claim was posted first.`, "claim_lost");
  }
}

export async function releaseOnGithub(deps: ExperimentDeps, cwd: string, meta: Pick<ExperimentMetadata, "repo" | "issue">, reason: string): Promise<void> {
  const number = String(meta.issue);
  await run(deps, "gh", cwd, ["issue", "edit", number, "--repo", meta.repo, "--remove-label", "in-progress", "--remove-assignee", "@me"]);
  await run(
    deps, "gh", cwd,
    ["issue", "comment", number, "--repo", meta.repo, "--body-file", "-"],
    `<!-- ${RELEASE_MARKER} -->\n🤖 **Claim released.** ${reason}`,
  );
}

// ---------------------------------------------------------------------------
// The brief the agent starts with.

function quote(text: string): string {
  return text.split(/\r?\n/).map((line) => `> ${line}`).join("\n");
}

export function experimentPrompt(meta: ExperimentMetadata, researchBody: string, limits: { maxRunsPerGpu?: number } = {}): string {
  const perGpu = limits.maxRunsPerGpu ?? 1;
  const spec = meta.spec;
  return `You are the experiment agent for GitHub issue #${meta.issue} in ${meta.repo}: "${meta.title}" (${meta.issueUrl}).

A researcher pre-registered the hypothesis below. Your job is to test it honestly and report a verdict. A refuted hypothesis is a successful experiment.

## Pre-registered spec (locked at claim; do not reinterpret it)

**Hypothesis**
${quote(spec.hypothesis)}

**Metric and slice**
${quote(spec.metric)}

**Success bar**
${quote(spec.successBar)}
${spec.baseline ? `\n**Baseline**\n${quote(spec.baseline)}\n` : ""}${spec.notes ? `\n**Notes from the researcher**\n${quote(spec.notes)}\n` : ""}
## Rules

1. **Protected paths. Do not modify:** ${meta.protected.map((glob) => `\`${glob}\``).join(", ")}. Any change to them, committed or not, fails the issue automatically with \`eval-violation\`, whatever the results say.
2. **Editable paths:** ${meta.editable.map((glob) => `\`${glob}\``).join(", ")}. Stay inside them. Put new scripts and result files under \`hypothesis/${meta.issue}/\`.
3. **Launch every run with \`hypothesis_run\`**, smoke tests included. It fills \`train_cmd\` (\`${meta.trainCmd}\`)${meta.evalCmd ? ` or \`eval_cmd\` (\`${meta.evalCmd}\`)` : ""} with your arguments in place of \`{config}\`, runs it without a shell in your worktree${meta.gpu === null ? "" : ` on GPU ${meta.gpu}`}, logs to \`hypothesis/${meta.issue}/runs/<run-id>/\`, and tags Weights & Biases runs with \`issue-${meta.issue}\`. Runs started any other way are not counted as evidence. ${meta.gpu === null ? "" : perGpu === 1 ? "**One run at a time** on your GPU: \`hypothesis_run\` refuses while a run is active, so run seeds and arms one after another and launch the next when you are told a run finished. " : `At most **${perGpu} runs at once** on your GPU; \`hypothesis_run\` refuses beyond that. `}Poll with \`hypothesis_runs\`; stop a run with \`hypothesis_stop_run\`.${meta.setup.length > 0 ? " The plugin builds the Python environment (\`{env}\`) itself from RESEARCH.md's \`setup\`; do not create virtualenvs or install packages yourself. If \`hypothesis_run\` says the environment is still building, wait a few minutes and call it again; setup time is not charged to your budget." : ""}
4. **Budget: ${meta.budgetHours} experiment-hours**, the summed wall-clock time of every run. It is enforced: you get warnings at 75% and 90%, new runs are refused at 100%, and running ones are stopped. If you run out without a clear answer, the verdict is \`inconclusive\`.
5. **Seeds:** run every arm with at least ${meta.seeds} seeds unless the success bar says otherwise, and report each seed.
6. **Verdict is mechanical.** \`confirmed\` only if the success bar is met exactly as written. \`refuted\` if it clearly is not. \`inconclusive\` if the budget ran out or the difference is within seed noise. Do not move the bar, pick favourable seeds, or change the metric.
7. **Evidence:** have your scripts write raw results (e.g. JSON) under \`$HYPOTHESIS_RUN_DIR\` (also \`{run_dir}\` in the command), so they are committed with the report.
8. **Report exactly once** with the \`hypothesis_report\` tool when you are done. It stops any run still going, commits your worktree, pushes branch \`${experimentBranch(meta)}\`, comments on the issue with the run table and budget, and sets the label. Do not push, comment on GitHub or change labels yourself. After reporting, stop.
9. **Waiting:** you do not need to poll. End your turn while runs train; the plugin messages you when any run finishes (with its exit code and log tail), when the environment is ready, and when the budget runs low. If you end a turn with nothing running and no report, you get one reminder; doing it again closes the issue as \`inconclusive\` with whatever evidence is committed.${meta.dataDir ? `\n10. **Datasets** live in the shared directory \`${meta.dataDir}\` (\`{data}\` in arguments, \`$HYPOTHESIS_DATA_DIR\` in scripts). Download there once; never into your worktree.` : ""}

Call \`hypothesis_spec\` at any time to re-read this spec and your limits.

## How to run experiments in this repo (RESEARCH.md)

${researchBody}
`;
}

// ---------------------------------------------------------------------------
// Report.

export const reportInputSchema = z.object({
  verdict: z.enum(VERDICTS),
  result: z
    .string()
    .trim()
    .min(1)
    .max(4_000)
    .describe("The measured numbers against the success bar, per arm and per seed. Markdown allowed."),
  reasoning: z
    .string()
    .trim()
    .min(1)
    .max(8_000)
    .describe("Why the result leads to this verdict, caveats, and what you would try next."),
  runs: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(200),
        command: z.string().trim().min(1).max(1_000),
        outcome: z.string().trim().min(1).max(500),
      }),
    )
    .max(50)
    .default([])
    .describe("Every run you launched, including failed and smoke runs."),
});
export type ReportInput = z.infer<typeof reportInputSchema>;

export interface ReportContext {
  /** Runs as the plugin tracked them, refreshed just before reporting. */
  runs: RunRecord[];
  meta: ExperimentMetadata;
  /** The thread's worktree on the host. */
  worktree: string;
  threadId: string;
}

export interface ReportOutcome {
  verdict: Verdict | "eval-violation";
  violations: string[];
  barEdited: boolean;
  commitSha: string;
  pushedBranch: string | null;
  pushError: string | null;
  skippedFiles: string[];
  commentUrl: string | null;
}

/** Files changed relative to the base commit: tracked edits, deletions, renames and untracked files. */
export async function changedFiles(deps: ExperimentDeps, worktree: string, baseSha: string): Promise<{ tracked: string[]; untracked: string[] }> {
  const diff = await run(deps, "git", worktree, ["diff", "--name-only", "--no-renames", baseSha, "--"]);
  const untracked = await run(deps, "git", worktree, ["ls-files", "--others", "--exclude-standard"]);
  const lines = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return { tracked: lines(diff), untracked: lines(untracked) };
}

export function commitMessage(meta: ExperimentMetadata, verdict: Verdict | "eval-violation"): string {
  const title = meta.title.replace(/^\s*\[H\]\s*/i, "").trim();
  return [
    `hypothesis #${meta.issue}: ${verdict}. ${title}`.slice(0, 120),
    "",
    `Refs: #${meta.issue}`,
    `Hypothesis-Verdict: ${verdict}`,
    ...(meta.author.coAuthor ? [`Co-authored-by: ${meta.author.coAuthor}`] : []),
  ].join("\n");
}

export function verdictComment(meta: ExperimentMetadata, report: ReportInput, outcome: Omit<ReportOutcome, "commentUrl">, threadId: string, runs: readonly RunRecord[] = meta.runs): string {
  const lines: string[] = [`<!-- ${VERDICT_MARKER} verdict=${outcome.verdict} -->`];
  if (outcome.verdict === "eval-violation") {
    lines.push(
      "## 🤖 Verdict: ❌ **evaluation violation**",
      "",
      `The agent changed protected files, so its result does not count (it proposed \`${report.verdict}\`):`,
      "",
      ...outcome.violations.map((path) => `- \`${path}\``),
    );
  } else {
    const icon = { confirmed: "✅", refuted: "❌", inconclusive: "➖" }[outcome.verdict];
    lines.push(`## 🤖 Verdict: ${icon} **${outcome.verdict}**`);
  }
  if (outcome.barEdited) {
    lines.push("", "> [!WARNING]", "> The hypothesis, metric or success bar was **edited after the claim**. This verdict was judged against the version locked at claim time, shown below.");
  }
  lines.push(
    "",
    `**Success bar (locked at claim):**`,
    quote(meta.spec.successBar),
    "",
    "### Result",
    report.result,
    "",
    "### Reasoning",
    report.reasoning,
  );
  const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  lines.push("", "### Runs (tracked by the plugin)", "");
  if (runs.length === 0) {
    lines.push("_No runs were launched through the plugin._");
  } else {
    lines.push("| Run | Command | Duration | Outcome |", "| --- | --- | --- | --- |");
    for (const item of runs) {
      const duration = formatHours(((item.endedAt ?? item.startedAt) - item.startedAt) / 3_600_000);
      const outcome = item.state === "exited" ? `exit ${item.exitCode}` : item.state;
      lines.push(`| \`${item.runId}\` ${cell(item.name)} | \`${cell(item.argv.join(" "))}\` | ${duration} | ${outcome} |`);
    }
  }
  lines.push("", `**Budget:** ${formatHours(usedHours(runs, Date.now()))} of ${meta.budgetHours}h used${meta.exhaustedAt !== null ? " (exhausted)" : ""}.`);
  if (report.runs.length > 0) {
    lines.push("", "<details><summary>Agent's notes on its runs</summary>", "", "| Run | Command | Outcome |", "| --- | --- | --- |");
    for (const runItem of report.runs) lines.push(`| ${cell(runItem.name)} | \`${cell(runItem.command)}\` | ${cell(runItem.outcome)} |`);
    lines.push("", "</details>");
  }
  lines.push("", "### Provenance", "");
  if (outcome.pushedBranch !== null) {
    lines.push(`- Branch: [\`${outcome.pushedBranch}\`](https://github.com/${meta.repo}/tree/${outcome.pushedBranch}) @ \`${outcome.commitSha.slice(0, 10)}\``);
  } else {
    lines.push(`- Commit \`${outcome.commitSha.slice(0, 10)}\` was **not pushed**: ${outcome.pushError ?? "unknown error"}`);
  }
  lines.push(`- Base: \`${meta.baseBranch}\` @ \`${meta.baseSha.slice(0, 10)}\` · bb thread \`${threadId}\``);
  if (outcome.skippedFiles.length > 0) {
    lines.push(`- Not committed (larger than ${MAX_COMMIT_FILE_BYTES / 1_000_000} MB): ${outcome.skippedFiles.slice(0, 20).map((path) => `\`${path}\``).join(", ")}`);
  }
  lines.push("", `_Posted by the bb Hypothesis plugin on behalf of @${meta.claimedBy}. Review the evidence, then close the issue to accept the verdict or reopen the discussion._`);
  return lines.join("\n");
}

export async function submitReport(deps: ExperimentDeps, ctx: ReportContext, report: ReportInput): Promise<ReportOutcome> {
  const { meta, worktree } = ctx;

  // 1. Evaluation guard, over everything that differs from the base commit.
  const changes = await changedFiles(deps, worktree, meta.baseSha);
  const violations = [...new Set([...changes.tracked, ...changes.untracked])].filter((path) => matchesAny(path, meta.protected));
  const verdict: Verdict | "eval-violation" = violations.length > 0 ? "eval-violation" : report.verdict;

  // 2. Was the bar edited after the claim?
  const issue = await viewIssue(deps, worktree, meta.repo, meta.issue);
  const nowSpec = parseIssueBody(issue.body);
  const barEdited = !nowSpec.ok || specHash(nowSpec.spec) !== meta.specHash;

  // 3. Commit: tracked changes plus untracked files small enough to keep.
  const sizes = changes.untracked.length > 0 ? await deps.sizes(worktree, changes.untracked) : {};
  const skippedFiles = changes.untracked.filter((path) => (sizes[path] ?? Infinity) > MAX_COMMIT_FILE_BYTES);
  const toAdd = changes.untracked.filter((path) => !skippedFiles.includes(path));
  await run(deps, "git", worktree, ["add", "--update", "--", "."]);
  for (let index = 0; index < toAdd.length; index += 200) {
    await run(deps, "git", worktree, ["add", "--", ...toAdd.slice(index, index + 200)]);
  }
  const staged = await deps.exec({ tool: "git", args: ["diff", "--cached", "--quiet"], cwd: worktree });
  if (staged.exitCode === 1) {
    await run(deps, "git", worktree, ["commit", "--no-verify", "-F", "-"], commitMessage(meta, verdict));
  }
  const commitSha = (await run(deps, "git", worktree, ["rev-parse", "HEAD"])).trim();

  // 4. Push to the experiment branch.
  const branch = experimentBranch(meta);
  const push = await deps.exec({ tool: "git", args: ["push", "origin", `HEAD:refs/heads/${branch}`], cwd: worktree, timeoutMs: 25_000 });
  const pushedBranch = push.exitCode === 0 ? branch : null;
  const pushError = push.exitCode === 0 ? null : firstLine(push.stderr) || "push failed";

  // 5. Comment and labels.
  const outcome = { verdict, violations, barEdited, commitSha, pushedBranch, pushError, skippedFiles };
  const commentUrl = firstLine(
    await run(deps, "gh", worktree, ["issue", "comment", String(meta.issue), "--repo", meta.repo, "--body-file", "-"], verdictComment(meta, report, outcome, ctx.threadId, ctx.runs)),
  ) || null;
  const labels = verdict === "eval-violation" ? ["eval-violation"] : [verdict];
  await run(deps, "gh", worktree, [
    "issue", "edit", String(meta.issue), "--repo", meta.repo,
    "--remove-label", "in-progress",
    ...labels.flatMap((label) => ["--add-label", label]),
  ]);
  return { ...outcome, commentUrl };
}
