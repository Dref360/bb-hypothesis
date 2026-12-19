# Get started

This guide takes you from nothing to a first verdict on a GitHub issue. It takes about fifteen minutes plus however long your training runs.

## Prerequisites

On the machine that holds the research repo:

- [bb](https://getbb.app) `>= 0.50`, with Claude Code signed in.
- `git`, and the research repo cloned, with a GitHub `origin`.
- The [GitHub CLI](https://cli.github.com/) logged in with push access: `gh auth login`. Everything the plugin does on GitHub (labels, comments, pushes) appears under this account.
- NVIDIA drivers, so `nvidia-smi` lists your GPUs.
- Whatever your environment setup uses, typically [`uv`](https://docs.astral.sh/uv/).
- Optional: a Weights & Biases login, if your training code logs to W&B.

## 1. Install the plugin

From GitHub (bb installs the dependencies and builds the plugin):

```sh
bb plugin install https://github.com/Dref360/bb-hypothesis
```

Or from a local clone. A path install builds the folder as it is, so install the dependencies first:

```sh
git clone https://github.com/Dref360/bb-hypothesis && cd bb-hypothesis
npm install --include=dev
bb plugin install .
```

An **Experiments** entry appears in the bb sidebar.

## 2. Point it at your research repo

The plugin works on one bb project: the one whose default source folder is the research repo. If the repo is not a bb project yet, create one, then note its ID:

```sh
bb project create --name my-research --root ~/code/my-research   # skip if it already exists
bb project list                                                 # copy the project ID
```

Configure the plugin:

```sh
bb plugin config hypothesis set project <project-id>
bb plugin config hypothesis set baseBranch main   # the branch with RESEARCH.md; empty = the repo's default branch
```

## 3. Run the doctor

```sh
bb hypothesis doctor
```

It checks the GitHub origin, the `gh` login and write access, the labels, `RESEARCH.md`, the issue template, and GPU slots. Fix ✗ items **in the order shown**: later checks depend on earlier ones.

## 4. Scaffold the repo

On a repo that has never used the plugin:

```sh
bb hypothesis init            # add --dry-run to preview
```

This writes `.github/ISSUE_TEMPLATE/hypothesis.yml` and a `RESEARCH.md` skeleton, and creates the labels on GitHub. It never overwrites an existing `RESEARCH.md`, and it does not commit anything.

## 5. Fill in `RESEARCH.md`

`RESEARCH.md` is the contract between your repo and the agent. The YAML frontmatter is enforced by the plugin; the prose after it is handed to the agent verbatim, like an onboarding doc for a new researcher.

```yaml
---
train_cmd: "{env}/bin/python train.py --config {config} --out {run_dir}"
eval_cmd: "{env}/bin/python eval.py --run {run_dir}"   # omit if training evaluates as it goes
editable:            # what the agent may change
  - configs/**
  - src/models/**
protected:           # what it must not touch: a diff here means eval-violation
  - eval.py
  - src/metrics/**
  - data/splits/**
setup:               # builds the environment in {env}; must be safe to re-run
  - uv venv {env} --allow-existing
  - uv pip install --python {env}/bin/python -r requirements.txt
env:
  PYTHONPATH: "{worktree}"   # with a shared venv, import the experiment's code
data_dir: data               # shared datasets, available as {data}
wandb_project: my-research
default_budget_hours: 48
seeds: 3
---

# How to run experiments in my-research

- The baseline is `configs/baseline.yaml`; a full run takes about 2 hours on one A100.
- For a smoke test, add `--max-steps 200`.
- The metric that matters is `val/mAP50`; per-slice numbers are logged under `val/slices/*`.
- Seeds 0–2 are known to be stable; seed 3 diverges with lr > 3e-4.
```

Commands run **without a shell**: no pipes, `;`, `&&` or `$VAR`. Put anything fancier in a script under `editable` or a protected path.

Validate it, then commit both files to the base branch:

```sh
bb hypothesis check
git add RESEARCH.md .github/ISSUE_TEMPLATE/hypothesis.yml
git commit -m "Set up bb Hypothesis" && git push
```

Run `bb hypothesis doctor` again: everything should be ✓.

::: tip Build the environment ahead of time
`bb hypothesis env --build` builds the shared environment now, so the first experiment does not wait for it. Setup time never counts against a budget either way.
:::

## 6. File your first hypothesis

Open **Experiments → New hypothesis** in bb, or **New issue → Hypothesis** on GitHub. See [Write a hypothesis](./writing-hypotheses) for what makes a good one. Before filing, check it has not been tried:

```sh
bb hypothesis ledger "mosaic"
```

## 7. Approve and start it

Approval is the human triage step. On the board, click **Approve** on the card (or add the `approved` label on GitHub), then **Start now**. From a terminal:

```sh
bb hypothesis claim 42 --dry-run   # check without changing anything
bb hypothesis claim 42
```

The issue gets `in-progress` and a claim comment, and a new thread appears under Experiments. Open it to watch the agent work. The thread's context card shows the locked success bar, budget used, runs and GPU.

```sh
bb hypothesis status   # every experiment: status, GPU, budget, active runs
```

## 8. Review the verdict

When the agent reports, the card moves to *Needs review* and the issue gets a comment with the verdict, the run table, the budget used, and a link to the pushed branch `hypothesis/42-<slug>`. Read it, check the W&B runs (grouped under `issue-42`), and close the issue (**Accept** on the board). The plugin cleans up the thread and worktree within 10 minutes.

## Next steps

- [Add machines to the pool](./machines) so experiments run on every GPU you have.
- [Track several research projects](./projects) and switch between them from the board.
- Put a machine in `auto` mode so approved issues start without anyone clicking **Start now**.
- Browse the [reference](../reference) for every command and setting.
