import { spawn } from "node:child_process";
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
}

export interface RunResult {
  readonly exitCode: number;
  readonly stdout: Buffer;
}

/**
 * Run a command without a shell and return its output.
 *
 * If the command can't be started or fails, throw `CommandError`.
 */
export function run(
  command: string,
  args: readonly string[],
  options: RunOptions,
): Promise<RunResult> {
  const { cwd, logger, env, input = "", successCodes = [0] } = options;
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

    child.on("error", (error) =>
      reject(new CommandError(command, args, error.message)),
    );
    child.on("close", (exitCode, signal) => {
      const duration = Math.round(performance.now() - start);
      const outcome = signal ?? `exit code ${exitCode}`;
      logger?.debug(
        `${command} ${args.join(" ")}: ${outcome} after ${duration} ms`,
      );
      if (exitCode !== null && successCodes.includes(exitCode)) {
        resolve({ exitCode, stdout: Buffer.concat(stdout) });
      } else {
        const message = Buffer.concat(stderr).toString().trim();
        reject(new CommandError(command, args, message || outcome));
      }
    });
  });
}
