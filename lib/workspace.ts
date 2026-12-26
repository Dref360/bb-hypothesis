// `doctor` and `init` against one research repo. Everything machine-specific
// comes in through `RepoDeps`, so these run unchanged under tests.
import type { ExecInput, ExecOutput } from "../contract.ts";
import { FIELD, ISSUE_TEMPLATE_PATH, issueTemplate, templateSubprojects } from "./issue.ts";
import {
  parseGithubRemote,
  parseGpuSetting,
  parseNvidiaSmi,
  type GpuSlot,
} from "./parse.ts";
import { RESEARCH_PATHSPECS, loadProfiles, profileNames, type Profile, type ProfilesResult } from "./profiles.ts";
import { RESEARCH_FILE } from "./research.ts";
import { LABELS, researchSkeleton } from "./templates.ts";

export interface RepoTarget {
  projectId: string;
  projectName: string;
  hostId: string;
  /** Absolute repo path on `hostId`. */
  path: string;
}

export interface RepoDeps {
  target: RepoTarget;
  /** Runs an allow-listed tool with cwd = the repo path. */
  exec(input: Omit<ExecInput, "cwd">): Promise<ExecOutput>;
  /** Repo-relative read; null when the file does not exist. */
  readFile(relativePath: string): Promise<string | null>;
  writeFile(relativePath: string, content: string): Promise<void>;
  /** The `gpus` setting as stored. */
  gpuSetting: string;
}

export type CheckStatus = "ok" | "warn" | "fail" | "skip";
export interface Check {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  hint?: string;
}

export interface DoctorReport {
  target: RepoTarget;
  repo: string | null;
  ghLogin: string | null;
  gpus: GpuSlot[];
  checks: Check[];
  ok: boolean;
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/)[0] ?? "";
}

/** Resolves `owner/name` from origin. Shared by doctor and init. */
async function githubRepo(deps: RepoDeps): Promise<
  { ok: true; repo: string } | { ok: false; check: Check }
> {
  const top = await deps.exec({ tool: "git", args: ["rev-parse", "--show-toplevel"] });
  if (top.notFound || top.exitCode !== 0) {
    return {
      ok: false,
      check: {
        id: "git",
        label: "git",
        status: "fail",
        detail: top.notFound ? "git is not on PATH" : `${deps.target.path} is not a git repository`,
        hint: "Point the plugin's project setting at a bb project whose default source is the research repo.",
      },
    };
  }
  const remote = await deps.exec({ tool: "git", args: ["remote", "get-url", "origin"] });
  const repo = remote.exitCode === 0 ? parseGithubRemote(remote.stdout) : null;
  if (repo === null) {
    return {
      ok: false,
      check: {
        id: "git",
        label: "git",
        status: "fail",
        detail:
          remote.exitCode === 0
            ? `origin is not a GitHub remote: ${firstLine(remote.stdout)}`
            : "the repo has no `origin` remote",
        hint: "Issues live on GitHub, so origin must be a github.com remote.",
      },
    };
  }
  return { ok: true, repo };
}

/**
 * Every RESEARCH.md in the checkout as it is now (committed or not), resolved
 * into profiles. doctor, check and init read the working tree; claims read the base branch.
 */
export async function profilesInWorktree(deps: RepoDeps): Promise<ProfilesResult> {
  const listed = await deps.exec({ tool: "git", args: ["ls-files", "--cached", "--others", "--exclude-standard", "--", ...RESEARCH_PATHSPECS] });
  const paths = listed.exitCode === 0 ? listed.stdout.split(/\r?\n/) : [];
  return loadProfiles([RESEARCH_FILE, ...paths], (path) => deps.readFile(path));
}

export async function resolveGpus(
  deps: RepoDeps,
): Promise<{ gpus: GpuSlot[]; check: Check }> {
  const setting = parseGpuSetting(deps.gpuSetting);
  if (typeof setting === "string") {
    return {
      gpus: [],
      check: {
        id: "gpus",
        label: "GPUs",
        status: "fail",
        detail: setting,
        hint: 'bb plugin config hypothesis set gpus "0,1"  (or "" to auto-detect)',
      },
    };
  }
  const smi = await deps.exec({
    tool: "nvidia-smi",
    args: ["--query-gpu=index,uuid,name", "--format=csv,noheader"],
  });
  const detected = smi.exitCode === 0 ? parseNvidiaSmi(smi.stdout) : [];
  if (setting !== null) {
    const gpus = setting.map(
      (index) => detected.find((slot) => slot.index === index) ?? { index, name: null },
    );
    const unknown =
      detected.length > 0
        ? setting.filter((index) => !detected.some((slot) => slot.index === index))
        : [];
    return {
      gpus,
      check: {
        id: "gpus",
        label: "GPUs",
        status: unknown.length > 0 ? "warn" : "ok",
        detail:
          unknown.length > 0
            ? `setting lists ${unknown.join(", ")}, which nvidia-smi does not report`
            : `${gpus.length} slot(s) from the gpus setting: ${describeGpus(gpus)}`,
      },
    };
  }
  if (detected.length === 0) {
    return {
      gpus: [],
      check: {
        id: "gpus",
        label: "GPUs",
        status: "fail",
        detail: smi.notFound
          ? "nvidia-smi is not on PATH and the gpus setting is empty"
          : `nvidia-smi found no GPUs${smi.exitCode !== 0 ? `: ${firstLine(smi.stdout || smi.stderr)}` : ""}`,
        hint: 'Fix the NVIDIA driver, or set slots explicitly: bb plugin config hypothesis set gpus "0"',
      },
    };
  }
  return {
    gpus: detected,
    check: {
      id: "gpus",
      label: "GPUs",
      status: "ok",
      detail: `${detected.length} slot(s) auto-detected: ${describeGpus(detected)}`,
    },
  };
}

