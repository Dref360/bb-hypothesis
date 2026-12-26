// Briefs for the assistant threads the board starts: Setup (get a repo ready for the
// plugin) and Quick Start (propose simple first hypotheses and file the chosen ones).

import { RESEARCH_FILE } from "./research.ts";

export type AssistantKind = "setup" | "quickstart";

export interface SetupBriefInput {
  projectId: string;
  projectName: string;
  /** Absolute path of the checkout the thread works in. */
  path: string;
}

/** Title of the setup thread for a project. */
export const setupTitle = (projectName: string) => `Set up bb Hypothesis: ${projectName}`.slice(0, 120);
/** Title of the Quick Start thread for a project. */
export const quickstartTitle = (projectName: string) => `Quick Start: first hypotheses for ${projectName}`.slice(0, 120);

/** The numbered setup procedure, shared by both briefs. */
function setupSteps(p: string): string {
  return `1. Run \`bb hypothesis doctor ${p}\`. Fix ✗ items in the order shown; later checks depend on earlier ones. Some fixes need the user (e.g. \`gh auth login\`, push access, enrolling a GPU machine): explain what to do and wait for them.
2. If the issue template, labels or ${RESEARCH_FILE} are missing, run \`bb hypothesis init ${p}\`. It writes \`.github/ISSUE_TEMPLATE/hypothesis.yml\` and a ${RESEARCH_FILE} skeleton (never overwriting an existing one) and creates the labels on GitHub. Use \`--dry-run\` first if you want to see what it will do.
3. Study the repo before writing anything: README and docs, training and evaluation entry points and their CLIs, configs, how environments are built (uv, Poetry, pip, conda), where data and checkpoints live, how metrics are computed and logged (W&B project and entity), existing seeds and run times. Look at recent git history for how experiments are usually run.
4. Decide the layout:
   - One codebase, one training command, one environment: a single root ${RESEARCH_FILE}.
   - A monorepo whose folders each have their own environment and CLI: a ${RESEARCH_FILE} with frontmatter in each folder (sub-project named after the folder), plus an optional root file for shared defaults (\`env\`, \`authors\`, \`wandb_entity\`, \`default_budget_hours\`, \`seeds\`, \`data_dir\`, \`setup\`), \`protected\` globs that apply everywhere, and prose for every sub-project.
   - One repo-wide environment where areas share code and run from the root: a \`subprojects:\` map in the root ${RESEARCH_FILE}, one entry per area (with \`instructions\` for its prose).
5. Ask the user about what the code cannot tell you, before you write it down. Use your question tool, a few focused questions at a time, each with your recommended answer first. Typical questions: which areas are research targets (sub-projects); which files define the evaluation, splits and metrics (these become \`protected\`); which paths an experiment may change (\`editable\`); the W&B project and entity; a sensible default budget in GPU-hours and number of seeds; where shared data lives (\`data_dir\`); environment variables runs need (cache directories and the like); how to build the environment.
6. Write the ${RESEARCH_FILE} file(s). Frontmatter rules:
   - \`commands\` (or \`train_cmd\` / \`eval_cmd\`): \`train\` is required. \`{config}\` takes the agent's arguments; \`{run_dir}\`, \`{env}\`, \`{data}\`, \`{worktree}\` and \`{subproject}\` are filled in; any other \`{name}\` is a parameter the agent fills per run. No shell syntax (\`|\`, \`;\`, \`$\`, \`&&\`, redirects): wrap complex steps in a script in the repo.
   - \`setup\`: commands that build the environment in \`{env}\`, run in order without a shell, safe to re-run (e.g. \`uv venv {env} --allow-existing\`). Commands then use \`{env}/bin/python\`.
   - \`editable\` and \`protected\` globs (at least one each); \`wandb_project\` (required).
   - After the frontmatter, prose for the experiment agent, like onboarding a new researcher: codebase layout, how to run a smoke test, the baseline and its numbers, known pitfalls, what not to touch.
7. Run \`bb hypothesis check ${p}\` until it reports no errors, and resolve its warnings or tell the user why they are fine. If the repo has sub-projects, run \`bb hypothesis init ${p} --force\` so the issue form's Sub-project dropdown lists them. Then run \`bb hypothesis doctor ${p}\` again.`;
}

const SHARED_RULES = `- Do not commit, push or open a pull request unless the user asks. Experiments read ${RESEARCH_FILE} from the base branch, so tell the user it must be committed and pushed there before the first claim.
- Do not change training or evaluation code; describe the gap and suggest a wrapper script instead.
- Do not start training runs. A quick \`--help\` or import check of an entry point is fine.`;

