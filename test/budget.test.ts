import { describe, expect, it } from "vitest";
import { commandPlaceholders, fillCommand, formatHours, newWarnings, runEnv, runId, splitCommand, usedHours, type RunRecord } from "../lib/budget.ts";

const H = 3_600_000;
const run = (startedAt: number, endedAt: number | null): RunRecord => ({
  runId: "r", name: "r", kind: "train", argv: [], runDir: "d", logPath: "/l", startedAt, endedAt, state: endedAt === null ? "running" : "exited", exitCode: 0,
});

describe("budget", () => {
  it("sums every run, open runs up to now, concurrent runs each", () => {
    expect(usedHours([run(0, 2 * H), run(H, null)], 3 * H)).toBeCloseTo(4);
  });

  it("counts GPU-hours: a run on 4 GPUs costs as much as 4 runs on one", () => {
    expect(usedHours([{ ...run(0, H), gpus: [0, 1, 2, 3] }, { ...run(0, H), gpus: [4] }], 2 * H)).toBeCloseTo(5);
  });

  it("announces each threshold once", () => {
    expect(newWarnings(6.1, 8, [])).toEqual([0.75]);
    expect(newWarnings(7.3, 8, [0.75])).toEqual([0.9]);
    expect(newWarnings(7.3, 8, [0.75, 0.9])).toEqual([]);
    expect(newWarnings(7.3, 8, [])).toEqual([0.75, 0.9]);
  });

  it("formats hours", () => {
    expect(formatHours(0.1)).toBe("6m");
    expect(formatHours(2.25)).toBe("2.3h");
    expect(formatHours(31.4)).toBe("31h");
  });
});

describe("commands", () => {
  it("splits like a shell for words and quotes, and refuses shell syntax", () => {
    expect(splitCommand(`poetry run python {config} --name "a b" 'c d' e\\ f`)).toEqual(["poetry", "run", "python", "{config}", "--name", "a b", "c d", "e f"]);
    expect(() => splitCommand("python x.py | tee log")).toThrow(/without a shell/);
    expect(() => splitCommand("python $(evil)")).toThrow(/without a shell/);
    expect(() => splitCommand("python 'x")).toThrow(/unterminated/);
  });

  it("fills {config} as separate words and {run_dir} as text", () => {
    expect(fillCommand("poetry run python {config}", ["exp.py", "--seed", "0"], "h/1/runs/x")).toEqual(["poetry", "run", "python", "exp.py", "--seed", "0"]);
    expect(fillCommand("python train.py --config={config} --out {run_dir}/m", ["a.yaml"], "h/1/runs/x")).toEqual(["python", "train.py", "--config=a.yaml", "--out", "h/1/runs/x/m"]);
    // #305: {run_dir} and {env} are filled in the agent's arguments too.
    expect(fillCommand("{env}/bin/python {config}", ["x.py", "--output", "{run_dir}/smoke.json", "--py={env}"], "h/305/runs/r", "/v")).toEqual(["/v/bin/python", "x.py", "--output", "h/305/runs/r/smoke.json", "--py=/v"]);
    // An argument cannot smuggle shell syntax: it stays one literal word.
    expect(fillCommand("python {config}", ["x.py; rm -rf /"], "d")).toEqual(["python", "x.py; rm -rf /"]);
  });

  it("fills named placeholders from params, each one literal word, and {worktree} and {subproject}", () => {
    const template = "{env}/bin/python -m pose.train {init_ckpt} {run_dir} --config {config} --root={worktree} --sub {subproject}";
    expect(commandPlaceholders(template)).toEqual(["init_ckpt"]);
    expect(
      fillCommand(template, ["configs/q3.yaml"], "h/9/runs/r", "/v", "/d", { worktree: "/wt", subproject: "/wt/pose", params: { init_ckpt: "{data}/rtm l.pth" } }),
    ).toEqual(["/v/bin/python", "-m", "pose.train", "/d/rtm l.pth", "h/9/runs/r", "--config", "configs/q3.yaml", "--root=/wt", "--sub", "/wt/pose"]);
    expect(() => fillCommand(template, [], "d")).toThrow(/needs params `init_ckpt`/);
    expect(() => fillCommand("python {config}", [], "d", "", "", { params: { lr: "1" } })).toThrow(/no placeholder for `lr`/);
    // A param cannot smuggle shell syntax either.
    expect(fillCommand("python t.py --ckpt {ckpt}", [], "d", "", "", { params: { ckpt: "a; rm -rf /" } })).toEqual(["python", "t.py", "--ckpt", "a; rm -rf /"]);
  });

  it("names runs and sets the GPU and W&B environment", () => {
    expect(runId(304, 3, "It10 / Seed 0")).toBe("i304-003-it10-seed-0");
    const env = runEnv({ issue: 304, issueUrl: "u", runId: "i304-003-x", name: "x", runDirAbs: "/wt/h", gpu: 0, wandbProject: "baal", wandbEntity: null });
    expect(env).toMatchObject({ CUDA_VISIBLE_DEVICES: "0", WANDB_PROJECT: "baal", WANDB_RUN_GROUP: "issue-304", WANDB_TAGS: "hypothesis,issue-304", HYPOTHESIS_RUN_DIR: "/wt/h" });
    expect(env).not.toHaveProperty("WANDB_ENTITY");
  });

  it("adds RESEARCH.md env with placeholders, but never lets it override the GPU or W&B", () => {
    const env = runEnv({
      issue: 1, issueUrl: "u", runId: "r", name: "r", runDirAbs: "/wt/h/1/runs/r", gpu: 1, wandbProject: null, wandbEntity: null,
      worktree: "/wt", extra: { PYTHONPATH: "{worktree}", OUT: "{run_dir}/x", CUDA_VISIBLE_DEVICES: "0,1,2", WANDB_TAGS: "mine" },
    });
    expect(env).toMatchObject({ PYTHONPATH: "/wt", OUT: "/wt/h/1/runs/r/x", CUDA_VISIBLE_DEVICES: "1", WANDB_TAGS: "hypothesis,issue-1" });
  });

  it("gives a multi-GPU run every GPU it holds", () => {
    const env = runEnv({ issue: 1, issueUrl: "u", runId: "r", name: "r", runDirAbs: "/wt/h", gpu: [2, 3], wandbProject: null, wandbEntity: null });
    expect(env.CUDA_VISIBLE_DEVICES).toBe("2,3");
  });
});
