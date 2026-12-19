# Work across several research projects

One plugin install serves every research codebase you work on. Each research repo is a bb project; the plugin **tracks** a list of them and keeps all of them live:

- **Auto-claim** looks at approved issues from every tracked project and claims the **oldest issue first**, whichever project it belongs to.
- The **budget monitor, watchdog and cleanup** run for every experiment, whatever its project.
- **GPUs are shared.** Machines with checkouts of several projects offer the same cards to all of them; a card busy with one project's experiment is busy for the others.

One tracked project is **active**: the Experiments board shows it, and `bb hypothesis` commands default to it.

## Switch from the board

The project picker sits at the top left of the Experiments board.

- Pick a tracked project to show its board.
- Pick an entry under **Add a research project** to start tracking another bb project that has a checkout. It becomes active, and the previous one stays tracked.
- **×** next to the picker stops tracking the active project and shows the next one.

Board actions (Approve, Start now, Release, Accept, New hypothesis) always act on the project the board is showing.

The GPU strip shows every card the project's machines can reach. A card running another project's experiment is greyed out and labelled with that repo, e.g. `vision#3`.

## From the CLI

```sh
bb hypothesis projects                     # tracked projects; * marks the active one
bb hypothesis projects use <project-id>    # make a project active (and track it)
bb hypothesis projects remove <project-id> # stop tracking it
```

Every command still accepts `--project <project-id>` to target another project for one call. `bb hypothesis poll` covers every tracked project unless you pass `--project`.

Each new project needs the same setup as the first one: `bb hypothesis doctor --project <id>`, then `init`, then a committed `RESEARCH.md` (see [Get started](./getting-started)).

## Stopping tracking

A project you stop tracking is no longer auto-claimed and leaves the picker. Its running experiments keep their GPU, budget and watchdog until they report, and cleanup still archives them once their issues are closed.

## Settings

| Key | Meaning |
| --- | --- |
| `project` | The active project. |
| `projects` | JSON list of tracked project ids, e.g. `["proj_a", "proj_b"]`. The active project is always tracked. |

Machine modes (`auto`, `manual`, `off`) belong to the machine, not the project: a machine in `auto` mode runs approved issues from every tracked project that has a checkout on it. To keep a project off a machine, don't give that machine a checkout of it, or pin issues with `runs-on:<machine>`.
