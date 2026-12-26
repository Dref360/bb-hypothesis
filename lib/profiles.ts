// Profiles: what one experiment runs with. Pure: no I/O.
//
// A repo with a single root RESEARCH.md has one implicit profile, exactly as
// before sub-projects existed. Otherwise every sub-project is a named profile,
// declared either by a RESEARCH.md in its folder (ai-research: one environment
// per sub-project) or by an entry in the root file's `subprojects:` map
// (ai-training: one environment, commands run from the repo root). The root
// file then holds defaults: shared settings pass down, commands do not.
import { createHash } from "node:crypto";
import { commandPlaceholders, splitCommand } from "./budget.ts";
import {
  DEFAULT_BUDGET_HOURS,
  DEFAULT_SEEDS,
  RESEARCH_FILE,
  hasFrontmatter,
  parseResearchFile,
  type ResearchFile,
  type SubprojectEntry,
} from "./research.ts";

export interface ResearchSource {
  /** Repo-relative path of a RESEARCH.md. */
  path: string;
  text: string;
}

export interface Profile {
  /** The Sub-project the issue form offers; null for a repo's single implicit profile. */
  name: string | null;
  /** The RESEARCH.md that declares it. */
  file: string;
  /** Repo-relative folder runs start in; "" is the repo root. */
  dir: string;
  /** Command name → template. Always has `train`. */
  commands: Record<string, string>;
  /** Command name → the named placeholders it needs from the agent (`{init_ckpt}`). */
  placeholders: Record<string, string[]>;
  /** Repo-relative globs. */
  editable: string[];
  protected: string[];
  wandbProject: string;
  wandbEntity: string | null;
  defaultBudgetHours: number;
  seeds: number;
  setup: string[];
  /** Repo-relative folder setup runs in: where the setup was declared. */
  setupDir: string;
  /**
   * Which environment the setup builds. null is the repo's base environment
   * (a root file's setup); profiles with their own setup get a suffix from
   * their commands and folder, so identical setups share one environment.
   */
  envSuffix: string | null;
  /** Absolute, or repo-relative (resolved against the main checkout), or null. */
  dataDir: string | null;
  env: Record<string, string>;
  authors: Record<string, string>;
  /** Prose for the agent: the root file's, then the profile's. */
  body: string;
}

export type ProfilesResult =
  | { ok: true; profiles: Profile[]; implicit: boolean; warnings: string[] }
  | { ok: false; errors: string[]; warnings: string[] };

type Declared = Partial<Pick<ResearchFile, keyof SubprojectEntry & keyof ResearchFile>>;

const folderOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const isRoot = (path: string) => path === RESEARCH_FILE;

