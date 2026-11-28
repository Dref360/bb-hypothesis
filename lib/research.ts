// RESEARCH.md: YAML frontmatter the plugin enforces, then prose the agent reads.
import { parse as parseYaml } from "yaml";
import { z } from "zod";

export const RESEARCH_FILE = "RESEARCH.md";
export const DEFAULT_BUDGET_HOURS = 48;

const glob = z.string().trim().min(1).max(512);
/** `Name <email>` as git expects it in a Co-authored-by trailer. */
const coAuthor = z
  .string()
  .trim()
  .regex(/^[^<>\n]+ <[^<>\s]+@[^<>\s]+>$/, "must look like `Name <email>`");

export const researchConfigSchema = z
  .object({
    train_cmd: z.string().trim().min(1),
    /** Omit when train_cmd already evaluates (e.g. per active-learning round). */
    eval_cmd: z.string().trim().min(1).optional(),
    editable: z.array(glob).min(1),
    protected: z.array(glob).min(1),
    wandb_project: z.string().trim().min(1),
    wandb_entity: z.string().trim().min(1).optional(),
    default_budget_hours: z
      .number()
      .positive()
      .max(1_000)
      .default(DEFAULT_BUDGET_HOURS),
    seeds: z.number().int().min(1).max(100).default(3),
    /**
     * Commands that build the experiment environment in `{env}`, run in
     * order without a shell. The plugin's envMode setting decides whether one
     * environment is shared or each worktree gets its own.
     */
    setup: z.array(z.string().trim().min(1)).max(20).default([]),
    /**
     * Datasets shared by every experiment, as `{data}` and
     * $HYPOTHESIS_DATA_DIR. Relative paths are resolved against the main
     * checkout, so worktrees do not download their own copy.
     */
    data_dir: z.string().trim().min(1).optional(),
    /**
     * Extra environment for every run. `{worktree}` and `{run_dir}` are filled
     * in per run, e.g. PYTHONPATH: "{worktree}" so a shared venv imports the
     * experiment's code. The plugin's own variables (GPU, W&B) take precedence.
     */
    env: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/, "must be an UPPER_CASE variable name"), z.string().max(4_096)).default({}),
    /** GitHub login → co-author override for commit trailers. */
    authors: z.record(z.string().min(1), coAuthor).default({}),
  })
  .strict();
export type ResearchConfig = z.infer<typeof researchConfigSchema>;

export type ResearchParseResult =
  | {
      ok: true;
      config: ResearchConfig;
      /** Markdown after the frontmatter; given to the agent verbatim. */
      body: string;
      warnings: string[];
    }
  | { ok: false; errors: string[] };

const FRONTMATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export function parseResearchFile(text: string): ResearchParseResult {
  const match = FRONTMATTER.exec(text.replace(/^﻿/, ""));
  if (match === null) {
    return {
      ok: false,
      errors: [
        `${RESEARCH_FILE} must start with a YAML frontmatter block between two \`---\` lines.`,
      ],
    };
  }
  let raw: unknown;
  try {
    raw = parseYaml(match[1] ?? "");
  } catch (error) {
    return {
      ok: false,
      errors: [`frontmatter is not valid YAML: ${(error as Error).message}`],
    };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["frontmatter must be a YAML mapping."] };
  }
  const parsed = researchConfigSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((issue) => {
        const where = issue.path.length > 0 ? issue.path.join(".") : "frontmatter";
        return `${where}: ${issue.message}`;
      }),
    };
  }
  const config = parsed.data;
  const body = text.slice((match.index ?? 0) + match[0].length).trim();
  const warnings: string[] = [];
  const editable = new Set(config.editable);
  for (const path of config.protected) {
    if (editable.has(path)) {
      warnings.push(
        `\`${path}\` is listed in both editable and protected; protected wins.`,
      );
    }
  }
  if (body === "") {
    warnings.push(
      "the body is empty; describe the codebase, baselines and pitfalls for the agent.",
    );
  }
  if (!/\{config\}/.test(config.train_cmd)) {
    warnings.push(
      "train_cmd has no `{config}` placeholder; every run will use the same command line.",
    );
  }
  return { ok: true, config, body, warnings };
}
