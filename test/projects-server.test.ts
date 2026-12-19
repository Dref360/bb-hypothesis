// Several research projects on one plugin: the board switches between them,
// and auto-claim serves all of them from the same GPUs.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../server.ts";
import type { ExecInput } from "../contract.ts";
import { fakeGithub, issueBody } from "./fake-github.ts";

const source = (projectId: string, path: string) => ({
  id: `src_${projectId}`, projectId, hostId: "host_gpu", path, isDefault: true, type: "local_path" as const, createdAt: 0, updatedAt: 0,
});
const projectRow = (id: string, name: string, sources: ReturnType<typeof source>[], kind = "standard") => ({
  id, name, kind, gitRemoteUrl: null, createdAt: 0, updatedAt: 0, sources,
});
// Both checkouts live on the same machine, so they share its one GPU.
const PROJECTS = [
  projectRow("proj_baal", "baal", [source("proj_baal", "/baal")]),
  projectRow("proj_vision", "vision", [source("proj_vision", "/vision")]),
  projectRow("proj_notes", "notes", [source("proj_notes", "/notes")]),
  projectRow("proj_empty", "empty", []),
  projectRow("proj_personal", "Personal", [source("proj_personal", "/home")], "personal"),
];

const approved = (number: number, createdAt: string) => ({
  number, title: `[H] Idea ${number}`, state: "OPEN", url: `https://github.com/x/y/issues/${number}`, author: { login: "janedoe" },
  body: issueBody(), updatedAt: "t1", createdAt, labels: [{ name: "hypothesis" }, { name: "approved" }],
});

function setup(settings: Record<string, string>) {
  // baal-org/baal's oldest approved issue is newer than org/vision's.
  const baal = fakeGithub({ listed: [approved(7, "2026-03-01T00:00:00Z")] as never });
  const vision = fakeGithub({ listed: [approved(3, "2026-01-15T00:00:00Z")] as never });
  const exec = (input: ExecInput) => {
    if (!input.cwd.startsWith("/vision")) return baal.exec(input);
    if (input.tool === "git" && input.args[0] === "remote") {
      return Promise.resolve({ exitCode: 0, stdout: "git@github.com:org/vision.git\n", stderr: "", timedOut: false, notFound: false, truncated: false });
    }
    return vision.exec(input);
  };
  let spawned = 0;
  const fake = createFakePluginHost({
    pluginId: "hypothesis",
    settings: { baseBranch: "main", machineModes: JSON.stringify({ host_gpu: "auto" }), ...settings },
    sdk: {
      projects: {
        get: async ({ projectId }: { projectId: string }) => {
          const project = PROJECTS.find((item) => item.id === projectId);
          if (project === undefined) throw new Error("not found");
          return project;
        },
        list: async () => PROJECTS,
      },
      threadSections: { list: async () => [{ id: "s", name: "Experiments" }], create: async () => ({ id: "s" }) },
      threads: {
        spawn: async () => ({ id: `thr_${++spawned}` }),
        updatePluginMetadata: async () => ({}),
        get: async ({ threadId }: { threadId: string }) => ({ id: threadId, environmentId: "env_1", status: "idle" }),
        archive: async () => ({ ok: true }),
        stop: async () => ({ ok: true }),
      },
      environments: { get: async () => ({ id: "env_1", path: "/wt" }), experimental_cleanup: async () => ({ ok: true }) },
    } as never,
    experimental_callHostRpc: async ({ method, input }) => {
      if (method === "runStatus") return { runs: {} };
      if (method === "sizes") return { sizes: {} };
      return exec(input as never);
    },
  });
  return { ...fake, baal, vision };
}

let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
  await dispose?.();
  dispose = undefined;
});

type BoardOut = { projectId: string | null; repo: string | null; gpus: { issue: number | null; repo: string | null }[]; cards: { issue: number; column: string }[] };

