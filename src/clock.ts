import { setTimeout as delay } from "node:timers/promises";

/** Time source, so tests can run with a fake clock and never sleep for real. */
export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: async (ms) => {
    if (ms > 0) await delay(ms);
  },
};
