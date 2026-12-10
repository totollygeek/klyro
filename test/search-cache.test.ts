import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createGitHubClient } from "../src/github/client.js";
import { GitHubUnavailableError, rateLimitedUntil, SearchCache } from "../src/github/search-cache.js";
import { FakeClock, fakeGraphQlFetch, tempDir } from "./helpers.js";

function rateLimitError(headers: Record<string, string>) {
  return Object.assign(new Error("API rate limit exceeded"), { status: 403, response: { headers } });
}

/** Gets a real Octokit error by sending one request to a fake GitHub. */
async function octokitError(answer: Parameters<typeof fakeGraphQlFetch>[0], kind: "rest" | "graphql"): Promise<unknown> {
  const client = createGitHubClient({ token: "t", fetch: fakeGraphQlFetch(answer).fetch, throttle: false, onWarn: () => {} });
  try {
    if (kind === "rest") await client.request("GET /search/issues", { q: "is:pr" });
    else await client.graphql("query { viewer { login } }");
  } catch (error) {
    return error;
  }
  throw new Error("expected the request to fail");
}

describe("SearchCache", () => {
  it("spaces searches apart and runs them one at a time", async () => {
    const clock = new FakeClock();
    const cache = new SearchCache({ dir: await tempDir(), clock, spacingMs: 2000 });
    let active = 0;
    let maxActive = 0;
    const run = (value: number) => async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active -= 1;
      return value;
    };
    const results = await Promise.all([cache.search("a", run(1)), cache.search("b", run(2)), cache.search("c", run(3))]);
    expect(results.map((r) => r.value)).toEqual([1, 2, 3]);
    expect(results.every((r) => r.fresh)).toBe(true);
    expect(maxActive).toBe(1);
    expect(clock.sleeps).toEqual([2000, 2000]);
  });

  it("keeps the spacing across processes sharing the state directory", async () => {
    const clock = new FakeClock();
    const dir = await tempDir();
    await new SearchCache({ dir, clock, spacingMs: 2000 }).search("a", async () => 1);
    clock.advance(500);
    const other = new SearchCache({ dir, clock, spacingMs: 2000 });
    await other.search("b", async () => 2);
    expect(clock.sleeps).toEqual([1500]);
  });

  it("serves the last good answer while rate limited, and pauses later calls", async () => {
    const clock = new FakeClock();
    const dir = await tempDir();
    const cache = new SearchCache({ dir, clock, spacingMs: 0 });
    await cache.search("q", async () => ["pr-1"]);

    const reset = Math.floor(clock.now() / 1000) + 600;
    const limited = await cache.search("q", async () => {
      throw rateLimitError({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) });
    });
    expect(limited).toMatchObject({ value: ["pr-1"], fresh: false });

    // A new process (a new cache on the same dir) honours the pause without calling GitHub.
    const next = new SearchCache({ dir, clock, spacingMs: 0 });
    let called = false;
    const paused = await next.search("q", async () => {
      called = true;
      return ["pr-2"];
    });
    expect(called).toBe(false);
    expect(paused.fresh).toBe(false);

    clock.advance(601_000);
    const resumed = await next.search("q", async () => ["pr-2"]);
    expect(resumed).toMatchObject({ value: ["pr-2"], fresh: true });
  });

  it("never shortens a longer pause another job recorded", async () => {
    const clock = new FakeClock();
    const dir = await tempDir();
    const a = new SearchCache({ dir, clock, spacingMs: 0, defaultPauseMs: 60_000 });
    const b = new SearchCache({ dir, clock, spacingMs: 0, defaultPauseMs: 60_000 });
    await a.search("q", async () => 1);
    const longReset = Math.floor(clock.now() / 1000) + 3600;

    // b's call is in flight when a records a one-hour pause; b then gets a
    // secondary limit with no reset time, which would mean only 60 s.
    await b.search("q", async () => {
      await a.search("q", async () => {
        throw rateLimitError({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(longReset) });
      });
      throw rateLimitError({});
    });

    clock.advance(120_000);
    let called = false;
    const later = await new SearchCache({ dir, clock, spacingMs: 0 }).search("q", async () => {
      called = true;
      return 2;
    });
    expect(called).toBe(false);
    expect(later.fresh).toBe(false);
  });

  it("never moves the last search time back when a job that started earlier finishes later", async () => {
    const clock = new FakeClock();
    const dir = await tempDir();
    const slow = new SearchCache({ dir, clock, spacingMs: 2000 });
    const fast = new SearchCache({ dir, clock, spacingMs: 2000 });
    const startedAt = clock.now();
    // The slow job's search ends first in wall time but at an earlier clock time than the fast one's.
    await slow.search("a", async () => {
      clock.advance(1000);
      await fast.search("b", async () => {
        clock.advance(5000);
        return 2;
      });
      clock.time = startedAt + 1000;
      return 1;
    });
    clock.time = startedAt + 6000;
    clock.sleeps.length = 0;
    await new SearchCache({ dir, clock, spacingMs: 2000 }).search("c", async () => 3);
    expect(clock.sleeps).toEqual([2000]);
  });

  it("still serves the kept answer when the pause cannot be saved", async () => {
    const clock = new FakeClock();
    const dir = await tempDir();
    const warnings: string[] = [];
    const cache = new SearchCache({ dir, clock, spacingMs: 0, onWarn: (m) => warnings.push(m) });
    await cache.search("q", async () => ["pr-1"]);
    // A live holder keeps the times lock for good, so saving the pause times out.
    await writeFile(join(dir, "github-times.lock"), `${process.pid}\n`);
    const result = await cache.search("q", async () => {
      throw rateLimitError({});
    });
    expect(result).toMatchObject({ value: ["pr-1"], fresh: false });
    expect(warnings.some((w) => w.includes("still holds"))).toBe(true);
  });

  it("says GitHub is unavailable when rate limited with nothing kept", async () => {
    const clock = new FakeClock();
    const cache = new SearchCache({ dir: await tempDir(), clock, spacingMs: 0 });
    await expect(
      cache.search("never", async () => {
        throw rateLimitError({ "retry-after": "30" });
      }),
    ).rejects.toBeInstanceOf(GitHubUnavailableError);
  });

  it("returns a fresh answer even when keeping it fails", async () => {
    const clock = new FakeClock();
    const dir = await tempDir();
    await mkdir(join(dir, "search"), { recursive: true });
    await chmod(join(dir, "search"), 0o500);
    const warnings: string[] = [];
    const cache = new SearchCache({ dir, clock, spacingMs: 0, onWarn: (m) => warnings.push(m) });
    try {
      await expect(cache.search("q", async () => "fresh")).resolves.toMatchObject({ value: "fresh", fresh: true });
      expect(warnings).toEqual([expect.stringContaining("could not write the GitHub search cache")]);
    } finally {
      await chmod(join(dir, "search"), 0o700);
    }
  });

  it("passes other errors through and keeps the queue moving", async () => {
    const clock = new FakeClock();
    const cache = new SearchCache({ dir: await tempDir(), clock, spacingMs: 0 });
    const failed = cache.search("x", async () => {
      throw Object.assign(new Error("Bad credentials"), { status: 401 });
    });
    const after = cache.search("y", async () => "ok");
    await expect(failed).rejects.toThrow("Bad credentials");
    await expect(after).resolves.toMatchObject({ value: "ok" });
  });
});

