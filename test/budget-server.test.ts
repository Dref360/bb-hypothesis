import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../server.ts";
import { fakeGithub } from "./fake-github.ts";

const H = 3_600_000;
const project = {
  id: "proj_baal", name: "baal", kind: "standard" as const, gitRemoteUrl: null, createdAt: 0, updatedAt: 0,
  sources: [{ id: "src", projectId: "proj_baal", hostId: "host_gpu", path: "/repo", isDefault: true, type: "local_path" as const, createdAt: 0, updatedAt: 0 }],
};

interface FakeRun { state: "running" | "exited" | "killed" | "lost"; exitCode: number | null; startedAt: number; endedAt: number | null }

function setup(overrides = {}, settings: Record<string, string | boolean | number> = {}) {
  const github = fakeGithub(overrides);
  const runs = new Map<string, FakeRun>();
  const started: { runId: string; argv: string[]; env: Record<string, string>; cwd: string }[] = [];
  const killed: string[] = [];
  const sent: { threadId: string; text: string }[] = [];
  let spawnCount = 0;
  /** How long ago the next run "started": lets tests spend budget instantly. */
  const clock = { startOffset: 0 };
  const fake = createFakePluginHost({
    pluginId: "hypothesis",
    settings: { project: "proj_baal", baseBranch: "bb/hypothesis-setup", ...settings },
    sdk: {
      projects: { get: async () => project },
      threadSections: { list: async () => [{ id: "sec_exp", name: "Experiments" }], create: async () => ({ id: "x" }) },
      threads: {
        spawn: async () => ({ id: `thr_${++spawnCount}` }),
        updatePluginMetadata: async () => ({}),
        get: async ({ threadId }: { threadId: string }) => ({ id: threadId, environmentId: "env_1" }),
        stop: async () => ({ ok: true }),
        send: async ({ threadId, input }: { threadId: string; input: { text: string }[] }) => {
          sent.push({ threadId, text: input[0]?.text ?? "" });
          return { ok: true, delivery: "sent", messageSequence: 1 };
        },
      },
      environments: { get: async () => ({ id: "env_1", path: "/wt" }) },
    } as never,
    experimental_callHostRpc: async ({ method, input }) => {
      const body = input as Record<string, unknown>;
      if (method === "runStart") {
        const startedAt = Date.now() - clock.startOffset;
        started.push(body as never);
        runs.set(body.runId as string, { state: "running", exitCode: null, startedAt, endedAt: null });
        return { pid: 1000 + runs.size, startedAt };
      }
      if (method === "runStatus") {
        return { runs: Object.fromEntries((body.runIds as string[]).map((id) => { const run = runs.get(id); return [id, run ? { ...run, pid: 1, logTail: body.tailBytes ? "epoch 3/10 loss=0.4\n" : "" } : null]; })) };
      }
      if (method === "runKill") {
        for (const id of body.runIds as string[]) {
          const run = runs.get(id);
          if (run?.state === "running") { killed.push(id); runs.set(id, { ...run, state: "killed", endedAt: Date.now() }); }
        }
        return { killed: body.runIds };
      }
      if (method === "sizes") return { sizes: {} };
      return github.exec(input as never);
    },
  });
  return { ...fake, github, runs, started, killed, sent, clock };
}

let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
  await dispose?.();
  dispose = undefined;
});

const text = (result: unknown) => JSON.stringify(result);

