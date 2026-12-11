import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../server.ts";
import { fakeGithub } from "./fake-github.ts";

// Two checkouts of baal: this machine (default) and an enrolled GPU box that sees the same physical card.
const project = {
  id: "proj_baal", name: "baal", kind: "standard" as const, gitRemoteUrl: null, createdAt: 0, updatedAt: 0,
  sources: [
    { id: "src_local", projectId: "proj_baal", hostId: "host_local", path: "/repo", isDefault: true, type: "local_path" as const, createdAt: 0, updatedAt: 0 },
    { id: "src_box", projectId: "proj_baal", hostId: "host_box", path: "/home/devuser/workspace/baal", isDefault: false, type: "local_path" as const, createdAt: 0, updatedAt: 0 },
  ],
};

function setup(labels: string[]) {
  const github = fakeGithub({ labels: new Set(["hypothesis", "approved", ...labels]) });
  const calls: { hostId: string; tool: string; args: string[]; cwd: string }[] = [];
  const spawned: { environment: { hostId: string } }[] = [];
  let threads = 0;
  const fake = createFakePluginHost({
    pluginId: "hypothesis",
    settings: { project: "proj_baal", baseBranch: "bb/hypothesis-setup" },
    sdk: {
      projects: { get: async () => project },
      hosts: { get: async ({ hostId }: { hostId: string }) => ({ id: hostId, name: hostId === "host_box" ? "gpu-docker" : "cachyos", status: "connected" }) },
      threadSections: { list: async () => [{ id: "s", name: "Experiments" }], create: async () => ({ id: "s" }) },
      threads: { spawn: async (args: never) => { spawned.push(args); return { id: `thr_${++threads}` }; }, updatePluginMetadata: async () => ({}) },
    } as never,
    experimental_callHostRpc: async ({ method, input, hostId }) => {
      if (method !== "exec") return { runs: {}, sizes: {} };
      const body = input as { tool: string; args: string[]; cwd: string };
      calls.push({ hostId, ...body });
      if (body.tool === "nvidia-smi") return { exitCode: 0, stdout: "0, GPU-same-card, NVIDIA GeForce RTX 5070 Ti\n", stderr: "", timedOut: false, notFound: false, truncated: false };
      return github.exec(input as never);
    },
  });
  return { ...fake, github, calls, spawned };
}

let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
  await dispose?.();
  dispose = undefined;
});

describe("experiments across machines", () => {
  it("runs-on sends the experiment to that machine's checkout", async () => {
    const { bb, harness, calls, spawned } = setup(["runs-on:gpu-docker"]);
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    const result = await harness.behavior.runCli(["claim", "7"]);
    expect(result.stdout).toMatch(/machine\s+gpu-docker · GPU 0 \(NVIDIA GeForce RTX 5070 Ti\) \(runs-on:gpu-docker\)/);
    expect(spawned[0]?.environment.hostId).toBe("host_box");
    // RESEARCH.md is read from the box's checkout, and the claim comment is posted from the box.
    expect(calls.find((call) => call.tool === "git" && call.args[0] === "show")).toMatchObject({ hostId: "host_box", cwd: "/home/devuser/workspace/baal" });
    expect(calls.find((call) => call.args[0] === "issue" && call.args[1] === "comment")?.hostId).toBe("host_box");
    const status = await harness.behavior.runCli(["machines"]);
    expect(status.stdout).toMatch(/gpu-docker\s+connected/);
    expect(status.stdout).toMatch(/GPU 0 .*#7/);
  });

  it("the card both machines see is used once", async () => {
    const { bb, harness, github } = setup([]);
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    expect((await harness.behavior.runCli(["claim", "7"])).exitCode).toBe(0);
    github.state.labels = new Set(["hypothesis", "approved"]);
    github.state.comments = [];
    const second = await harness.behavior.runCli(["claim", "8"]);
    expect(second.exitCode).not.toBe(0);
    expect(second.stderr).toMatch(/All 1 GPU\(s\) are busy/);
  });
});