export function describeGpus(gpus: GpuSlot[]): string {
  return gpus
    .map((gpu) => (gpu.name === null ? `${gpu.index}` : `${gpu.index} (${gpu.name})`))
    .join(", ");
}

export async function runDoctor(deps: RepoDeps): Promise<DoctorReport> {
  const checks: Check[] = [];
  const target = deps.target;
  checks.push({
    id: "project",
    label: "project",
    status: "ok",
    detail: `${target.projectName} → ${target.path} (host ${target.hostId})`,
  });

  let repo: string | null = null;
  const git = await githubRepo(deps);
  if (git.ok) {
    repo = git.repo;
    checks.push({ id: "git", label: "git", status: "ok", detail: `origin is github.com/${repo}` });
  } else {
    checks.push(git.check);
  }

  let ghLogin: string | null = null;
  const user = await deps.exec({ tool: "gh", args: ["api", "user", "--jq", ".login"] });
  if (user.notFound) {
    checks.push({
      id: "gh",
      label: "gh",
      status: "fail",
      detail: "the GitHub CLI is not on PATH",
      hint: "Install gh on the repo's machine: https://cli.github.com",
    });
  } else if (user.exitCode !== 0) {
    checks.push({
      id: "gh",
      label: "gh",
      status: "fail",
      detail: `gh is not authenticated: ${firstLine(user.stderr || user.stdout)}`,
      hint: "Run `gh auth login -h github.com` on the repo's machine.",
    });
  } else {
    ghLogin = user.stdout.trim();
    checks.push({ id: "gh", label: "gh", status: "ok", detail: `logged in as ${ghLogin}` });
  }

  if (repo !== null && ghLogin !== null) {
    const view = await deps.exec({
      tool: "gh",
      args: ["repo", "view", repo, "--json", "nameWithOwner,viewerPermission,hasIssuesEnabled"],
    });
    if (view.exitCode !== 0) {
      checks.push({
        id: "access",
        label: "repo access",
        status: "fail",
        detail: `gh cannot read ${repo}: ${firstLine(view.stderr)}`,
      });
    } else {
      const info = JSON.parse(view.stdout) as {
        nameWithOwner: string;
        viewerPermission: string;
        hasIssuesEnabled: boolean;
      };
      const canWrite = ["ADMIN", "MAINTAIN", "WRITE"].includes(info.viewerPermission);
      checks.push({
        id: "access",
        label: "repo access",
        status: canWrite && info.hasIssuesEnabled ? "ok" : "fail",
        detail: !info.hasIssuesEnabled
          ? `issues are disabled on ${info.nameWithOwner}`
          : `${info.nameWithOwner} (${info.viewerPermission.toLowerCase()})`,
        hint: canWrite ? undefined : "The gh account needs write access to label, comment and push.",
      });
      const labels = await deps.exec({
        tool: "gh",
        args: ["label", "list", "--repo", repo, "--limit", "500", "--json", "name"],
      });
      if (labels.exitCode === 0) {
        const have = new Set(
          (JSON.parse(labels.stdout) as { name: string }[]).map((label) => label.name),
        );
        const missing = LABELS.filter((label) => !have.has(label.name)).map((label) => label.name);
        checks.push({
          id: "labels",
          label: "labels",
          status: missing.length === 0 ? "ok" : "fail",
          detail: missing.length === 0 ? `all ${LABELS.length} present` : `missing: ${missing.join(", ")}`,
          hint: missing.length === 0 ? undefined : "Run `bb hypothesis init`.",
        });
      }
    }
  } else {
    checks.push({ id: "access", label: "repo access", status: "skip", detail: "needs git and gh" });
    checks.push({ id: "labels", label: "labels", status: "skip", detail: "needs git and gh" });
  }

  const profiles = await profilesInWorktree(deps);
  const names = profiles.ok && !profiles.implicit ? profileNames(profiles.profiles) : [];
  if (!profiles.ok) {
    const missing = profiles.errors.length === 1 && profiles.errors[0] === `${RESEARCH_FILE} not found.`;
    checks.push({
      id: "research",
      label: RESEARCH_FILE,
      status: "fail",
      detail: missing ? "missing" : profiles.errors.join(" "),
      hint: missing ? "Run `bb hypothesis init`, then fill it in." : "Run `bb hypothesis check` for the full report.",
    });
  } else {
    const first = profiles.profiles[0] as Profile;
    checks.push({
      id: "research",
      label: RESEARCH_FILE,
      status: profiles.warnings.length > 0 ? "warn" : "ok",
      detail:
        profiles.warnings.length > 0
          ? profiles.warnings.join(" ")
          : profiles.implicit
            ? `valid; budget ${first.defaultBudgetHours}h, ${first.protected.length} protected glob(s)`
            : `valid; ${names.length} sub-project(s): ${names.join(", ")}`,
    });
  }

  const template = await deps.readFile(ISSUE_TEMPLATE_PATH);
  if (template === null) {
    checks.push({
      id: "template",
      label: "issue template",
      status: "fail",
      detail: `${ISSUE_TEMPLATE_PATH} missing`,
      hint: "Run `bb hypothesis init`.",
    });
  } else {
    const missingFields = [FIELD.hypothesis, FIELD.metric, FIELD.successBar].filter(
      (label) => !template.includes(`label: ${label}`),
    );
    // GitHub forms are static: the Sub-project dropdown must list what the RESEARCH.md files define.
    const listed = templateSubprojects(template);
    const stale =
      names.length === 0
        ? null
        : listed === null
          ? `has no ${FIELD.subproject} dropdown, but the repo has sub-projects (${names.join(", ")})`
          : listed.join("\u0000") !== names.join("\u0000")
            ? `its ${FIELD.subproject} dropdown lists ${listed.join(", ") || "nothing"}, but the RESEARCH.md files define ${names.join(", ")}`
            : null;
    checks.push({
      id: "template",
      label: "issue template",
      status: missingFields.length === 0 && stale === null ? "ok" : "fail",
      detail:
        missingFields.length > 0
          ? `required fields renamed or removed: ${missingFields.join(", ")}`
          : stale ?? (names.length > 0 ? `${ISSUE_TEMPLATE_PATH} (sub-projects: ${names.join(", ")})` : ISSUE_TEMPLATE_PATH),
      hint: missingFields.length === 0 && stale === null ? undefined : "Run `bb hypothesis init --force` to regenerate it, then commit it.",
    });
  }

  const { gpus, check } = await resolveGpus(deps);
  checks.push(check);

  return {
    target,
    repo,
    ghLogin,
    gpus,
    checks,
    ok: checks.every((item) => item.status !== "fail"),
  };
}

