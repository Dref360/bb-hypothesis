import { createFakePluginHost, makePluginAgentConfigurationContext } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../server.ts";
import { fakeGithub } from "./fake-github.ts";

const project = {
  id: "proj_baal", name: "baal", kind: "standard" as const, gitRemoteUrl: null, createdAt: 0, updatedAt: 0,
  sources: [{ id: "src", projectId: "proj_baal", hostId: "host_gpu", path: "/repo", isDefault: true, type: "local_path" as const, createdAt: 0, updatedAt: 0 }],
};

function setup(overrides = {}) {
  const github = fakeGithub(overrides);
  const spawned: Record<string, unknown>[] = [];
  const stopped: string[] = [];
  const metadata = new Map<string, Record<string, unknown>>();
  const fake = createFakePluginHost({
    pluginId: "hypothesis",
    settings: { project: "proj_baal", baseBranch: "bb/hypothesis-setup" },
    sdk: {
      projects: { get: async () => project },
      threadSections: { list: async () => [], create: async ({ name }: { name: string }) => ({ id: "sec_exp", name }) },
      threads: {
        spawn: async (args: Record<string, unknown>) => {
          spawned.push(args);
          return { id: "thr_exp1" };
        },
        updatePluginMetadata: async ({ threadId, set }: { threadId: string; set: Record<string, unknown> }) => {
          metadata.set(threadId, { ...metadata.get(threadId), ...set });
          return metadata.get(threadId);
        },
        get: async () => ({ id: "thr_exp1", environmentId: "env_1" }),
        stop: async ({ threadId }: { threadId: string }) => {
          stopped.push(threadId);
          return { ok: true };
        },
      },
      environments: { get: async () => ({ id: "env_1", path: "/worktrees/exp1" }) },
    } as never,
    experimental_callHostRpc: async ({ method, input }) => {
      if (method === "sizes") return { sizes: Object.fromEntries((input as { paths: string[] }).paths.map((p) => [p, 10])) };
      return github.exec(input as never);
    },
  });
  return { ...fake, github, spawned, stopped, metadata };
}

let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
  await dispose?.();
  dispose = undefined;
});

describe("experiments", () => {
  it("claim --dry-run validates without touching GitHub or spawning", async () => {
    const { bb, harness, github, spawned } = setup();
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    const result = await harness.behavior.runCli(["claim", "7", "--dry-run"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/bb\/hypothesis-setup @ ba5e5ha123/);
    expect(result.stdout).toMatch(/machine\s+host_gpu · GPU 0 \(NVIDIA GeForce RTX 5070 Ti\)/);
    expect(result.stdout).toMatch(/budget\s+8h · seeds 3/);
    expect(github.state.comments).toEqual([]);
    expect(spawned).toEqual([]);
  });

  it("claim spawns a Claude Code worktree thread, and only that thread gets the tools", async () => {
    const { bb, harness, github, spawned, metadata } = setup();
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    const result = await harness.behavior.runCli(["claim", "#7"]);
    expect(result.stderr ?? "").toBe("");
    expect(result.stdout).toMatch(/Experiment thread: thr_exp1/);
    expect(github.state.labels.has("in-progress")).toBe(true);
    expect(spawned[0]).toMatchObject({
      projectId: "proj_baal",
      providerId: "claude-code",
      permissionMode: "auto",
      sectionId: "sec_exp",
      title: "#7 More MC iterations improve F1",
      environment: { type: "host", hostId: "host_gpu", workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "bb/hypothesis-setup" } } },
    });
    expect(String(spawned[0]?.prompt)).toContain("on GPU 0");
    expect(metadata.get("thr_exp1")).toMatchObject({ issue: 7, status: "running" });

    const experiment = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: { issue: 7 } }),
    );
    expect((experiment?.tools ?? []).map((tool: { name: string }) => tool.name)).toEqual(["hypothesis_spec", "hypothesis_run", "hypothesis_runs", "hypothesis_stop_run", "hypothesis_report"]);
    const other = await harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext());
    expect(other?.tools ?? []).toEqual([]);

    // A second claim of the same issue is refused locally.
    const again = await harness.behavior.runCli(["claim", "7"]);
    expect(again.exitCode).not.toBe(0);
    expect(again.stderr).toMatch(/already running in thread thr_exp1/);

    const status = await harness.behavior.runCli(["status"]);
    expect(status.stdout).toMatch(/#7\s+running\s+GPU 0\s+0m\/8h\s+0 active/);
  });

  it("hypothesis_report posts once from the thread's worktree; guards read kv, not thread metadata", async () => {
    const { bb, harness, github, metadata } = setup({ tracked: ["baal/metrics/mixin.py"] });
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.runCli(["claim", "7"]);
    // The agent rewrites its own thread metadata to drop the protected list.
    metadata.set("thr_exp1", { ...metadata.get("thr_exp1"), protected: [] });

    const spec = await harness.behavior.callAgentTool("hypothesis_spec", {}, { threadId: "thr_exp1" });
    expect(JSON.stringify(spec)).toContain("baal/metrics/**");

    const report = { verdict: "confirmed", result: "F1 up", reasoning: "bar met", runs: [] };
    const first = await harness.behavior.callAgentTool("hypothesis_report", report, { threadId: "thr_exp1" });
    expect(JSON.stringify(first)).toMatch(/eval-violation/);
    expect(github.state.labels.has("eval-violation")).toBe(true);
    expect(github.state.calls.filter((call) => call.args[0] === "commit").every((call) => call.cwd === "/worktrees/exp1")).toBe(true);

    const second = await harness.behavior.callAgentTool("hypothesis_report", report, { threadId: "thr_exp1" });
    expect(JSON.stringify(second)).toMatch(/Do not report again/);
    expect(github.state.comments.filter((comment) => comment.body.includes("bb-hypothesis:verdict"))).toHaveLength(1);
  });

  it("release unlabels, comments and stops the thread, freeing the GPU", async () => {
    const { bb, harness, github, stopped } = setup();
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.runCli(["claim", "7"]);
    const result = await harness.behavior.runCli(["release", "7", "--reason", "Testing."]);
    expect(result.exitCode).toBe(0);
    expect(stopped).toEqual(["thr_exp1"]);
    expect(github.state.labels.has("in-progress")).toBe(false);
    expect(github.state.comments.at(-1)?.body).toContain("Claim released.** Testing.");
    const status = await harness.behavior.runCli(["status"]);
    expect(status.stdout).toMatch(/No experiments yet/);
  });
});
