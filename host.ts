// Host entry: runs on the machine that holds the research repo. It only
// launches the allow-listed tools in contract.ts, without a shell.
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve as resolvePath } from "node:path";
import {
  experimental_defineHostEntry,
  type ExperimentalHostRpcContext,
  type ExperimentalHostWorkerLease,
} from "@get-bb/plugin-sdk/host";
import { createRunHost, type RunHost } from "./lib/runs-host.ts";
import {
  HOST_OUTPUT_CAP_BYTES,
  hostContract,
  type ExecOutput,
} from "./contract.ts";

function cap(text: string): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= HOST_OUTPUT_CAP_BYTES) {
    return { text, truncated: false };
  }
  const cut = Buffer.from(text, "utf8")
    .subarray(0, HOST_OUTPUT_CAP_BYTES)
    .toString("utf8");
  return { text: `${cut}\n…[truncated]`, truncated: true };
}

// One run manager per worker. While any run it started is alive, it holds a
// worker lease so the daemon does not idle-evict the worker under it. The
// lease is taken from the call that starts the first active run.
let runs: RunHost | null = null;
let lease: ExperimentalHostWorkerLease | null = null;
let callContext: ExperimentalHostRpcContext | null = null;
function runHost(context: ExperimentalHostRpcContext): RunHost {
  callContext = context;
  runs ??= createRunHost(join(context.experimental_paths.dataDir, "runs"), (active) => {
    if (active > 0 && lease === null && callContext !== null) lease = callContext.experimental_retainWorker();
    if (active === 0 && lease !== null) {
      void lease.dispose();
      lease = null;
    }
  });
  return runs;
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    runStart: (input, context) => runHost(context).start(input),
    runStatus: async ({ runIds, tailBytes }, context) => ({ runs: await runHost(context).status(runIds, tailBytes) }),
    runKill: async ({ runIds }, context) => ({ killed: await runHost(context).kill(runIds) }),
    sizes: async ({ root, paths }) => {
      const sizes: Record<string, number | null> = {};
      await Promise.all(
        paths.map(async (path) => {
          const full = resolvePath(root, path);
          const rel = relative(root, full);
          if (rel.startsWith("..") || isAbsolute(rel)) {
            sizes[path] = null;
            return;
          }
          sizes[path] = await stat(full).then((info) => info.size, () => null);
        }),
      );
      return { sizes };
    },
    exec: (input, context) =>
      new Promise<ExecOutput>((resolve) => {
        const child = execFile(
          input.tool,
          input.args,
          {
            cwd: input.cwd,
            timeout: input.timeoutMs,
            maxBuffer: HOST_OUTPUT_CAP_BYTES * 4,
            signal: context.signal,
            env: {
              ...process.env,
              GH_PROMPT_DISABLED: "1",
              GH_NO_UPDATE_NOTIFIER: "1",
              GIT_TERMINAL_PROMPT: "0",
              NO_COLOR: "1",
            },
          },
          (error, stdout, stderr) => {
            const out = cap(String(stdout ?? ""));
            const err = cap(String(stderr ?? ""));
            const code = (error as NodeJS.ErrnoException | null)?.code;
            const notFound = code === "ENOENT";
            const timedOut =
              error !== null &&
              (error as { killed?: boolean }).killed === true &&
              !context.signal.aborted;
            const exitCode =
              error === null
                ? 0
                : typeof (error as { code?: unknown }).code === "number"
                  ? ((error as { code: number }).code)
                  : null;
            resolve({
              exitCode,
              stdout: out.text,
              stderr: notFound ? `${input.tool}: not found on PATH` : err.text,
              timedOut,
              notFound,
              truncated: out.truncated || err.truncated,
            });
          },
        );
        if (input.stdin !== undefined) child.stdin?.end(input.stdin);
        else child.stdin?.end();
      }),
  },
});
