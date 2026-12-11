import { setTimeout as delay } from "node:timers/promises";

/** Time source, so tests can run with a fake clock and never sleep for real. */
export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** Runs `fn` after `ms` without keeping the process alive, and returns a cancel; tests pass their own instead. */
export type After = (ms: number, fn: () => void) => () => void;

export const realAfter: After = (ms, fn) => {
  const timer = setTimeout(fn, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: async (ms) => {
    if (ms > 0) await delay(ms);
  },
};
