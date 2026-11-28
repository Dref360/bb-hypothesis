import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../server.ts";
import { fakeGithub } from "./fake-github.ts";

const RESEARCH_WITH_SETUP = `---
train_cmd: "{env}/bin/python {config}"
setup:
  - uv venv {env} --allow-existing
  - uv pip install --python {env}/bin/python -e .
editable: [experiments/**]
protected: [baal/metrics/**]
wandb_project: baal
env:
  PYTHONPATH: "{worktree}"
---
Body.
`;

const project = {
  id: "proj_baal", name: "baal", kind: "standard" as const, gitRemoteUrl: null, createdAt: 0, updatedAt: 0,
  sources: [{ id: "src", projectId: "proj_baal", hostId: "host_gpu", path: "/repo", isDefault: true, type: "local_path" as const, createdAt: 0, updatedAt: 0 }],
};

function setup(settings: Record<string, string>, gpus = "0,1") {
  const github = fakeGithub();
  const inner = github.exec;
  const exec: typeof inner = async (input) =>
    input.tool === "git" && input.args[0] === "show"
      ? { exitCode: 0, stdout: RESEARCH_WITH_SETUP, stderr: "", timedOut: false, notFound: false, truncated: false }
      : inner(input);
  const runs = new Map<string, { state: "running" | "exited"; exitCode: number | null; startedAt: number; endedAt: number | null }>();
  const started: { runId: string; argv: string[]; cwd: string; env: Record<string, string> }[] = [];
  let threads = 0;
  const fake = createFakePluginHost({
    pluginId: "hypothesis",
    settings: { project: "proj_baal", baseBranch: "main", gpus, ...settings },
    sdk: {
      projects: { get: async () => project },
      threadSections: { list: async () => [{ id: "s", name: "Experiments" }], create: async () => ({ id: "s" }) },
      threads: {
        spawn: async () => ({ id: `thr_${++threads}` }),
        updatePluginMetadata: async () => ({}),
        get: async ({ threadId }: { threadId: string }) => ({ id: threadId, environmentId: `env_${threadId}` }),
        send: async () => ({ ok: true, delivery: "sent", messageSequence: 1 }),
      },
      environments: { get: async ({ environmentId }: { environmentId: string }) => ({ id: environmentId, path: `/wt/${environmentId.slice(4)}` }) },
    } as never,
    experimental_callHostRpc: async ({ method, input }) => {
      const body = input as Record<string, unknown>;
      if (method === "runStart") {
        started.push(body as never);
        runs.set(body.runId as string, { state: "running", exitCode: null, startedAt: Date.now(), endedAt: null });
        return { pid: 1, startedAt: Date.now() };
      }
      if (method === "runStatus") {
        return { runs: Object.fromEntries((body.runIds as string[]).map((id) => [id, runs.has(id) ? { ...runs.get(id), pid: 1, logTail: "boom\n" } : null])) };
      }
      if (method === "runKill") return { killed: [] };
      if (method === "sizes") return { sizes: {} };
      return exec(input as never);
    },
  });
  /** Finishes every running setup step with this exit code. */
  const finishSetup = (exitCode = 0) => {
    for (const [id, run] of runs) if (id.includes("env") && run.state === "running") runs.set(id, { ...run, state: "exited", exitCode, endedAt: Date.now() });
  };
  return { ...fake, github, started, finishSetup };
}

let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
  await dispose?.();
  dispose = undefined;
});

const text = (value: unknown) => JSON.stringify(value);
const runArgs = { name: "s0", args: ["experiments/mlp.py", "--seed", "0"] };

describe("shared environment", () => {
  it("is built once in the main checkout and reused by every experiment, outside the budget", async () => {
    const { bb, harness, github, started, finishSetup } = setup({});
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.runCli(["claim", "7"]);
    github.state.labels = new Set(["hypothesis", "approved"]);
    github.state.comments = [];
    await harness.behavior.runCli(["claim", "7"]).catch(() => undefined);

    const first = await harness.behavior.callAgentTool("hypothesis_run", runArgs, { threadId: "thr_1" });
    expect(text(first)).toMatch(/building, step 1\/2: uv venv \/repo\/.venv --allow-existing/);
    expect(started[0]).toMatchObject({ cwd: "/repo", argv: ["uv", "venv", "/repo/.venv", "--allow-existing"] });

    finishSetup();
    await harness.behavior.runSchedule("budget-monitor"); // advances to step 2 without the agent
    expect(started[1]?.argv).toEqual(["uv", "pip", "install", "--python", "/repo/.venv/bin/python", "-e", "."]);
    finishSetup();

    const second = await harness.behavior.callAgentTool("hypothesis_run", runArgs, { threadId: "thr_1" });
    expect(text(second)).toMatch(/Started i7-001-s0/);
    expect(started[2]).toMatchObject({
      cwd: "/wt/thr_1",
      argv: ["/repo/.venv/bin/python", "experiments/mlp.py", "--seed", "0"],
      env: { PYTHONPATH: "/wt/thr_1" },
    });

    const status = await harness.behavior.runCli(["status"]);
    expect(status.stdout).toMatch(/0m\/8h\s+1 active/); // setup time is not charged
    const envCli = await harness.behavior.runCli(["env"]);
    expect(envCli.stdout).toMatch(/shared environment at \/repo\/.venv: ready/);
  });

  it("a failed shared build needs a human rebuild", async () => {
    const { bb, harness, started, finishSetup } = setup({});
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.runCli(["claim", "7"]);
    await harness.behavior.callAgentTool("hypothesis_run", runArgs, { threadId: "thr_1" });
    finishSetup(1);
    const failed = await harness.behavior.callAgentTool("hypothesis_run", runArgs, { threadId: "thr_1" });
    expect(text(failed)).toMatch(/FAILED.*exit 1.*boom.*bb hypothesis env --rebuild/s);
    const envCli = await harness.behavior.runCli(["env"]);
    expect(envCli.exitCode).toBe(1);
    await harness.behavior.runCli(["env", "--rebuild"]);
    expect(started.filter((run) => run.argv[1] === "venv")).toHaveLength(2);
  });
});

describe("per-worktree environment", () => {
  it("builds inside each experiment's worktree and retries a failed build", async () => {
    const { bb, harness, started, finishSetup } = setup({ envMode: "per-worktree" });
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.runCli(["claim", "7"]);
    const first = await harness.behavior.callAgentTool("hypothesis_run", runArgs, { threadId: "thr_1" });
    expect(text(first)).toMatch(/per-worktree environment at \/wt\/thr_1\/.venv: building/);
    expect(started[0]).toMatchObject({ cwd: "/wt/thr_1", argv: ["uv", "venv", "/wt/thr_1/.venv", "--allow-existing"] });

    finishSetup(1);
    const retry = await harness.behavior.callAgentTool("hypothesis_run", runArgs, { threadId: "thr_1" });
    expect(text(retry)).toMatch(/building, step 1\/2/); // second attempt started
    finishSetup();
    await harness.behavior.runSchedule("budget-monitor");
    finishSetup();
    const ok = await harness.behavior.callAgentTool("hypothesis_run", runArgs, { threadId: "thr_1" });
    expect(text(ok)).toMatch(/Command: \/wt\/thr_1\/.venv\/bin\/python experiments\/mlp.py/);
  });
});