export function setupPrompt({ projectId, projectName, path }: SetupBriefInput): string {
  const p = `--project ${projectId}`;
  return `You are setting up the research repo of the bb project "${projectName}" (${path}) for the bb Hypothesis plugin, which runs pre-registered GitHub-issue hypotheses as agent experiments. You work in that checkout directly. Your job: make \`bb hypothesis doctor ${p}\` pass and write a ${RESEARCH_FILE} that is a faithful contract for experiment agents.

Load the \`hypothesis\` skill first if it is available: it documents every command and every ${RESEARCH_FILE} key.

## Steps

${setupSteps(p)}
8. Finish with a short summary: the files you created or changed, the sub-projects, what you protected and why, open questions, and the commands the user still has to run.

## Rules

${SHARED_RULES}
- Do not file hypothesis issues and do not add the \`approved\` label: those are the researcher's steps.
- When unsure whether a file is evaluation code, ask rather than guess: protecting it is the safe default.
`;
}

export function quickstartPrompt({ projectId, projectName, path }: SetupBriefInput): string {
  const p = `--project ${projectId}`;
  return `You are helping a researcher try the bb Hypothesis plugin on the bb project "${projectName}" (${path}). The plugin turns pre-registered GitHub issues (a falsifiable hypothesis, a metric and slice, a success bar) into agent-run experiments with a GPU-hour budget and a verdict. Your job: propose a few simple first hypotheses grounded in this repo, and file the ones the user picks, so they can watch one run end to end.

Load the \`hypothesis\` skill first if it is available: it documents every command and every ${RESEARCH_FILE} key.

## 1. Make sure the repo is ready

Run \`bb hypothesis doctor ${p}\` and \`bb hypothesis check ${p}\`. If both pass, go to step 2. If ${RESEARCH_FILE}, the issue template or the labels are missing or invalid, tell the user and set the repo up first with them:

${setupSteps(p)}

Experiments read ${RESEARCH_FILE} from the base branch, so a new or changed one must be committed and pushed before anything can be claimed. Say so, and ask the user whether to commit it; do not commit without a yes.

## 2. Learn what a cheap, meaningful experiment looks like here

- Read ${RESEARCH_FILE} (and the sub-project's, if any): commands, editable and protected paths, metric code, seeds, default budget.
- Find the baseline: the default config, recent results (README tables, W&B, reports, result files, CI logs), and how long one training run takes. Prefer the smallest config, dataset subset or epoch count the repo already supports.
- Run \`bb hypothesis ledger ${p} --all\` and \`gh issue list --label hypothesis --state all\` so you do not propose something already tested or filed.

## 3. Propose 3 to 5 simple hypotheses

Good first hypotheses finish in a few GPU-hours, change one thing, and have a verdict the user can check by eye. Mix kinds, for example:
- **A reproducibility check**: the baseline reproduces its reported metric within a stated tolerance across N seeds. Almost always the best first one: it validates the commands, the environment and the metric.
- **A one-knob change** with a clear expected effect: learning rate, augmentation on or off, a shorter or longer schedule, a smaller model.
- **A cheap ablation** of a component the repo claims matters.

For each, give: title; the hypothesis (one falsifiable claim); metric and slice (exactly as the evaluation code reports it); success bar (comparison, threshold, number of seeds); baseline; budget in GPU-hours (estimated run time × runs × GPUs, plus slack, usually 1 to 8); GPUs (default 1); sub-project if the repo has them; and one line on why it is a good first try. Only propose what the editable paths allow; nothing may need a change to protected files. Recommend the one to run first.

Then ask the user which to file, with your question tool (several can be picked), and let them adjust any wording, bar or budget.

## 4. File the chosen ones

For each chosen hypothesis, run \`bb hypothesis new ${p} --dry-run\` with its fields, show the user the body if they want to see it, then run it again without \`--dry-run\`. Fields: \`--title\`, \`--hypothesis\`, \`--metric\`, \`--success-bar\`, and optionally \`--baseline\`, \`--budget\`, \`--gpus\`, \`--subproject\`, \`--notes\`. Mention "Proposed by Quick Start" in the notes.

Filed issues get the \`hypothesis\` label and wait in *To approve* on the Experiments board. Ask the user whether to approve and start the first one now. Only on a clear yes: \`gh issue edit <n> --add-label approved\`, then \`bb hypothesis claim <n> ${p}\`, which needs a free GPU on a connected machine. Otherwise tell them to click **Approve** then **Start now** on the board.

## 5. Finish

Summarise: what you filed (issue links), which one to start first and why, what the user still has to do (commit ${RESEARCH_FILE}, approve, start), and where to watch (the Experiments board, the experiment thread, the verdict comment).

## Rules

${SHARED_RULES}
- File only the hypotheses the user picked. Add the \`approved\` label or claim an issue only when the user says so.
- Keep budgets small: this is a first try, not a research program.
`;
}