describe("rateLimitedUntil", () => {
  const now = 1_000_000;

  it("reads a real Octokit REST rate-limit error", async () => {
    const error = await octokitError(
      {
        status: 403,
        body: { message: "API rate limit exceeded" },
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "2000" },
      },
      "rest",
    );
    expect(rateLimitedUntil(error, now, 60_000)).toBe(2_000_000);
  });

  it("reads a real Octokit GraphQL RATE_LIMITED error and its reset header", async () => {
    const error = await octokitError(
      {
        body: { data: null, errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] },
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "3000" },
      },
      "graphql",
    );
    expect(rateLimitedUntil(error, now, 60_000)).toBe(3_000_000);
  });

  it("prefers retry-after, then the reset header, then the default pause", () => {
    expect(rateLimitedUntil(rateLimitError({ "retry-after": "5" }), now, 60_000)).toBe(now + 5000);
    expect(
      rateLimitedUntil(Object.assign(new Error("x"), { status: 429, response: { headers: { "retry-after": "x" } } }), now, 60_000),
    ).toBe(now + 60_000);
  });

  it("ignores errors that are not rate limits", async () => {
    const notFound = await octokitError({ status: 404, body: { message: "Not Found" } }, "rest");
    expect(rateLimitedUntil(notFound, now, 1000)).toBeUndefined();
    expect(rateLimitedUntil(Object.assign(new Error("Resource not accessible"), { status: 403 }), now, 1000)).toBeUndefined();
    expect(rateLimitedUntil("boom", now, 1000)).toBeUndefined();
  });
});
