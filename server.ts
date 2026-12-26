// bb-plugin-hypothesis: server entry.
//
// Settings, research-repo resolution, and the `bb hypothesis` CLI:
// setup (`init`, `doctor`, `check`, P0) and experiments (`claim`, `release`,
// `status`, `poll`, the agent tools and schedules; P1-P2 in experiments.ts).
import {
  PluginCliError,
  cliCommand,
  defineCli,
  type BbPluginApi,
  type PluginCliContext,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { registerExperiments } from "./experiments.ts";
import { createHostClient } from "./host-client.ts";
import { modeOf, parseMachineModes, type MachineMode, type Source } from "./lib/slots.ts";
import { forgetProject, parseProjectList, selectProject, trackedProjects } from "./lib/projects.ts";
import { FIELD } from "./lib/issue.ts";
import { profileNames, type Profile } from "./lib/profiles.ts";
import { RESEARCH_FILE } from "./lib/research.ts";
import {
  InitError,
  profilesInWorktree,
  runDoctor,
  runInit,
  type Check,
  type RepoDeps,
  type RepoTarget,
} from "./lib/workspace.ts";

const CONFIGURE_HINT = "bb hypothesis projects use <project-id>";

const json = { type: "boolean", description: "Print machine-readable JSON" } as const;
const projectOption = {
  type: "string",
  description: "bb project id of the research repo; defaults to the plugin's project setting",
  placeholder: "proj_id",
} as const;

function joinPath(root: string, relative: string): string {
  return `${root.replace(/\/+$/, "")}/${relative}`;
}

const STATUS_GLYPH: Record<Check["status"], string> = {
  ok: "✓",
  warn: "!",
  fail: "✗",
  skip: "-",
};

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    project: {
      type: "project",
      label: "Active research project (the board shows it; CLI commands default to it)",
    },
    projects: {
      type: "string",
      label: "Tracked research projects (JSON list of bb project ids). Every one is auto-claimed and monitored; switch between them on the Experiments board.",
      experimental_schema: z.string().refine((value) => typeof parseProjectList(value) !== "string", 'JSON like ["proj_a", "proj_b"]'),
      default: "[]",
    },
    gpus: {
      type: "string",
      label: "GPU slots",
      default: "",
      experimental_schema: z
        .string()
        .regex(
          /^\s*(\d{1,3}\s*(,\s*\d{1,3}\s*)*)?$/,
          'Comma-separated device indices like "0,1", or empty to auto-detect',
        ),
    },
    baseBranch: {
      type: "string",
      label: "Base branch for experiments (empty: the repo's default branch)",
      default: "",
    },
    model: {
      type: "string",
      label: "Claude Code model for experiment threads (empty: project default)",
      default: "",
    },
    permissionMode: {
      type: "select",
      label: "Permission mode for experiment threads",
      options: ["auto", "accept-edits", "full"],
      default: "auto",
    },
    machineModes: {
      type: "string",
      label: "Machine modes (JSON): auto = runs approved issues unattended, manual = only experiments you start, off = never used. Unlisted machines are manual.",
      experimental_multiline: true,
      experimental_schema: z.string().refine((value) => typeof parseMachineModes(value) !== "string", 'JSON like {"gpu-server": "auto", "my-desktop": "manual"}'),
      default: "{}",
    },
    maxRunsPerGpu: {
      type: "number",
      label: "Experiment runs allowed at once on one GPU",
      experimental_schema: z.number().int().min(1).max(8),
      default: 1,
    },
    maxGpusPerExperiment: {
      type: "number",
      label: "Most GPUs one experiment may hold (its issue's GPUs field)",
      experimental_schema: z.number().int().min(1).max(64),
      default: 8,
    },
    envMode: {
      type: "select",
      label: "Experiment environment: one shared, or one per worktree",
      options: ["shared", "per-worktree"],
      experimental_optionLabels: {
        shared: "Shared: build once, reuse (less disk, faster)",
        "per-worktree": "Per worktree: build for every experiment (isolated)",
      },
      default: "shared",
    },
    sharedEnvDir: {
      type: "string",
      label: "Shared environment directory (empty: <repo>/.venv)",
      default: "",
    },
  });

  const initial = await settings.get();
  if (initial.project === undefined || initial.project === "") {
    bb.status.needsConfiguration(
      `Pick the bb project that holds the research repo in the Experiments board's project picker, or run ${CONFIGURE_HINT}`,
    );
  }

  const host = createHostClient(bb);

  async function resolveTarget(
    explicitProjectId: string | undefined,
    ctx: PluginCliContext,
  ): Promise<RepoTarget> {
    const configured = (await settings.get()).project;
    const projectId =
      explicitProjectId ?? (typeof configured === "string" && configured !== "" ? configured : undefined);
    if (projectId === undefined) {
      // Suggest the invoking thread's project only when it can hold a repo.
      const current =
        ctx.projectId === undefined
          ? null
          : await bb.sdk.projects
              .get({ projectId: ctx.projectId, signal: ctx.signal })
              .catch(() => null);
      throw new PluginCliError("No research project is configured.", {
        code: "not_configured",
        hint:
          ctx.projectId !== undefined && current?.kind === "standard" && current.sources.length > 0
            ? `${CONFIGURE_HINT.replace("<project-id>", ctx.projectId)}  (the current thread's project), or pass --project`
            : `${CONFIGURE_HINT}, or pass --project <project-id>`,
      });
    }
    let project;
    try {
      project = await bb.sdk.projects.get({ projectId, signal: ctx.signal });
    } catch (error) {
      throw new PluginCliError(`Project ${projectId} not found: ${(error as Error).message}`, {
        code: "project_not_found",
        hint: "Run `bb project list` to see project ids.",
      });
    }
    const source = project.sources.find((item) => item.isDefault) ?? project.sources[0];
    if (source === undefined) {
      throw new PluginCliError(`Project ${project.name} has no local source folder.`, {
        code: "no_source",
        hint: "Add the research repo's folder to the project in bb.",
      });
    }
    return { projectId: project.id, projectName: project.name, hostId: source.hostId, path: source.path };
  }

  /** Every checkout of the research project, one per machine, with the machine's name and connection. */
  async function resolveSources(explicitProjectId: string | undefined, ctx: PluginCliContext): Promise<{ target: RepoTarget; sources: Source[] }> {
    const target = await resolveTarget(explicitProjectId, ctx);
    const project = await bb.sdk.projects.get({ projectId: target.projectId, signal: ctx.signal });
    const modes = await machineModes();
    const sources = await Promise.all(
      project.sources.map(async (source): Promise<Source> => {
        const host = await Promise.resolve()
          .then(() => bb.sdk.hosts.get({ hostId: source.hostId, signal: ctx.signal }))
          .catch(() => null);
        return {
          hostId: source.hostId,
          machine: host?.name ?? source.hostId,
          path: source.path,
          // Unknown status counts as reachable: an offline machine's nvidia-smi call fails and it offers no GPUs.
          connected: host === null || host.status === "connected",
          isDefault: source.hostId === target.hostId && source.path === target.path,
          mode: modeOf(modes, host?.name ?? source.hostId),
        };
      }),
    );
    return { target, sources };
  }

  async function projectSettings(): Promise<{ active: string | undefined; listed: string[] }> {
    const { project, projects } = await settings.get();
    const listed = parseProjectList(projects);
    return { active: typeof project === "string" && project !== "" ? project : undefined, listed: typeof listed === "string" ? [] : listed };
  }

  /** Every tracked research project id, the active one included. */
  async function researchProjects(): Promise<string[]> {
    const { active, listed } = await projectSettings();
    return trackedProjects(active, listed);
  }

  async function activeProject(): Promise<string | null> {
    return (await projectSettings()).active ?? null;
  }

  /** Make `projectId` the active project and track it. Refuses a project without a checkout. */
  async function useProject(projectId: string): Promise<RepoTarget> {
    const target = await resolveTarget(projectId, {});
    const { active, listed } = await projectSettings();
    const next = selectProject(active, listed, target.projectId);
    await settings.experimental_set({ project: next.project, projects: JSON.stringify(next.projects) });
    return target;
  }

  /** Stop tracking `projectId`. Its running experiments keep being monitored until they report. */
  async function dropProject(projectId: string): Promise<string | null> {
    const { active, listed } = await projectSettings();
    const next = forgetProject(active, listed, projectId);
    await settings.experimental_set({ project: next.project, projects: JSON.stringify(next.projects) });
    return next.project;
  }

  async function machineModes(): Promise<Record<string, MachineMode>> {
    const parsed = parseMachineModes((await settings.get()).machineModes);
    return typeof parsed === "string" ? {} : parsed;
  }

  async function setMachineMode(machine: string, mode: MachineMode): Promise<Record<string, MachineMode>> {
    const next = { ...(await machineModes()), [machine]: mode };
    await settings.experimental_set({ machineModes: JSON.stringify(next, null, 2) });
    return next;
  }

  async function repoDeps(target: RepoTarget, signal?: AbortSignal): Promise<RepoDeps> {
    const { gpus } = await settings.get();
    return {
      target,
      gpuSetting: gpus,
      exec: (input) =>
        host.call("exec", { ...input, cwd: target.path }, { hostId: target.hostId, signal }),
      async readFile(relativePath) {
        const path = joinPath(target.path, relativePath);
        const { existence } = await bb.sdk.hosts.pathsExist({
          hostId: target.hostId,
          paths: [path],
          signal,
        });
        if (existence[path] !== true) return null;
        const file = await bb.sdk.files.read({
          hostId: target.hostId,
          path,
          rootPath: target.path,
          signal,
        });
        return file.contentEncoding === "base64"
          ? Buffer.from(file.content, "base64").toString("utf8")
          : file.content;
      },
      async writeFile(relativePath, content) {
        const path = joinPath(target.path, relativePath);
        await bb.sdk.files.write({
          hostId: target.hostId,
          path,
          rootPath: target.path,
          content,
          createParents: true,
        });
      },
    };
  }

  const experimentCommands = registerExperiments({
    bb,
    host,
    resolveTarget,
    resolveSources,
    setMachineMode,
    repoDeps,
    researchProjects,
    activeProject,
    useProject,
    dropProject,
    async experimentSettings() {
      const { baseBranch, model, permissionMode, maxRunsPerGpu, maxGpusPerExperiment, envMode, sharedEnvDir } = await settings.get();
      return {
        baseBranch,
        model,
        permissionMode: permissionMode as "auto" | "accept-edits" | "full",
        maxRunsPerGpu,
        maxGpusPerExperiment,
        envMode: envMode as "shared" | "per-worktree",
        sharedEnvDir,
      };
    },
  });

  bb.cli.register(
    defineCli({
      name: "hypothesis",
      summary: "Run pre-registered hypotheses from GitHub issues as agent experiments",
      description:
        "Issues labelled `hypothesis` + `approved` are the experiment queue. Set up with `bb hypothesis doctor` and `init`; run one with `bb hypothesis claim <issue>`.",
      commands: {
        ...experimentCommands,
        doctor: cliCommand({
          summary: "Check the research repo, gh login, labels, RESEARCH.md, issue template and GPUs",
          options: { project: projectOption, json },
          async run(input, ctx) {
            const target = await resolveTarget(input.options.project, ctx);
            const report = await runDoctor(await repoDeps(target, ctx.signal));
            if (input.options.json) {
              return { exitCode: report.ok ? 0 : 1, stdout: JSON.stringify(report) };
            }
            const width = Math.max(...report.checks.map((check) => check.label.length));
            const lines = [
              `Hypothesis doctor: ${target.projectName}${report.repo ? ` (github.com/${report.repo})` : ""}`,
              ...report.checks.flatMap((check) => [
                `${STATUS_GLYPH[check.status]} ${check.label.padEnd(width)}  ${check.detail}`,
                ...(check.hint && check.status !== "ok" ? [`  ${" ".repeat(width)}  → ${check.hint}`] : []),
              ]),
              "",
              report.ok ? "Ready." : "Not ready: fix the ✗ items above.",
            ];
            return { exitCode: report.ok ? 0 : 1, stdout: lines.join("\n") };
          },
        }),
        init: cliCommand({
          summary: "Add the issue template, a RESEARCH.md skeleton and the GitHub labels to the research repo",
          description:
            "Never overwrites an existing RESEARCH.md. --force restores the issue template. Files are written but not committed.",
          options: {
            project: projectOption,
            force: { type: "boolean", description: "Overwrite an existing issue template (never RESEARCH.md)" },
            "skip-labels": { type: "boolean", description: "Do not create or update GitHub labels" },
            "dry-run": { type: "boolean", description: "Show what would change without writing anything" },
            json,
          },
          async run(input, ctx) {
            const target = await resolveTarget(input.options.project, ctx);
            let report;
            try {
              report = await runInit(await repoDeps(target, ctx.signal), {
                force: input.options.force,
                skipLabels: input.options["skip-labels"],
                dryRun: input.options["dry-run"],
              });
            } catch (error) {
              if (error instanceof InitError) {
                throw new PluginCliError(error.message, { code: "init_failed", hint: error.hint });
              }
              throw error;
            }
            if (input.options.json) {
              return { exitCode: report.ok ? 0 : 1, stdout: JSON.stringify(report) };
            }
            const verb = report.dryRun ? "would be " : "";
            const lines = [
              `${report.dryRun ? "Dry run for" : "Initialized"} github.com/${report.repo} at ${target.path}`,
              ...report.actions.map((action) =>
                action.kind === "file"
                  ? `  ${action.path}: ${action.result === "kept" ? "exists, kept" : `${verb}${action.result}`}`
                  : `  label ${action.name}: ${action.result === "failed" ? `FAILED (${action.detail})` : `${verb}${action.result}`}`,
              ),
              "",
              report.dryRun
                ? "Nothing was written."
                : `Next: fill in ${RESEARCH_FILE}, then commit both files and run \`bb hypothesis doctor\`.`,
            ];
            return { exitCode: report.ok ? 0 : 1, stdout: lines.join("\n") };
          },
        }),
        check: cliCommand({
          summary: `Validate ${RESEARCH_FILE} and print the configuration the agent will run with`,
          options: { project: projectOption, json },
          async run(input, ctx) {
            const target = await resolveTarget(input.options.project, ctx);
            const deps = await repoDeps(target, ctx.signal);
            const result = await profilesInWorktree(deps);
            if (input.options.json) {
              return { exitCode: result.ok ? 0 : 1, stdout: JSON.stringify(result) };
            }
            if (!result.ok) {
              if (result.errors.length === 1 && result.errors[0] === `${RESEARCH_FILE} not found.`) {
                throw new PluginCliError(`${RESEARCH_FILE} not found in ${target.path}.`, {
                  code: "research_missing",
                  hint: "Run `bb hypothesis init`.",
                });
              }
              return {
                exitCode: 1,
                stderr: [`${RESEARCH_FILE} is invalid:`, ...result.errors.map((error) => `  ✗ ${error}`), ...result.warnings.map((warning) => `  ! ${warning}`)].join("\n"),
              };
            }
            const pairs = (record: Record<string, string>, none: string, arrow = "=") =>
              Object.keys(record).length === 0 ? none : Object.entries(record).map(([key, value]) => `${key}${arrow}${value}`).join(arrow === "=" ? " " : "; ");
            const describe = (profile: Profile) => [
              ...Object.entries(profile.commands).map(([name, template], index) => {
                const params = profile.placeholders[name] ?? [];
                return `  ${(index === 0 ? "commands" : "").padEnd(20)}  ${name}: ${template}${params.length > 0 ? `  (params: ${params.join(", ")})` : ""}`;
              }),
              ...(profile.commands.eval === undefined ? [`  ${"".padEnd(20)}  (no eval: the training command evaluates)`] : []),
              `  runs start in         ${profile.dir || "(repo root)"}`,
              `  editable              ${profile.editable.join(", ")}`,
              `  protected             ${profile.protected.join(", ")}`,
              `  wandb                 ${profile.wandbEntity ? `${profile.wandbEntity}/` : ""}${profile.wandbProject}`,
              `  default_budget_hours  ${profile.defaultBudgetHours}`,
              `  seeds                 ${profile.seeds}`,
              `  data_dir              ${profile.dataDir ?? "(none)"}`,
              `  setup                 ${profile.setup.length === 0 ? "(none: runs use the machine's environment)" : `${profile.setup.join(" ; ")}  (in ${profile.setupDir || "the repo root"}; ${profile.envSuffix === null ? "the base environment" : `its own environment, .venv-${profile.envSuffix}`})`}`,
              `  env                   ${pairs(profile.env, "(none)")}`,
              `  authors               ${pairs(profile.authors, "(none; co-authors come from GitHub)", " → ")}`,
              `  body                  ${profile.body.length} characters of agent instructions`,
            ];
            const lines = result.implicit
              ? [`${RESEARCH_FILE} is valid.`, ...describe(result.profiles[0] as Profile)]
              : [
                  `${result.profiles.length} sub-project(s) are valid. The issue form's ${FIELD.subproject} dropdown must list: ${profileNames(result.profiles).join(", ")}.`,
                  ...result.profiles.flatMap((profile) => ["", `${profile.name}  (${profile.file})`, ...describe(profile)]),
                ];
            if (result.warnings.length > 0) lines.push("", ...result.warnings.map((warning) => `  ! ${warning}`));
            return { exitCode: 0, stdout: lines.join("\n") };
          },
        }),
      },
    }),
  );
}
