import { describe, expect, it } from "vitest";
import { profileByName, resolveProfiles, type Profile } from "../lib/profiles.ts";

const file = (path: string, frontmatter: string, body = "") => ({ path, text: `---\n${frontmatter}\n---\n${body}` });
const ok = (result: ReturnType<typeof resolveProfiles>) => {
  if (!result.ok) throw new Error(result.errors.join("\n"));
  return result;
};

describe("a repo with one RESEARCH.md", () => {
  it("is one implicit profile, exactly as before sub-projects", () => {
    const result = ok(resolveProfiles([file("RESEARCH.md", "train_cmd: python {config}\neval_cmd: python eval.py\neditable: [src/**]\nprotected: [eval.py]\nwandb_project: p", "How to run.")]));
    expect(result.implicit).toBe(true);
    expect(result.profiles).toHaveLength(1);
    expect(result.profiles[0]).toMatchObject({
      name: null,
      dir: "",
      commands: { train: "python {config}", eval: "python eval.py" },
      editable: ["src/**"],
      protected: ["eval.py"],
      wandbProject: "p",
      defaultBudgetHours: 48,
      seeds: 3,
      setup: [],
      setupDir: "",
      envSuffix: null,
      body: "How to run.",
    });
  });

  it("reports every missing field and unknown keys", () => {
    const result = resolveProfiles([file("RESEARCH.md", "train_cmd: x\nbudget: 3")]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const text = result.errors.join("\n");
    expect(text).toMatch(/editable/);
    expect(text).toMatch(/protected/);
    expect(text).toMatch(/wandb_project/);
    expect(text).toMatch(/budget/);
  });

  it("requires frontmatter in the root file", () => {
    expect(resolveProfiles([{ path: "RESEARCH.md", text: "# prose\n" }]).ok).toBe(false);
  });

  it("refuses shell syntax in a command when the file is read, not at run time", () => {
    const result = resolveProfiles([file("RESEARCH.md", "train_cmd: python x.py | tee log\neditable: [a]\nprotected: [b]\nwandb_project: p")]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(" ")).toMatch(/without a shell/);
  });
});

describe("named commands", () => {
  const base = "editable: [a]\nprotected: [b]\nwandb_project: p";

  it("accepts a commands map and lists the named placeholders of each", () => {
    const result = ok(resolveProfiles([file("RESEARCH.md", `commands:\n  train: "python -m t {init_ckpt} {run_dir} --config {config}"\n  eval: "python -m e --ckpt {run_dir}/best.pth"\n${base}`, "x")]));
    expect(result.profiles[0]?.commands).toEqual({ train: "python -m t {init_ckpt} {run_dir} --config {config}", eval: "python -m e --ckpt {run_dir}/best.pth" });
    expect(result.profiles[0]?.placeholders).toEqual({ train: ["init_ckpt"], eval: [] });
  });

  it("treats train_cmd and eval_cmd as aliases, and refuses both forms at once", () => {
    const both = resolveProfiles([file("RESEARCH.md", `train_cmd: a\ncommands:\n  train: b\n${base}`)]);
    expect(both.ok).toBe(false);
    if (!both.ok) expect(both.errors.join(" ")).toMatch(/train_cmd.*commands\.train/);
    const noTrain = resolveProfiles([file("RESEARCH.md", `commands:\n  eval: e\n${base}`)]);
    expect(noTrain.ok).toBe(false);
  });

  it("refuses a bad command name", () => {
    expect(resolveProfiles([file("RESEARCH.md", `commands:\n  train: t\n  "Bad Name": x\n${base}`)]).ok).toBe(false);
  });
});

// ai-research: one folder per sub-project, each with its own environment.
const AI_RESEARCH = [
  file(
    "RESEARCH.md",
    [
      "wandb_entity: safelyyou",
      "seeds: 1",
      "protected: [ai_research_common/eval/**]",
      "env:",
      "  UV_CACHE_DIR: /cache/uv",
      "  HF_HOME: /cache/hf",
      "authors:",
      "  janedoe: Jane Doe <jane@example.com>",
    ].join("\n"),
    "Shared notes for every sub-project.",
  ),
  file(
    "action_recognition/RESEARCH.md",
    [
      'train_cmd: "{env}/bin/python -m action_recognition.model.train {config}"',
      'eval_cmd: "{env}/bin/python -m action_recognition.model.evaluate --split val"',
      "editable: [config/**, action_recognition/model/**]",
      "protected: [action_recognition/model/evaluate.py, /action_recognition/data_prep/assign_splits.py]",
      "wandb_project: action_recognition",
      "seeds: 3",
      "env:",
      "  HF_HOME: /fast/hf",
      "setup:",
      '  - "uv venv {env} --allow-existing"',
      '  - "env UV_PROJECT_ENVIRONMENT={env} uv sync --frozen"',
      "data_dir: data",
    ].join("\n"),
    "How to train action recognition.",
  ),
  file(
    "pose_estimation/RESEARCH.md",
    [
      "name: pose",
      'commands:\n  train: "{env}/bin/python -m pose_estimation.rtmpose_native.train {init_ckpt} {run_dir} --config {config}"',
      "editable: [configs/**]",
      "protected: [pose_estimation/rtmpose_native/eval_ap.py]",
      "wandb_project: rtmpose",
      "setup:",
      '  - "uv venv {env} --allow-existing"',
      '  - "env UV_PROJECT_ENVIRONMENT={env} uv sync --frozen"',
    ].join("\n"),
  ),
];

describe("sub-projects in folders (ai-research)", () => {
  const result = ok(resolveProfiles(AI_RESEARCH));
  const ar = profileByName(result.profiles, "action_recognition") as Profile;
  const pose = profileByName(result.profiles, "pose") as Profile;

  it("finds one profile per folder file, named by folder or by `name`", () => {
    expect(result.implicit).toBe(false);
    expect(result.profiles.map((profile) => profile.name)).toEqual(["action_recognition", "pose"]);
    expect(ar.dir).toBe("action_recognition");
    expect(pose.dir).toBe("pose_estimation");
  });

  it("makes globs repo-relative: profile globs from its folder, a leading / from the repo root", () => {
    expect(ar.editable).toEqual(["action_recognition/config/**", "action_recognition/action_recognition/model/**"]);
    // Root protected globs accumulate; a profile cannot drop them.
    expect(ar.protected).toEqual(["ai_research_common/eval/**", "action_recognition/action_recognition/model/evaluate.py", "action_recognition/data_prep/assign_splits.py"]);
  });

  it("inherits shared settings from the root file, the profile winning", () => {
    expect(ar.env).toEqual({ UV_CACHE_DIR: "/cache/uv", HF_HOME: "/fast/hf" });
    expect(pose.env).toEqual({ UV_CACHE_DIR: "/cache/uv", HF_HOME: "/cache/hf" });
    expect(ar.wandbEntity).toBe("safelyyou");
    expect(ar.seeds).toBe(3);
    expect(pose.seeds).toBe(1);
    expect(pose.authors).toEqual({ janedoe: "Jane Doe <jane@example.com>" });
  });

  it("does not inherit commands, editable paths or the W&B project", () => {
    expect(pose.commands).toEqual({ train: expect.stringContaining("rtmpose_native.train") });
    expect(pose.wandbProject).toBe("rtmpose");
  });

  it("gives each profile with its own setup its own environment, built in its folder", () => {
    expect(ar.setupDir).toBe("action_recognition");
    expect(pose.setupDir).toBe("pose_estimation");
    expect(ar.envSuffix).toMatch(/^[0-9a-f]{10}$/);
    // Same commands, different folder: different environments.
    expect(pose.envSuffix).not.toBe(ar.envSuffix);
  });

  it("resolves a profile's relative data_dir against its folder", () => {
    expect(ar.dataDir).toBe("action_recognition/data");
    expect(pose.dataDir).toBeNull();
  });

  it("gives the agent the root prose first, then the profile's", () => {
    expect(ar.body).toBe("Shared notes for every sub-project.\n\n## Sub-project: action_recognition\n\nHow to train action recognition.");
    expect(pose.body).toBe("Shared notes for every sub-project.");
  });

  it("works without a root file", () => {
    const alone = ok(resolveProfiles(AI_RESEARCH.slice(1)));
    expect(alone.profiles.map((profile) => profile.name)).toEqual(["action_recognition", "pose"]);
    expect(profileByName(alone.profiles, "pose")?.protected).toEqual(["pose_estimation/pose_estimation/rtmpose_native/eval_ap.py"]);
  });
});

// ai-training: one Poetry environment, commands run from the repo root, areas share code.
const ai_codebase = file(
  "RESEARCH.md",
  [
    "wandb_entity: safelyyou",
    "protected: [ai_codebase/otg/otg_test.py]",
    "setup:",
    '  - "poetry install --no-root"',
    "subprojects:",
    "  detection:",
    '    train_cmd: "{env}/bin/python examples/training_scripts/train_yolo.py {config}"',
    "    editable: [examples/training_scripts/**, ai_codebase/yolo/**]",
    "    protected: [ai_codebase/object_detection/experiments/**]",
    "    wandb_project: detector-baselines",
    "    instructions: Use HPARAMS_YOLO as the baseline.",
    "  pseudolabeling:",
    '    commands:\n      train: "{env}/bin/python -m ai_codebase.pseudolabeling.scripts.build_teacher --config {config}"',
    "    editable: [ai_codebase/pseudolabeling/**]",
    "    protected: [ai_codebase/pseudolabeling/scripts/collect_results.py]",
    "    wandb_project: pseudolabeling",
  ].join("\n"),
  "Shared notes.",
);

describe("sub-projects in the root file (ai-training)", () => {
  const result = ok(resolveProfiles([ai_codebase]));
  const detection = profileByName(result.profiles, "detection") as Profile;
  const pl = profileByName(result.profiles, "pseudolabeling") as Profile;

  it("declares profiles that run from the repo root", () => {
    expect(result.implicit).toBe(false);
    expect(result.profiles.map((profile) => profile.name)).toEqual(["detection", "pseudolabeling"]);
    expect(detection.dir).toBe("");
    expect(detection.editable).toEqual(["examples/training_scripts/**", "ai_codebase/yolo/**"]);
    expect(detection.protected).toEqual(["ai_codebase/otg/otg_test.py", "ai_codebase/object_detection/experiments/**"]);
  });

  it("shares the root environment across profiles that inherit its setup", () => {
    expect(detection.setup).toEqual(["poetry install --no-root"]);
    expect(detection.setupDir).toBe("");
    expect(detection.envSuffix).toBeNull();
    expect(pl.envSuffix).toBeNull();
  });

  it("uses the entry's instructions as its prose", () => {
    expect(detection.body).toBe("Shared notes.\n\n## Sub-project: detection\n\nUse HPARAMS_YOLO as the baseline.");
  });

  it("honours an explicit dir", () => {
    const withDir = ok(resolveProfiles([file("RESEARCH.md", "subprojects:\n  tracking:\n    dir: ai_codebase/tracking\n    train_cmd: python eval_tracker.py {config}\n    editable: [configs/**]\n    protected: [eval_tracker.py]\n    wandb_project: t")]));
    expect(withDir.profiles[0]).toMatchObject({ dir: "ai_codebase/tracking", editable: ["ai_codebase/tracking/configs/**"], protected: ["ai_codebase/tracking/eval_tracker.py"] });
  });
});

describe("mistakes", () => {
  it("warns that root commands are unused once sub-projects exist", () => {
    const result = ok(resolveProfiles([file("RESEARCH.md", "train_cmd: python {config}\neditable: [a]\nwandb_project: x\nprotected: [b]"), ...AI_RESEARCH.slice(1)]));
    expect(result.warnings.join(" ")).toMatch(/root RESEARCH\.md.*train_cmd.*not inherited/);
  });

  it("refuses a name used twice", () => {
    const twice = resolveProfiles([ai_codebase, file("detection/RESEARCH.md", "train_cmd: t\neditable: [a]\nprotected: [b]\nwandb_project: p")]);
    expect(twice.ok).toBe(false);
    if (!twice.ok) expect(twice.errors.join(" ")).toMatch(/"detection" is defined twice/);
  });

  it("refuses paths that leave the repo", () => {
    const result = resolveProfiles([file("a/RESEARCH.md", "train_cmd: t\neditable: [../b/**]\nprotected: [c]\nwandb_project: p")]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(" ")).toMatch(/\.\./);
  });

  it("refuses subprojects outside the root file, and names each error's file", () => {
    const result = resolveProfiles([file("a/RESEARCH.md", "subprojects:\n  x:\n    train_cmd: t")]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(" ")).toMatch(/a\/RESEARCH\.md: .*only the root/);
  });

  it("skips a folder RESEARCH.md that has no frontmatter, with a warning", () => {
    const result = ok(resolveProfiles([...AI_RESEARCH, { path: "docs/RESEARCH.md", text: "# Notes on research\n" }]));
    expect(result.profiles).toHaveLength(2);
    expect(result.warnings.join(" ")).toMatch(/docs\/RESEARCH\.md has no frontmatter/);
  });

  it("names the profile in a missing-field error", () => {
    const result = resolveProfiles([file("RESEARCH.md", "subprojects:\n  detection:\n    train_cmd: t\n    editable: [a]\n    wandb_project: p")]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(" ")).toMatch(/detection: protected/);
  });
});
