import { describe, expect, it } from "vitest";
import { buildCards, columnFor, type BoardRecord, type IssueRow } from "../lib/board.ts";
import { issueBodyFrom, parseIssueBody } from "../lib/issue.ts";
import { issueBody } from "./fake-github.ts";

const issue = (number: number, labels: string[], state = "OPEN", body = issueBody()): IssueRow => ({
  number, title: `[H] Idea ${number}`, state, url: `u${number}`, author: { login: "janedoe" }, labels: labels.map((name) => ({ name })), body,
});
const record = (issueNumber: number, status: BoardRecord["status"], extra: Partial<BoardRecord> = {}): BoardRecord => ({
  issue: issueNumber, threadId: `thr_${issueNumber}`, status, verdict: null, closedBy: null, gpu: 0, budgetHours: 8, runs: [], claimedAt: 1, commentUrl: null, ...extra,
});

describe("board columns", () => {
  it("sorts issues by stage", () => {
    expect(columnFor(issue(1, ["hypothesis"]), null)).toBe("to-approve");
    expect(columnFor(issue(2, ["hypothesis", "approved"]), null)).toBe("queued");
    expect(columnFor(issue(3, ["hypothesis", "approved", "in-progress"]), null)).toBe("running");
    expect(columnFor(issue(4, ["hypothesis", "approved"]), record(4, "running"))).toBe("running");
    expect(columnFor(issue(5, ["hypothesis", "refuted"]), null)).toBe("review");
    expect(columnFor(issue(6, ["hypothesis", "refuted"], "CLOSED"), null)).toBe("done");
    // A released claim puts the issue back in the queue.
    expect(columnFor(issue(7, ["hypothesis", "approved"]), record(7, "released"))).toBe("queued");
  });

  it("builds cards with budget, runs and the newest claim's thread", () => {
    const H = 3_600_000;
    const runs = [{ runId: "r", name: "r", kind: "train" as const, argv: [], runDir: "d", logPath: "/l", startedAt: 0, endedAt: null, state: "running" as const, exitCode: null }];
    const cards = buildCards(
      [issue(8, ["hypothesis", "approved", "in-progress"]), issue(9, ["hypothesis"], "OPEN", "no template")],
      [record(8, "released", { claimedAt: 1, threadId: "old" }), record(8, "running", { claimedAt: 2, threadId: "new", runs })],
      H,
    );
    expect(cards.map((card) => card.issue)).toEqual([9, 8]);
    expect(cards[1]).toMatchObject({ column: "running", threadId: "new", gpu: 0, usedHours: 1, activeRuns: 1, totalRuns: 1, title: "Idea 8" });
    expect(cards[0]?.specProblem).toMatch(/required field "Hypothesis"/);
  });

  it("writes issue bodies the parser reads back", () => {
    const spec = { subproject: null, hypothesis: "h", metric: "m", successBar: "s", baseline: null, budgetHours: 4, gpus: null, notes: "n\nmore" };
    expect(parseIssueBody(issueBodyFrom(spec))).toEqual({ ok: true, spec });
  });
});
