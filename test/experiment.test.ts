import { describe, expect, it } from "vitest";
import { matchesAny } from "../lib/glob.ts";
import {
  claimOnGithub,
  commitMessage,
  currentClaim,
  experimentBranch,
  experimentPrompt,
  planClaim,
  submitReport,
  type ExperimentMetadata,
} from "../lib/experiment.ts";
import { fakeGithub, issueBody } from "./fake-github.ts";

const claimInput = { repo: "baal-org/baal", repoPath: "/repo", issue: 7, baseBranch: "bb/hypothesis-setup", gpu: 0, requireApproval: true, dryRun: false };

const report = {
  verdict: "refuted" as const,
  result: "F1 0.81 vs 0.80",
  reasoning: "Within noise on 2 of 3 seeds.",
  runs: [{ name: "it1-s0", command: "python x.py --iterations 1", outcome: "F1 0.80" }],
};

async function claimed(overrides = {}) {
  const fake = fakeGithub(overrides);
  const plan = await planClaim(fake.deps, claimInput);
  await claimOnGithub(fake.deps, "/repo", plan.metadata);
  return { ...fake, meta: plan.metadata };
}

describe("globs", () => {
  it("matches the RESEARCH.md patterns", () => {
    expect(matchesAny("baal/metrics/mixin.py", ["baal/metrics/**"])).toBe(true);
    expect(matchesAny("baal/metrics", ["baal/metrics/**"])).toBe(true);
    expect(matchesAny("baal/utils/metrics.py", ["baal/utils/metrics.py"])).toBe(true);
    expect(matchesAny("baal/utils/metrics_extra.py", ["baal/utils/metrics.py"])).toBe(false);
    expect(matchesAny("tests/a/b/test_x.py", ["tests/**"])).toBe(true);
    expect(matchesAny("experiments/mlp.py", ["experiments/*.py"])).toBe(true);
    expect(matchesAny("experiments/sub/mlp.py", ["experiments/*.py"])).toBe(false);
    expect(matchesAny("src/x/eval.py", ["**/eval.py"])).toBe(true);
    expect(matchesAny("eval.py", ["**/eval.py"])).toBe(true);
    expect(matchesAny("tests", ["tests/"])).toBe(true);
  });
});

describe("claim", () => {
  it("plans from the issue, RESEARCH.md on the base branch and the author's GitHub id", async () => {
    const { deps } = fakeGithub();
    const plan = await planClaim(deps, claimInput);
    expect(plan.metadata).toMatchObject({
      issue: 7,
      budgetHours: 8,
      seeds: 3,
      baseSha: "ba5e5ha1234567890",
      gpu: 0,
      author: { login: "janedoe", coAuthor: "Jane Doe <4242+janedoe@users.noreply.github.com>" },
      status: "running",
    });
    expect(experimentBranch(plan.metadata)).toBe("hypothesis/7-more-mc-iterations-improve-f1");
  });

  it("lets a dry run through without approval, with a warning", async () => {
    const plan = await planClaim(fakeGithub({ labels: new Set(["hypothesis"]) }).deps, { ...claimInput, dryRun: true });
    expect(plan.warnings).toEqual(["not approved yet: a real claim needs the `approved` label."]);
  });

  it("skips the co-author trailer for your own issues", async () => {
    const { deps } = fakeGithub({ author: "Dref360" });
    expect((await planClaim(deps, claimInput)).metadata.author.coAuthor).toBeNull();
  });

  it("refuses unapproved, claimed, reported and malformed issues", async () => {
    await expect(planClaim(fakeGithub({ labels: new Set(["hypothesis"]) }).deps, claimInput)).rejects.toMatchObject({ code: "not_approved" });
    await expect(planClaim(fakeGithub({ labels: new Set(["hypothesis", "approved", "in-progress"]) }).deps, claimInput)).rejects.toMatchObject({ code: "already_claimed" });
    await expect(planClaim(fakeGithub({ labels: new Set(["hypothesis", "approved", "refuted"]) }).deps, claimInput)).rejects.toMatchObject({ code: "already_reported" });
    await expect(planClaim(fakeGithub({ body: "just text" }).deps, claimInput)).rejects.toMatchObject({ code: "bad_issue" });
  });

  it("labels, assigns and comments, and detects a lost race", async () => {
    const { state } = await claimed();
    expect(state.labels.has("in-progress")).toBe(true);
    expect(state.comments[0]?.body).toContain("bb-hypothesis:claim nonce=nonce1");

    await expect(claimed({ rivalClaimFirst: true })).rejects.toMatchObject({ code: "claim_lost" });
  });

  it("a release marker frees the claim", () => {
    expect(currentClaim([{ body: "<!-- bb-hypothesis:claim nonce=a -->", createdAt: "" }])).toBe("a");
    expect(currentClaim([
      { body: "<!-- bb-hypothesis:claim nonce=a -->", createdAt: "" },
      { body: "<!-- bb-hypothesis:release -->", createdAt: "" },
    ])).toBeNull();
  });

  it("briefs the agent with the locked spec, rules and RESEARCH.md", async () => {
    const { meta } = await claimed();
    const prompt = experimentPrompt(meta, "RESEARCH BODY");
    expect(prompt).toContain("> iterations=10 beats iterations=1 on every seed");
    expect(prompt).toContain("on GPU 0");
    expect(prompt).toContain("hypothesis_run");
    expect(prompt).toContain("8 experiment-hours");
    expect(prompt).toContain("**One run at a time** on your GPU");
    expect(experimentPrompt(meta, "x", { maxRunsPerGpu: 3 })).toContain("At most **3 runs at once** on your GPU");
    expect(prompt).toContain("`tests/**`");
    expect(prompt).toContain("hypothesis_report");
    expect(prompt).toContain("RESEARCH BODY");
  });
});

