import { readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EMPTY_LOCK_STALE_MS, LockTimeoutError, withLock } from "../src/lock.js";
import { FakeClock, tempDir } from "./helpers.js";

describe("withLock", () => {
  it("holds the lock with this pid while running and frees it after, even on error", async () => {
    const file = join(await tempDir(), "x.lock");
    const clock = new FakeClock();
    await withLock(file, { clock }, async () => {
      expect((await readFile(file, "utf8")).trim()).toBe(String(process.pid));
    });
    await expect(withLock(file, { clock }, async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await withLock(file, { clock }, async () => {});
  });

  it("takes over a lock whose process has died", async () => {
    const file = join(await tempDir(), "x.lock");
    await writeFile(file, "999999\n");
    expect(await withLock(file, { clock: new FakeClock(), isAlive: () => false }, async () => "ran")).toBe("ran");
  });

  it("takes over an empty lock left by a holder that died before writing its pid, but waits for a new one", async () => {
    const file = join(await tempDir(), "x.lock");
    await writeFile(file, "");
    const clock = new FakeClock();
    await expect(withLock(file, { clock, waitMs: 1_000, retryMs: 500 }, async () => {})).rejects.toThrow(/\(starting\)/);
    const old = new Date(Date.now() - EMPTY_LOCK_STALE_MS - 1_000);
    await utimes(file, old, old);
    expect(await withLock(file, { clock }, async () => "ran")).toBe("ran");
  });

  it("waits for a live holder, then gives up", async () => {
    const file = join(await tempDir(), "x.lock");
    await writeFile(file, "4242\n");
    const clock = new FakeClock();
    await expect(withLock(file, { clock, waitMs: 2_000, retryMs: 500, isAlive: () => true }, async () => {})).rejects.toBeInstanceOf(
      LockTimeoutError,
    );
    expect(clock.sleeps).toEqual([500, 500, 500, 500]);
  });

  it("makes a second caller wait until the first has finished", async () => {
    const file = join(await tempDir(), "x.lock");
    const order: string[] = [];
    let entered: () => void = () => {};
    const firstIn = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = withLock(file, { clock: new FakeClock() }, async () => {
      order.push("first in");
      entered();
      await gate;
      order.push("first out");
    });
    // Start the second only once the first holds the lock. Its first wait
    // opens the gate, so the first finishes and frees the lock.
    await firstIn;
    const second = withLock(
      file,
      {
        clock: {
          now: () => 0,
          sleep: async () => {
            order.push("second waits");
            release();
            await new Promise((resolve) => setImmediate(resolve));
          },
        },
      },
      async () => {
        order.push("second in");
      },
    );
    await Promise.all([first, second]);
    expect(order.slice(0, 2)).toEqual(["first in", "second waits"]);
    expect(order.indexOf("second in")).toBeGreaterThan(order.indexOf("first out"));
  });
});
