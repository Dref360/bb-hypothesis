import { describe, expect, it } from "vitest";
import type { ExecInput, ExecOutput } from "../contract.ts";
import { ISSUE_TEMPLATE_PATH } from "../lib/issue.ts";
import { researchSkeleton, LABELS } from "../lib/templates.ts";
import { runDoctor, runInit, type RepoDeps } from "../lib/workspace.ts";

type Handler = (args: string[]) => Partial<ExecOutput> | undefined;

function ok(stdout = ""): Partial<ExecOutput> {
  return { exitCode: 0, stdout };
}

function fakeRepo(options: {
  files?: Record<string, string>;
  handlers?: Partial<Record<ExecInput["tool"], Handler>>;
  gpuSetting?: string;
}) {
  const files = new Map(Object.entries(options.files ?? {}));
  const calls: { tool: string; args: string[] }[] = [];
  const defaults: Record<ExecInput["tool"], Handler> = {
    git: (args) =>
      args[0] === "rev-parse"
        ? ok("/repo\n")
        : args[0] === "remote"
          ? ok("git@github.com:acme/badge-detection.git\n")
          : undefined,
    gh: (args) => {
      if (args[0] === "api") return ok("Dref360\n");
      if (args[0] === "repo") {
        return ok(JSON.stringify({ nameWithOwner: "acme/badge-detection", viewerPermission: "ADMIN", hasIssuesEnabled: true }));
      }
      if (args[0] === "label" && args[1] === "list") return ok(JSON.stringify(LABELS.map((l) => ({ name: l.name }))));
      if (args[0] === "label" && args[1] === "create") return ok();
      return undefined;
    },
    "nvidia-smi": () => ok("0, NVIDIA RTX 4090\n1, NVIDIA RTX 4090\n"),
  };
  const deps: RepoDeps = {
    target: { projectId: "proj_1", projectName: "badge-detection", hostId: "host_1", path: "/repo" },
    gpuSetting: options.gpuSetting ?? "",
    async exec(input) {
      calls.push({ tool: input.tool, args: input.args });
      const handler = options.handlers?.[input.tool] ?? defaults[input.tool];
      const result = handler(input.args) ?? { exitCode: 1, stderr: "unhandled" };
      return { exitCode: null, stdout: "", stderr: "", timedOut: false, notFound: false, truncated: false, ...result };
    },
    async readFile(path) {
      return files.get(path) ?? null;
    },
    async writeFile(path, content) {
      files.set(path, content);
    },
  };
  return { deps, files, calls };
}

const statusOf = (report: Awaited<ReturnType<typeof runDoctor>>, id: string) =>
  report.checks.find((check) => check.id === id)?.status;

