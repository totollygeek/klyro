import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LockTimeoutError, withLock } from "../src/lock.js";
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

  it("waits for a live holder, then gives up", async () => {
    const file = join(await tempDir(), "x.lock");
    await writeFile(file, "4242\n");
    const clock = new FakeClock();
    await expect(withLock(file, { clock, waitMs: 2_000, retryMs: 500, isAlive: () => true }, async () => {})).rejects.toBeInstanceOf(
      LockTimeoutError,
    );
    expect(clock.sleeps).toEqual([500, 500, 500, 500]);
  });

  it("runs two callers one after the other", async () => {
    const file = join(await tempDir(), "x.lock");
    const clock = new FakeClock();
    const order: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = withLock(file, { clock }, async () => {
      order.push("first in");
      await gate;
      order.push("first out");
    });
    // The second sees the first's pid (this process, alive) and waits on the fake clock.
    const second = withLock(file, { clock: { now: () => clock.now(), sleep: async () => { order.push("second waits"); release(); await new Promise((r) => setImmediate(r)); } } }, async () => {
      order.push("second in");
    });
    await Promise.all([first, second]);
    expect(order).toContain("second waits");
    expect(order.indexOf("second in")).toBeGreaterThan(order.indexOf("first out"));
  });
});
