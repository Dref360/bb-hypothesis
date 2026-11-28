import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "../server.ts";
import { FAILURE_GRACE_MS } from "../lib/watchdog.ts";
import { BAAL_RESEARCH, fakeGithub, issueBody } from "./fake-github.ts";

const project = {
  id: "proj_baal", name: "baal", kind: "standard" as const, gitRemoteUrl: null, createdAt: 0, updatedAt: 0,
  sources: [{ id: "src", projectId: "proj_baal", hostId: "host_gpu", path: "/repo", isDefault: true, type: "local_path" as const, createdAt: 0, updatedAt: 0 }],
};

function setup(overrides = {}, research = BAAL_RESEARCH) {
  const github = fakeGithub(overrides);
  const inner = github.exec;
  const exec: typeof inner = async (input) =>
    input.tool === "git" && input.args[0] === "show"
      ? { exitCode: 0, stdout: research, stderr: "", timedOut: false, notFound: false, truncated: false }
      : inner(input);
  const runs = new Map<string, { state: "running" | "exited"; exitCode: number | null; startedAt: number; endedAt: number | null }>();
  const started: { argv: string[]; env: Record<string, string> }[] = [];
  const sent: string[] = [];
  const archived: string[] = [];
  const cleaned: string[] = [];
  const thread = { status: "idle" as string };
  const fake = createFakePluginHost({
    pluginId: "hypothesis",
    settings: { project: "proj_baal", baseBranch: "main" },
    sdk: {
      projects: { get: async () => project },
      threadSections: { list: async () => [{ id: "s", name: "Experiments" }], create: async () => ({ id: "s" }) },
      threads: {
        spawn: async () => ({ id: "thr_1" }),
        updatePluginMetadata: async () => ({}),
        get: async ({ threadId }: { threadId: string }) => ({ id: threadId, environmentId: "env_1", status: thread.status }),
        send: async ({ input }: { input: { text: string }[] }) => {
          sent.push(input[0]?.text ?? "");
          return { ok: true, delivery: "sent", messageSequence: 1 };
        },
        archive: async ({ threadId }: { threadId: string }) => {
          archived.push(threadId);
          return { ok: true };
        },
        stop: async () => ({ ok: true }),
      },
      environments: {
        get: async () => ({ id: "env_1", path: "/wt" }),
        experimental_cleanup: async ({ environmentId }: { environmentId: string }) => {
          cleaned.push(environmentId);
          return { ok: true };
        },
      },
    } as never,
    experimental_callHostRpc: async ({ method, input }) => {
      const body = input as Record<string, unknown>;
      if (method === "runStart") {
        started.push(body as never);
        runs.set(body.runId as string, { state: "running", exitCode: null, startedAt: Date.now(), endedAt: null });
        return { pid: 1, startedAt: Date.now() };
      }
      if (method === "runStatus") {
        return { runs: Object.fromEntries((body.runIds as string[]).map((id) => [id, runs.has(id) ? { ...runs.get(id), pid: 1, logTail: "epoch 10/10 f1=0.61\n" } : null])) };
      }
      if (method === "runKill") return { killed: body.runIds };
      if (method === "sizes") return { sizes: {} };
      return exec(input as never);
    },
  });
  const idle = () => fake.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: "thr_1" }), lastAssistantText: null });
  return { ...fake, github, runs, started, sent, archived, cleaned, thread, idle };
}

let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await dispose?.();
  dispose = undefined;
});

const launch = (harness: ReturnType<typeof setup>["harness"]) =>
  harness.behavior.callAgentTool("hypothesis_run", { name: "s0", args: ["x.py", "--out", "{data}/mnist"] }, { threadId: "thr_1" });

describe("waking the agent", () => {
  it("messages an idle agent when its run finishes, with exit code and log tail", async () => {
    const { bb, harness, runs, sent, thread } = setup();
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.runCli(["claim", "7"]);
    await launch(harness);
    await harness.behavior.runSchedule("budget-monitor");
    expect(sent).toEqual([]); // still running: nothing to say

    runs.set("i7-001-s0", { ...runs.get("i7-001-s0")!, state: "exited", exitCode: 0, endedAt: Date.now() });
    thread.status = "active";
    await harness.behavior.runSchedule("budget-monitor");
    expect(sent).toEqual([]); // a busy agent sees it through hypothesis_runs

    thread.status = "idle";
    runs.set("i7-002-s0", { state: "running", exitCode: null, startedAt: Date.now(), endedAt: null });
    await launch(harness);
    runs.set("i7-002-s0", { ...runs.get("i7-002-s0")!, state: "exited", exitCode: 0, endedAt: Date.now() });
    await harness.behavior.runSchedule("budget-monitor");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/A run finished:\n- i7-002-s0 \(s0\): exit 0 after 0m\n  last log lines:\n    epoch 10\/10 f1=0.61/);
  });
});

