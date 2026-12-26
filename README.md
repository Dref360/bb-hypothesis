# bb-plugin-hypothesis

A [bb](https://getbb.app) plugin that turns pre-registered GitHub issues into agent-run experiments.

**Documentation: [dref360.github.io/bb-hypothesis](https://dref360.github.io/bb-hypothesis/)** (source in [`docs/`](docs/); `cd docs && npm install && npm run dev` to preview).

A researcher files an issue that states a **hypothesis**, the **metric and slice**, and the **success bar**. After a human approves it, the plugin claims it, starts a Claude Code thread in its own worktree, and the agent tests the claim. The verdict (`confirmed`, `refuted` or `inconclusive`) comes back as a comment and a label on the issue, so the issue list is the hypothesis registry, the lock, and the record of negative results.

What the plugin enforces, rather than asks for:

- **Locked success bar.** The spec is snapshotted at claim time; an edit afterwards is flagged in the verdict.
- **Protected evaluation.** A diff touching `RESEARCH.md`'s `protected` globs voids the verdict (`eval-violation`).
- **A budget per issue.** The plugin launches every run itself (`hypothesis_run`), pinned to the experiment's GPUs (queued when they are busy) and tagged for Weights & Biases, sums their GPU-hours, warns at 75% and 90%, and stops everything at 100%.
- **A verdict on every issue.** An agent that goes quiet gets one reminder, then the issue is closed out as `inconclusive`; so is a thread that stays failed.

## Pieces

| | |
| --- | --- |
| `RESEARCH.md` (in the research repo) | Commands, editable and protected paths, environment `setup`, shared `data_dir`, W&B project, default budget. Frontmatter is enforced; the prose goes to the agent. A monorepo can declare sub-projects, each with its own commands, paths and environment. |
| `bb hypothesis …` | `doctor`, `init`, `check`, `claim`, `poll`, `release`, `status`, `projects`, `machines`, `env`, `ledger`, `cleanup`. See [skills/hypothesis/SKILL.md](skills/hypothesis/SKILL.md). |
| Agent tools | `hypothesis_spec`, `hypothesis_run`, `hypothesis_runs`, `hypothesis_stop_run`, `hypothesis_report`, only in experiment threads. |
| UI | The **Experiments** board in the sidebar, a **Hypothesis** section in each experiment thread's context card, and a badge on experiment rows. |
| Schedules | Budget monitor and run wake-ups (every minute), auto-claim across every tracked research project (every 5 minutes, only on machines in `auto` mode), cleanup of accepted experiments (every 10 minutes). |

## Layout

- `server.ts`: settings, repo resolution, setup commands (`doctor`, `init`, `check`).
- `experiments.ts`: claims, runs, budget, environments, watchdog, board RPC, the remaining commands and agent tools.
- `host.ts`, `contract.ts`, `lib/runs-host.ts`: the host-side helper that runs `gh`, `git`, `nvidia-smi` and experiment runs (no shell).
- `app.tsx`, `rpc-contract.ts`, `components/`: the frontend.
- `lib/`: pure logic (parsing, budget, globs, environments, watchdog, board columns, tracked projects), unit-tested in `test/`.

## Install

From GitHub (bb installs the dependencies and builds the plugin itself):

```sh
bb plugin install https://github.com/Dref360/bb-hypothesis
```

From a local clone, install the dependencies first. A path install builds from the folder as it is, and a fresh clone has no `node_modules/`:

```sh
git clone https://github.com/Dref360/bb-hypothesis && cd bb-hypothesis
npm install --include=dev
bb plugin install .
```

Then open **Experiments** in the bb sidebar and pick the research repo's project in the project picker (under **Add a research project**). If `RESEARCH.md` is not on the default branch, set **Base branch** in **Settings → Installed plugins → Hypothesis**. Then check everything:

```sh
bb hypothesis doctor
bb hypothesis init      # only for a repo that has no issue template, labels or RESEARCH.md yet
```

Or click **Setup** on the board: an agent runs `doctor` and `init` in the project's checkout and writes `RESEARCH.md` with you, asking what it cannot tell from the code. It does not commit. To try the plugin quickly, click **Quick Start**: an agent proposes a few simple first hypotheses for the repo (setting it up first if needed) and files the ones you pick.

From a terminal instead: `bb hypothesis projects use <project-id>` and `bb plugin config hypothesis set baseBranch <branch>`.

Requirements on the research machine: `git`, the GitHub CLI logged in (`gh auth login`), NVIDIA drivers for GPU slots, and whatever `RESEARCH.md`'s `setup` uses (e.g. `uv`). Everything the plugin does on GitHub appears under the `gh` account.

`bb plugin remove hypothesis` deletes the plugin's settings and schedules but keeps its claim records, so reinstalling only needs the project picked again.

## Develop

```sh
npm install --include=dev
npx tsc && npx vitest run
bb plugin build && bb plugin reload hypothesis
```
