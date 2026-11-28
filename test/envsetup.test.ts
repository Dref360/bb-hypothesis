import { describe, expect, it } from "vitest";
import { advance, describeEnv, newBuild, setupHash, setupSteps } from "../lib/envsetup.ts";

const site = { hostId: "h", cwd: "/repo", prefix: "env-x" };
const setup = ["uv venv {env} --allow-existing", "uv pip install --python {env}/bin/python -e ."];

describe("environment builds", () => {
  it("fills {env} into each setup step", () => {
    expect(setupSteps(setup, "/repo/.venv")).toEqual([
      ["uv", "venv", "/repo/.venv", "--allow-existing"],
      ["uv", "pip", "install", "--python", "/repo/.venv/bin/python", "-e", "."],
    ]);
    expect(setupHash(setup)).toBe(setupHash([...setup]));
    expect(setupHash(setup)).not.toBe(setupHash(setup.slice(1)));
  });

  it("starts step 1, moves on after a clean exit, and is ready after the last", () => {
    let env = newBuild(setup, "/repo/.venv", site, 0);
    let step = advance(env, { kind: "running" }, 1);
    expect(step.start).toBe(0);
    env = { ...step.env, stepRunIds: ["a"] };
    expect(advance(env, { kind: "running" }, 2).start).toBeNull();
    step = advance(env, { kind: "exited", exitCode: 0, logTail: "" }, 3);
    expect(step).toMatchObject({ start: 1, env: { step: 1, state: "building" } });
    env = { ...step.env, stepRunIds: ["a", "b"] };
    step = advance(env, { kind: "exited", exitCode: 0, logTail: "" }, 4);
    expect(step).toMatchObject({ start: null, env: { state: "ready", readyAt: 4 } });
    expect(describeEnv(step.env, "shared")).toBe("shared environment at /repo/.venv: ready");
  });

  it("fails with the command and log tail", () => {
    const env = { ...newBuild(setup, "/v", site, 0), stepRunIds: ["a"] };
    const step = advance(env, { kind: "exited", exitCode: 2, logTail: "error: no python 3.11\n" }, 1);
    expect(step.env.state).toBe("failed");
    expect(step.env.error).toMatch(/step 1\/2 \(`uv venv \/v --allow-existing`\) failed: exit 2\nerror: no python 3.11/);
  });
});
