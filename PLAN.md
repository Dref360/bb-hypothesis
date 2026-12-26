# Plan: make bb Hypothesis usable for SafelyYou research

Status legend: `[ ]` not started · `[~]` in progress · `[x]` done · `[?]` needs a decision

## Why

An analysis of `ai-research`, `ai-training` and `ai-tools` (2026-12-21) found the plugin fits one slice of the work well: comparing recipe variants in `ai-research` against a known bar (e.g. the `action_recognition` 10-config × 3-seed sweep on val macro-F1). It does not fit yet because:

- `ai-research` is a monorepo of sub-projects, each with its own command, environment (uv or pip), eval and seeds. The plugin assumes one `RESEARCH.md`, one `train_cmd` and one `setup` per repo.
- The CLIs take several positional args (`train <init_ckpt> <work_dir> --config …`), not a single `{config}`.
- One GPU per experiment, with a second run refused rather than queued, makes sweeps on an 8-GPU box run one job at a time.
- Verdict numbers come from the agent. Eval runs in-process inside `train.py` (pose), so `protected` globs do not protect the numbers.
- Some research changes the evaluation on purpose (`check_uint8` in the RTMPose uint8 work), which today is an `eval-violation`.
- Much of the work is diagnosis before a falsifiable claim exists.
- The team's record is Jira (`AIX-NNNN` branches) and Confluence ML RP-/PP- pages. No repo has a GitHub issue yet.
- Data is FiftyOne Enterprise and S3, not a local `data_dir`. Some evals write fields back to shared datasets.

Out of scope for the plugin: enrolling the GPU host as a bb machine (needed before any pilot).

## Decisions

- **D1: the sub-project is chosen with an issue-form field**, not a label. (2026-12-21)
- **D2: the root `RESEARCH.md` passes shared settings down to sub-projects**: environment variables such as cache directories, and similar defaults. Commands are not inherited. (2026-12-21)
- **D3: a sub-project is a named profile, not necessarily a folder.** Profiles come from a `RESEARCH.md` in a folder (ai-research: one env per sub-project) or from a `subprojects:` map in the root `RESEARCH.md` (ai-training: one repo-wide Poetry env, commands run from the root, areas share code). Each profile has a `dir` for run cwd and glob base. `setup` is inherited unless a profile defines its own, and environments are keyed by setup hash, so profiles with the same setup share one. (2026-12-21)

## Phase 1: run on ai-research

### 1a. Sub-projects as named profiles `[~]`

A sub-project is a named profile (D3) with its own commands, paths, seeds and budget. Two ways to declare one:

| Source | Fits | Name | `dir` default |
| --- | --- | --- | --- |
| A `RESEARCH.md` in a folder | ai-research: each sub-project has its own env and CLI | folder path, or `name:` in the file | that folder |
| A `subprojects:` entry in the root `RESEARCH.md` | ai-training: one Poetry env, commands from the repo root, areas share code | map key | repo root |

Root-file form (ai-training):

```yaml
setup: [...]                  # one env, inherited by every profile below
subprojects:
  detection:
    commands: { train: "{env}/bin/python examples/training_scripts/train_yolo.py {config}" }
    protected: [ai_codebase/object_detection/experiments/**]
  pseudolabeling:
    commands: { train: "{env}/bin/python -m ai_codebase.pseudolabeling.scripts.build_teacher --config {config}" }
    protected: [ai_codebase/pseudolabeling/scripts/collect_results.py]
```