export interface InitOptions {
  force: boolean;
  skipLabels: boolean;
  dryRun: boolean;
}

export type InitAction =
  | { kind: "file"; path: string; result: "created" | "overwritten" | "kept" }
  | { kind: "label"; name: string; result: "upserted" | "failed"; detail?: string };

export interface InitReport {
  repo: string;
  dryRun: boolean;
  actions: InitAction[];
  ok: boolean;
}

export class InitError extends Error {
  constructor(
    message: string,
    readonly hint?: string,
  ) {
    super(message);
  }
}

export async function runInit(deps: RepoDeps, options: InitOptions): Promise<InitReport> {
  const git = await githubRepo(deps);
  if (!git.ok) throw new InitError(git.check.detail, git.check.hint);
  const repo = git.repo;
  const actions: InitAction[] = [];

  // RESEARCH.md is the researcher's own document: never overwritten.
  const research = await deps.readFile(RESEARCH_FILE);
  if (research === null) {
    if (!options.dryRun) await deps.writeFile(RESEARCH_FILE, researchSkeleton(repo.split("/")[1] ?? repo));
    actions.push({ kind: "file", path: RESEARCH_FILE, result: "created" });
  } else {
    actions.push({ kind: "file", path: RESEARCH_FILE, result: "kept" });
  }

  // The template is plugin-owned: --force restores it, with a Sub-project dropdown when the repo has sub-projects.
  const template = await deps.readFile(ISSUE_TEMPLATE_PATH);
  if (template === null || options.force) {
    const profiles = await profilesInWorktree(deps);
    const names = profiles.ok && !profiles.implicit ? profileNames(profiles.profiles) : [];
    if (!options.dryRun) await deps.writeFile(ISSUE_TEMPLATE_PATH, issueTemplate(names));
    actions.push({
      kind: "file",
      path: ISSUE_TEMPLATE_PATH,
      result: template === null ? "created" : "overwritten",
    });
  } else {
    actions.push({ kind: "file", path: ISSUE_TEMPLATE_PATH, result: "kept" });
  }

  if (!options.skipLabels) {
    for (const label of LABELS) {
      if (options.dryRun) {
        actions.push({ kind: "label", name: label.name, result: "upserted" });
        continue;
      }
      const result = await deps.exec({
        tool: "gh",
        args: [
          "label", "create", label.name,
          "--repo", repo,
          "--color", label.color,
          "--description", label.description,
          "--force",
        ],
      });
      actions.push(
        result.exitCode === 0
          ? { kind: "label", name: label.name, result: "upserted" }
          : {
              kind: "label",
              name: label.name,
              result: "failed",
              detail: result.notFound ? "gh is not on PATH" : firstLine(result.stderr),
            },
      );
    }
  }

  return {
    repo,
    dryRun: options.dryRun,
    actions,
    ok: actions.every((action) => action.result !== "failed"),
  };
}
