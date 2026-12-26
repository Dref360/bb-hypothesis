// The hypothesis issue form and the parser for the issue bodies it produces.
// GitHub renders each form field as `### <label>` followed by the answer, and
// writes `_No response_` for an empty optional field.
import { DEFAULT_BUDGET_HOURS } from "./research.ts";

export const ISSUE_TEMPLATE_PATH = ".github/ISSUE_TEMPLATE/hypothesis.yml";
/** Most GPUs one experiment can ask for, whatever the plugin setting says. */
export const MAX_GPUS_FIELD = 64;

/** Field labels: the template and the parser must agree on these. */
export const FIELD = {
  subproject: "Sub-project",
  hypothesis: "Hypothesis",
  metric: "Metric and slice",
  successBar: "Success bar",
  baseline: "Baseline",
  budgetHours: "Budget (experiment-hours)",
  gpus: "GPUs",
  notes: "Notes",
} as const;

export interface HypothesisSpec {
  /** The profile to run with; null in a repo with a single RESEARCH.md. */
  subproject: string | null;
  hypothesis: string;
  metric: string;
  successBar: string;
  baseline: string | null;
  /** null when the issue leaves it blank: use RESEARCH.md's default. */
  budgetHours: number | null;
  /** GPUs the experiment holds; null means 1. */
  gpus: number | null;
  notes: string | null;
}

export type IssueParseResult =
  | { ok: true; spec: HypothesisSpec }
  | { ok: false; errors: string[] };

const NO_RESPONSE = "_No response_";

function sections(body: string): Map<string, string> {
  const out = new Map<string, string>();
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  let current: string | null = null;
  let buffer: string[] = [];
  const flush = () => {
    if (current !== null) out.set(current, buffer.join("\n").trim());
  };
  for (const line of lines) {
    const heading = /^###\s+(.+?)\s*$/.exec(line);
    if (heading !== null) {
      flush();
      current = heading[1] ?? null;
      buffer = [];
    } else if (current !== null) {
      buffer.push(line);
    }
  }
  flush();
  return out;
}

export function parseIssueBody(body: string): IssueParseResult {
  const map = sections(body);
  const value = (label: string): string | null => {
    const text = map.get(label);
    return text === undefined || text === "" || text === NO_RESPONSE
      ? null
      : text;
  };
  const errors: string[] = [];
  const required = (label: string): string => {
    const text = value(label);
    if (text === null) errors.push(`required field "${label}" is missing or empty.`);
    return text ?? "";
  };
  const hypothesis = required(FIELD.hypothesis);
  const metric = required(FIELD.metric);
  const successBar = required(FIELD.successBar);
  let budgetHours: number | null = null;
  const budgetText = value(FIELD.budgetHours);
  if (budgetText !== null) {
    const parsed = Number(budgetText.replace(/h(ours?)?$/i, "").trim());
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1_000) {
      errors.push(
        `"${FIELD.budgetHours}" must be a number of hours between 0 and 1000, got "${budgetText}".`,
      );
    } else {
      budgetHours = parsed;
    }
  }
  let gpus: number | null = null;
  const gpusText = value(FIELD.gpus);
  if (gpusText !== null) {
    const parsed = Number(gpusText.trim());
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_GPUS_FIELD) {
      errors.push(`"${FIELD.gpus}" must be a whole number of GPUs between 1 and ${MAX_GPUS_FIELD}, got "${gpusText}".`);
    } else {
      gpus = parsed;
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    spec: {
      subproject: value(FIELD.subproject)?.split("\n")[0]?.trim() ?? null,
      hypothesis,
      metric,
      successBar,
      baseline: value(FIELD.baseline),
      budgetHours,
      gpus,
      notes: value(FIELD.notes),
    },
  };
}

