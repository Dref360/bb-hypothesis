---
name: hypothesis
description: Set up and check a research repo for the bb Hypothesis plugin, which runs pre-registered GitHub-issue hypotheses as agent experiments. Use when the user mentions hypotheses, experiment issues, RESEARCH.md, the hypothesis issue template, or `bb hypothesis`.
---

# Hypothesis plugin

A researcher files a GitHub issue that states a hypothesis, the metric and slice, and the
success bar. After a human adds the `approved` label, an experiment agent claims the issue,
works in its own worktree, and posts a `confirmed`, `refuted` or `inconclusive` verdict
back on the issue. The issue list is the registry, the lock and the record of negative results.

Claim issues by hand with `bb hypothesis claim`, or put a machine in `auto` mode to have approved issues picked up there every 5 minutes while its GPUs are free. The plugin launches every run itself, so it enforces the GPU-hour budget.

## In the bb UI

- **Experiments** in the sidebar: a board with one column per stage (To approve, Queued, Running, Needs review, Done), the GPU slots, a filter, and **New hypothesis** (a form that files the issue in the template's format, with a Sub-project picker when the repo has sub-projects). **Setup** starts (or reopens) a Claude Code thread in the project's main checkout whose agent runs `doctor` and `init` and writes `RESEARCH.md` with the user. **Quick Start** starts one whose agent sets the repo up if needed, proposes 3 to 5 cheap first hypotheses, and files the ones the user picks with `bb hypothesis new`. Cards act on GitHub: Approve, Start now, Release, Accept (close the issue), and open the experiment thread or the verdict. The badge counts issues waiting for a human (to approve or to review) in the active project. The project picker at the top left switches between tracked research projects, adds another bb project, or stops tracking the shown one (×); board actions always target the project shown.
- Each experiment thread's context card has a **Hypothesis** section: issue, verdict or status, locked success bar, budget used, runs (and queued runs), sub-project and GPUs.
- Experiment threads show `#<issue>` with the budget or the verdict glyph on their row in the thread list (when row metadata is on).

## Commands

| Command | Effect |
| --- | --- |
| `bb hypothesis doctor [--json]` | Check the configured project's repo: GitHub origin, `gh` login and write access, labels, `RESEARCH.md`, the issue template, and GPU slots. Exit 1 when something blocks. |
| `bb hypothesis init [--force] [--skip-labels] [--dry-run]` | Write `.github/ISSUE_TEMPLATE/hypothesis.yml` and a `RESEARCH.md` skeleton, and create or update the labels. Never overwrites `RESEARCH.md`. `--force` restores the template and regenerates its Sub-project dropdown from the current sub-projects. Files are not committed. |
| `bb hypothesis check [--json]` | Validate every `RESEARCH.md` and print each sub-project's configuration: commands and parameters, run folder, environment, warnings. |
| `bb hypothesis claim <issue> [--dry-run]` | Check the issue (open, `hypothesis` + `approved`, template filled, no verdict, not claimed), its sub-project's `RESEARCH.md` on the base branch, and enough free GPUs on one machine. Then label `in-progress`, assign, post a claim comment, and start a Claude Code thread in its own worktree. `--dry-run` changes nothing and allows unapproved issues. |
| `bb hypothesis new --title <t> --hypothesis <h> --metric <m> --success-bar <b> [--baseline <b>] [--budget <GPU-h>] [--gpus <n>] [--subproject <name>] [--notes <n>] [--dry-run] [--json]` | File a hypothesis issue in the form's format, labelled `hypothesis` (not approved). Repos with sub-projects need `--subproject`. `--dry-run` prints the title and body. |
| `bb hypothesis release <issue> [--reason <text>]` | Remove `in-progress`, post a release comment, stop the issue's runs and its experiment thread. Refused once a verdict is posted. |
| `bb hypothesis poll [--dry-run]` | Run one auto-claim cycle now: claim approved, unclaimed issues, oldest first, until GPUs run out. An issue that needs more GPUs than are free waits, and newer issues wait behind it. An issue that fails validation is skipped until it is edited. |
| `bb hypothesis env [--build] [--rebuild]` | Show each experiment environment and the sub-projects using it. In shared mode, `--build` starts building them if missing or failed and `--rebuild` re-runs every setup step. In per-worktree mode, lists each running experiment's build. |
| `bb hypothesis ledger [query] [--verdict <v>] [--all]` | Search hypotheses that already have a verdict, open or closed: verdict, success bar, link. Run it before filing a new hypothesis. |
| `bb hypothesis cleanup [--dry-run] [--include-released]` | Archive the thread and remove the worktree of every reported experiment whose issue a human has closed (also runs every 10 minutes). Released claims hold unpushed work, so they are only removed with `--include-released`. |
| `bb hypothesis machines set <machine> <auto\|manual\|off>` | Set a machine's mode. |
| `bb hypothesis machines` | List every machine with a checkout of the research repo: connection, GPUs and the issue holding each, GitHub login, base branch. |
| `bb hypothesis projects` | List tracked research projects; `*` marks the active one. |
| `bb hypothesis projects use <project-id>` | Make a project active (the board shows it, commands default to it) and track it. |
| `bb hypothesis projects remove <project-id>` | Stop tracking a project. Its running experiments keep going until they report. |
| `bb hypothesis status [--all]` | List experiments with their status or verdict, sub-project, GPUs, budget used, active and queued runs, and thread. |

Every command accepts `--project <project-id>` to target a project other than the active one.

## Machines

Experiments can run on any connected bb machine with a checkout of the research repo. Add one with `bb project source add <project> --machine <name> --clone` (enroll the machine first with `bb machine create --provider manual`). A claim takes the first free GPU across machines, default checkout first; label an issue `runs-on:<machine>` to pin it to one machine. Auto-claim only uses machines in `auto` mode (and never starts a pinned issue on a machine that is not), and nothing runs on an `off` machine. GPUs are identified by their `nvidia-smi` UUID, so a card visible from two machines (a container on the same host) is used once. Each machine needs Claude Code signed in, `gh` logged in with push access, `uv` (for `setup`), and the base branch in its checkout; `bb hypothesis machines` checks the last three. The `gpus` setting applies to the default checkout only; other machines auto-detect.

## Configuration

- `project`: the active research project, a bb project whose default source folder is the research repo. Required. Users pick it in the Experiments board's project picker; from a terminal, `bb hypothesis projects use <project-id>`.
- `projects` (JSON list, default `[]`): every tracked research project; the active one is always included. All are auto-claimed (oldest approved issue first, across projects) and monitored, and they share the machines' GPUs. Switch with the project picker on the Experiments board or `bb hypothesis projects use <id>`.
- `bb plugin config hypothesis set gpus "0,1"`: GPU device indices. No GPU is shared between experiments. Leave it empty to auto-detect with `nvidia-smi`.
- `bb plugin config hypothesis set baseBranch <branch>`: the branch experiment worktrees start from and `RESEARCH.md` is read from. Empty means the repo's default branch.
- `envMode`: `shared` (default: build one environment and reuse it) or `per-worktree` (each experiment builds its own, isolated but slower and larger). `sharedEnvDir`: where the shared environment lives (empty: `<repo>/.venv`).
- `maxRunsPerGpu` (default 1): runs allowed at once on one GPU, across all experiments. Beyond it, `hypothesis_run` queues the run; the monitor starts it when a held GPU frees up.
- `maxGpusPerExperiment` (default 8): most GPUs an issue may ask for in its **GPUs** field.
- `machineModes` (JSON, default `{}`): per-machine mode. `auto` runs approved issues unattended (auto-claim every 5 minutes fills only auto machines), `manual` takes only experiments a human starts (board Start now, `bb hypothesis claim`), `off` is never used. Unlisted machines are manual. Change one with `bb hypothesis machines set <machine> <mode>` or by clicking the machine on the Experiments board. Running experiments are not stopped by a mode change.
- `model` (empty: project default) and `permissionMode` (`auto`, `accept-edits` or `full`; default `auto`) for the Claude Code experiment threads.
- `gh` must be logged in (`gh auth login`) on the machine that holds the repo. Everything the plugin does on GitHub appears under that account.

## RESEARCH.md

YAML frontmatter that the plugin enforces, followed by prose the agent reads verbatim:

- `commands`: map of command name → command line, e.g. `train` (required), `eval`, `export-onnx`. `train_cmd` and `eval_cmd` are the same as `commands.train` and `commands.eval`; setting both forms is an error. `{config}` is replaced by the agent's `args`, and `{run_dir}`, `{env}`, `{data}`, `{worktree}` and `{subproject}` are filled in. Any other `{name}` is a parameter the agent fills with `params`. No shell syntax.
- `editable`: globs the agent may change.
- `protected`: globs the agent must not change. Evaluation code, data splits and metrics go here. A diff touching them fails the issue with `eval-violation`.
- `wandb_project`, optional `wandb_entity`.
- `default_budget_hours` (default 48): GPU-hours per issue, each run counting its time × its GPUs. An issue can override it.
- `seeds` (default 3).
- `setup`: optional list of commands that build the run environment in `{env}`, run in order without a shell. Make them safe to re-run (e.g. `uv venv {env} --allow-existing`). The plugin builds it on the first run (shared: once, in the main checkout; per-worktree: in each worktree). Setup time never counts against a budget. Setup steps get the `env` values. Use `{env}` in commands, e.g. `"{env}/bin/python {config}"`.
- `data_dir`: optional shared dataset directory, available as `{data}` and `$HYPOTHESIS_DATA_DIR`. A relative path is resolved against the main checkout, so experiments share one copy.
- `env`: optional extra environment for every run. `{worktree}`, `{run_dir}`, `{env}` and `{data}` are filled in per run, in `env` values and in the agent's `hypothesis_run` arguments. Use `PYTHONPATH: "{worktree}"` with a shared virtualenv so runs import the experiment's code, not the main checkout's. The plugin's own variables (GPU, W&B, `HYPOTHESIS_*`) cannot be overridden.
- `authors`: optional map from GitHub login to `Name <email>`, used for the Co-authored-by trailer on experiment commits.

### Sub-projects

A monorepo declares sub-projects, each with its own commands, paths, W&B project and optionally `setup`:

- A `RESEARCH.md` with frontmatter inside a folder is a sub-project named after the folder (or its `name:`). Its globs, `data_dir` and run folder are relative to that folder; a glob starting with `/` is anchored at the repo root.
- `subprojects:` in the root `RESEARCH.md` maps names to the same keys, plus `dir` (default: repo root) and `instructions` (prose). Use it when areas share one environment and run from the root.
- The root file's `env`, `authors`, `wandb_entity`, `default_budget_hours`, `seeds`, `data_dir` and `setup` are defaults; its `protected` globs are added to every sub-project's; its prose comes first. Commands, `editable` and `wandb_project` are not inherited.
- Once a repo has sub-projects, every issue must name one in the form's **Sub-project** dropdown. The dropdown is static: after adding or renaming a sub-project, `doctor` flags it and `init --force` regenerates it.
- Runs start in the sub-project's folder. A sub-project with its own `setup` gets its own environment (`<env>-<hash>`); the others share the root one.

## Labels

`hypothesis` (filed), `approved` (may be claimed), `in-progress` (claimed), `confirmed`, `refuted`, `inconclusive` (verdicts), `eval-violation`.

## Experiment threads

A claimed issue runs in a Claude Code thread in the Experiments section, in its own worktree. Its brief holds the locked spec, the rules and the `RESEARCH.md` body. These tools exist only in those threads:

- `hypothesis_spec`: re-read the spec, sub-project, budget used, GPUs, commands with their parameters, and paths.
- `hypothesis_run`: launch a run in the background. It fills a command (`command`, default `train`) with `args` in place of `{config}`, `params` in its named parameters, and `{run_dir}` with `hypothesis/<n>/runs/<run-id>`. `gpus` (default 1) asks for several of the held GPUs. When the held GPUs are busy the run is queued and starts by itself. It runs without a shell in the sub-project's folder with `CUDA_VISIBLE_DEVICES`, `WANDB_PROJECT`/`WANDB_ENTITY`, `WANDB_RUN_GROUP=issue-<n>`, `WANDB_TAGS=hypothesis,issue-<n>`, `WANDB_NAME=<run-id>` and `HYPOTHESIS_RUN_DIR` set, logging to `<run_dir>/output.log`. Shell syntax in a command (`|`, `;`, `$`, …) is refused.
- `hypothesis_runs`: state, GPUs, duration, exit code and log tail of each run, the queue, plus budget used.
- `hypothesis_stop_run`: stop a run (its time still counts) or cancel a queued run.
- `hypothesis_report`: call once at the end with `verdict` (`confirmed`, `refuted` or `inconclusive`), `result`, `reasoning` and optional `runs` notes. It stops runs still going, checks the diff against the protected globs (a hit makes the verdict `eval-violation`), flags a success bar edited after the claim, commits with `Refs`, `Hypothesis-Verdict` and `Co-authored-by` (the issue author) trailers, pushes `hypothesis/<n>-<slug>`, comments on the issue with the plugin's run table and budget, and swaps `in-progress` for the verdict label. Untracked files over 2 MB are not committed. The issue stays open for a human to accept.

The agent does not have to poll. When a run ends or the environment finishes building, the per-minute monitor messages the thread if it is idle (exit code, last log lines, budget). A thread that ends a turn with nothing running and no report gets one reminder; ending the next turn the same way makes the plugin close the issue as `inconclusive` itself (it stops runs, commits and pushes the worktree, comments, labels, frees the GPU). A thread that stays in `error` for 15 minutes is closed out the same way, with the error in the comment. `status` marks those as `inconclusive(watchdog)` or `inconclusive(failure)`. Stopping an experiment thread by hand looks like a quiet agent to the watchdog, so stop experiments with `bb hypothesis release` instead.

The budget is in GPU-hours: the summed wall-clock time of every run times the GPUs it uses, concurrent runs each counting, queued time not. A monitor checks it every minute: it messages the agent at 75% and 90%, and at 100% stops every run, clears the queue, refuses new ones and tells the agent to report.

The claim record in the plugin's own storage is authoritative: editing thread metadata does not change the protected paths or the spec.

## Guidance for agents

- Run `bb hypothesis doctor` first and fix ✗ items in the order shown. Later checks depend on earlier ones.
- Do not add `approved` to an issue unless the user asks: approval is the human triage step.
- File hypotheses with `bb hypothesis new` (dry-run first) only when the user asked for them, and keep first-try budgets small.
- After `init`, show the user the created files and let them fill in and commit `RESEARCH.md`. Do not commit for them unless asked.