describe("watchdog", () => {
  it("ignores an idle agent with runs going, reminds once, then closes the issue out", async () => {
    const { bb, harness, github, sent, idle } = setup({ tracked: ["experiments/x.py"] });
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.runCli(["claim", "7"]);
    await launch(harness);
    await idle();
    expect(sent).toEqual([]);

    await harness.behavior.callAgentTool("hypothesis_stop_run", { runId: "i7-001-s0" }, { threadId: "thr_1" });
    await idle();
    expect(sent.at(-1)).toMatch(/You ended your turn with no runs going and no verdict/);
    await idle();
    expect(github.state.labels.has("inconclusive")).toBe(true);
    expect(github.state.labels.has("in-progress")).toBe(false);
    expect(github.state.comments.at(-1)?.body).toMatch(/Closed automatically by the plugin \(no report from the agent\)/);
    const status = await harness.behavior.runCli(["status"]);
    expect(status.stdout).toMatch(/#7\s+inconclusive\(watchdog\)/);

    // A reported issue is left alone, and its GPU is free again.
    await idle();
    expect(github.state.comments.filter((comment) => comment.body.includes("bb-hypothesis:verdict"))).toHaveLength(1);
  });

  it("closes out a thread that stays failed past the grace period, but not one that recovers", async () => {
    const { bb, harness, github, thread } = setup();
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.runCli(["claim", "7"]);
    await harness.behavior.emitThreadEvent("thread.failed", { thread: makeThreadResponse({ id: "thr_1" }), error: "provider overloaded" });
    thread.status = "error";
    await harness.behavior.runSchedule("budget-monitor");
    expect(github.state.labels.has("inconclusive")).toBe(false); // within the grace period

    await harness.behavior.emitThreadEvent("thread.active", { thread: makeThreadResponse({ id: "thr_1" }) });
    await harness.behavior.emitThreadEvent("thread.failed", { thread: makeThreadResponse({ id: "thr_1" }), error: "provider overloaded" });
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + FAILURE_GRACE_MS + 1);
    await harness.behavior.runSchedule("budget-monitor");
    expect(github.state.labels.has("inconclusive")).toBe(true);
    expect(github.state.comments.at(-1)?.body).toMatch(/the experiment thread failed[\s\S]*Last error: provider overloaded/);
  });
});

describe("ledger, cleanup and data", () => {
  it("ledger lists tested hypotheses with their bar", async () => {
    const { bb, harness } = setup({ listed: [
      { number: 305, title: "[H] 50 vs 10", state: "OPEN", url: "u305", labels: [{ name: "hypothesis" }, { name: "refuted" }], body: issueBody("it50 beats it10") },
      { number: 306, title: "[H] untested", state: "OPEN", url: "u306", labels: [{ name: "hypothesis" }], body: issueBody() },
    ] as never });
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    const result = await harness.behavior.runCli(["ledger", "BALD"]);
    expect(result.stdout).toBe("✗ refuted        #305 (open) [H] 50 vs 10\n    bar: it50 beats it10\n    u305");
    const all = await harness.behavior.runCli(["ledger", "--all", "--json"]);
    expect(JSON.parse(all.stdout ?? "[]")).toHaveLength(2);
  });

  it("cleanup waits for a human to close the issue, then archives the thread and removes its worktree", async () => {
    const { bb, harness, github, archived, cleaned } = setup();
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.runCli(["claim", "7"]);
    await harness.behavior.callAgentTool("hypothesis_report", { verdict: "refuted", result: "r", reasoning: "q" }, { threadId: "thr_1" });
    expect((await harness.behavior.runCli(["cleanup"])).stdout).toBe("waiting on #7: reported, but the issue is still open");
    github.state.issueState = "CLOSED";
    await harness.behavior.runSchedule("cleanup");
    expect(archived).toEqual(["thr_1"]);
    expect(cleaned).toEqual(["env_1"]);
    expect((await harness.behavior.runCli(["cleanup"])).stdout).toBe("Nothing to clean up.");
  });

  it("fills {data} from data_dir, resolved against the main checkout", async () => {
    const { bb, harness, started } = setup({}, BAAL_RESEARCH.replace("seeds: 3", "seeds: 3\ndata_dir: data/shared"));
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.runCli(["claim", "7"]);
    await launch(harness);
    expect(started[0]?.argv.slice(-2)).toEqual(["--out", "/repo/data/shared/mnist"]);
    expect(started[0]?.env.HYPOTHESIS_DATA_DIR).toBe("/repo/data/shared");
  });
});
