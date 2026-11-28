// Host-side run management. Each run is a detached process group:
//   /bin/sh -c '"$@"; echo $? > "$HYP_EXIT_FILE"' sh <argv...>
// argv reaches the shell as positional parameters, never as script text, so
// nothing in it is interpreted. The exit code and end time land in files,
// which outlive this worker.
import { spawn } from "node:child_process";
import { mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RunInfo, RunStartInput } from "../contract.ts";

interface RunState {
  runId: string;
  pid: number;
  startedAt: number;
  logPath: string;
  killedAt: number | null;
  lostAt: number | null;
}

const WRAPPER = '"$@"; code=$?; echo "$code" > "$HYP_EXIT_FILE"; exit "$code"';

export interface RunHost {
  start(input: RunStartInput): Promise<{ pid: number; startedAt: number }>;
  status(runIds: string[], tailBytes: number): Promise<Record<string, RunInfo | null>>;
  kill(runIds: string[]): Promise<string[]>;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function tail(path: string, bytes: number): Promise<string> {
  if (bytes === 0) return "";
  try {
    const handle = await open(path, "r");
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, bytes);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, size - length);
      return buffer.toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return "";
  }
}

export function createRunHost(stateDir: string, onActiveChange: (active: number) => void): RunHost {
  const statePath = (runId: string) => join(stateDir, `${runId}.json`);
  const exitPath = (runId: string) => join(stateDir, `${runId}.exit`);
  let active = 0;

  async function readState(runId: string): Promise<RunState | null> {
    try {
      return JSON.parse(await readFile(statePath(runId), "utf8")) as RunState;
    } catch {
      return null;
    }
  }

  async function info(state: RunState, tailBytes: number): Promise<RunInfo> {
    const logTail = await tail(state.logPath, tailBytes);
    const exit = await stat(exitPath(state.runId)).then(
      async (file) => ({ code: Number((await readFile(exitPath(state.runId), "utf8")).trim()), at: file.mtimeMs }),
      () => null,
    );
    if (exit !== null && Number.isFinite(exit.code)) {
      return { state: "exited", pid: state.pid, exitCode: exit.code, startedAt: state.startedAt, endedAt: Math.round(exit.at), logTail };
    }
    if (alive(state.pid)) {
      return { state: "running", pid: state.pid, exitCode: null, startedAt: state.startedAt, endedAt: null, logTail };
    }
    if (state.killedAt !== null) {
      return { state: "killed", pid: state.pid, exitCode: null, startedAt: state.startedAt, endedAt: state.killedAt, logTail };
    }
    // Gone without an exit file: killed from outside, or the machine rebooted.
    if (state.lostAt === null) {
      state.lostAt = Date.now();
      await writeFile(statePath(state.runId), JSON.stringify(state));
    }
    return { state: "lost", pid: state.pid, exitCode: null, startedAt: state.startedAt, endedAt: state.lostAt, logTail };
  }

  return {
    async start(input) {
      await mkdir(stateDir, { recursive: true });
      if ((await readState(input.runId)) !== null) throw new Error(`run ${input.runId} already exists`);
      const logPath = input.logPath ?? join(stateDir, `${input.runId}.log`);
      await mkdir(dirname(logPath), { recursive: true });
      const log = await open(logPath, "a");
      try {
        const child = spawn("/bin/sh", ["-c", WRAPPER, "sh", ...input.argv], {
          cwd: input.cwd,
          env: { ...process.env, ...input.env, HYP_EXIT_FILE: exitPath(input.runId) },
          detached: true,
          stdio: ["ignore", log.fd, log.fd],
        });
        const pid = await new Promise<number>((resolve, reject) => {
          child.once("error", reject);
          child.once("spawn", () => resolve(child.pid as number));
        });
        const startedAt = Date.now();
        await writeFile(statePath(input.runId), JSON.stringify({ runId: input.runId, pid, startedAt, logPath, killedAt: null, lostAt: null } satisfies RunState));
        active += 1;
        onActiveChange(active);
        child.once("exit", () => {
          active -= 1;
          onActiveChange(active);
        });
        child.unref();
        return { pid, startedAt };
      } finally {
        await log.close();
      }
    },

    async status(runIds, tailBytes) {
      const out: Record<string, RunInfo | null> = {};
      for (const runId of runIds) {
        const state = await readState(runId);
        out[runId] = state === null ? null : await info(state, tailBytes);
      }
      return out;
    },

    async kill(runIds) {
      const killed: string[] = [];
      for (const runId of runIds) {
        const state = await readState(runId);
        if (state === null || !alive(state.pid)) continue;
        try {
          process.kill(-state.pid, "SIGTERM"); // the whole process group
        } catch {
          continue;
        }
        state.killedAt = Date.now();
        await writeFile(statePath(runId), JSON.stringify(state));
        killed.push(runId);
        const pid = state.pid;
        setTimeout(() => {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            /* already gone */
          }
        }, 10_000).unref();
      }
      return killed;
    },
  };
}
