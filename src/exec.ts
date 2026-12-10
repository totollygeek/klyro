import { execFile } from "node:child_process";

export interface RunResult {
  /** Exit code; 127 when the program was not found, 124 when it timed out. */
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunOptions {
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  /** Written to the program's standard input, which is then closed; without it stdin stays open. */
  readonly input?: string;
  /** Working directory; the caller's when omitted. */
  readonly cwd?: string;
}

/** Runs a program without a shell. Never throws for a non-zero exit. */
export type Runner = (program: string, args: readonly string[], options?: RunOptions) => Promise<RunResult>;

export const runProcess: Runner = (program, args, options = {}) =>
  new Promise((resolve) => {
    const child = execFile(
      program,
      [...args],
      { timeout: options.timeoutMs ?? 30_000, env: options.env ?? process.env, ...(options.cwd !== undefined ? { cwd: options.cwd } : {}), maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const errno = (error as NodeJS.ErrnoException).code;
        if (errno === "ENOENT") {
          resolve({ code: 127, stdout: "", stderr: `${program}: not found` });
          return;
        }
        if (error.killed) {
          resolve({ code: 124, stdout, stderr: `${program}: timed out after ${options.timeoutMs ?? 30_000} ms` });
          return;
        }
        const code = typeof error.code === "number" ? error.code : 1;
        resolve({ code, stdout, stderr: stderr || error.message });
      },
    );
    if (options.input !== undefined) child.stdin?.end(options.input);
  });