describe("doctor", () => {
  it("is ready on a fully set-up repo", async () => {
    const { deps } = fakeRepo({
      files: {
        "RESEARCH.md": researchSkeleton("badge-detection").replace(/\n# How to run[\s\S]*/, "\nReal instructions.\n"),
        [ISSUE_TEMPLATE_PATH]: (await import("../lib/issue.ts")).issueTemplate(),
      },
    });
    const report = await runDoctor(deps);
    expect(report.checks.filter((check) => check.status !== "ok")).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.repo).toBe("acme/badge-detection");
    expect(report.gpus).toHaveLength(2);
  });

  it("fails on missing files and unauthenticated gh, and skips GitHub checks", async () => {
    const { deps } = fakeRepo({
      handlers: { gh: () => ({ exitCode: 4, stderr: "To get started with GitHub CLI, please run: gh auth login" }) },
    });
    const report = await runDoctor(deps);
    expect(report.ok).toBe(false);
    expect(statusOf(report, "gh")).toBe("fail");
    expect(statusOf(report, "access")).toBe("skip");
    expect(statusOf(report, "labels")).toBe("skip");
    expect(statusOf(report, "research")).toBe("fail");
    expect(statusOf(report, "template")).toBe("fail");
  });

  it("reports missing labels and a non-GitHub origin", async () => {
    const labels = fakeRepo({
      handlers: {
        gh: (args) =>
          args[0] === "api"
            ? ok("me")
            : args[0] === "repo"
              ? ok(JSON.stringify({ nameWithOwner: "acme/x", viewerPermission: "WRITE", hasIssuesEnabled: true }))
              : ok(JSON.stringify([{ name: "hypothesis" }])),
      },
    });
    const report = await runDoctor(labels.deps);
    expect(report.checks.find((check) => check.id === "labels")?.detail).toMatch(/missing: approved/);

    const gitlab = fakeRepo({
      handlers: { git: (args) => (args[0] === "remote" ? ok("https://gitlab.com/a/b.git") : ok("/repo")) },
    });
    expect(statusOf(await runDoctor(gitlab.deps), "git")).toBe("fail");
  });

  it("checks every sub-project, and fails an issue form whose Sub-project dropdown is out of date", async () => {
    const { issueTemplate } = await import("../lib/issue.ts");
    const sub = (project: string) => `---\ntrain_cmd: python {config}\neditable: [src/**]\nprotected: [eval.py]\nwandb_project: ${project}\n---\nNotes.`;
    const files = { "action_recognition/RESEARCH.md": sub("ar"), "pose_estimation/RESEARCH.md": sub("pose") };
    const git = (args: string[]) =>
      args[0] === "ls-files" ? ok(Object.keys(files).join("\n")) : args[0] === "rev-parse" ? ok("/repo\n") : ok("git@github.com:acme/research.git\n");
    const report = async (template: string) => runDoctor(fakeRepo({ files: { ...files, [ISSUE_TEMPLATE_PATH]: template }, handlers: { git } }).deps);

    const stale = await report(issueTemplate());
    expect(stale.checks.find((check) => check.id === "research")).toMatchObject({ status: "ok", detail: "valid; 2 sub-project(s): action_recognition, pose_estimation" });
    expect(stale.checks.find((check) => check.id === "template")).toMatchObject({ status: "fail", detail: expect.stringMatching(/has no Sub-project dropdown, but the repo has sub-projects \(action_recognition, pose_estimation\)/) });

    const behind = await report(issueTemplate(["action_recognition"]));
    expect(behind.checks.find((check) => check.id === "template")?.detail).toMatch(/dropdown lists action_recognition, but the RESEARCH\.md files define action_recognition, pose_estimation/);

    expect(statusOf(await report(issueTemplate(["action_recognition", "pose_estimation"])), "template")).toBe("ok");
  });

  it("uses the gpus setting and fails without GPUs", async () => {
    const pinned = await runDoctor(fakeRepo({ gpuSetting: "1" }).deps);
    expect(pinned.gpus).toEqual([{ index: 1, name: "NVIDIA RTX 4090", uuid: null }]);

    const none = await runDoctor(
      fakeRepo({ handlers: { "nvidia-smi": () => ({ exitCode: null, notFound: true }) } }).deps,
    );
    expect(statusOf(none, "gpus")).toBe("fail");
  });
});

describe("init", () => {
  it("creates both files and upserts every label", async () => {
    const { deps, files, calls } = fakeRepo({});
    const report = await runInit(deps, { force: false, skipLabels: false, dryRun: false });
    expect(report.ok).toBe(true);
    expect(files.get("RESEARCH.md")).toContain("wandb_project: badge-detection");
    expect(files.get(ISSUE_TEMPLATE_PATH)).toContain("name: Hypothesis");
    const created = calls.filter((call) => call.tool === "gh" && call.args[1] === "create").map((call) => call.args[2]);
    expect(created).toEqual(LABELS.map((label) => label.name));
  });

  it("never overwrites RESEARCH.md, and only overwrites the template with --force", async () => {
    const { deps, files } = fakeRepo({ files: { "RESEARCH.md": "mine", [ISSUE_TEMPLATE_PATH]: "old" } });
    await runInit(deps, { force: false, skipLabels: true, dryRun: false });
    expect(files.get("RESEARCH.md")).toBe("mine");
    expect(files.get(ISSUE_TEMPLATE_PATH)).toBe("old");
    await runInit(deps, { force: true, skipLabels: true, dryRun: false });
    expect(files.get("RESEARCH.md")).toBe("mine");
    expect(files.get(ISSUE_TEMPLATE_PATH)).toContain("name: Hypothesis");
  });

  it("writes nothing on a dry run", async () => {
    const { deps, files, calls } = fakeRepo({});
    const report = await runInit(deps, { force: false, skipLabels: false, dryRun: true });
    expect(files.size).toBe(0);
    expect(calls.some((call) => call.args[1] === "create")).toBe(false);
    expect(report.actions.filter((action) => action.kind === "file").map((action) => action.result)).toEqual(["created", "created"]);
  });

  it("reports a failed label without aborting", async () => {
    const { deps } = fakeRepo({
      handlers: { gh: (args) => (args[2] === "refuted" ? { exitCode: 1, stderr: "HTTP 403" } : ok()) },
    });
    const report = await runInit(deps, { force: false, skipLabels: false, dryRun: false });
    expect(report.ok).toBe(false);
    expect(report.actions.find((action) => action.kind === "label" && action.name === "refuted")).toMatchObject({ result: "failed", detail: "HTTP 403" });
  });
});
