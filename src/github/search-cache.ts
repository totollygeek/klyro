import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Clock } from "../clock.js";
import { withLock } from "../lock.js";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "../fsutil.js";

export interface SearchResult<T> {
  readonly value: T;
  /** False when GitHub was rate limited and this is the last good answer. */
  readonly fresh: boolean;
  /** When the value was read from GitHub, ISO 8601. */
  readonly fetchedAt: string;
}

export class GitHubUnavailableError extends Error {
  constructor(
    readonly key: string,
    readonly pausedUntil: number,
  ) {
    super(`GitHub is rate limited until ${new Date(pausedUntil).toISOString()} and no earlier answer is kept for "${key}"`);
    this.name = "GitHubUnavailableError";
  }
}

export interface SearchCacheOptions {
  /** Directory for kept answers and the files shared between Klyro's jobs. */
  readonly dir: string;
  readonly clock: Clock;
  /** Least time between the end of one search and the start of the next. */
  readonly spacingMs: number;
  /** Pause used when a rate-limit error carries no reset time. */
  readonly defaultPauseMs?: number;
  readonly onWarn?: (message: string) => void;
}

interface CacheEntry<T> {
  readonly key: string;
  readonly fetchedAt: string;
  readonly value: T;
}

const PAUSE_FILE = "github-pause.json";
const LAST_SEARCH_FILE = "github-last-search.json";
const TIMES_LOCK = "github-times.lock";

/**
 * Runs GitHub searches one at a time, a few seconds apart, and keeps the last
 * good answer for each. After a rate-limit error it stops calling GitHub until
 * the limit resets and serves kept answers instead.
 *
 * The pause and the end time of the last search are kept on disk, so Klyro's
 * separate scheduled jobs (clerk, runner) honour each other's pause and
 * spacing. Both files only move forward: each write reads, takes the later
 * time and saves under one lock, so a job never shortens another's pause.
 * Two jobs that start in the same instant can still overlap once; the
 * throttling in the GitHub client covers that edge.
 */
export class SearchCache {
  private queue: Promise<unknown> = Promise.resolve();
  private lastEnd = Number.NEGATIVE_INFINITY;

  constructor(private readonly options: SearchCacheOptions) {}

  search<T>(key: string, run: () => Promise<T>): Promise<SearchResult<T>> {
    const next = this.queue.then(() => this.runOne(key, run));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async runOne<T>(key: string, run: () => Promise<T>): Promise<SearchResult<T>> {
    const { clock } = this.options;
    const pausedUntil = await this.readTime(PAUSE_FILE);
    if (pausedUntil > clock.now()) return this.fromCache<T>(key, pausedUntil);

    const lastEnd = Math.max(this.lastEnd, await this.readTime(LAST_SEARCH_FILE));
    const wait = lastEnd + this.options.spacingMs - clock.now();
    if (wait > 0) await clock.sleep(wait);

    let value: T;
    try {
      value = await run();
    } catch (error) {
      const until = rateLimitedUntil(error, clock.now(), this.options.defaultPauseMs ?? 60_000);
      if (until === undefined) throw error;
      // A pause that cannot be saved still holds for this answer.
      const longest = await this.extendTime(PAUSE_FILE, until).catch((saveError: unknown) => {
        this.warn(saveError);
        return until;
      });
      // Await here: `finally` below awaits a write, and an un-awaited rejection
      // would be reported as unhandled in the meantime.
      return await this.fromCache<T>(key, longest);
    } finally {
      this.lastEnd = clock.now();
      await this.extendTime(LAST_SEARCH_FILE, this.lastEnd).catch((error: unknown) => this.warn(error));
    }

    const entry: CacheEntry<T> = { key, fetchedAt: new Date(clock.now()).toISOString(), value };
    // GitHub answered; a failure to keep the answer must not lose it.
    await writeFileAtomic(this.entryFile(key), JSON.stringify(entry)).catch((error: unknown) => this.warn(error));
    return { value, fresh: true, fetchedAt: entry.fetchedAt };
  }

  /** The last answer kept for `key`, without calling GitHub; undefined when none is kept. */
  async peek<T>(key: string): Promise<T | undefined> {
    const entry = await readJson<CacheEntry<T>>(this.entryFile(key));
    return entry?.key === key ? entry.value : undefined;
  }

  private async fromCache<T>(key: string, pausedUntil: number): Promise<SearchResult<T>> {
    const entry = await readJson<CacheEntry<T>>(this.entryFile(key));
    if (entry === undefined || entry.key !== key) throw new GitHubUnavailableError(key, pausedUntil);
    return { value: entry.value, fresh: false, fetchedAt: entry.fetchedAt };
  }

  private async readTime(file: string): Promise<number> {
    const data = await readJson<{ at?: unknown }>(join(this.options.dir, file));
    return typeof data?.at === "number" ? data.at : Number.NEGATIVE_INFINITY;
  }

  /** Saves `at` unless the file already holds a later time, under a lock the other jobs share; returns the time kept. */
  private async extendTime(file: string, at: number): Promise<number> {
    await ensurePrivateDir(this.options.dir);
    const lock = { clock: this.options.clock, waitMs: 30_000, retryMs: 50 };
    return withLock(join(this.options.dir, TIMES_LOCK), lock, async () => {
      const kept = Math.max(at, await this.readTime(file));
      await writeFileAtomic(join(this.options.dir, file), JSON.stringify({ at: kept }));
      return kept;
    });
  }

  private entryFile(key: string): string {
    const hash = createHash("sha256").update(key).digest("hex").slice(0, 32);
    return join(this.options.dir, "search", `${hash}.json`);
  }

  private warn(error: unknown): void {
    (this.options.onWarn ?? ((m: string) => process.stderr.write(`${m}\n`)))(
      `klyro: could not write the GitHub search cache: ${(error as Error).message}`,
    );
  }
}

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch (error) {
    if (isNotFound(error) || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

type Headers = Record<string, string | number | undefined>;

interface OctokitLikeError {
  status?: unknown;
  message?: unknown;
  /** RequestError: the HTTP response. GraphqlResponseError: the JSON body, without headers. */
  response?: { headers?: Headers };
  /** GraphqlResponseError keeps the HTTP headers here. */
  headers?: Headers;
  errors?: Array<{ type?: unknown }>;
}

/**
 * Returns the epoch milliseconds until which GitHub asked us to stop, or
 * undefined when the error is not a rate limit. Reads both Octokit error
 * shapes: RequestError (REST, HTTP errors) and GraphqlResponseError.
 */
export function rateLimitedUntil(error: unknown, now: number, defaultPauseMs: number): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const e = error as OctokitLikeError;
  const headers: Headers = e.response?.headers ?? e.headers ?? {};
  const graphQlLimited = Array.isArray(e.errors) && e.errors.some((item) => item?.type === "RATE_LIMITED");
  const httpLimited =
    (e.status === 403 || e.status === 429) &&
    (String(headers["x-ratelimit-remaining"]) === "0" ||
      headers["retry-after"] !== undefined ||
      (typeof e.message === "string" && /rate limit/i.test(e.message)));
  if (!graphQlLimited && !httpLimited) return undefined;

  const retryAfter = Number(headers["retry-after"]);
  if (Number.isFinite(retryAfter) && retryAfter > 0) return now + retryAfter * 1000;
  const reset = Number(headers["x-ratelimit-reset"]);
  if (Number.isFinite(reset) && reset * 1000 > now) return reset * 1000;
  return now + defaultPauseMs;
}
