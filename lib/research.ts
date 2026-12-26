// RESEARCH.md: YAML frontmatter the plugin enforces, then prose the agent reads.
//
// A repo has a root RESEARCH.md, RESEARCH.md files in sub-project folders, or
// both. This module parses one file; lib/profiles.ts combines the files into
// the profiles an experiment runs with.
import { parse as parseYaml } from "yaml";
import { z } from "zod";

export const RESEARCH_FILE = "RESEARCH.md";
export const DEFAULT_BUDGET_HOURS = 48;
export const DEFAULT_SEEDS = 3;

const glob = z.string().trim().min(1).max(512);
/** `Name <email>` as git expects it in a Co-authored-by trailer. */
const coAuthor = z
  .string()
  .trim()
  .regex(/^[^<>\n]+ <[^<>\s]+@[^<>\s]+>$/, "must look like `Name <email>`");
/** A command name: `train`, `eval`, `export-onnx`. */
export const commandName = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/, "command names are lowercase words like `train` or `export-onnx`");
/** A profile name, as the issue form's Sub-project dropdown shows it. */
export const profileName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/, "sub-project names are letters, digits, `.`, `_`, `-` and `/`");
/** A repo-relative folder. */
const relativeDir = z
  .string()
  .trim()
  .max(256)
  .refine((value) => !value.startsWith("/") && !value.split("/").includes(".."), "must be a folder inside the repo, without a leading `/` or `..`");

/** Keys a root file, a sub-project file and a `subprojects:` entry all accept. */
const profileFields = {
  train_cmd: z.string().trim().min(1).optional(),
  /** Omit when train_cmd already evaluates (e.g. per active-learning round). */
  eval_cmd: z.string().trim().min(1).optional(),
  /** Named commands; `train` and `eval` are what train_cmd and eval_cmd alias. */
  commands: z.record(commandName, z.string().trim().min(1)).optional(),
  editable: z.array(glob).min(1).optional(),
  protected: z.array(glob).min(1).optional(),
  wandb_project: z.string().trim().min(1).optional(),
  wandb_entity: z.string().trim().min(1).optional(),
  default_budget_hours: z.number().positive().max(1_000).optional(),
  seeds: z.number().int().min(1).max(100).optional(),
  /**
   * Commands that build the experiment environment in `{env}`, run in
   * order without a shell. The plugin's envMode setting decides whether one
   * environment is shared or each worktree gets its own.
   */
  setup: z.array(z.string().trim().min(1)).max(20).optional(),
  /**
   * Datasets shared by every experiment, as `{data}` and
   * $HYPOTHESIS_DATA_DIR. Relative paths are resolved against the main
   * checkout, so worktrees do not download their own copy.
   */
  data_dir: z.string().trim().min(1).optional(),
  /**
   * Extra environment for every run and setup step. `{worktree}`, `{run_dir}`,
   * `{env}`, `{data}` and `{subproject}` are filled in, e.g. PYTHONPATH:
   * "{worktree}" so a shared venv imports the experiment's code. The plugin's
   * own variables (GPU, W&B) take precedence.
   */
  env: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/, "must be an UPPER_CASE variable name"), z.string().max(4_096)).optional(),
  /** GitHub login → co-author override for commit trailers. */
  authors: z.record(z.string().min(1), coAuthor).optional(),
};

export const subprojectEntrySchema = z
  .object({
    ...profileFields,
    /** Run cwd and glob base, repo-relative. Defaults to the repo root. */
    dir: relativeDir.optional(),
    /** Prose for the agent, after the root file's. */
    instructions: z.string().optional(),
  })
  .strict();
export type SubprojectEntry = z.infer<typeof subprojectEntrySchema>;

export const researchFileSchema = z
  .object({
    ...profileFields,
    /** Sub-project files only: the name in the issue form. Defaults to the folder path. */
    name: profileName.optional(),
    /** Run cwd and glob base, repo-relative. Defaults to the file's folder. */
    dir: relativeDir.optional(),
    /** Root file only: sub-projects that are not folders with their own RESEARCH.md. */
    subprojects: z.record(profileName, subprojectEntrySchema).optional(),
  })
  .strict();
export type ResearchFile = z.infer<typeof researchFileSchema>;

export type ResearchFileParse =
  | {
      ok: true;
      file: ResearchFile;
      /** Markdown after the frontmatter; given to the agent verbatim. */
      body: string;
    }
  | {
      ok: false;
      errors: string[];
      /** When the only problem is unknown keys: the file without them, so later checks can still run. */
      partial?: { file: ResearchFile; body: string };
    };

const FRONTMATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export function hasFrontmatter(text: string): boolean {
  return FRONTMATTER.test(text.replace(/^﻿/, ""));
}

/** Parses one RESEARCH.md. Every key is optional here; profiles.ts checks what each profile needs. */
export function parseResearchFile(text: string): ResearchFileParse {
  const clean = text.replace(/^﻿/, "");
  const match = FRONTMATTER.exec(clean);
  if (match === null) {
    return {
      ok: false,
      errors: [`${RESEARCH_FILE} must start with a YAML frontmatter block between two \`---\` lines.`],
    };
  }
  let raw: unknown;
  try {
    raw = parseYaml(match[1] ?? "");
  } catch (error) {
    return { ok: false, errors: [`frontmatter is not valid YAML: ${(error as Error).message}`] };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["frontmatter must be a YAML mapping."] };
  }
  const body = clean.slice((match.index ?? 0) + match[0].length).trim();
  const parsed = researchFileSchema.safeParse(raw);
  if (!parsed.success) {
    const errors = parsed.error.issues.map((issue) => {
      const where = issue.path.length > 0 ? issue.path.join(".") : "frontmatter";
      return `${where}: ${issue.message}`;
    });
    if (!parsed.error.issues.every((issue) => issue.code === "unrecognized_keys")) return { ok: false, errors };
    const partial = researchFileSchema.safeParse(withoutKeys(raw, parsed.error.issues));
    return partial.success ? { ok: false, errors, partial: { file: partial.data, body } } : { ok: false, errors };
  }
  return { ok: true, file: parsed.data, body };
}

/** A copy of `raw` without the keys zod reported as unrecognized. */
function withoutKeys(raw: object, issues: readonly { path: PropertyKey[]; keys?: string[] }[]): unknown {
  const copy = structuredClone(raw) as Record<string, unknown>;
  for (const issue of issues) {
    let node: unknown = copy;
    for (const step of issue.path) node = (node as Record<PropertyKey, unknown> | undefined)?.[step];
    if (node !== null && typeof node === "object") for (const key of issue.keys ?? []) delete (node as Record<string, unknown>)[key];
  }
  return copy;
}
