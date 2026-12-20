# Add machines to the pool

Experiments can run on **any connected bb machine that has a checkout of the research repo**. Each checkout is a source of the bb project; each machine contributes its GPUs to one shared pool. Add a lab server, a second workstation or a cloud box, and the board's GPU strip grows.

```text
 bb project "my-research"
 ├── source: laptop:~/code/my-research          (default checkout, no GPU)
 ├── source: gpu-server:/srv/my-research        4 × A100   mode: auto
 └── source: workstation:~/my-research          1 × 4090   mode: manual
```

## How a machine is picked

- A claim takes the **first free GPU across machines**, default checkout first.
- An issue labelled `runs-on:<machine>` only runs on that machine.
- **Auto-claim** (every 5 minutes) only fills machines in `auto` mode.
- Nothing ever runs on a machine in `off` mode, not even by hand.
- GPUs are identified by their `nvidia-smi` UUID, so a card visible from two machines (say, a container on the same host) is used once.

The experiment's thread, worktree, `RESEARCH.md` and claim comment all come from the chosen machine's checkout.

## 1. Enroll the machine in bb

Skip this if the machine already shows up in `bb machine list`.

Remote machines connect to the machine that runs the bb server, so the server must be reachable from them: pair **bb Connect**, or configure a direct URL such as a private Tailscale Serve URL.

Then add it in **Settings → Machines** in the bb app and follow the enrollment steps there: bb gives you a command to run **on the new machine**. Give the machine a short, memorable name; it is what you will type in `runs-on:` labels, and what the board's machine chips show. It should show as connected in **Settings → Machines**.

::: details From a terminal
```sh
bb machine create --provider manual --no-wait --json   # prints the enrollment command
bb machine enroll --bootstrap-file ./bootstrap.json    # run this on the new machine
bb machine rename <id> gpu-server
bb machine list                                        # gpu-server should be "connected"
```
:::

## 2. Prepare the machine

On the new machine, make sure it has:

| Requirement | Check |
| --- | --- |
| Claude Code installed and signed in | `bb machine provider-cli status gpu-server` |
| `gh` logged in with push access to the research repo | `gh auth status` |
| NVIDIA drivers | `nvidia-smi` |
| `uv` (or whatever your `RESEARCH.md` `setup` uses) | `uv --version` |
| Weights & Biases login, if your runs log to W&B | `wandb login` |

Datasets: a relative `data_dir` resolves against **that machine's** checkout, so each machine needs its own copy (or point `data_dir` at a shared mount with an absolute path).

## 3. Give it a checkout of the research repo

Add the machine as a source of the project. `--clone` clones the project's Git remote there:

```sh
bb project source add <project-id> --machine gpu-server --clone
# or, if the repo is already cloned on that machine:
bb project source add <project-id> --machine gpu-server --path /srv/my-research
```

Make sure the checkout has the base branch (the one with `RESEARCH.md`).

## 4. Check it

```sh
bb hypothesis machines
```

lists every machine with a checkout: its connection, mode, GPUs and the issue holding each, its GitHub login, and whether it has the base branch. Fix anything flagged before starting experiments there.

::: info GPU selection
The `gpus` setting applies to the default checkout only. Other machines auto-detect their GPUs with `nvidia-smi`.
:::

## 5. Choose its mode

| Mode | Behaviour |
| --- | --- |
| `auto` | Runs approved issues unattended: auto-claim starts them there every 5 minutes while a GPU is free. |
| `manual` (default) | Only takes experiments a human starts (**Start now** on the board, or `bb hypothesis claim`). |
| `off` | Never used. |

Click the machine's chip on the Experiments board to cycle its mode: `auto` → `manual` → `off`. New machines start in `manual`. A mode change never stops an experiment already running.

From a terminal: `bb hypothesis machines set gpu-server auto`.

::: tip A sensible setup
Put shared GPU servers in `auto` so the approved queue drains overnight, keep your own workstation in `manual` so it only runs what you start, and set a laptop without a GPU to `off`.
:::

## Pin an issue to a machine

Add the label `runs-on:<machine>` to an issue, e.g. `runs-on:gpu-server`. A claim then only considers that machine's GPUs. Auto-claim never starts a pinned issue on a machine that is not in `auto` mode; it waits for a human to click **Start now**.

## Remove a machine from the pool

- Temporarily: click its chip on the board until it shows `off` (or `bb hypothesis machines set gpu-server off`).
- Permanently: remove its project source (`bb project source` subcommands, or the project's settings in bb). Let its running experiments report, or `bb hypothesis release` them, first.
