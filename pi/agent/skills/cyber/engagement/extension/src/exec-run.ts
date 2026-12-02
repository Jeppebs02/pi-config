// Runs a planned argv with execFile semantics: no shell, minimal environment, bounded output, hard
// timeout. Aborting kills the child. The child also dies if this process exits, so a scanner can
// never outlive its claim. The token never goes into the child's environment; it travels only as a
// header argument the policy built.

import { spawn } from "node:child_process";

export interface RunResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

const MAX_OUT = 1_000_000;

export function runArgv(
  bin: string,
  argv: string[],
  cwd: string,
  timeoutMs: number,
  abort?: AbortSignal,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/", LANG: "C.UTF-8" };
    const child = spawn(bin, argv, { cwd, env, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    const kill = () => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2000).unref();
    };
    const onExit = () => child.kill("SIGKILL");
    process.on("exit", onExit);
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      kill();
    };
    if (abort) {
      if (abort.aborted) onAbort();
      else abort.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout.on("data", (d: Buffer) => {
      if (stdout.length < MAX_OUT) stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < MAX_OUT) stderr += d.toString("utf8");
    });
    const cleanup = () => {
      clearTimeout(timer);
      process.off("exit", onExit);
      abort?.removeEventListener("abort", onAbort);
    };
    child.on("error", (e) => {
      cleanup();
      reject(e);
    });
    child.on("close", (code, signal) => {
      cleanup();
      resolve({ code, signal, stdout: stdout.slice(0, MAX_OUT), stderr: stderr.slice(0, MAX_OUT), timedOut, aborted });
    });
  });
}