describe("several research projects", () => {
  it("auto-claim takes the oldest approved issue across projects, and every project stops on its own", async () => {
    const { bb, harness, baal, vision } = setup({ project: "proj_baal", projects: JSON.stringify(["proj_baal", "proj_vision"]) });
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);

    expect((await harness.behavior.runCli(["poll", "--dry-run"])).stdout).toBe("would claim org/vision#3");
    const result = await harness.behavior.runCli(["poll"]);
    // org/vision#3 was filed first and takes the shared GPU; baal then finds it busy.
    expect(result.stdout).toBe("claimed org/vision#3 → thr_1\nstopped baal-org/baal: All 1 GPU(s) are busy.");
    expect(vision.state.labels.has("in-progress")).toBe(true);
    expect(baal.state.labels.has("in-progress")).toBe(false);

    // --project limits the cycle to one project, with the single-project output.
    expect((await harness.behavior.runCli(["poll", "--project", "proj_baal"])).stdout).toBe("stopped: All 1 GPU(s) are busy.");
  });

  it("the auto-claim schedule covers every tracked project", async () => {
    const { bb, harness, vision } = setup({ project: "proj_baal", projects: JSON.stringify(["proj_vision"]) });
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.runSchedule("auto-claim");
    expect(vision.state.labels.has("in-progress")).toBe(true);
  });

  it("switching projects changes the board; a GPU held by another project shows whose it is", async () => {
    const { bb, harness } = setup({ project: "proj_baal" });
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);

    expect(await harness.behavior.callRpc("projects", {})).toEqual({
      active: "proj_baal",
      tracked: [{ id: "proj_baal", name: "baal" }],
      // Only standard projects with a checkout can be added.
      others: [{ id: "proj_vision", name: "vision" }, { id: "proj_notes", name: "notes" }],
    });
    const before = (await harness.behavior.callRpc("board", { refresh: false })) as BoardOut;
    expect(before).toMatchObject({ projectId: "proj_baal", repo: "baal-org/baal" });

    expect(await harness.behavior.callRpc("select_project", { projectId: "proj_vision" })).toEqual({ ok: true, message: "Showing vision." });
    expect(harness.inspection.experimental_rpcInvalidations.some((tags) => tags?.includes("projects"))).toBe(true);
    const projects = (await harness.behavior.callRpc("projects", {})) as { active: string; tracked: { id: string }[] };
    expect(projects.active).toBe("proj_vision");
    expect(projects.tracked.map((project) => project.id)).toEqual(["proj_baal", "proj_vision"]); // baal stays live
    const vision = (await harness.behavior.callRpc("board", { refresh: false })) as BoardOut;
    expect(vision).toMatchObject({ projectId: "proj_vision", repo: "org/vision" });

    await harness.behavior.callRpc("claim", { issue: 3, projectId: "proj_vision" });
    await harness.behavior.callRpc("select_project", { projectId: "proj_baal" });
    const baal = (await harness.behavior.callRpc("board", { refresh: false })) as BoardOut;
    expect(baal.gpus).toEqual([expect.objectContaining({ issue: 3, repo: "org/vision" })]);

    await expect(harness.behavior.callRpc("select_project", { projectId: "proj_empty" })).rejects.toThrow(/no local source folder/);
  });

  it("an action names its project, so it never lands on whichever project is active", async () => {
    const { bb, harness, baal, vision } = setup({ project: "proj_baal", projects: JSON.stringify(["proj_vision"]) });
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    vision.state.labels = new Set(["hypothesis"]);
    baal.state.labels = new Set(["hypothesis"]);
    await harness.behavior.callRpc("approve", { issue: 3, projectId: "proj_vision" });
    expect(vision.state.labels.has("approved")).toBe(true);
    expect(baal.state.labels.has("approved")).toBe(false);
  });

  it("forgetting the active project switches to the next one; the CLI lists and switches too", async () => {
    const { bb, harness } = setup({ project: "proj_baal", projects: JSON.stringify(["proj_baal", "proj_vision"]) });
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);

    expect((await harness.behavior.runCli(["projects"])).stdout).toBe(
      ["* proj_baal                baal                 0 running", "  proj_vision              vision               0 running"].join("\n"),
    );
    expect((await harness.behavior.runCli(["projects", "use", "proj_notes"])).stdout).toBe(
      "Active research project: notes (proj_notes). Other tracked projects stay live.",
    );
    expect(((await harness.behavior.callRpc("projects", {})) as { tracked: unknown[] }).tracked).toHaveLength(3);

    await harness.behavior.callRpc("forget_project", { projectId: "proj_notes" });
    expect(await harness.behavior.callRpc("projects", {})).toMatchObject({
      active: "proj_baal",
      tracked: [{ id: "proj_baal" }, { id: "proj_vision" }],
    });
    const removed = await harness.behavior.runCli(["projects", "remove", "proj_nope"]);
    expect(removed.exitCode).not.toBe(0);
  });
});
