// Phase 1 end to end: sub-project profiles, named commands, multi-GPU claims and the run queue.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../server.ts";
import { issueBodyFrom, issueTemplate, ISSUE_TEMPLATE_PATH, type HypothesisSpec } from "../lib/issue.ts";
import { fakeGithub } from "./fake-github.ts";

const H = 3_600_000;
const project = {
  id: "proj_r", name: "ai-research", kind: "standard" as const, gitRemoteUrl: null, createdAt: 0, updatedAt: 0,
  sources: [{ id: "src", projectId: "proj_r", hostId: "host_gpu", path: "/repo", isDefault: true, type: "local_path" as const, createdAt: 0, updatedAt: 0 }],
};

const ROOT = `---
wandb_entity: safelyyou
protected: [ai_research_common/eval/**]
env:
  UV_CACHE_DIR: /cache/uv
---
Shared notes.
`;
const ACTION = `---
train_cmd: "{env}/bin/python -m action_recognition.model.train {config}"
eval_cmd: "{env}/bin/python -m action_recognition.model.evaluate --split val --ckpt {run_dir}/best.pt"
editable: [config/**]
protected: [action_recognition/model/evaluate.py]
wandb_project: action_recognition
seeds: 3
setup:
  - "uv venv {env} --allow-existing"
  - "env UV_PROJECT_ENVIRONMENT={env} uv sync --frozen"
---
Action recognition notes.
`;
const POSE = `---
name: pose
commands:
  train: "python -m pose_estimation.rtmpose_native.train {init_ckpt} {run_dir} --config {config}"
editable: [configs/**]
protected: [pose_estimation/rtmpose_native/eval_ap.py]
wandb_project: rtmpose
---
`;
const FILES = { "RESEARCH.md": ROOT, "action_recognition/RESEARCH.md": ACTION, "pose_estimation/RESEARCH.md": POSE };

const spec = (overrides: Partial<HypothesisSpec> = {}): string =>
  issueBodyFrom({ subproject: "action_recognition", hypothesis: "h", metric: "macro F1 on val", successBar: "+1.5 pts, 3 seeds", baseline: null, budgetHours: 8, gpus: null, notes: null, ...overrides });

type FakeRun = { state: "running" | "exited"; exitCode: number | null; startedAt: number; endedAt: number | null };

function setup(body: string, settings: Record<string, string | number> = {}, files: Record<string, string> = FILES) {
  const github = fakeGithub({ body, research: { ...files } });
  const runs = new Map<string, FakeRun>();
  const started: { runId: string; argv: string[]; env: Record<string, string>; cwd: string }[] = [];
  const statuses = new Map<string, string>();
  const written = new Map<string, string>();
  let spawned = 0;
  const fake = createFakePluginHost({
    pluginId: "hypothesis",
    settings: { project: "proj_r", baseBranch: "main", gpus: "0,1,2,3", ...settings },
    sdk: {
      projects: { get: async () => project },
      threadSections: { list: async () => [{ id: "s", name: "Experiments" }], create: async () => ({ id: "s" }) },
      threads: {
        spawn: async () => ({ id: `thr_${++spawned}` }),
        updatePluginMetadata: async () => ({}),
        get: async ({ threadId }: { threadId: string }) => ({ id: threadId, environmentId: `env_${threadId}`, status: statuses.get(threadId) ?? "active" }),
        send: async () => ({ ok: true, delivery: "sent", messageSequence: 1 }),
      },
      environments: { get: async ({ environmentId }: { environmentId: string }) => ({ id: environmentId, path: `/wt/${environmentId.slice(4)}` }) },
      hosts: { pathsExist: async ({ paths }: { paths: string[] }) => ({ existence: Object.fromEntries(paths.map((path) => [path, files[path.replace("/repo/", "")] !== undefined || written.has(path)])) }) },
      files: {
        read: async ({ path }: { path: string }) => ({ content: written.get(path) ?? files[path.replace("/repo/", "")] ?? "", contentEncoding: "utf8" }),
        write: async ({ path, content }: { path: string; content: string }) => {
          written.set(path, content);
          return {};
        },
      },
    } as never,
    experimental_callHostRpc: async ({ method, input }) => {
      const call = input as Record<string, unknown>;
      if (method === "runStart") {
        started.push(call as never);
        runs.set(call.runId as string, { state: "running", exitCode: null, startedAt: Date.now(), endedAt: null });
        return { pid: 1, startedAt: Date.now() };
      }
      if (method === "runStatus") {
        return { runs: Object.fromEntries((call.runIds as string[]).map((id) => [id, runs.has(id) ? { ...runs.get(id), pid: 1, logTail: "" } : null])) };
      }
      if (method === "runKill") return { killed: call.runIds };
      if (method === "sizes") return { sizes: {} };
      return github.exec(call as never);
    },
  });
  const finish = (runId: string, exitCode = 0) => runs.set(runId, { ...(runs.get(runId) as FakeRun), state: "exited", exitCode, endedAt: Date.now() });
  /** Completes every setup step that has started, one monitor tick at a time. */
  const finishSetup = async () => {
    for (let i = 0; i < 4; i += 1) {
      for (const run of started) if (run.runId.startsWith("env-") && runs.get(run.runId)?.state === "running") finish(run.runId);
      await fake.harness.behavior.runSchedule("budget-monitor");
    }
  };
  return { ...fake, github, runs, started, statuses, finish, finishSetup, written };
}