- [x] Discovery: the root `RESEARCH.md` (repo defaults, plus any `subprojects:` entries) and every other `**/RESEARCH.md` on the base branch (`git grep -l` at the claimed commit, which stays under the host's 1 MB output cap; `git ls-files` in the working tree for `check`/`doctor`). A folder file without frontmatter is skipped with a warning. A profile name defined twice is an error. A repo with only a root file and no `subprojects:` behaves exactly as today: one implicit profile, no form field.
- [x] `dir` (optional, repo-relative) overrides the default. It sets the run cwd and the base for the profile's globs.
- [x] Inheritance from the root file into every profile (D2, D3):

  | Key | From root | Merge |
  | --- | --- | --- |
  | `env` | yes | per key; profile wins |
  | `authors` | yes | per login; profile wins |
  | `wandb_entity` | yes | profile overrides |
  | `default_budget_hours`, `seeds` | yes | profile overrides |
  | `data_dir` | yes | profile overrides |
  | `setup` | yes (D3) | profile's own `setup` replaces it |
  | `protected` | yes, union | protection only accumulates (e.g. `ai_research_common/eval/**`) |
  | `commands` / `train_cmd` / `eval_cmd` | **no** (D2) | |
  | `editable` | no | |
  | `wandb_project` | no | |
  | prose body | both: root first, then `## Sub-project: <name>` | |

  Root globs stay relative to the repo root. Profile globs are relative to the profile's `dir`; a leading `/` anchors one at the repo root. `..` is refused.
- [x] Issue form (D1): a required **Sub-project** dropdown listing profile names. Omitted when there is a single implicit profile. GitHub form dropdowns are static, so `doctor` flags a template that is out of date with the discovered profiles, and `init --force` regenerates it.
- [x] Parser (`lib/issue.ts`): new `subproject` field on `HypothesisSpec`. `claim` rejects an unknown or missing sub-project with a clear error. `issueBodyFrom` and the board's **New hypothesis** form include it.
- [x] The claim record stores the profile name and the resolved (merged) config. The spec snapshot covers the merged config.
- [x] Runs start in `<worktree>/<dir>`. `{worktree}` stays the repo root. Add `{subproject}` (absolute path of `dir` in the worktree).
- [x] Environments are keyed by setup hash (D3), in shared and per-worktree mode, so profiles with the same `setup` share one env. `bb hypothesis env` lists each env and the profiles using it.
- [x] `check` validates every profile and prints each resolved config. `doctor` summarises them.
- [x] Ledger, status and board show the sub-project. Board filter by sub-project.
- [x] Tests: discovery from both sources, duplicate names, `dir` and glob bases, merge rules, form generation and parsing, claim validation, run cwd, env sharing by setup hash. Backward compatibility with a root-only repo.
- [ ] Check that ai-training's setup (Poetry, plus `requirements-gpu.txt` for torch, git-ssh deps) can be written as no-shell `setup` steps building `{env}`.

Touches: `lib/research.ts`, `lib/profiles.ts` (new), `lib/issue.ts`, `lib/envsetup.ts`, `lib/experiment.ts` (brief), `experiments.ts` (claim, run, env, ledger), `server.ts` (`doctor`, `init`, `check`), `app.tsx`.

### 1b. Named commands with named placeholders `[x]`

- [x] `commands:` map in `RESEARCH.md`, e.g.

  ```yaml
  commands:
    train: "{env}/bin/python -m pose_estimation.rtmpose_native.train {init_ckpt} {run_dir} --config {config}"
    eval: "{env}/bin/python -m pose_estimation.rtmpose_native.eval_ap --ckpt {run_dir}/best.pth"
  ```

- [x] `train_cmd` and `eval_cmd` remain as aliases for `commands.train` and `commands.eval`. Setting both forms is an error.
- [x] Named placeholders: `hypothesis_run({command, args, params})`. `params` fills `{name}` tokens. `{config}` keeps today's splice-as-words behaviour. A missing or unknown param is refused. Plugin placeholders (`{env}`, `{run_dir}`, `{worktree}`, `{data}`, `{subproject}`) cannot be overridden.
- [x] Still no shell. The existing refusal of `|`, `;`, `$` and the like applies to every command.
- [x] The brief and `hypothesis_spec` list the commands and their placeholders.
- [x] Tests in `budget.test.ts` (template filling) and run-tool tests.

### 1c. Several GPUs per experiment and a run queue `[x]`

- [x] Optional issue field **GPUs** (default 1, capped by `maxGpusPerExperiment`, default 8). The claim holds that many slots on one machine. Auto-claim is strict FIFO: an issue that needs more GPUs than are free blocks newer ones.
- [x] `hypothesis_run` queues a run when every held slot is busy instead of refusing. The per-minute monitor starts queued runs as slots free and messages the agent.
- [x] `hypothesis_runs` shows queued runs. `hypothesis_stop_run` cancels a queued run (free).
- [x] Budget counts only running time, in GPU-hours (time × GPUs per run).
- [x] Board GPU strip shows multi-slot claims.

### Phase 1 follow-ups

- [ ] Write ai-training's real `setup` (1a, last item) and try `check` on it.
- [ ] Strict FIFO can idle GPUs while a large issue waits. If that hurts, add backfill: let a smaller issue start when it would finish before the large one could (needs a duration estimate), or cap how long an issue may block.
- [ ] A queued run's command is checked when queued, but the environment can change before it starts (e.g. `--rebuild`). Low risk; revisit if it happens.
- [ ] Docs site build not run locally (no `docs/node_modules`); check the new page's links in CI.

## Phase 2: verdicts you can trust without re-checking

### 2a. The plugin runs the official evaluation `[ ]`

- [ ] When `commands.eval` exists, the plugin runs it itself after each successful train run, from a pristine copy of the `protected` paths at the claimed base commit (overlay, or a separate eval checkout), against the run's outputs.
- [ ] Eval writes `{run_dir}/metrics.json` (flat `name → number`). The verdict comment's run table uses those numbers and marks them "plugin-measured". Agent-reported numbers are shown separately.
- [ ] Eval time counts against the budget.
- [ ] Spike first: how pose's in-process eval maps onto a separate eval command.

### 2b. A success bar the plugin can check `[ ]`

- [ ] Optional issue field **Success bar (machine)**: a small grammar such as `edge/pck_ratio >= 0.90 over 3 seeds, all seeds` or `val/macro_f1 - baseline >= 0.015 mean of 3 seeds`.
- [ ] At report time the plugin computes the verdict that bar implies from `metrics.json`. If it disagrees with the agent's verdict, the comment flags it and adds a `verdict-mismatch` label.
- [ ] Parser and evaluator in `lib/`, unit-tested.

### 2c. Approved eval changes `[ ]`

- [ ] Optional issue field **Eval changes allowed**: globs from `protected` that this hypothesis may change. Approving the issue approves them.
- [ ] Diffs inside those globs do not void the verdict. They add an `eval-changed` label, and the comment shows the eval diff.
- [ ] With 2a in place, the comment reports the metric under both the base eval and the changed eval.

## Phase 3: match how research is done

### 3a. Explore issues `[ ]`

- [ ] Second issue form **Exploration**: question, budget, sub-project, notes. No success bar.
- [ ] Ends with `hypothesis_findings` instead of `hypothesis_report`: findings, evidence (runs), and proposed follow-up hypotheses.
- [ ] The plugin files each follow-up as a `hypothesis` issue without `approved`, linked to the exploration issue. A human approves as usual.
- [ ] Labels: `exploration`, `explored`. Board shows the parent/child links.
- [ ] Same budget, watchdog and protected rules.

### 3b. Backfill the ledger `[ ]`

- [ ] `bb hypothesis import <file.yaml>`: file closed issues with a verdict for past results, marked as imported.
- [ ] Seed list: RTMPose quant2 gamed the activation penalty (refuted); QAT collapse on recalibration (refuted); action_recognition class weights (refuted); pseudolabeling 3-model ensemble does not justify a cloud ensemble (PP-012).

## Phase 4: fit the company's process

### 4a. Jira as the primary key `[ ]`

- [ ] Optional issue field **Jira** (`AIX-NNNN`, validated).
- [ ] Branch `AIX-NNNN/h<n>-<slug>` when set (`hypothesis/<n>-<slug>` otherwise). `Jira:` commit trailer.
- [ ] The experiment brief asks the agent to post the verdict summary on the Jira ticket through the Atlassian MCP when it is available. The plugin never needs Jira credentials.
- [ ] Ledger search matches Jira keys.

### 4b. Accept drafts an ML RP report `[ ]`

- [ ] Board **Accept** offers "Accept and draft report": starts a thread with the `report` skill on the locked spec, runs, W&B group and verdict, writing `<subproject>/reports/<slug>.md`. Publishing to Confluence stays a human step.

### 4c. Dataset pinning `[ ]`

- [ ] `datasets:` in `RESEARCH.md` (FiftyOne dataset names, optional snapshot).
- [ ] Record each dataset's snapshot or version in the claim and the verdict.
- [ ] `HYPOTHESIS_RUN_ID` is already exported; document using it for per-run FiftyOne field names, so parallel experiments do not collide.

## Phase 5: non-GPU experiments (later)

- [ ] `resources: cpu` in `RESEARCH.md` or per issue: no GPU slot, budget in wall-clock hours, may run on the Mac. Covers ai-tools offline analyses.
- [ ] `[?]` Waiting for an outside result: a "wait until `<date>`" state for fleet A/B tests, then run an eval (`exp_comparison`). Revisit after Phase 2 has been used.

## Pilot

After Phase 2: `action_recognition` in `ai-research`, on the enrolled GPU host in `manual` mode. Protect `action_recognition/model/evaluate.py` and `action_recognition/data_prep/assign_splits.py` (paths relative to the sub-project folder). File 2–3 hypotheses from the existing acceptance criteria, with the AIX key in Notes (or in the Jira field once 4a lands), and compare the verdict comments with a hand-written RP.

## Log

- 2026-12-21: plan written. D1 and D2 decided.
- 2026-12-21: D3: sub-projects are named profiles (folder files or a root `subprojects:` map), so ai-training's single-env, root-cwd layout works too. `setup` is now inherited; envs are keyed by setup hash.
- 2026-12-21: Phase 1 implemented on branch `phase1-subprofiles` (uncommitted): profiles (`lib/profiles.ts`), named commands and params, multi-GPU claims, run queue, GPU-hour budget, Sub-project dropdown, board and context-card fields, docs (`docs/guide/subprojects.md`). Open choices settled: root `protected` is combined with each profile's; root prose comes first. 21 test files, 148 tests pass; `tsc` clean. Left: ai-training `setup` check.
- 2026-12-22: Board **Setup** button (`start_setup` RPC, `lib/setup.ts`): starts a Claude Code thread in the project's main checkout that runs `doctor` → `init` → writes `RESEARCH.md` with the user (asks questions) → `check`; no commit. One thread per project, reopened until archived. 22 test files, 153 tests pass.
- 2026-12-24: Board **Quick Start** (`start_quickstart`): an agent checks readiness (sets the repo up first if needed), reads baselines and the ledger, proposes 3–5 cheap hypotheses (reproducibility check, one-knob change, cheap ablation), asks which to file, files them with the new `bb hypothesis new` CLI, and approves/claims only on the user's yes. The board form and the CLI share `fileHypothesis`. 22 test files, 158 tests pass.
