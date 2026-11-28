# bb-plugin-hypothesis

A [bb](https://getbb.app) plugin that turns pre-registered GitHub issues into agent-run experiments.

A researcher files an issue that states a **hypothesis**, the **metric and slice**, and the **success bar**. After a human approves it, the plugin claims it, starts a Claude Code thread in its own worktree, and the agent tests the claim. The verdict (`confirmed`, `refuted` or `inconclusive`) comes back as a comment and a label on the issue, so the issue list is the hypothesis registry, the lock, and the record of negative results.

What the plugin enforces, rather than asks for:

- **Locked success bar.** The spec is snapshotted at claim time; an edit afterwards is flagged in the verdict.
- **Protected evaluation.** A diff touching `RESEARCH.md`'s `protected` globs voids the verdict (`eval-violation`).
- **A budget per issue.** The plugin launches every run itself (`hypothesis_run`), pinned to a GPU and tagged for Weights & Biases, sums their wall-clock time, warns at 75% and 90%, and stops everything at 100%.
- **A verdict on every issue.** An agent that goes quiet gets one reminder, then the issue is closed out as `inconclusive`; so is a thread that stays failed.

## Pieces

| | |
| --- | --- |
| `RESEARCH.md` (in the research repo) | Commands, editable and protected paths, environment `setup`, shared `data_dir`, W&B project, default budget. Frontmatter is enforced; the prose goes to the agent. |
| `bb hypothesis …` | `doctor`, `init`, `check`, `claim`, `poll`, `release`, `status`, `env`, `ledger`, `cleanup`. See [skills/hypothesis/SKILL.md](skills/hypothesis/SKILL.md). |
| Agent tools | `hypothesis_spec`, `hypothesis_run`, `hypothesis_runs`, `hypothesis_stop_run`, `hypothesis_report`, only in experiment threads. |
| UI | The **Experiments** board in the sidebar, a **Hypothesis** section in each experiment thread's context card, and a badge on experiment rows. |
| Schedules | Budget monitor and run wake-ups (every minute), auto-claim (every 5 minutes, off by default), cleanup of accepted experiments (every 10 minutes). |

## Layout

- `server.ts`: settings, repo resolution, setup commands (`doctor`, `init`, `check`).
- `experiments.ts`: claims, runs, budget, environments, watchdog, board RPC, the remaining commands and agent tools.
- `host.ts`, `contract.ts`, `lib/runs-host.ts`: the host-side helper that runs `gh`, `git`, `nvidia-smi` and experiment runs (no shell).
- `app.tsx`, `rpc-contract.ts`, `components/`: the frontend.
- `lib/`: pure logic (parsing, budget, globs, environments, watchdog, board columns), unit-tested in `test/`.

## Develop

```sh
npm install --include=dev
npm run typecheck && npm test
bb plugin install .
bb plugin config hypothesis set project <project-id>
bb hypothesis doctor
bb hypothesis init
```

Requirements on the research machine: `git`, the GitHub CLI logged in (`gh auth login`), and NVIDIA drivers for GPU slots. Everything the plugin does on GitHub appears under the `gh` account.
