// Sorts hypothesis issues and claim records into the board's columns. Pure.
import type { Card, Column } from "../rpc-contract.ts";
import { usedHours, type RunRecord } from "./budget.ts";
import { parseIssueBody } from "./issue.ts";

export interface IssueRow {
  number: number;
  title: string;
  state: string;
  url: string;
  author: { login: string };
  labels: { name: string }[];
  body: string;
}

export interface BoardRecord {
  issue: number;
  threadId: string;
  status: "running" | "reported" | "released";
  verdict: string | null;
  closedBy: string | null;
  gpu: number | null;
  gpus?: number[];
  machine?: string | null;
  budgetHours: number;
  runs: RunRecord[];
  claimedAt: number;
  commentUrl: string | null;
}

const VERDICT_LABELS = ["confirmed", "refuted", "inconclusive", "eval-violation"];

export function columnFor(issue: IssueRow, record: BoardRecord | null): Column {
  const labels = new Set(issue.labels.map((label) => label.name));
  if (issue.state.toUpperCase() === "CLOSED") return "done";
  if (VERDICT_LABELS.some((label) => labels.has(label)) || record?.status === "reported") return "review";
  if (record?.status === "running" || labels.has("in-progress")) return "running";
  if (labels.has("approved")) return "queued";
  return "to-approve";
}

export function buildCards(issues: IssueRow[], records: BoardRecord[], now: number): Card[] {
  // The newest claim of each issue is the one that counts.
  const latest = new Map<number, BoardRecord>();
  for (const record of records) {
    const seen = latest.get(record.issue);
    if (seen === undefined || record.claimedAt > seen.claimedAt) latest.set(record.issue, record);
  }
  return issues
    .map((issue): Card => {
      const record = latest.get(issue.number) ?? null;
      const spec = parseIssueBody(issue.body);
      const labels = issue.labels.map((label) => label.name);
      const live = record !== null && record.status !== "released" ? record : null;
      return {
        issue: issue.number,
        title: issue.title.replace(/^\s*\[H\]\s*/i, ""),
        url: issue.url,
        author: issue.author.login,
        state: issue.state.toUpperCase() === "CLOSED" ? "closed" : "open",
        column: columnFor(issue, record),
        verdict: labels.find((label) => VERDICT_LABELS.includes(label)) ?? live?.verdict ?? null,
        closedBy: live?.closedBy ?? null,
        specProblem: spec.ok ? null : spec.errors.join(" "),
        successBar: spec.ok ? spec.spec.successBar : null,
        threadId: live?.threadId ?? null,
        gpu: live?.status === "running" ? live.gpu : null,
        gpus: live?.status === "running" ? (live.gpus && live.gpus.length > 0 ? live.gpus : live.gpu === null ? [] : [live.gpu]) : [],
        subproject: spec.ok ? spec.spec.subproject : null,
        machine: live?.status === "running" ? (live.machine ?? null) : null,
        budgetHours: live?.budgetHours ?? (spec.ok ? spec.spec.budgetHours : null),
        usedHours: live ? Number(usedHours(live.runs, now).toFixed(3)) : null,
        activeRuns: live?.runs.filter((run) => run.state === "running").length ?? 0,
        totalRuns: live?.runs.length ?? 0,
        commentUrl: live?.commentUrl ?? null,
      };
    })
    .sort((a, b) => b.issue - a.issue);
}