/** A profile glob relative to `dir`; a leading `/` anchors it at the repo root. */
export function repoGlob(dir: string, pattern: string): string {
  const clean = pattern.replace(/^\.\//, "");
  if (clean.startsWith("/")) return clean.replace(/^\/+/, "");
  return dir === "" ? clean : `${dir}/${clean}`;
}

function repoPath(dir: string, path: string): string {
  if (path.startsWith("/")) return path;
  const clean = path.replace(/^\.\//, "");
  return dir === "" ? clean : `${dir}/${clean}`;
}

function envSuffix(setup: readonly string[], setupDir: string): string {
  return createHash("sha256").update(JSON.stringify([setupDir, ...setup])).digest("hex").slice(0, 10);
}

/** git pathspecs for every RESEARCH.md: the root one and one per sub-project folder. */
export const RESEARCH_PATHSPECS = [RESEARCH_FILE, `:(glob)**/${RESEARCH_FILE}`] as const;

/** Reads the listed RESEARCH.md files and resolves them. */
export async function loadProfiles(paths: readonly string[], read: (path: string) => Promise<string | null>): Promise<ProfilesResult> {
  const unique = [...new Set(paths.map((path) => path.trim()).filter((path) => path === RESEARCH_FILE || path.endsWith(`/${RESEARCH_FILE}`)))];
  const sources: ResearchSource[] = [];
  for (const path of unique) {
    const text = await read(path);
    if (text !== null) sources.push({ path, text });
  }
  return resolveProfiles(sources);
}

export function profileByName(profiles: readonly Profile[], name: string | null): Profile | undefined {
  return name === null ? profiles.find((profile) => profile.name === null) : profiles.find((profile) => profile.name === name);
}

/** The names the issue form's Sub-project dropdown lists; empty for an implicit profile. */
export function profileNames(profiles: readonly Profile[]): string[] {
  return profiles.flatMap((profile) => (profile.name === null ? [] : [profile.name]));
}

interface Candidate {
  name: string | null;
  file: string;
  dir: string;
  own: Declared;
  /** Prose that belongs to this profile alone (not the root's). */
  ownBody: string;
}

/**
 * Combines every RESEARCH.md of a repo into profiles. `sources` holds the
 * root file (`RESEARCH.md`), if any, and every sub-project file.
 */
export function resolveProfiles(sources: readonly ResearchSource[]): ProfilesResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const files = sources.filter((source) => source.path === RESEARCH_FILE || source.path.endsWith(`/${RESEARCH_FILE}`));
  if (files.length === 0) return { ok: false, errors: [`${RESEARCH_FILE} not found.`], warnings };

  let root: { file: ResearchFile; body: string } | null = null;
  const folders: { path: string; file: ResearchFile; body: string }[] = [];
  for (const source of [...files].sort((a, b) => Number(isRoot(b.path)) - Number(isRoot(a.path)) || a.path.localeCompare(b.path))) {
    if (!isRoot(source.path) && !hasFrontmatter(source.text)) {
      warnings.push(`${source.path} has no frontmatter, so it is not a sub-project; skipped.`);
      continue;
    }
    const result = parseResearchFile(source.text);
    if (!result.ok) errors.push(...result.errors.map((error) => `${source.path}: ${error}`));
    // A file whose only problem is unknown keys is still read, so every missing field is reported at once.
    const parsed = result.ok ? result : result.partial;
    if (parsed === undefined) continue;
    if (isRoot(source.path)) {
      if (parsed.file.name !== undefined) errors.push(`${source.path}: name: only a sub-project's own RESEARCH.md has a name.`);
      root = { file: parsed.file, body: parsed.body };
    } else {
      if (parsed.file.subprojects !== undefined) errors.push(`${source.path}: subprojects: only the root ${RESEARCH_FILE} can declare sub-projects.`);
      folders.push({ path: source.path, file: parsed.file, body: parsed.body });
    }
  }
  const implicit = folders.length === 0 && root !== null && root.file.subprojects === undefined;
  const candidates: Candidate[] = [];
  if (implicit && root !== null) {
    candidates.push({ name: null, file: RESEARCH_FILE, dir: root.file.dir ?? "", own: root.file, ownBody: "" });
  } else {
    for (const [name, entry] of Object.entries(root?.file.subprojects ?? {})) {
      const { instructions, ...own } = entry;
      candidates.push({ name, file: RESEARCH_FILE, dir: entry.dir ?? "", own, ownBody: (instructions ?? "").trim() });
    }
    for (const folder of folders) {
      const dir = folder.file.dir ?? folderOf(folder.path);
      const { name: _name, subprojects: _subprojects, ...own } = folder.file;
      candidates.push({ name: folder.file.name ?? folderOf(folder.path), file: folder.path, dir, own, ownBody: folder.body });
    }
    if (root !== null) {
      const unused = (["train_cmd", "eval_cmd", "commands", "editable", "wandb_project"] as const).filter((key) => root?.file[key] !== undefined);
      if (unused.length > 0) {
        warnings.push(`The root ${RESEARCH_FILE} sets ${unused.join(", ")}: these are not inherited by sub-projects (commands, editable paths and the W&B project are per sub-project), so they are not used.`);
      }
    }
  }

  const seen = new Map<string, string>();
  for (const candidate of candidates) {
    if (candidate.name === null) continue;
    const previous = seen.get(candidate.name);
    if (previous !== undefined) errors.push(`Sub-project "${candidate.name}" is defined twice: in ${previous} and ${candidate.file}.`);
    seen.set(candidate.name, candidate.file);
  }

  const defaults: Declared = implicit ? {} : (root?.file ?? {});
  const rootBody = root?.body ?? "";
  const profiles: Profile[] = [];
  for (const candidate of candidates) {
    const built = buildProfile(candidate, defaults, rootBody, implicit);
    errors.push(...built.errors);
    warnings.push(...built.warnings);
    if (built.profile !== null) profiles.push(built.profile);
  }
  if (errors.length > 0) return { ok: false, errors, warnings };
  return { ok: true, profiles: profiles.sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "")), implicit, warnings };
}

