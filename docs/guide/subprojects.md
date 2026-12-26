# Sub-projects, commands and GPUs

A repo with one codebase, one training command and one environment needs a single root `RESEARCH.md`. Use **sub-projects** for a monorepo, where areas have their own commands, paths and environments. This page also covers named commands with several arguments, and experiments that hold more than one GPU.

## Sub-projects

A sub-project is a named profile: its own commands, editable and protected paths, W&B project, seeds and budget. Declare sub-projects in either of two ways, or mix both:

| Declared in | Fits | Name | `dir` (run folder and glob base) |
| --- | --- | --- | --- |
| A `RESEARCH.md` inside a folder | A monorepo where each folder has its own environment and CLI | The folder path, or `name:` in the file | That folder |
| A `subprojects:` entry in the root `RESEARCH.md` | One repo-wide environment, commands run from the root, areas share code | The map key | The repo root |

Both kinds accept `dir:` to override it. Once a repo has at least one sub-project, every hypothesis must name one. The issue form gets a required **Sub-project** dropdown, and so does the board's **New hypothesis** form.

### One folder per sub-project

```text
RESEARCH.md                      # shared defaults and prose (optional)
action_recognition/RESEARCH.md   # sub-project "action_recognition"
pose_estimation/RESEARCH.md      # sub-project "pose_estimation"
```

```yaml
# action_recognition/RESEARCH.md
---
commands:
  train: "{env}/bin/python -m model.train {config}"
  eval: "{env}/bin/python -m model.evaluate --run {run_dir}"
editable: ["model/**", "configs/**"]
protected: ["model/evaluate.py", "data_prep/assign_splits.py"]
wandb_project: action-recognition
setup:
  - "uv venv {env} --allow-existing"
  - "uv pip install --python {env}/bin/python -r requirements.txt"
---
How the codebase is laid out, the baseline, the pitfalls…
```

Globs and `data_dir` are relative to the sub-project's `dir`. A glob starting with `/` is anchored at the repo root instead, e.g. `/common/eval/**`.

A folder `RESEARCH.md` without frontmatter is skipped with a warning, so a plain README-style file named `RESEARCH.md` does not become a sub-project by accident.

### Several sub-projects in the root file

```yaml
# RESEARCH.md
---
setup:                           # one environment, shared by every sub-project below
  - "python3 -m venv {env}"
  - "{env}/bin/pip install -e ."
protected: ["ai_codebase/common/metrics/**"]
env: { HF_HOME: "/data/cache/hf" }
subprojects:
  detection:
    commands: { train: "{env}/bin/python training_scripts/train_model.py {config}" }
    editable: ["ai_codebase/object_detection/**"]
    protected: ["ai_codebase/object_detection/experiments/**"]
    wandb_project: detection
  pseudolabeling:
    commands: { train: "{env}/bin/python -m ai_codebase.pseudolabeling.build_teacher --config {config}" }
    editable: ["ai_codebase/pseudolabeling/**"]
    protected: ["ai_codebase/pseudolabeling/scripts/collect_results.py"]
    wandb_project: pseudolabeling
    instructions: |
      Teacher models are cached under /data/teachers; do not retrain them.
---
Prose for every sub-project…
```

An entry takes the same keys as a folder file, plus `instructions` (its prose for the agent).

### What the root file passes down

The root `RESEARCH.md` holds defaults for every sub-project:

| Key | Inherited | How |
| --- | --- | --- |
| `env` | yes | Merged per variable; the sub-project wins. |
| `authors` | yes | Merged per login; the sub-project wins. |
| `wandb_entity`, `default_budget_hours`, `seeds`, `data_dir` | yes | The sub-project's value replaces it. |
| `setup` | yes | A sub-project's own `setup` replaces it. |
| `protected` | yes | **Combined**: the root's globs (relative to the repo root) apply to every sub-project, on top of its own. Protection only accumulates. |
| `commands`, `train_cmd`, `eval_cmd`, `editable`, `wandb_project` | **no** | Set per sub-project. `check` warns when the root file sets them, because they are not used. |
| Prose | yes | The agent gets the root prose first, then `## Sub-project: <name>` and the sub-project's own prose. |

