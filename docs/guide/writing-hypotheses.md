# Write a hypothesis

A hypothesis issue is a pre-registration: you commit to what you expect, how you will measure it, and what counts as success **before** anything runs. The agent is held to exactly what you write, so write it carefully.

## The form

| Field | Required | What to write |
| --- | --- | --- |
| **Sub-project** | when the repo has sub-projects | Which sub-project's `RESEARCH.md` the experiment uses. See [Sub-projects](./subprojects). |
| **Hypothesis** | yes | One falsifiable claim: what change, and what effect you expect. |
| **Metric and slice** | yes | The metric, and the evaluation slice it is measured on. |
| **Success bar** | yes | The result that counts as *confirmed*. Include the comparison and the number of seeds. |
| **Baseline** | no | The run, branch or config to compare against. Defaults to the base branch's default config. |
| **Budget (GPU-hours)** | no | Total run time across all runs, each run counting its time × the GPUs it uses. Defaults to `default_budget_hours` in `RESEARCH.md` (48). |
| **GPUs** | no | GPUs the experiment holds, all on one machine (default 1, at most `maxGpusPerExperiment`). See [Several GPUs per experiment](./subprojects#several-gpus-per-experiment). |
| **Notes** | no | Pointers, prior issues, things the agent should not try. |

## A good example

> **Title:** [H] Mosaic augmentation helps occluded badges
>
> **Hypothesis:** Adding mosaic augmentation (p=0.5) improves detection of partially occluded badges.
>
> **Metric and slice:** mAP@0.5 on `val/occluded`
>
> **Success bar:** ≥ +1.5 pts over the baseline, mean of 3 seeds, every seed above the baseline.
>
> **Baseline:** `configs/baseline.yaml` on `main`
>
> **Budget:** 12
>
> **Notes:** #31 tried copy-paste augmentation (refuted). Do not change the image size.

## Tips

- **One claim per issue.** "Mosaic and a bigger backbone help" cannot be refuted cleanly. File two.
- **Name the slice.** "Accuracy" is ambiguous; "top-1 on `val/rare_classes`" is not.
- **Make the bar a number with a comparison and seeds.** The agent cannot argue with "≥ +1.5 pts, mean of 3 seeds".
- **Size the budget.** Seeds × runs × time per run × GPUs per run, plus slack for a failed run. At 100% everything stops and the agent must report with what it has.
- **Say what is off-limits** in Notes, beyond what `RESEARCH.md` already protects.
- **Search first.** `bb hypothesis ledger <words>` lists hypotheses that already have a verdict.

## Pinning to a machine

Label the issue `runs-on:<machine>` to run it only on that machine (for example the one with the 80 GB card). See [Add machines to the pool](./machines#pin-an-issue-to-a-machine).

## After filing

Editing the issue before it is claimed is fine; an issue that failed validation is retried once it is edited. Editing the success bar **after** the claim does not change what the agent is held to, and the edit is flagged in the verdict comment.
