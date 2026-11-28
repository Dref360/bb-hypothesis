// Files and labels `bb hypothesis init` puts in the research repo.
import { DEFAULT_BUDGET_HOURS } from "./research.ts";

export interface LabelSpec {
  name: string;
  /** Hex without `#`. */
  color: string;
  description: string;
}

export const LABELS: readonly LabelSpec[] = [
  { name: "hypothesis", color: "1d76db", description: "A pre-registered hypothesis for the experiment agent" },
  { name: "approved", color: "0e8a16", description: "Triaged: the experiment agent may claim it" },
  { name: "in-progress", color: "fbca04", description: "Claimed by an experiment agent" },
  { name: "confirmed", color: "2da44e", description: "Verdict: the success bar was met" },
  { name: "refuted", color: "d73a4a", description: "Verdict: the success bar was not met" },
  { name: "inconclusive", color: "8b949e", description: "Verdict: budget spent without a clear result" },
  { name: "eval-violation", color: "b60205", description: "The agent changed protected evaluation code" },
];

export function researchSkeleton(repoName: string): string {
  return `---
# Read by the bb Hypothesis plugin. The frontmatter is enforced; the prose below goes to the agent verbatim.
train_cmd: python train.py --config {config}
eval_cmd: python eval.py --run {run_dir}
# Globs the agent may change.
editable:
  - configs/**
  - src/models/**
# Globs the agent must not change. A diff touching any of them fails the issue with \`eval-violation\`.
protected:
  - eval.py
  - src/metrics/**
  - data/splits/**
wandb_project: ${repoName}
# Total run time per issue, in hours. An issue can lower or raise it.
default_budget_hours: ${DEFAULT_BUDGET_HOURS}
seeds: 3
# Optional: commit co-author override per GitHub login.
# authors:
#   janedoe: Jane Doe <jane@example.com>
---

# How to run experiments in ${repoName}

Replace this text with what a new researcher would need on day one:

- What the model is, and which config is the current baseline.
- How long a typical training run takes, and how to make a quick smoke run.
- Where results land, and which W&B panels matter.
- Known pitfalls (flaky seeds, data loading quirks, memory limits).
`;
}