### Where runs and environments live

- Runs start in `<worktree>/<dir>`. `{worktree}` is still the repo root; `{subproject}` is the sub-project folder in the worktree.
- Sub-projects that inherit the root `setup` share one environment (in shared mode, `sharedEnvDir` or `<repo>/.venv`). A sub-project with its own `setup` gets its own environment next to it, `<base>-<hash>`, built in its `dir`. Changing that `setup` builds a new one.
- `setup` steps get the `RESEARCH.md` `env` values, so cache directories and similar settings apply while the environment is built.
- `bb hypothesis env` lists each environment and the sub-projects that use it.

### Keeping the issue form in sync

GitHub issue forms are static, so the Sub-project dropdown is written into `.github/ISSUE_TEMPLATE/hypothesis.yml` when you run `init`. After adding, removing or renaming a sub-project, `bb hypothesis doctor` reports the dropdown as out of date. Run `bb hypothesis init --force` to regenerate it, then commit the template. The board's form always lists the current sub-projects.

`bb hypothesis check` validates every sub-project and prints its commands, parameters, run folder and environment.

## Named commands

`train_cmd` and `eval_cmd` cover a single training and evaluation command. For more, or for CLIs that take several positional arguments, use `commands:`:

```yaml
commands:
  train: "{env}/bin/python -m pose_estimation.train {init_ckpt} {run_dir} --config {config}"
  eval: "{env}/bin/python -m pose_estimation.eval_ap --ckpt {run_dir}/best.pth"
  export-onnx: "{env}/bin/python tools/export.py {run_dir}/best.pth --opset {opset}"
```

- `train_cmd` is the same as `commands.train`, and `eval_cmd` is the same as `commands.eval`. Setting both forms of one command is an error. A training command is required.
- `{config}` is replaced by the agent's `args`, one word per item.
- Any other `{name}` that is not a plugin placeholder (`{config}`, `{run_dir}`, `{env}`, `{data}`, `{worktree}`, `{subproject}`) is a **parameter**. The agent fills it with `params`, e.g. `hypothesis_run({ command: "train", args: ["configs/l.py"], params: { init_ckpt: "{data}/rtmpose-l.pth" } })`. A missing or unknown parameter is refused before the run is queued or started.
- There is still no shell: `|`, `;`, `$` and the like are refused in every command when `RESEARCH.md` is read.

The agent's brief and `hypothesis_spec` list each command with its parameters.

## Several GPUs per experiment

Fill in the issue's optional **GPUs** field to have the experiment hold more than one GPU (default 1). The claim takes that many free GPUs **on one machine**. The `maxGpusPerExperiment` setting (default 8) caps the field.

- Auto-claim is first in, first out. An approved issue that needs more GPUs than any machine has free waits, and newer issues wait behind it, so a large experiment is not starved by a stream of small ones.
- Each run uses one held GPU by default. The agent passes `gpus: N` to `hypothesis_run` for multi-GPU training, and the run gets `CUDA_VISIBLE_DEVICES` with N of the held GPUs.
- When every held GPU is busy (`maxRunsPerGpu` runs on each), `hypothesis_run` **queues** the run instead of refusing it. The per-minute monitor starts queued runs oldest first as GPUs free up, and tells the agent. `hypothesis_runs` shows the queue, and `hypothesis_stop_run` cancels a queued run at no cost. Up to 100 runs can be queued.
- The budget is in **GPU-hours**: each run counts its wall-clock time × the GPUs it uses. Queued time does not count. A budget of 48 on a 4-GPU experiment is 12 hours of all four GPUs.
- When the budget runs out, or the experiment reports, is released or is closed by the watchdog, its queue is cleared.

The board's GPU strip shows every GPU an experiment holds, and its card and context card show `GPUs 0, 1`.
