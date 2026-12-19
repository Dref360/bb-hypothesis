# How it works

## The pieces

| Piece | Where | Role |
| --- | --- | --- |
| **Hypothesis issue** | GitHub, from `.github/ISSUE_TEMPLATE/hypothesis.yml` | The claim, the metric and slice, the success bar, an optional baseline, budget and notes. |
| **`RESEARCH.md`** | Root of the research repo, on the base branch | Commands, editable and protected paths, environment setup, shared data directory, W&B project, default budget. The frontmatter is enforced; the prose goes to the agent verbatim. |
| **Labels** | GitHub | `hypothesis` (filed), `approved` (may be claimed), `in-progress` (claimed), `confirmed` / `refuted` / `inconclusive` (verdicts), `eval-violation`. |
| **Experiments board** | bb sidebar | One column per stage (To approve, Queued, Running, Needs review, Done), the GPU pool, and a **New hypothesis** form. |
| **Experiment thread** | bb, one per claimed issue | A Claude Code thread in its own git worktree, with tools that exist only there. |
| **`bb hypothesis` CLI** | Any terminal | Setup (`doctor`, `init`, `check`), claims (`claim`, `poll`, `release`), visibility (`status`, `machines`, `ledger`, `env`), housekeeping (`cleanup`). |

## Lifecycle of an issue

1. **Filed.** A researcher opens an issue with the hypothesis form (on GitHub or from the board's **New hypothesis**). It gets the `hypothesis` label and lands in *To approve*.
2. **Approved.** A human reviews it and adds `approved` (or clicks **Approve** on the board). It moves to *Queued*.
3. **Claimed.** Someone clicks **Start now** or runs `bb hypothesis claim <n>`, or a machine in `auto` mode picks it up. The plugin checks the issue and `RESEARCH.md`, takes a free GPU, labels the issue `in-progress`, assigns it, posts a claim comment, **snapshots the spec**, and starts a Claude Code thread in a fresh worktree on branch `hypothesis/<n>-<slug>`.
4. **Running.** The agent reads the spec, edits files under `editable`, and launches runs with `hypothesis_run`. The plugin starts each run without a shell, on the claimed GPU, with W&B tags (`WANDB_RUN_GROUP=issue-<n>`), and logs to `hypothesis/<n>/runs/<run-id>/output.log`. When a run ends, the agent is messaged with the exit code and log tail; it does not poll.
5. **Reported.** The agent calls `hypothesis_report` with a verdict, result and reasoning. The plugin stops leftover runs, checks the diff against `protected`, flags a success bar edited after the claim, commits with `Refs` / `Hypothesis-Verdict` / `Co-authored-by` trailers, pushes the branch, posts a comment with the run table and budget, and swaps `in-progress` for the verdict label. The card moves to *Needs review*.
6. **Accepted.** A human reads the verdict and closes the issue (**Accept** on the board). Within 10 minutes the plugin archives the thread and removes the worktree; the branch stays on GitHub.

## Guard rails

**Budget.** The budget is the summed wall-clock time of every run, concurrent runs each counting. Environment setup never counts. A monitor checks every minute: it messages the agent at 75% and 90%, and at 100% stops every run, refuses new ones and tells the agent to report.

**Watchdog.** A thread that ends a turn with nothing running and no report gets one reminder. Ending the next turn the same way makes the plugin close the issue as `inconclusive` itself: it stops runs, commits and pushes the worktree, comments, labels, and frees the GPU. A thread that stays in `error` for 15 minutes is closed out the same way. To stop an experiment on purpose, use `bb hypothesis release <n>`; stopping the thread by hand looks like a quiet agent.

**Authoritative claim record.** The locked spec, protected paths and budget live in the plugin's own storage. Editing the issue or the thread's metadata after the claim does not change what the agent is held to.

**GPU slots.** One experiment per GPU. `maxRunsPerGpu` (default 1) caps concurrent runs on a card across all experiments. GPUs are identified by their `nvidia-smi` UUID, so a card visible from two machines is used once.
