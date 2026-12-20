# Reference

## Commands

Every command accepts `--project <project-id>` to target a project other than the configured one.

| Command | Effect |
| --- | --- |
| `bb hypothesis doctor [--json]` | Check the configured project's repo: GitHub origin, `gh` login and write access, labels, `RESEARCH.md`, the issue template, GPU slots. Exits 1 when something blocks. |
| `bb hypothesis init [--force] [--skip-labels] [--dry-run]` | Write `.github/ISSUE_TEMPLATE/hypothesis.yml` and a `RESEARCH.md` skeleton, and create or update the labels. Never overwrites `RESEARCH.md`; `--force` restores the template. Nothing is committed. |
| `bb hypothesis check [--json]` | Validate `RESEARCH.md` and print the configuration the agent will use. |
| `bb hypothesis claim <issue> [--dry-run]` | Validate the issue, `RESEARCH.md` and GPU availability, then label `in-progress`, assign, comment, and start the experiment thread. `--dry-run` changes nothing and allows unapproved issues. |
| `bb hypothesis release <issue> [--reason <text>]` | Remove `in-progress`, comment, stop the issue's runs and thread. Refused once a verdict is posted. |
| `bb hypothesis poll [--dry-run]` | Run one auto-claim cycle now (only fills `auto` machines). Covers every tracked project, oldest issue first, unless `--project` is given. |
| `bb hypothesis status [--all]` | Experiments with status or verdict, GPU, budget used, active runs and thread. |
| `bb hypothesis machines` | Every machine with a checkout: connection, mode, GPUs and holders, GitHub login, base branch. |
| `bb hypothesis machines set <machine> <auto\|manual\|off>` | Set a machine's mode. |
| `bb hypothesis projects` | Tracked research projects; `*` marks the active one. |
| `bb hypothesis projects use <project-id>` | Make a project active (and track it). |
| `bb hypothesis projects remove <project-id>` | Stop tracking a project. Its running experiments continue. |
| `bb hypothesis env [--build] [--rebuild]` | Show the experiment environment; in shared mode, build or rebuild it. |
| `bb hypothesis ledger [query] [--verdict <v>] [--all]` | Search hypotheses that already have a verdict. |
| `bb hypothesis cleanup [--dry-run] [--include-released]` | Archive threads and remove worktrees of reported experiments whose issue is closed (also runs every 10 minutes). |

## Plugin settings

Edit them in **Settings → Installed plugins → Hypothesis**, or with `bb plugin config hypothesis set <key> <value>`. `project`, `projects` and `machineModes` are easier to change from the Experiments board: the project picker and the machine chips.

| Key | Default | Meaning |
| --- | --- | --- |
| `project` | — | The active research project: the board shows it and commands default to it. **Required.** |
| `projects` | `[]` | JSON list of tracked research project ids. All are auto-claimed and monitored. See [Several research projects](/guide/projects). |
| `baseBranch` | repo default | Branch worktrees start from and `RESEARCH.md` is read from. |
| `gpus` | auto-detect | GPU indices for the default checkout, e.g. `"0,1"`. Other machines always auto-detect. |
| `machineModes` | `{}` | JSON map of machine name → `auto` / `manual` / `off`. Unlisted machines are `manual`. Click a machine chip on the board, or `bb hypothesis machines set`. |
| `maxRunsPerGpu` | `1` | Runs allowed at once on one GPU, across all experiments. |
| `envMode` | `shared` | `shared` (build one environment, reuse it) or `per-worktree` (each experiment builds its own). |
| `sharedEnvDir` | `<repo>/.venv` | Where the shared environment lives. |
| `model` | project default | Model for experiment threads. |
| `permissionMode` | `auto` | `auto`, `accept-edits` or `full`, for experiment threads. |

## `RESEARCH.md` frontmatter

| Key | Default | Meaning |
| --- | --- | --- |
| `train_cmd` | — | Training command. `{config}` is replaced by the agent's arguments, `{run_dir}` by the run's directory. No shell syntax. |
| `eval_cmd` | — | Optional evaluation command, launched with `kind: "eval"`. |
| `editable` | — | Globs the agent may change. |
| `protected` | — | Globs the agent must not change. A diff touching them makes the verdict `eval-violation`. |
| `wandb_project`, `wandb_entity` | — | W&B destination for every run. |
| `default_budget_hours` | `48` | Total run time per issue. An issue can override it. |
| `seeds` | `3` | Default number of seeds. |
| `setup` | — | Commands that build the environment in `{env}`, run in order without a shell. Must be safe to re-run. |
| `data_dir` | — | Shared dataset directory, available as `{data}` and `$HYPOTHESIS_DATA_DIR`. Relative paths resolve against the main checkout. |
| `env` | — | Extra environment for every run. `{worktree}`, `{run_dir}`, `{env}`, `{data}` are filled in. Cannot override the plugin's own variables. |
| `authors` | — | Map of GitHub login → `Name <email>` for `Co-authored-by` trailers. |

## Placeholders

| Placeholder | Value |
| --- | --- |
| `{config}` | The arguments the agent passes to `hypothesis_run`. |
| `{run_dir}` | `hypothesis/<n>/runs/<run-id>` in the worktree. |
| `{env}` | The environment directory (shared or per worktree). |
| `{worktree}` | The experiment's worktree. |
| `{data}` | The resolved `data_dir`. |

## Run environment

Every run gets `CUDA_VISIBLE_DEVICES`, `WANDB_PROJECT` / `WANDB_ENTITY`, `WANDB_RUN_GROUP=issue-<n>`, `WANDB_TAGS=hypothesis,issue-<n>`, `WANDB_NAME=<run-id>`, `HYPOTHESIS_RUN_DIR`, and `HYPOTHESIS_DATA_DIR` when `data_dir` is set. Output goes to `<run_dir>/output.log`.

## Agent tools

Available only inside experiment threads.

| Tool | Purpose |
| --- | --- |
| `hypothesis_spec` | Re-read the locked spec, budget used, GPU, commands and paths. |
| `hypothesis_run` | Launch a training or eval run in the background. |
| `hypothesis_runs` | State, duration, exit code and log tail of each run, plus budget used. |
| `hypothesis_stop_run` | Stop a run (its time still counts). |
| `hypothesis_report` | Report the verdict once, at the end: commit, push, comment, label. |

## Labels

| Label | Meaning |
| --- | --- |
| `hypothesis` | Filed with the hypothesis form. |
| `approved` | Triaged: may be claimed. |
| `in-progress` | Claimed by an experiment agent. |
| `confirmed` | Verdict: the success bar was met. |
| `refuted` | Verdict: the success bar was not met. |
| `inconclusive` | Verdict: no clear result within the budget (or closed by the watchdog). |
| `eval-violation` | The agent changed protected paths; the result is void. |
| `runs-on:<machine>` | Optional: pin the issue to one machine. |

## Schedules

| Schedule | Every | What |
| --- | --- | --- |
| Budget monitor and run wake-ups | 1 minute | Sums run time, warns at 75% / 90%, stops at 100%; messages idle threads when runs end. |
| Auto-claim | 5 minutes | Claims approved issues from every tracked project, oldest first, onto free GPUs of `auto` machines. |
| Cleanup | 10 minutes | Archives threads and removes worktrees of accepted experiments. |