let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
  await dispose?.();
  dispose = undefined;
});
const text = (result: unknown) => JSON.stringify(result);

describe("sub-projects (ai-research layout)", () => {
  it("claims with the issue's sub-project: its commands, folder, globs, inherited env and own environment", async () => {
    const { bb, harness, started, finishSetup } = setup(spec());
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    const claim = await harness.behavior.runCli(["claim", "7", "--json"]);
    const meta = JSON.parse(claim.stdout).metadata;
    expect(meta).toMatchObject({
      subproject: "action_recognition",
      dir: "action_recognition",
      seeds: 3,
      wandbProject: "action_recognition",
      wandbEntity: "safelyyou",
      editable: ["action_recognition/config/**"],
      protected: ["ai_research_common/eval/**", "action_recognition/action_recognition/model/evaluate.py"],
      runEnv: { UV_CACHE_DIR: "/cache/uv" },
      setupDir: "action_recognition",
    });
    expect(meta.envSuffix).toMatch(/^[0-9a-f]{10}$/);

    // The first run builds the sub-project's own environment, in its folder, with the inherited env.
    const first = await harness.behavior.callAgentTool("hypothesis_run", { name: "s0", args: ["config/base.yaml"] }, { threadId: "thr_1" });
    expect(text(first)).toMatch(new RegExp(`shared environment at /repo/\\.venv-${meta.envSuffix}: building`));
    expect(started[0]).toMatchObject({ cwd: "/repo/action_recognition", argv: ["uv", "venv", `/repo/.venv-${meta.envSuffix}`, "--allow-existing"], env: { UV_CACHE_DIR: "/cache/uv" } });
    await finishSetup();

    const run = await harness.behavior.callAgentTool("hypothesis_run", { name: "s0", args: ["config/base.yaml"] }, { threadId: "thr_1" });
    expect(text(run)).toMatch(/Started i7-001-s0 on GPU 0/);
    const launched = started.at(-1);
    expect(launched).toMatchObject({
      cwd: "/wt/thr_1/action_recognition",
      argv: [`/repo/.venv-${meta.envSuffix}/bin/python`, "-m", "action_recognition.model.train", "config/base.yaml"],
      env: { WANDB_PROJECT: "action_recognition", WANDB_ENTITY: "safelyyou", UV_CACHE_DIR: "/cache/uv", CUDA_VISIBLE_DEVICES: "0" },
    });

    const spec_ = JSON.parse(String((await harness.behavior.callAgentTool("hypothesis_spec", {}, { threadId: "thr_1" }) as { content?: { text: string }[] }).content?.[0]?.text ?? (await harness.behavior.callAgentTool("hypothesis_spec", {}, { threadId: "thr_1" }))));
    expect(spec_).toMatchObject({ subproject: "action_recognition", runsStartIn: "action_recognition", commands: { train: { params: [] }, eval: { params: [] } } });
  });

  it("refuses an issue without a sub-project, or with an unknown one, naming the choices", async () => {
    const missing = setup(spec({ subproject: null }));
    dispose = () => missing.harness.lifecycle.dispose();
    await plugin(missing.bb);
    const refused = await missing.harness.behavior.runCli(["claim", "7"]);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toMatch(/does not name a sub-project\. This repo has: action_recognition, pose/);
    await dispose();

    const unknown = setup(spec({ subproject: "tracking" }));
    dispose = () => unknown.harness.lifecycle.dispose();
    await plugin(unknown.bb);
    expect((await unknown.harness.behavior.runCli(["claim", "7"])).stderr).toMatch(/names sub-project "tracking", which the base branch does not have/);
  });

  it("fills a command's named params, and refuses a run without them", async () => {
    const { bb, harness, started } = setup(spec({ subproject: "pose" }));
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.runCli(["claim", "7"]);
    expect(text(await harness.behavior.callAgentTool("hypothesis_run", { name: "q3", args: ["configs/q3.yaml"] }, { threadId: "thr_1" }))).toMatch(/needs params `init_ckpt`/);
    const ok = await harness.behavior.callAgentTool("hypothesis_run", { name: "q3", args: ["configs/q3.yaml"], params: { init_ckpt: "/ckpt/rtm-l.pth" } }, { threadId: "thr_1" });
    expect(text(ok)).toMatch(/Started i7-001-q3/);
    expect(started.at(-1)).toMatchObject({
      cwd: "/wt/thr_1/pose_estimation",
      argv: ["python", "-m", "pose_estimation.rtmpose_native.train", "/ckpt/rtm-l.pth", "hypothesis/7/runs/i7-001-q3", "--config", "configs/q3.yaml"],
    });
  });

  it("lists every sub-project in check, and init --force puts them in the issue form", async () => {
    const { bb, harness, written } = setup(spec(), {}, { ...FILES, [ISSUE_TEMPLATE_PATH]: issueTemplate() });
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    const check = await harness.behavior.runCli(["check"]);
    expect(check.stdout).toMatch(/2 sub-project\(s\) are valid/);
    expect(check.stdout).toMatch(/action_recognition {2}\(action_recognition\/RESEARCH\.md\)/);
    expect(check.stdout).toMatch(/train: python -m pose_estimation\.rtmpose_native\.train .* \(params: init_ckpt\)/);

    await harness.behavior.runCli(["init", "--force", "--skip-labels"]);
    expect(written.get(`/repo/${ISSUE_TEMPLATE_PATH}`)).toContain('- "action_recognition"\n        - "pose"');
  });

  it("files a hypothesis from the board only with a known sub-project", async () => {
    const { bb, harness, github } = setup(spec());
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    const board = await harness.behavior.callRpc("board", { refresh: true });
    expect((board as { subprojects: string[] }).subprojects).toEqual(["action_recognition", "pose"]);
    const input = { title: "Mosaic", hypothesis: "h", metric: "m", successBar: "b" };
    await expect(harness.behavior.callRpc("create_hypothesis", input)).rejects.toThrow(/does not name a sub-project/);
    await harness.behavior.callRpc("create_hypothesis", { ...input, subproject: "pose", gpus: 2 });
    expect(github.state.created[0]?.body).toMatch(/### Sub-project\n\npose[\s\S]*### GPUs\n\n2/);
  });
});

describe("multi-GPU claims and the run queue", () => {
  const ONE = { "RESEARCH.md": "---\ntrain_cmd: python {config}\neditable: [a/**]\nprotected: [b]\nwandb_project: p\n---\nx" };

  it("holds the GPUs the issue asks for on one machine, runs in parallel, and queues the rest", async () => {
    const { bb, harness, started, finish, statuses } = setup(spec({ subproject: null, gpus: 2 }), {}, ONE);
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    const claim = await harness.behavior.runCli(["claim", "7", "--json"]);
    expect(JSON.parse(claim.stdout).metadata).toMatchObject({ gpu: 0, gpus: [0, 1], subproject: null });

    const run = (name: string, gpus = 1) => harness.behavior.callAgentTool("hypothesis_run", { name, args: [`${name}.py`], gpus }, { threadId: "thr_1" });
    expect(text(await run("a"))).toMatch(/Started i7-001-a on GPU 0/);
    expect(text(await run("b"))).toMatch(/Started i7-002-b on GPU 1/);
    expect(text(await run("ddp", 2))).toMatch(/Queued q1 \(ddp\)/);
    // FIFO: a 1-GPU run queued behind the 2-GPU one waits its turn.
    expect(text(await run("c"))).toMatch(/Queued q2 \(c\), position 2/);

    finish("i7-001-a");
    statuses.set("thr_1", "idle");
    await harness.behavior.runSchedule("budget-monitor");
    expect(started).toHaveLength(2); // the 2-GPU run still needs GPU 1

    finish("i7-002-b");
    await harness.behavior.runSchedule("budget-monitor");
    expect(started[2]).toMatchObject({ runId: "i7-003-ddp", env: { CUDA_VISIBLE_DEVICES: "0,1" } });
    expect(started).toHaveLength(3);

    // GPU-hours: the 2-GPU run counts twice.
    const status = await harness.behavior.runCli(["status"]);
    expect(status.stdout).toMatch(/GPUs 0,1/);
    expect(status.stdout).toMatch(/1 active \+1 queued/);
  });

  it("keeps held GPUs from other claims, and gives them back on release", async () => {
    const { bb, harness } = setup(spec({ subproject: null, gpus: 3 }), {}, ONE);
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    expect(JSON.parse((await harness.behavior.runCli(["claim", "7", "--json"])).stdout).metadata.gpus).toEqual([0, 1, 2]);
    // Another 3-GPU issue cannot fit in the one GPU left; auto-claim stops there rather than skipping ahead.
    const busy = await harness.behavior.runCli(["claim", "8"]);
    expect(busy.stderr).toMatch(/No machine has 3 free GPUs right now/);
    const machines = await harness.behavior.runCli(["machines"]);
    expect(machines.stdout).toMatch(/GPU 0 .*#7[\s\S]*GPU 2 .*#7[\s\S]*GPU 3 .*free/);
    await harness.behavior.runCli(["release", "7"]);
    expect(JSON.parse((await harness.behavior.runCli(["claim", "7", "--json"])).stdout).metadata.gpus).toEqual([0, 1, 2]);
  });

  it("refuses more GPUs than the machine has, or than the setting allows", async () => {
    const big = setup(spec({ subproject: null, gpus: 6 }), {}, ONE);
    dispose = () => big.harness.lifecycle.dispose();
    await plugin(big.bb);
    expect(text(await big.harness.behavior.runCli(["claim", "7"]))).toMatch(/asks for 6 GPUs on one machine, but the largest machine has 4/);
    await dispose();

    const capped = setup(spec({ subproject: null, gpus: 3 }), { maxGpusPerExperiment: 2 }, ONE);
    dispose = () => capped.harness.lifecycle.dispose();
    await plugin(capped.bb);
    expect(text(await capped.harness.behavior.runCli(["claim", "7"]))).toMatch(/asks for 3 GPUs; at most 2 are allowed/);
  });

  it("counts a run on 2 GPUs twice against the budget", async () => {
    const { bb, harness, runs } = setup(spec({ subproject: null, gpus: 2 }), {}, ONE);
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.runCli(["claim", "7"]);
    await harness.behavior.callAgentTool("hypothesis_run", { name: "ddp", args: ["x.py"], gpus: 2 }, { threadId: "thr_1" });
    runs.set("i7-001-ddp", { state: "exited", exitCode: 0, startedAt: Date.now(), endedAt: Date.now() + H });
    await harness.behavior.runSchedule("budget-monitor");
    expect((await harness.behavior.runCli(["status"])).stdout).toMatch(/2\.0h\/8h/);
  });
});
