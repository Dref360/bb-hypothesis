import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../server.ts";
import { quickstartPrompt, setupPrompt } from "../lib/setup.ts";
import { fakeGithub } from "./fake-github.ts";

const project = {
  id: "proj_baal", name: "baal", kind: "standard" as const, gitRemoteUrl: null, createdAt: 0, updatedAt: 0,
  sources: [{ id: "src", projectId: "proj_baal", hostId: "host_gpu", path: "/repo", isDefault: true, type: "local_path" as const, createdAt: 0, updatedAt: 0 }],
};

function setup() {
  const github = fakeGithub();
  const spawned: Record<string, unknown>[] = [];
  const archived = new Set<string>();
  const fake = createFakePluginHost({
    pluginId: "hypothesis",
    settings: { project: "proj_baal", model: "opus", permissionMode: "accept-edits" },
    sdk: {
      projects: { get: async () => project },
      threadSections: { list: async () => [{ id: "sec_exp", name: "Experiments" }], create: async () => ({ id: "sec_exp" }) },
      threads: {
        spawn: async (args: Record<string, unknown>) => {
          spawned.push(args);
          return { id: `thr_setup${spawned.length}` };
        },
        get: async ({ threadId }: { threadId: string }) => ({ id: threadId, archivedAt: archived.has(threadId) ? 1 : null, deletedAt: null }),
      },
    } as never,
    experimental_callHostRpc: async ({ input }) => github.exec(input as never),
  });
  return { ...fake, github, spawned, archived };
}

let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
  await dispose?.();
  dispose = undefined;
});

describe("setup thread", () => {
  it("starts an agent in the project's main checkout, reopens it, and starts a new one once it is archived", async () => {
    const { bb, harness, spawned, archived } = setup();
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);

    const first = await harness.behavior.callRpc("start_setup", { projectId: "proj_baal" });
    expect(first).toEqual({ ok: true, message: "Started setup for baal.", threadId: "thr_setup1", reused: false });
    expect(spawned[0]).toMatchObject({
      projectId: "proj_baal",
      environment: { type: "host", hostId: "host_gpu", workspace: { type: "unmanaged", path: "/repo" } },
      providerId: "claude-code",
      model: "opus",
      permissionMode: "accept-edits",
      title: "Set up bb Hypothesis: baal",
      sectionId: "sec_exp",
    });
    expect(spawned[0]!.pluginMetadata).toBeUndefined(); // not an experiment: no experiment tools, no claim record

    // A second click opens the same thread.
    const again = await harness.behavior.callRpc("start_setup", {});
    expect(again).toMatchObject({ threadId: "thr_setup1", reused: true });
    expect(spawned).toHaveLength(1);

    archived.add("thr_setup1");
    const fresh = await harness.behavior.callRpc("start_setup", {});
    expect(fresh).toMatchObject({ threadId: "thr_setup2", reused: false });
  });
});

describe("quick start", () => {
  it("starts its own thread, separate from the setup thread", async () => {
    const { bb, harness, spawned } = setup();
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.callRpc("start_setup", {});
    const quick = await harness.behavior.callRpc("start_quickstart", {});
    expect(quick).toEqual({ ok: true, message: "Started Quick Start for baal.", threadId: "thr_setup2", reused: false });
    expect(spawned[1]).toMatchObject({ title: "Quick Start: first hypotheses for baal", environment: { workspace: { type: "unmanaged", path: "/repo" } } });
    expect(String(spawned[1]!.prompt)).toContain("bb hypothesis new --project proj_baal --dry-run");
    expect(await harness.behavior.callRpc("start_quickstart", {})).toMatchObject({ threadId: "thr_setup2", reused: true });
  });

  it("brief: checks readiness first, proposes cheap hypotheses, files only the picked ones", () => {
    const prompt = quickstartPrompt({ projectId: "proj_baal", projectName: "baal", path: "/repo" });
    expect(prompt).toContain("bb hypothesis doctor --project proj_baal");
    expect(prompt).toContain("bb hypothesis ledger --project proj_baal --all");
    expect(prompt).toMatch(/reproducibility check/);
    expect(prompt).toMatch(/File only the hypotheses the user picked/);
    expect(prompt).toMatch(/Add the `approved` label or claim an issue only when the user says so/);
    expect(prompt).toMatch(/Do not commit/);
  });
});

describe("bb hypothesis new", () => {
  const fields = ["--title", "Baseline reproduces", "--hypothesis", "The default config reaches 0.91 F1", "--metric", "macro F1 on val", "--success-bar", "mean of 3 seeds within ±0.01 of 0.91"];

  it("prints the issue on --dry-run, then files it like the board form", async () => {
    const { bb, harness, github } = setup();
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    const dry = await harness.behavior.runCli(["new", ...fields, "--budget", "2", "--notes", "Proposed by Quick Start", "--dry-run"]);
    expect(dry.exitCode).toBe(0);
    expect(dry.stdout).toMatch(/^Dry run: nothing filed\.\n\n\[H\] Baseline reproduces/);
    expect(dry.stdout).toMatch(/### Budget[^\n]*\n\n2/);
    expect(github.state.created).toEqual([]);

    const filed = await harness.behavior.runCli(["new", ...fields, "--json"]);
    expect(JSON.parse(filed.stdout)).toMatchObject({ dryRun: false, issue: 401, title: "[H] Baseline reproduces" });
    expect(github.state.created[0]).toMatchObject({ title: "[H] Baseline reproduces", labels: ["hypothesis"] });
    expect(github.state.created[0]!.body).toMatch(/### Success bar\n\nmean of 3 seeds/);
  });

  it("names every missing or bad field", async () => {
    const { bb, harness, github } = setup();
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    const missing = await harness.behavior.runCli(["new", "--title", "Baseline reproduces"]);
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr).toMatch(/--hypothesis: required; --metric: required; --success-bar: required/);
    const bad = await harness.behavior.runCli(["new", ...fields, "--budget", "lots"]);
    expect(bad.stderr).toMatch(/--budget must be a number/);
    expect(github.state.created).toEqual([]);
  });
});

describe("setup brief", () => {
  const prompt = setupPrompt({ projectId: "proj_baal", projectName: "baal", path: "/repo" });

  it("targets the project in every command", () => {
    for (const command of ["doctor", "init", "check"]) expect(prompt).toContain(`bb hypothesis ${command} --project proj_baal`);
    expect(prompt).toContain("bb hypothesis init --project proj_baal --force"); // sub-project dropdown
  });

  it("lets the agent ask the user, and keeps the human steps human", () => {
    expect(prompt).toMatch(/Ask the user/);
    expect(prompt).toMatch(/question tool/);
    expect(prompt).toMatch(/Do not commit/);
    expect(prompt).toMatch(/do not add the `approved` label/);
    expect(prompt).toMatch(/Do not start training runs/);
  });
});
