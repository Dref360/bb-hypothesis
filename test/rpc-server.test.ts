import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../server.ts";
import { parseIssueBody } from "../lib/issue.ts";
import { fakeGithub, issueBody } from "./fake-github.ts";

const project = {
  id: "proj_baal", name: "baal", kind: "standard" as const, gitRemoteUrl: null, createdAt: 0, updatedAt: 0,
  sources: [{ id: "src", projectId: "proj_baal", hostId: "host_gpu", path: "/repo", isDefault: true, type: "local_path" as const, createdAt: 0, updatedAt: 0 }],
};

const listedIssue = (number: number, labels: string[], state = "OPEN") => ({
  number, title: `[H] Idea ${number}`, state, url: `https://github.com/baal-org/baal/issues/${number}`, author: { login: "janedoe" },
  labels: labels.map((name) => ({ name })), body: issueBody(), updatedAt: "t1",
});

function setup(settings: Record<string, string> = { project: "proj_baal", baseBranch: "main" }) {
  const github = fakeGithub({ listed: [listedIssue(7, ["hypothesis", "approved"]), listedIssue(8, ["hypothesis"]), listedIssue(6, ["hypothesis", "refuted"], "CLOSED")] as never });
  const fake = createFakePluginHost({
    pluginId: "hypothesis",
    settings,
    sdk: {
      projects: { get: async () => project },
      threadSections: { list: async () => [{ id: "s", name: "Experiments" }], create: async () => ({ id: "s" }) },
      threads: {
        spawn: async () => ({ id: "thr_1" }),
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
      return github.exec(input as never);
    },
  });
  return { ...fake, github };
}

let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
  await dispose?.();
  dispose = undefined;
});

describe("board RPC", () => {
  it("puts each issue in its column with GPU occupancy, and refreshes after a claim", async () => {
    const { bb, harness } = setup();
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    const before = (await harness.behavior.callRpc("board", { refresh: false })) as { cards: { issue: number; column: string }[]; gpus: unknown[] };
    expect(before.cards.map((card) => [card.issue, card.column])).toEqual([[8, "to-approve"], [7, "queued"], [6, "done"]]);
    expect(before.gpus).toEqual([{ index: 0, name: "NVIDIA GeForce RTX 5070 Ti", issue: null, repo: null, machines: ["host_gpu"] }]);

    await harness.behavior.callRpc("claim", { issue: 7 });
    expect(harness.inspection.experimental_rpcInvalidations.some((tags) => tags?.includes("board"))).toBe(true);
    const after = (await harness.behavior.callRpc("board", { refresh: false })) as { cards: { issue: number; column: string; threadId: string | null }[]; gpus: { issue: number | null }[] };
    expect(after.cards.find((card) => card.issue === 7)).toMatchObject({ column: "running", threadId: "thr_1" });
    expect(after.gpus[0]?.issue).toBe(7);

    const experiment = (await harness.behavior.callRpc("experiments_by_thread", { keys: ["thr_1", "thr_other"] })) as Record<string, unknown>;
    expect(experiment.thr_1).toMatchObject({ issue: 7, status: "running", budgetHours: 8, gpu: 0 });
    expect(experiment.thr_other).toBeNull();
  });

  it("approve labels the issue; create files one the claim parser accepts", async () => {
    const { bb, harness, github } = setup();
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    expect(await harness.behavior.callRpc("approve", { issue: 8 })).toEqual({ ok: true, message: "Approved #8." });
    expect(github.state.labels.has("approved")).toBe(true);

    const created = await harness.behavior.callRpc("create_hypothesis", {
      title: "Warm-start BALD", hypothesis: "Warm starts help", metric: "macro F1", successBar: "+1 pt on 3 seeds", budgetHours: 6,
    });
    expect(created).toEqual({ issue: 401, url: "https://github.com/baal-org/baal/issues/401" });
    expect(github.state.created[0]).toMatchObject({ title: "[H] Warm-start BALD", labels: ["hypothesis"] });
    expect(parseIssueBody(github.state.created[0]?.body ?? "")).toMatchObject({ ok: true, spec: { successBar: "+1 pt on 3 seeds", budgetHours: 6, baseline: null } });
  });

  it("shows a just-filed issue in To approve even while GitHub's list lags behind", async () => {
    const { bb, harness, github } = setup();
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    github.state.labels = new Set(["hypothesis"]); // what the new issue carries
    const created = (await harness.behavior.callRpc("create_hypothesis", {
      title: "Imbalanced data", hypothesis: "h", metric: "m", successBar: "s",
    })) as { issue: number };
    // `gh issue list` (github.state.listed) does not include #401 yet.
    const board = (await harness.behavior.callRpc("board", { refresh: false })) as { cards: { issue: number; column: string }[] };
    expect(board.cards.find((card) => card.issue === created.issue)?.column).toBe("to-approve");

    // Approving it moves it to Queued at once, still without the list catching up.
    github.state.labels.add("approved");
    await harness.behavior.callRpc("approve", { issue: created.issue });
    const after = (await harness.behavior.callRpc("board", { refresh: false })) as { cards: { issue: number; column: string }[] };
    expect(after.cards.find((card) => card.issue === created.issue)?.column).toBe("queued");
  });

  it("accept closes the issue with a note, which lets cleanup run", async () => {
    const { bb, harness, github } = setup();
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    await harness.behavior.callRpc("claim", { issue: 7 });
    await harness.behavior.callAgentTool("hypothesis_report", { verdict: "refuted", result: "r", reasoning: "q" }, { threadId: "thr_1" });
    await harness.behavior.callRpc("accept", { issue: 7 });
    expect(github.state.issueState).toBe("CLOSED");
    expect(github.state.comments.at(-1)?.body).toBe("Verdict accepted by @Dref360 from the bb Experiments board.");
  });

  it("reports an unconfigured plugin on the board instead of failing", async () => {
    const { bb, harness } = setup({});
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    expect(await harness.behavior.callRpc("board", { refresh: false })).toMatchObject({ configured: false, error: "No research project is configured." });
  });
});