describe("report", () => {
  it("commits, pushes, comments and labels a clean verdict", async () => {
    const { deps, state, meta } = await claimed({ tracked: ["experiments/mlp_mcdropout.py"], untracked: ["hypothesis/7/results.json"] });
    const outcome = await submitReport(deps, { meta, worktree: "/wt", threadId: "thr_1", runs: [] }, report);
    expect(outcome).toMatchObject({ verdict: "refuted", violations: [], barEdited: false, pushedBranch: "hypothesis/7-more-mc-iterations-improve-f1" });
    expect(state.labels.has("refuted")).toBe(true);
    expect(state.labels.has("in-progress")).toBe(false);
    const commit = state.calls.find((call) => call.args[0] === "commit");
    expect(commit?.stdin).toContain("Co-authored-by: Jane Doe <4242+janedoe@users.noreply.github.com>");
    expect(commit?.cwd).toBe("/wt");
    const comment = state.comments.at(-1)?.body ?? "";
    expect(comment).toContain("Verdict: ❌ **refuted**");
    expect(comment).toContain("| it1-s0 |");
  });

  it("voids the verdict when a protected file changed", async () => {
    const { deps, state, meta } = await claimed({ tracked: ["baal/experiments/base.py", "experiments/x.py"] });
    const outcome = await submitReport(deps, { meta, worktree: "/wt", threadId: "thr_1", runs: [] }, { ...report, verdict: "confirmed" });
    expect(outcome.verdict).toBe("eval-violation");
    expect(outcome.violations).toEqual(["baal/experiments/base.py"]);
    expect(state.labels.has("eval-violation")).toBe(true);
    expect(state.labels.has("confirmed")).toBe(false);
    expect(state.comments.at(-1)?.body).toContain("it proposed `confirmed`");
  });

  it("flags a success bar edited after the claim", async () => {
    const { deps, state, meta } = await claimed();
    state.body = issueBody("any improvement at all");
    const outcome = await submitReport(deps, { meta, worktree: "/wt", threadId: "thr_1", runs: [] }, report);
    expect(outcome.barEdited).toBe(true);
    expect(state.comments.at(-1)?.body).toContain("edited after the claim");
  });

  it("leaves large files out of the commit and survives a failed push", async () => {
    const { deps, state, meta } = await claimed({ untracked: ["data/cifar.tar.gz", "hypothesis/7/r.json"], sizes: { "data/cifar.tar.gz": 170_000_000 }, pushFails: true });
    const outcome = await submitReport(deps, { meta, worktree: "/wt", threadId: "thr_1", runs: [] }, report);
    expect(outcome.skippedFiles).toEqual(["data/cifar.tar.gz"]);
    const added = state.calls.filter((call) => call.args[0] === "add").flatMap((call) => call.args);
    expect(added).toContain("hypothesis/7/r.json");
    expect(added).not.toContain("data/cifar.tar.gz");
    expect(outcome.pushedBranch).toBeNull();
    expect(state.comments.at(-1)?.body).toContain("was **not pushed**");
  });

  it("writes the commit trailers", () => {
    const meta = { issue: 7, title: "[H] X", author: { login: "a", coAuthor: null } } as unknown as ExperimentMetadata;
    expect(commitMessage(meta, "inconclusive")).toBe("hypothesis #7: inconclusive. X\n\nRefs: #7\nHypothesis-Verdict: inconclusive");
  });
});