function buildProfile(
  candidate: Candidate,
  defaults: Declared,
  rootBody: string,
  implicit: boolean,
): { profile: Profile | null; errors: string[]; warnings: string[] } {
  const { own, dir } = candidate;
  const label = candidate.name === null ? RESEARCH_FILE : candidate.file === RESEARCH_FILE ? candidate.name : `${candidate.name} (${candidate.file})`;
  const errors: string[] = [];
  const warnings: string[] = [];
  const fail = (message: string) => errors.push(`${label}: ${message}`);

  // Commands: never inherited.
  const commands: Record<string, string> = { ...(own.commands ?? {}) };
  for (const [alias, key] of [["train_cmd", "train"], ["eval_cmd", "eval"]] as const) {
    const value = own[alias];
    if (value === undefined) continue;
    if (commands[key] !== undefined) fail(`set either ${alias} or commands.${key}, not both.`);
    else commands[key] = value;
  }
  if (commands.train === undefined) fail("a training command is required (train_cmd or commands.train).");
  const placeholders: Record<string, string[]> = {};
  for (const [name, template] of Object.entries(commands)) {
    try {
      splitCommand(template);
      placeholders[name] = commandPlaceholders(template);
    } catch (error) {
      fail(`commands.${name}: ${(error as Error).message}`);
    }
  }
  if (commands.train !== undefined && !commands.train.includes("{config}")) {
    warnings.push(`${label}: the training command has no \`{config}\` placeholder; every run will use the same command line.`);
  }

  const outside = (patterns: readonly string[], key: string) => {
    for (const pattern of patterns) if (pattern.split("/").includes("..")) fail(`${key}: \`${pattern}\` leaves the repo; \`..\` is not allowed.`);
  };
  outside(own.editable ?? [], "editable");
  outside(own.protected ?? [], "protected");
  outside(defaults.protected ?? [], "protected (root)");

  const editable = (own.editable ?? []).map((pattern) => repoGlob(dir, pattern));
  if (editable.length === 0) fail("editable: at least one glob is required.");
  // Protection only accumulates: the root file's globs apply to every profile.
  const protectedGlobs = [...new Set([...(defaults.protected ?? []).map((pattern) => repoGlob("", pattern)), ...(own.protected ?? []).map((pattern) => repoGlob(dir, pattern))])];
  if (protectedGlobs.length === 0) fail("protected: at least one glob is required (here or in the root file).");
  for (const pattern of protectedGlobs) {
    if (editable.includes(pattern)) warnings.push(`${label}: \`${pattern}\` is listed in both editable and protected; protected wins.`);
  }

  const wandbProject = own.wandb_project;
  if (wandbProject === undefined) fail("wandb_project is required.");

  const ownSetup = own.setup !== undefined;
  const setup = own.setup ?? defaults.setup ?? [];
  const setupDir = ownSetup ? dir : "";
  const dataDir = own.data_dir !== undefined ? repoPath(dir, own.data_dir) : defaults.data_dir !== undefined ? repoPath("", defaults.data_dir) : null;

  const body = [rootBody, candidate.ownBody ? `## Sub-project: ${candidate.name}\n\n${candidate.ownBody}` : ""].filter(Boolean).join("\n\n");
  if (body === "") {
    warnings.push(
      implicit
        ? "the body is empty; describe the codebase, baselines and pitfalls for the agent."
        : `${label}: no prose for the agent, here or in the root file; describe the codebase, baselines and pitfalls.`,
    );
  }

  if (errors.length > 0) return { profile: null, errors, warnings };
  return {
    profile: {
      name: candidate.name,
      file: candidate.file,
      dir,
      commands,
      placeholders,
      editable,
      protected: protectedGlobs,
      wandbProject: wandbProject as string,
      wandbEntity: own.wandb_entity ?? defaults.wandb_entity ?? null,
      defaultBudgetHours: own.default_budget_hours ?? defaults.default_budget_hours ?? DEFAULT_BUDGET_HOURS,
      seeds: own.seeds ?? defaults.seeds ?? DEFAULT_SEEDS,
      setup,
      setupDir,
      envSuffix: ownSetup && !implicit && setup.length > 0 ? envSuffix(setup, setupDir) : null,
      dataDir,
      env: { ...(defaults.env ?? {}), ...(own.env ?? {}) },
      authors: { ...(defaults.authors ?? {}), ...(own.authors ?? {}) },
      body,
    },
    errors,
    warnings,
  };
}