describe("runs and budget", () => {
  it("launches runs from train_cmd on the claimed GPU with W&B tags, and lists them", async () => {
    const { bb, harness, started, runs } = setup();
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.runCli(["claim", "7"]);

    const result = await harness.behavior.callAgentTool("hypothesis_run", { name: "it10 seed0", args: ["experiments/mlp_mcdropout.py", "--seed", "0", "--iterations", "10"] }, { threadId: "thr_1" });
    expect(text(result)).toMatch(/Started i7-001-it10-seed0/);
    expect(started[0]).toMatchObject({
      cwd: "/wt",
      argv: ["poetry", "run", "python", "experiments/mlp_mcdropout.py", "--seed", "0", "--iterations", "10"],
      env: { CUDA_VISIBLE_DEVICES: "0", WANDB_PROJECT: "baal", WANDB_TAGS: "hypothesis,issue-7", HYPOTHESIS_RUN_DIR: "/wt/hypothesis/7/runs/i7-001-it10-seed0", PYTHONPATH: "/wt" },
    });

    runs.set("i7-001-it10-seed0", { state: "exited", exitCode: 0, startedAt: Date.now() - 60_000, endedAt: Date.now() });
    const listed = await harness.behavior.callAgentTool("hypothesis_runs", {}, { threadId: "thr_1" });
    expect(text(listed)).toMatch(/i7-001-it10-seed0 \(it10 seed0\): exit 0/);
    expect(text(listed)).toMatch(/epoch 3\/10/);

    const evalRun = await harness.behavior.callAgentTool("hypothesis_run", { name: "e", args: [], kind: "eval" }, { threadId: "thr_1" });
    expect(text(evalRun)).toMatch(/no eval_cmd/);
  });

  it("warns at 75% and 90% once each, then stops runs and refuses new ones at 100%", async () => {
    const { bb, harness, sent, killed, clock } = setup({}, { maxRunsPerGpu: 2 }); // two runs at once spend budget fast
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.runCli(["claim", "7"]);

    clock.startOffset = 6.2 * H; // budget is 8h
    await harness.behavior.callAgentTool("hypothesis_run", { name: "a", args: ["x.py"] }, { threadId: "thr_1" });
    await harness.behavior.runSchedule("budget-monitor");
    await harness.behavior.runSchedule("budget-monitor");
    expect(sent.map((message) => message.text)).toHaveLength(1);
    expect(sent[0]?.text).toMatch(/6.2h of 8h used \(78%\)/);

    clock.startOffset = 2 * H; // 6.2h + 2h > 8h
    await harness.behavior.callAgentTool("hypothesis_run", { name: "b", args: ["x.py"] }, { threadId: "thr_1" });
    await harness.behavior.runSchedule("budget-monitor");
    expect(sent.at(-1)?.text).toMatch(/Budget exhausted/);
    expect(killed.sort()).toEqual(["i7-001-a", "i7-002-b"]);

    const refused = await harness.behavior.callAgentTool("hypothesis_run", { name: "c", args: ["x.py"] }, { threadId: "thr_1" });
    expect(text(refused)).toMatch(/Budget exhausted/);

    const status = await harness.behavior.runCli(["status"]);
    expect(status.stdout).toMatch(/8\.2h\/8h\s+0 active/);
  });

  it("allows one run at a time on the GPU by default, and the next once it finishes", async () => {
    const { bb, harness, runs, started } = setup();
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.runCli(["claim", "7"]);
    await harness.behavior.callAgentTool("hypothesis_run", { name: "seed0", args: ["x.py"] }, { threadId: "thr_1" });
    const refused = await harness.behavior.callAgentTool("hypothesis_run", { name: "seed1", args: ["x.py"] }, { threadId: "thr_1" });
    expect(text(refused)).toMatch(/GPU 0 is busy: i7-001-seed0 is running, and only 1 run may share a GPU/);
    expect(started).toHaveLength(1);

    runs.set("i7-001-seed0", { ...runs.get("i7-001-seed0")!, state: "exited", exitCode: 0, endedAt: Date.now() });
    const next = await harness.behavior.callAgentTool("hypothesis_run", { name: "seed1", args: ["x.py"] }, { threadId: "thr_1" });
    expect(text(next)).toMatch(/Started i7-002-seed1/);
    expect(started).toHaveLength(2);
  });

  it("raising maxRunsPerGpu lets runs share the GPU up to the limit", async () => {
    const { bb, harness, started } = setup({}, { maxRunsPerGpu: 2 });
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.runCli(["claim", "7"]);
    for (const name of ["a", "b", "c"]) await harness.behavior.callAgentTool("hypothesis_run", { name, args: ["x.py"] }, { threadId: "thr_1" });
    expect(started.map((run) => run.runId)).toEqual(["i7-001-a", "i7-002-b"]);
  });

  it("report stops live runs and posts the plugin's run table and budget", async () => {
    const { bb, harness, github, killed } = setup();
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.runCli(["claim", "7"]);
    await harness.behavior.callAgentTool("hypothesis_run", { name: "seed0", args: ["x.py", "--seed", "0"] }, { threadId: "thr_1" });
    const result = await harness.behavior.callAgentTool("hypothesis_report", { verdict: "inconclusive", result: "r", reasoning: "q" }, { threadId: "thr_1" });
    expect(text(result)).toMatch(/Stopped 1 run/);
    expect(killed).toEqual(["i7-001-seed0"]);
    const comment = github.state.comments.at(-1)?.body ?? "";
    expect(comment).toContain("### Runs (tracked by the plugin)");
    expect(comment).toContain("`i7-001-seed0` seed0 | `poetry run python x.py --seed 0`");
    expect(comment).toMatch(/\*\*Budget:\*\* \dm of 8h used/);
  });
});

describe("auto-claim", () => {
  it("does nothing while no machine is in auto mode; then fills auto machines until GPUs run out", async () => {
    const { bb, harness, github } = setup({ listed: [
      { number: 7, updatedAt: "t1", labels: [{ name: "hypothesis" }, { name: "approved" }] },
      { number: 8, updatedAt: "t1", labels: [{ name: "hypothesis" }, { name: "approved" }] },
      { number: 9, updatedAt: "t1", labels: [{ name: "hypothesis" }, { name: "approved" }, { name: "refuted" }] },
    ] });
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.runSchedule("auto-claim");
    expect(github.state.comments).toEqual([]);
    // Every machine is manual by default, so the cycle stops without claiming.
    expect((await harness.behavior.runCli(["poll"])).stdout).toBe("stopped: No connected machine is in auto mode.");
    expect(github.state.comments).toEqual([]);

    expect((await harness.behavior.runCli(["machines", "set", "host_gpu", "auto"])).stdout).toMatch(/^host_gpu is now in auto mode\./);
    const dry = await harness.behavior.runCli(["poll", "--dry-run"]);
    expect(dry.stdout).toBe("would claim #7");

    const result = await harness.behavior.runCli(["poll"]);
    // One GPU: #7 is claimed, then the cycle stops at #8. #9 has a verdict.
    expect(result.stdout).toBe("claimed #7 → thr_1\nstopped: All 1 GPU(s) are busy.");
  });

  it("runs on schedule when enabled, and skips an invalid issue until it is edited", async () => {
    const { bb, harness, github } = setup(
      { body: "not the template", listed: [{ number: 7, updatedAt: "t1", labels: [{ name: "hypothesis" }, { name: "approved" }] }] },
      { machineModes: JSON.stringify({ host_gpu: "auto" }) },
    );
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.runSchedule("auto-claim");
    const again = await harness.behavior.runCli(["poll"]);
    expect(again.stdout).toMatch(/skipped #7: .*does not follow the template.*\(unchanged since\)/);

    github.state.listed = [{ number: 7, updatedAt: "t2", labels: [{ name: "hypothesis" }, { name: "approved" }] }];
    github.state.body = (await import("./fake-github.ts")).issueBody();
    const edited = await harness.behavior.runCli(["poll"]);
    expect(edited.stdout).toBe("claimed #7 → thr_1");
  });
});
