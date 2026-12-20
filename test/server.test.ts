import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../server.ts";
import { issueTemplate, ISSUE_TEMPLATE_PATH } from "../lib/issue.ts";
import { LABELS, researchSkeleton } from "../lib/templates.ts";

const project = {
  id: "proj_badge",
  name: "badge-detection",
  kind: "standard" as const,
  gitRemoteUrl: null,
  createdAt: 0,
  updatedAt: 0,
  sources: [
    { id: "src_1", projectId: "proj_badge", hostId: "host_gpu", path: "/repo", isDefault: true, type: "local_path" as const, createdAt: 0, updatedAt: 0 },
  ],
};

function gh(args: string[]) {
  if (args[0] === "api") return { exitCode: 0, stdout: "Dref360\n" };
  if (args[0] === "repo") return { exitCode: 0, stdout: JSON.stringify({ nameWithOwner: "acme/badge-detection", viewerPermission: "ADMIN", hasIssuesEnabled: true }) };
  if (args[0] === "label") return { exitCode: 0, stdout: JSON.stringify(LABELS.map((l) => ({ name: l.name }))) };
  return { exitCode: 1, stderr: "unexpected" };
}

function setup(settings: Record<string, string>, files: Record<string, string> = {}) {
  const disk = new Map(Object.entries(files));
  const hostCalls: { hostId: string; input: { tool: string; args: string[]; cwd: string } }[] = [];
  const fake = createFakePluginHost({
    pluginId: "hypothesis",
    settings,
    sdk: {
      projects: { get: async ({ projectId }: { projectId: string }) => {
        if (projectId !== project.id) throw new Error("not found");
        return project;
      } },
      hosts: { pathsExist: async ({ paths }: { paths: string[] }) => ({ existence: Object.fromEntries(paths.map((p) => [p, disk.has(p)])) }) },
      files: {
        read: async ({ path }: { path: string }) => ({ content: disk.get(path) ?? "", contentEncoding: "utf8", path, sha256: "x", sizeBytes: 1 }),
        write: async ({ path, content }: { path: string; content: string }) => {
          disk.set(path, content);
          return { path, sha256: "x", sizeBytes: content.length };
        },
      },
    } as never,
    experimental_callHostRpc: async ({ input, hostId }) => {
      const call = input as { tool: string; args: string[]; cwd: string };
      hostCalls.push({ hostId, input: call });
      const base = { exitCode: null, stdout: "", stderr: "", timedOut: false, notFound: false, truncated: false };
      if (call.tool === "git") return { ...base, exitCode: 0, stdout: call.args[0] === "remote" ? "git@github.com:acme/badge-detection.git\n" : "/repo\n" };
      if (call.tool === "gh") return { ...base, ...gh(call.args) };
      return { ...base, exitCode: 0, stdout: "0, NVIDIA RTX 4090\n" };
    },
  });
  return { ...fake, disk, hostCalls };
}

let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
  await dispose?.();
  dispose = undefined;
});

describe("server", () => {
  it("asks for configuration without a project, and the CLI says how to set it", async () => {
    const { bb, harness } = setup({});
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    expect(harness.inspection.needsConfigurationMessages[0]).toMatch(/project picker.*projects use <project-id>/);
    const result = await harness.behavior.runCli(["doctor", "--json"], { projectId: "proj_badge" });
    expect(result.exitCode).not.toBe(0);
    expect(JSON.parse(result.stdout ?? "{}")).toMatchObject({ ok: false, error: { code: "not_configured" } });
    expect(result.stderr).toMatch(/projects use proj_badge/);

    // The personal project (or any unknown one) is never suggested.
    const personal = await harness.behavior.runCli(["doctor"], { projectId: "proj_personal" });
    expect(personal.stderr).toMatch(/projects use <project-id>, or pass --project/);
  });

  it("init writes into the project's default source on its host", async () => {
    const { bb, harness, disk, hostCalls } = setup({ project: "proj_badge" });
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    expect(harness.inspection.needsConfigurationMessages).toEqual([]);
    const result = await harness.behavior.runCli(["init"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/Initialized github.com\/acme\/badge-detection/);
    expect([...disk.keys()].sort()).toEqual([`/repo/${ISSUE_TEMPLATE_PATH}`, "/repo/RESEARCH.md"]);
    expect(hostCalls.every((call) => call.hostId === "host_gpu" && call.input.cwd === "/repo")).toBe(true);
  });

  it("doctor and check pass on a ready repo", async () => {
    const { bb, harness } = setup(
      { project: "proj_badge" },
      {
        "/repo/RESEARCH.md": researchSkeleton("badge-detection"),
        [`/repo/${ISSUE_TEMPLATE_PATH}`]: issueTemplate(),
      },
    );
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    const doctor = await harness.behavior.runCli(["doctor"]);
    expect(doctor.stdout).toMatch(/Ready\./);
    expect(doctor.exitCode).toBe(0);
    const check = await harness.behavior.runCli(["check"]);
    expect(check.exitCode).toBe(0);
    expect(check.stdout).toMatch(/default_budget_hours\s+48/);
  });

  it("rejects a malformed gpus setting", async () => {
    const { bb, harness } = setup({ project: "proj_badge" });
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await expect(harness.behavior.setSettings({ gpus: "gpu0" })).rejects.toThrow(/device indices/);
    await harness.behavior.setSettings({ gpus: "0, 1" });
  });
});
