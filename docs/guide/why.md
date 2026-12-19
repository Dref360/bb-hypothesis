# Why bb Hypothesis

Coding agents can already train models. Point one at a repo, tell it "try mosaic augmentation", and it will edit configs, launch runs and come back with a number. The hard part is trusting that number.

Left alone, an agent (like a tired researcher at 2 a.m.) will:

- **Move the goalposts.** "+0.8 pts" becomes a win once the original "+1.5 pts" bar quietly disappears.
- **Touch the evaluation.** A tweak to the metric code or the validation split is the easiest way to make a result look good.
- **Burn compute without limit.** One more sweep, one more seed, on GPUs someone else was waiting for.
- **Never come back.** A crashed run or a stalled session leaves an experiment half-done and unrecorded.
- **Lose negative results.** Ideas that did not work vanish, so the next person tries them again.

bb Hypothesis is a [bb](https://getbb.app) plugin that turns those failure modes into rules the plugin **enforces**, not instructions the agent is asked to follow.

## What you get

| Problem | What the plugin does |
| --- | --- |
| Goalposts move | The hypothesis, metric and success bar are written **before** any run, in a GitHub issue form. They are snapshotted at claim time; any later edit is flagged in the verdict. |
| Evaluation gets touched | `RESEARCH.md` lists `protected` globs (eval code, metrics, splits). When the agent reports, its diff is checked: a hit turns the verdict into `eval-violation`. |
| Compute is unbounded | The agent cannot start processes on the GPU itself; it asks the plugin (`hypothesis_run`). The plugin pins each run to a GPU, tags it for W&B, sums wall-clock time, and stops everything at 100% of the issue's budget. |
| Experiments stall | A watchdog nudges a quiet agent once, then closes the issue as `inconclusive` itself, committing and pushing whatever work exists. A thread stuck in error for 15 minutes is closed out the same way. |
| Negative results vanish | Every claimed issue ends with a verdict label and a comment holding the run table and budget used. `bb hypothesis ledger` searches them before you file a new idea. |
| GPUs sit idle overnight | Any bb machine with a checkout joins the pool. Machines in `auto` mode pick up approved issues every 5 minutes while they have a free GPU. |

## Who it is for

- **ML researchers and small research teams** who already track ideas in GitHub and want an agent to grind through the backlog without supervising every run.
- **Anyone with spare GPUs** (a workstation, a lab server, a cloud box) who wants them working on approved questions instead of idling.
- **Leads who need to trust results** they did not run themselves: every verdict comes with the locked bar, the runs, the budget, and a pushed branch to inspect.

## What it is not

- Not a training framework or a hyperparameter tuner: it runs *your* `train_cmd`.
- Not a scheduler for arbitrary jobs: every run belongs to an approved hypothesis.
- Not autonomous research. A human writes the claim, a human approves it, and a human accepts the verdict by closing the issue. The agent does the work in between.

## Why GitHub issues

Your team already reads them. An issue form forces the claim, the metric and the bar into fixed fields. Labels give a lock (`in-progress`) and a status (`confirmed`, `refuted`, `inconclusive`) anyone can filter on. Closed issues become a searchable record of what was tried, and the branch `hypothesis/<n>-<slug>` holds the exact code behind each verdict. There is nothing new to host.

Ready? [Get started →](./getting-started)
