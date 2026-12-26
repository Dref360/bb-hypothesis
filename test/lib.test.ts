import { describe, expect, it } from "vitest";
import { FIELD, issueBodyFrom, issueTemplate, parseIssueBody, templateSubprojects } from "../lib/issue.ts";
import { parseGithubRemote, parseGpuSetting, parseNvidiaSmi } from "../lib/parse.ts";
import { resolveProfiles } from "../lib/profiles.ts";
import { researchSkeleton } from "../lib/templates.ts";
import { parse as parseYaml } from "yaml";

const single = (text: string) => resolveProfiles([{ path: "RESEARCH.md", text }]);

describe("RESEARCH.md", () => {
  it("accepts the skeleton init writes, with defaults filled in", () => {
    const result = single(researchSkeleton("badge-detection"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.profiles[0]).toMatchObject({ defaultBudgetHours: 48, seeds: 3, wandbProject: "badge-detection" });
    expect(result.profiles[0]?.body).toContain("# How to run experiments");
  });

  it("requires frontmatter", () => {
    expect(single("# just prose\n").ok).toBe(false);
  });

  it("reports every missing field and unknown keys", () => {
    const result = single("---\ntrain_cmd: x\nbudget: 3\n---\nbody");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const text = result.errors.join("\n");
    expect(text).toMatch(/editable/);
    expect(text).toMatch(/protected/);
    expect(text).toMatch(/budget/);
  });

  it("warns when a glob is both editable and protected, and on an empty body", () => {
    const result = single("---\ntrain_cmd: t {config}\neval_cmd: e\neditable: [a/**, eval.py]\nprotected: [eval.py]\nwandb_project: p\n---\n");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings.join(" ")).toMatch(/both editable and protected/);
    expect(result.warnings.join(" ")).toMatch(/body is empty/);
  });

  it("accepts a repo whose training run evaluates as it goes", () => {
    const result = single("---\ntrain_cmd: t {config}\neditable: [a]\nprotected: [b]\nwandb_project: p\n---\nx");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.profiles[0]?.commands).toEqual({ train: "t {config}" });
  });

  it("accepts run env and rejects bad variable names", () => {
    const base = "---\ntrain_cmd: t\neditable: [a]\nprotected: [b]\nwandb_project: p\n";
    const ok = single(`${base}env:\n  PYTHONPATH: "{worktree}"\n---\nx`);
    expect(ok.ok && ok.profiles[0]?.env).toEqual({ PYTHONPATH: "{worktree}" });
    expect(single(`${base}env:\n  pythonpath: x\n---\nx`).ok).toBe(false);
  });

  it("validates co-author overrides", () => {
    expect(single("---\ntrain_cmd: t\neval_cmd: e\neditable: [a]\nprotected: [b]\nwandb_project: p\nauthors:\n  jane: jane@example.com\n---\nx").ok).toBe(false);
    expect(single("---\ntrain_cmd: t\neval_cmd: e\neditable: [a]\nprotected: [b]\nwandb_project: p\nauthors:\n  jane: Jane Doe <jane@example.com>\n---\nx").ok).toBe(true);
  });
});

describe("issue form", () => {
  it("is valid YAML whose labels match the parser's fields", () => {
    const form = parseYaml(issueTemplate()) as { labels: string[]; body: { attributes: { label?: string } }[] };
    expect(form.labels).toEqual(["hypothesis"]);
    const labels = form.body.map((item) => item.attributes.label).filter(Boolean);
    // Without sub-projects there is no Sub-project dropdown.
    expect(labels).toEqual(Object.values(FIELD).filter((label) => label !== FIELD.subproject));
    expect(templateSubprojects(issueTemplate())).toBeNull();
  });

  it("starts with a required Sub-project dropdown when the repo has sub-projects", () => {
    const template = issueTemplate(["action_recognition", "pose"]);
    const form = parseYaml(template) as { body: { type: string; id?: string; attributes: { label?: string; options?: string[] }; validations?: { required: boolean } }[] };
    const first = form.body.find((item) => item.type !== "markdown");
    expect(first).toMatchObject({ type: "dropdown", id: "subproject", attributes: { label: FIELD.subproject, options: ["action_recognition", "pose"] }, validations: { required: true } });
    expect(templateSubprojects(template)).toEqual(["action_recognition", "pose"]);
  });

  it("reads the sub-project and GPUs back from a rendered issue", () => {
    const spec = { subproject: "pose", hypothesis: "h", metric: "m", successBar: "b", baseline: null, budgetHours: null, gpus: 4, notes: null };
    expect(parseIssueBody(issueBodyFrom(spec))).toEqual({ ok: true, spec });
    expect(parseIssueBody(issueBodyFrom({ ...spec, gpus: null })).ok).toBe(true);
    const bad = issueBodyFrom(spec).replace("### GPUs\n\n4", "### GPUs\n\nfour");
    expect(parseIssueBody(bad).ok).toBe(false);
  });

  const body = [
    `### ${FIELD.hypothesis}`, "", "Mosaic helps occluded badges.", "",
    `### ${FIELD.metric}`, "", "mAP@0.5 on val/occluded", "",
    `### ${FIELD.successBar}`, "", ">= +1.5 pts, mean of 3 seeds", "",
    `### ${FIELD.baseline}`, "", "_No response_", "",
    `### ${FIELD.budgetHours}`, "", "24h", "",
    `### ${FIELD.notes}`, "", "_No response_",
  ].join("\n");

  it("parses a GitHub-rendered issue body", () => {
    const result = parseIssueBody(body);
    expect(result).toEqual({
      ok: true,
      spec: {
        subproject: null,
        hypothesis: "Mosaic helps occluded badges.",
        metric: "mAP@0.5 on val/occluded",
        successBar: ">= +1.5 pts, mean of 3 seeds",
        baseline: null,
        budgetHours: 24,
        gpus: null,
        notes: null,
      },
    });
  });

  it("rejects a missing success bar and a bad budget", () => {
    const broken = body
      .replace(">= +1.5 pts, mean of 3 seeds", "_No response_")
      .replace("24h", "lots");
    const result = parseIssueBody(broken);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toHaveLength(2);
  });
});

describe("parsers", () => {
  it("parses the gpus setting", () => {
    expect(parseGpuSetting("")).toBeNull();
    expect(parseGpuSetting(" 0, 2 ")).toEqual([0, 2]);
    expect(typeof parseGpuSetting("0,0")).toBe("string");
    expect(typeof parseGpuSetting("gpu0")).toBe("string");
  });

  it("parses nvidia-smi csv", () => {
    expect(parseNvidiaSmi("0, NVIDIA RTX 4090\n1, NVIDIA RTX 4090\n")).toEqual([
      { index: 0, name: "NVIDIA RTX 4090", uuid: null },
      { index: 1, name: "NVIDIA RTX 4090", uuid: null },
    ]);
    expect(parseNvidiaSmi("0, GPU-5f3a-11, NVIDIA GeForce RTX 5070 Ti\n")).toEqual([
      { index: 0, name: "NVIDIA GeForce RTX 5070 Ti", uuid: "GPU-5f3a-11" },
    ]);
  });

  it("parses GitHub remotes", () => {
    expect(parseGithubRemote("git@github.com:acme/badge-detection.git")).toBe("acme/badge-detection");
    expect(parseGithubRemote("https://github.com/acme/badge.detection")).toBe("acme/badge.detection");
    expect(parseGithubRemote("ssh://git@github.com/acme/x.git")).toBe("acme/x");
    expect(parseGithubRemote("https://gitlab.com/acme/x.git")).toBeNull();
  });
});
