import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, resolve as resolvePath } from "node:path";
import { CommandError } from "./errors";

/** Receives diagnostic messages. VS Code's `LogOutputChannel` satisfies it. */
export interface Logger {
  debug(message: string): void;
}

export interface RunOptions {
  readonly cwd: string;
  readonly logger?: Logger;
  readonly env?: NodeJS.ProcessEnv;
  /** Data for the standard input, which is empty by default. */
  readonly input?: string | Uint8Array;
  /** Exit codes that don't count as a failure, by default only 0. */
  readonly successCodes?: readonly number[];
  /** Time limit for the command, by default 60 s. */
  readonly timeoutMs?: number;
  /**
   * Time for the command to exit on SIGTERM after it exceeds the time limit, by
   * default 2 s. If it is still running after that, it is killed.
   */
  readonly gracePeriodMs?: number;
}

export interface RunResult {
  readonly exitCode: number;
  readonly stdout: Buffer;
}

/**
 * Run a command without a shell and return its output.
 *
 * If the command can't be started, fails, or exceeds the time limit, throw
 * `CommandError`.
 */
export function run(
  command: string,
  args: readonly string[],
  options: RunOptions,
): Promise<RunResult> {
  const {
    cwd,
    logger,
    env,
    input = "",
    successCodes = [0],
    timeoutMs = 60_000,
    gracePeriodMs = 2000,
  } = options;
  const start = performance.now();

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, windowsHide: true });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    // A command that exits without reading its input is judged by its exit code.
    child.stdin.on("error", () => {});
    child.stdin.end(input);

    const logOutcome = (outcome: string) => {
      const duration = Math.round(performance.now() - start);
      logger?.debug(
        `${command} ${args.join(" ")}: ${outcome} after ${duration} ms`,
      );
    };

    const onClose = (exitCode: number | null, signal: string | null) => {
      clearTimeout(timer);
      const outcome = signal ?? `exit code ${exitCode}`;
      logOutcome(outcome);
      if (exitCode !== null && successCodes.includes(exitCode)) {
        resolve({ exitCode, stdout: Buffer.concat(stdout) });
      } else {
        const message = Buffer.concat(stderr).toString().trim();
        reject(new CommandError(command, args, message || outcome));
      }
    };
    child.on("close", onClose);
    child.on("error", (error) => {
      clearTimeout(timer);
      const details = describeStartError(command, cwd, error);
      reject(new CommandError(command, args, details));
    });

    const onTimeout = async () => {
      // A command that exits with a success code after SIGTERM has still failed.
      child.off("close", onClose);
      await stop(child, gracePeriodMs);
      logOutcome("timed out");
      const details = `timed out after ${timeoutMs / 1000} s`;
      reject(new CommandError(command, args, details));
    };
    const timer = setTimeout(() => void onTimeout(), timeoutMs);
  });
}

/** Return a message for the user about a command that can't be started. */
function describeStartError(
  command: string,
  cwd: string,
  error: NodeJS.ErrnoException,
): string {
  // ENOENT is also reported if the working directory doesn't exist.
  if (error.code !== "ENOENT" || !existsSync(cwd)) {
    return error.message;
  }
  const isBareName = basename(command) === command;
  if (isBareName) {
    return "program not found in $PATH";
  }
  // ENOENT is also reported if a script exists, but its interpreter doesn't.
  if (existsSync(resolvePath(cwd, command))) {
    return error.message;
  }
  return "file doesn't exist";
}

/**
 * Close the pipes to a process, ask it to exit, and wait for the exit.
 *
 * If the process is still running after *gracePeriodMs*, kill it and return
 * without waiting any longer.
 */
async function stop(
  child: ChildProcessWithoutNullStreams,
  gracePeriodMs: number,
): Promise<void> {
  // Don't wait for the pipes to close by themselves. Processes started by the
  // child can hold the other ends open long after the child has exited.
  child.stdin.destroy();
  child.stdout.destroy();
  child.stderr.destroy();

  const hasExited = child.exitCode !== null || child.signalCode !== null;
  if (hasExited) {
    return;
  }

  // Git removes its lock files on SIGTERM, but can't do so on SIGKILL. A
  // leftover lock would make later commands fail.
  child.kill("SIGTERM");

  // Wait for the exit, so that the process can't interfere with what the caller
  // does next.
  await new Promise<void>((resolve) => {
    const killTimer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, gracePeriodMs);
    child.once("exit", () => {
      clearTimeout(killTimer);
      resolve();
    });
  });
}