/** An issue body in the shape GitHub renders the form, so parseIssueBody reads it back. */
export function issueBodyFrom(spec: HypothesisSpec): string {
  const field = (label: string, value: string | null) => `### ${label}\n\n${value?.trim() ? value.trim() : NO_RESPONSE}`;
  return [
    ...(spec.subproject ? [field(FIELD.subproject, spec.subproject)] : []),
    field(FIELD.hypothesis, spec.hypothesis),
    field(FIELD.metric, spec.metric),
    field(FIELD.successBar, spec.successBar),
    field(FIELD.baseline, spec.baseline),
    field(FIELD.budgetHours, spec.budgetHours === null ? null : String(spec.budgetHours)),
    ...(spec.gpus !== null ? [field(FIELD.gpus, String(spec.gpus))] : []),
    field(FIELD.notes, spec.notes),
  ].join("\n\n");
}

/** Options the template's Sub-project dropdown lists, when the repo has sub-projects. */
export function templateSubprojects(template: string): string[] | null {
  const block = /- type: dropdown\n\s+id: subproject\n[\s\S]*?options:\n((?:\s+- .*\n?)+)/.exec(template);
  if (block === null) return null;
  return (block[1] ?? "")
    .split("\n")
    .map((line) => /^\s+- (.*)$/.exec(line)?.[1]?.trim().replace(/^"(.*)"$/, "$1") ?? "")
    .filter(Boolean);
}

/**
 * GitHub issue form (YAML). Labels it with `hypothesis` on creation. With
 * sub-projects, the first field is a required dropdown of their names: GitHub
 * forms are static, so `init --force` regenerates it when sub-projects change.
 */
export function issueTemplate(subprojects: readonly string[] = []): string {
  const dropdown =
    subprojects.length === 0
      ? ""
      : `  - type: dropdown
    id: subproject
    attributes:
      label: ${FIELD.subproject}
      description: The sub-project this hypothesis runs in. Its RESEARCH.md decides the commands, paths and environment.
      options:
${subprojects.map((name) => `        - ${JSON.stringify(name)}`).join("\n")}
    validations:
      required: true
`;
  return `name: Hypothesis
description: Pre-register a hypothesis for the experiment agent to test.
title: "[H] "
labels: ["hypothesis"]
body:
  - type: markdown
    attributes:
      value: |
        State the claim and the bar **before** any run. The agent claims this issue only after it gets the \`approved\` label.
        Edits to the success bar after the agent claims the issue are flagged in the verdict.
        Search closed issues first: the idea may already have a verdict.
${dropdown}  - type: textarea
    id: hypothesis
    attributes:
      label: ${FIELD.hypothesis}
      description: One falsifiable claim. What change, and what effect do you expect?
      placeholder: Mosaic augmentation improves detection of partially occluded badges.
    validations:
      required: true
  - type: input
    id: metric
    attributes:
      label: ${FIELD.metric}
      description: The metric, and the evaluation slice it is measured on.
      placeholder: mAP@0.5 on val/occluded
    validations:
      required: true
  - type: textarea
    id: success_bar
    attributes:
      label: ${FIELD.successBar}
      description: The result that counts as confirmed. Include the comparison and the number of seeds.
      placeholder: ">= +1.5 pts over the baseline, mean of 3 seeds, every seed above baseline"
    validations:
      required: true
  - type: input
    id: baseline
    attributes:
      label: ${FIELD.baseline}
      description: Optional. The run, branch or config to compare against. Defaults to the main branch's default config.
    validations:
      required: false
  - type: input
    id: budget_hours
    attributes:
      label: ${FIELD.budgetHours}
      description: Optional. Total GPU-hours allowed across all runs (a run on 2 GPUs for 1 hour counts 2). Defaults to RESEARCH.md's default_budget_hours (${DEFAULT_BUDGET_HOURS}).
      placeholder: "${DEFAULT_BUDGET_HOURS}"
    validations:
      required: false
  - type: input
    id: gpus
    attributes:
      label: ${FIELD.gpus}
      description: Optional. GPUs the experiment holds, all on one machine (default 1). Runs share them, and wait in a queue when they are all busy.
      placeholder: "1"
    validations:
      required: false
  - type: textarea
    id: notes
    attributes:
      label: ${FIELD.notes}
      description: Optional. Pointers, prior issues, things the agent should not try.
    validations:
      required: false
`;
}
