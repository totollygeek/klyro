import { open, readFile, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import type { Clock } from "./clock.js";
import { ensurePrivateDir } from "./fsutil.js";

/** An empty lock file older than this was left by a holder that died before writing its pid. */
export const EMPTY_LOCK_STALE_MS = 10_000;

export class LockTimeoutError extends Error {
  constructor(file: string, holder: string) {
    super(`another klyro (${holder}) still holds ${file}; try again when it finishes`);
    this.name = "LockTimeoutError";
  }
}

export interface LockOptions {
  readonly clock: Clock;
  /** How long to wait for another holder. */
  readonly waitMs?: number;
  readonly retryMs?: number;
  /** Whether a process is still alive; tests replace it. */
  readonly isAlive?: (pid: number) => boolean;
}

/**
 * Runs `fn` while holding an exclusive lock file, so two `klyro` processes
 * never change the same state at once. The file holds the holder's pid; a
 * lock whose process has died is taken over, so a crash never blocks for good.
 */
export async function withLock<T>(file: string, options: LockOptions, fn: () => Promise<T>): Promise<T> {
  const { clock, waitMs = 15 * 60_000, retryMs = 500, isAlive = processAlive } = options;
  await ensurePrivateDir(dirname(file));
  const deadline = clock.now() + waitMs;
  for (;;) {
    try {
      const handle = await open(file, "wx", 0o600);
      try {
        await handle.writeFile(`${process.pid}\n`);
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const text = (await readFile(file, "utf8").catch(() => "")).trim();
      const holder = Number(text);
      // An empty file is a holder that has not written its pid yet: wait for it,
      // unless it has stayed empty long enough that its holder must have died.
      const dead =
        text === ""
          ? await stat(file).then((s) => Date.now() - s.mtimeMs > EMPTY_LOCK_STALE_MS, () => false)
          : !Number.isInteger(holder) || holder <= 0 || !isAlive(holder);
      if (dead) {
        await rm(file, { force: true });
        continue;
      }
      if (clock.now() >= deadline) throw new LockTimeoutError(file, text === "" ? "starting" : `pid ${holder}`);
      await clock.sleep(retryMs);
    }
  }
  try {
    return await fn();
  } finally {
    await rm(file, { force: true });
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: alive, owned by someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
