// A scripted stand-in for gh and git on the host, shared by the P1 tests.
import type { ExecInput, ExecOutput } from "../contract.ts";
import { FIELD } from "../lib/issue.ts";
import type { ExperimentDeps } from "../lib/experiment.ts";

/** Mirrors baal's committed RESEARCH.md frontmatter. */
export const BAAL_RESEARCH = `---
train_cmd: poetry run python {config}
editable: [experiments/**, baal/active/heuristics/**, baal/bayesian/**]
protected: [baal/utils/metrics.py, baal/metrics/**, baal/experiments/**, baal/active/dataset/**, tests/**]
wandb_project: baal
seeds: 3
env:
  PYTHONPATH: "{worktree}"
---
How to run experiments in baal.
`;

export function issueBody(bar = "iterations=10 beats iterations=1 on every seed") {
  return [
    `### ${FIELD.hypothesis}`, "", "More MC iterations improve F1.", "",
    `### ${FIELD.metric}`, "", "macro F1 on the test split", "",
    `### ${FIELD.successBar}`, "", bar, "",
    `### ${FIELD.baseline}`, "", "iterations=1", "",
    `### ${FIELD.budgetHours}`, "", "8", "",
    `### ${FIELD.notes}`, "", "_No response_",
  ].join("\n");
}

export interface FakeState {
  labels: Set<string>;
  comments: { body: string; createdAt: string }[];
  body: string;
  author: string;
  me: string;
  /** Paths `git diff --name-only base` reports. */
  tracked: string[];
  untracked: string[];
  sizes: Record<string, number>;
  /** Comments another claimer posts right after ours. */
  rivalClaimFirst: boolean;
  pushFails: boolean;
  /** Issues `gh issue create` filed. */
  created: { title: string; labels: string[]; body: string }[];
  /** The issue's state for `gh issue view --json state`. */
  issueState: "OPEN" | "CLOSED";
  /** What `gh issue list` returns. */
  listed: { number: number; updatedAt: string; labels: { name: string }[] }[];
  /** RESEARCH.md files on the base branch, by repo-relative path. */
  research: Record<string, string>;
  calls: { tool: string; args: string[]; cwd: string; stdin?: string }[];
}

export function fakeGithub(overrides: Partial<FakeState> = {}) {
  const state: FakeState = {
    labels: new Set(["hypothesis", "approved"]),
    comments: [],
    body: issueBody(),
    author: "janedoe",
    me: "Dref360",
    tracked: [],
    untracked: [],
    sizes: {},
    rivalClaimFirst: false,
    pushFails: false,
    listed: [],
    issueState: "OPEN",
    created: [],
    research: { "RESEARCH.md": BAAL_RESEARCH },
    calls: [],
    ...overrides,
  };
  const ok = (stdout = ""): ExecOutput => ({ exitCode: 0, stdout, stderr: "", timedOut: false, notFound: false, truncated: false });
  const fail = (stderr: string, exitCode = 1): ExecOutput => ({ exitCode, stdout: "", stderr, timedOut: false, notFound: false, truncated: false });
  const flag = (args: string[], name: string) => args.flatMap((arg, i) => (arg === name ? [args[i + 1] as string] : []));

  async function exec(input: ExecInput): Promise<ExecOutput> {
    const { tool, args } = input;
    state.calls.push({ tool, args, cwd: input.cwd, stdin: input.stdin });
    if (tool === "git") {
      switch (args[0]) {
        case "remote": return ok("git@github.com:baal-org/baal.git\n");
        case "rev-parse": return ok(args[1] === "HEAD" ? "c0ffee1234567890\n" : "ba5e5ha1234567890\n");
        case "show": {
          const path = (args[1] ?? "").slice((args[1] ?? "").indexOf(":") + 1);
          const text = state.research[path];
          return text === undefined ? fail(`fatal: path '${path}' does not exist`, 128) : ok(text);
        }
        case "grep": {
          const rev = args[args.indexOf("--") - 1] ?? "";
          const paths = Object.keys(state.research);
          return paths.length === 0 ? { ...ok(), exitCode: 1 } : ok(paths.map((path) => `${rev}:${path}`).join("\n") + "\n");
        }
        case "diff": return args[1] === "--cached" ? { ...ok(), exitCode: 1 } : ok(state.tracked.join("\n"));
        case "ls-files": return args.includes("--cached") ? ok(Object.keys(state.research).join("\n")) : ok(state.untracked.join("\n"));
        case "add": case "commit": return ok();
        case "push": return state.pushFails ? fail("rejected: non-fast-forward") : ok();
      }
    }
    if (tool === "nvidia-smi") return ok("0, NVIDIA GeForce RTX 5070 Ti\n");
    if (tool === "gh") {
      if (args[0] === "api" && args[1] === "user") return ok(`${state.me}\n`);
      if (args[0] === "api") return ok(JSON.stringify({ id: 4242, name: "Jane Doe" }));
      if (args[0] === "repo") return ok("master\n");
      if (args[0] === "issue" && args[1] === "list") return ok(JSON.stringify(state.listed));
      if (args[0] === "issue" && args[1] === "create") {
        state.created.push({ title: flag(args, "--title")[0] ?? "", labels: flag(args, "--label"), body: input.stdin ?? "" });
        return ok(`https://github.com/baal-org/baal/issues/${400 + state.created.length}\n`);
      }
      if (args[0] === "issue" && args[1] === "close") {
        state.issueState = "CLOSED";
        state.comments.push({ body: flag(args, "--comment")[0] ?? "", createdAt: "t2" });
        return ok();
      }
      if (args[0] === "issue" && args[1] === "view" && args.includes(".state")) return ok(`${state.issueState}\n`);
      if (args[0] === "issue" && args[1] === "view") {
        return ok(JSON.stringify({
          number: Number(args[2]) || 7, title: "[H] More MC iterations improve F1", body: state.body, state: "OPEN",
          url: "https://github.com/baal-org/baal/issues/7", author: { login: state.author },
          labels: [...state.labels].map((name) => ({ name })), comments: state.comments,
        }));
      }
      if (args[0] === "issue" && args[1] === "edit") {
        for (const label of flag(args, "--add-label")) state.labels.add(label);
        for (const label of flag(args, "--remove-label")) state.labels.delete(label);
        return ok();
      }
      if (args[0] === "issue" && args[1] === "comment") {
        if (state.rivalClaimFirst && (input.stdin ?? "").includes("bb-hypothesis:claim")) {
          state.comments.push({ body: "<!-- bb-hypothesis:claim nonce=rival -->", createdAt: "t0" });
        }
        state.comments.push({ body: input.stdin ?? "", createdAt: "t1" });
        return ok(`https://github.com/baal-org/baal/issues/7#issuecomment-${state.comments.length}\n`);
      }
    }
    return fail(`unexpected ${tool} ${args.join(" ")}`);
  }

  const deps: ExperimentDeps = {
    exec,
    sizes: async (_root, paths) => Object.fromEntries(paths.map((path) => [path, state.sizes[path] ?? 100])),
    now: () => 1_000,
    nonce: () => "nonce1",
  };
  return { state, deps, exec };
}
