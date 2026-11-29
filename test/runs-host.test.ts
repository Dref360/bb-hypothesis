import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createRunHost } from "../lib/runs-host.ts";

async function until<T>(fn: () => Promise<T>, ok: (value: T) => boolean, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (ok(value) || Date.now() > end) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "hyp-runs-"));
  const active: number[] = [];
  const host = createRunHost(join(dir, "state"), (count) => active.push(count));
  return { dir, host, active };
}

describe("run host (real processes)", () => {
  it("records the exit code and log, and passes argv without shell interpretation", async () => {
    const { dir, host, active } = await setup();
    const logPath = join(dir, "wt/runs/a/output.log");
    await host.start({ runId: "a", cwd: dir, argv: ["node", "-e", "console.log(process.argv[1], process.env.CUDA_VISIBLE_DEVICES); process.exit(3)", "$(id) ; `x`"], env: { CUDA_VISIBLE_DEVICES: "0" }, logPath });
    const info = await until(() => host.status(["a"], 4_000).then((r) => r.a), (r) => r?.state !== "running");
    expect(info).toMatchObject({ state: "exited", exitCode: 3 });
    expect(info?.endedAt).toBeGreaterThanOrEqual(info?.startedAt ?? Infinity);
    expect(await readFile(logPath, "utf8")).toBe("$(id) ; `x` 0\n");
    // The exit file can land before the process exit event is handled.
    await until(async () => active, (counts) => counts.length === 2);
    expect(active).toEqual([1, 0]);
  });

  it("stops a run's whole process group", async () => {
    const { dir, host } = await setup();
    // The shell wrapper's child sleeps; killing the group must stop both.
    await host.start({ runId: "b", cwd: dir, argv: ["sleep", "30"], env: {}, logPath: join(dir, "b.log") });
    expect((await host.status(["b"], 0)).b?.state).toBe("running");
    expect(await host.kill(["b"])).toEqual(["b"]);
    const info = await until(() => host.status(["b"], 0).then((r) => r.b), (r) => r?.state !== "running");
    expect(info?.state).toBe("killed");
  });

  it("reports a run that vanished without an exit code as lost, and unknown runs as null", async () => {
    const { dir, host } = await setup();
    const { pid } = await host.start({ runId: "c", cwd: dir, argv: ["sleep", "30"], env: {}, logPath: join(dir, "c.log") });
    process.kill(-pid, "SIGKILL");
    const info = await until(() => host.status(["c"], 0).then((r) => r.c), (r) => r?.state !== "running");
    expect(info?.state).toBe("lost");
    expect(info?.endedAt).not.toBeNull();
    expect((await host.status(["nope"], 0)).nope).toBeNull();
    await expect(host.start({ runId: "c", cwd: dir, argv: ["true"], env: {}, logPath: join(dir, "c2.log") })).rejects.toThrow(/already exists/);
  });
});
