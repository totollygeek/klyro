import { watch } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";
import { formatIssueRef, type IssueRef } from "../tickets/ref.js";

/** What happened. Managers read these and decide what to do next. */
export const EVENT_TYPES = [
  "claimed",
  "claim-failed",
  "pr-opened",
  "ci-failed",
  "changes-requested",
  "conflicts",
  "merge-needs-approval",
  "merge-blocked",
  "merge-failed",
  "merged",
  "pr-closed",
  "worker-gone",
  "ready-low",
  "decision-answered",
  /** The runner skipped a ready ticket whose brief is not reviewed as it stands; once per ticket and brief text. */
  "brief-not-reviewed",
  /** A worker asked its manager with `klyro worker ask`. */
  "worker-question",
  /** A worker waits on a permission prompt or a question in its own screen. */
  "worker-waiting",
  /** A worker ended its turn while its ticket is still working with no ready PR. */
  "worker-idle",
  /** A worker wrote nothing to its transcript for a while, with no turn end recorded: maybe hung. */
  "worker-quiet",
  /** A ready, green PR lacks a success klyro/security or klyro/review status on its head (the quality gate). */
  "quality-gate-missing",
  /** The janitor kept a worktree with uncommitted or unpushed work that nothing touched for days. */
  "worktree-kept",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

const eventSchema = z.strictObject({
  /** Counts up from 1 within one track's log; never reused, even after trimming. */
  id: z.number().int().min(1),
  at: z.iso.datetime(),
  type: z.enum(EVENT_TYPES),
  track: z.string(),
  ticket: z.string().optional(),
  pr: z.string().optional(),
  /** The session the event is about, for the worker-* events. */
  session: z.string().optional(),
  detail: z.string(),
});

export type KlyroEvent = z.infer<typeof eventSchema>;
export type NewEvent = Omit<KlyroEvent, "id" | "at" | "track">;

/** Kept per track; past MAX_EVENTS the oldest are dropped down to KEEP_EVENTS. */
const MAX_EVENTS = 2000;
const KEEP_EVENTS = 1000;

/** Waits until `dir` may have changed, or `ms` passed. Tests replace it. */
export type ChangeWaiter = (dir: string, ms: number) => Promise<void>;

/** fs.watch on the events folder, with a timeout so a missed notice costs at most `ms`. */
export const watchForChange: ChangeWaiter = (dir, ms) =>
  new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      watcher?.close();
      resolve();
    };
    const timer = setTimeout(finish, ms);
    let watcher: ReturnType<typeof watch> | undefined;
    try {
      watcher = watch(dir, finish);
      watcher.on("error", finish);
    } catch {
      // No watcher: the timeout alone wakes us.
    }
  });

export interface EventBusOptions {
  readonly dir: string;
  readonly clock: Clock;
  readonly waitForChange?: ChangeWaiter;
}

/**
 * One append-only JSON-lines log per track under `<state>/events`. The clerk
 * and the runner append; a manager blocks in `wait` until something new
 * arrives, which costs no model calls while nothing happens.
 */
export class EventBus {
  constructor(private readonly options: EventBusOptions) {}

  async append(track: IssueRef, events: readonly NewEvent[]): Promise<KlyroEvent[]> {
    if (events.length === 0) return [];
    await ensurePrivateDir(this.options.dir);
    const file = this.fileFor(track);
    return withLock(`${file}.lock`, { clock: this.options.clock, waitMs: 60_000, retryMs: 100 }, async () => {
      const existing = await this.readFile(file);
      let next = (existing.at(-1)?.id ?? 0) + 1;
      const at = new Date(this.options.clock.now()).toISOString();
      const added = events.map((event) => eventSchema.parse({ ...event, id: next++, at, track: formatIssueRef(track) }));
      const all = [...existing, ...added];
      if (all.length > MAX_EVENTS) {
        await writeFileAtomic(file, lines(all.slice(-KEEP_EVENTS)));
      } else {
        await appendFile(file, lines(added), { mode: 0o600 });
      }
      return added;
    });
  }

  /** Events with an id above `after`, oldest first. */
  async read(track: IssueRef, after = 0): Promise<KlyroEvent[]> {
    return (await this.readFile(this.fileFor(track))).filter((event) => event.id > after);
  }

  /**
   * Returns the events after `after`, waiting up to `timeoutMs` for the first
   * one. An empty list means the wait timed out.
   */
  async wait(track: IssueRef, after: number, timeoutMs: number): Promise<KlyroEvent[]> {
    await ensurePrivateDir(this.options.dir);
    const waitForChange = this.options.waitForChange ?? watchForChange;
    const deadline = this.options.clock.now() + timeoutMs;
    for (;;) {
      const found = await this.read(track, after);
      if (found.length > 0) return found;
      const left = deadline - this.options.clock.now();
      if (left <= 0) return [];
      // Woken early by any change in the folder; the re-read decides.
      await waitForChange(this.options.dir, Math.min(left, 30_000));
    }
  }

  /** The id a reader last took, kept so a manager resumes where it stopped. */
  async cursor(track: IssueRef): Promise<number> {
    try {
      const value = Number((await readFile(this.cursorFile(track), "utf8")).trim());
      return Number.isInteger(value) && value >= 0 ? value : 0;
    } catch (error) {
      if (isNotFound(error)) return 0;
      throw error;
    }
  }

  async setCursor(track: IssueRef, id: number): Promise<void> {
    await writeFileAtomic(this.cursorFile(track), `${id}\n`);
  }

  private fileFor(track: IssueRef): string {
    return join(this.options.dir, `${trackKey(track)}.jsonl`);
  }

  private cursorFile(track: IssueRef): string {
    return join(this.options.dir, `${trackKey(track)}.cursor`);
  }

  /** Skips a line that does not parse, such as one cut short by a crash. */
  private async readFile(file: string): Promise<KlyroEvent[]> {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    const events: KlyroEvent[] = [];
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const parsed = eventSchema.safeParse(JSON.parse(line));
        if (parsed.success) events.push(parsed.data);
      } catch {
        // a torn line
      }
    }
    return events;
  }
}

/** A file name for a track: `owner__repo__n`, lowercased, with only safe characters. */
export function trackKey(ref: IssueRef): string {
  return `${ref.owner}__${ref.repo}__${ref.number}`.toLowerCase().replace(/[^a-z0-9_.-]/g, "-");
}

function lines(events: readonly KlyroEvent[]): string {
  return events.map((event) => `${JSON.stringify(event)}\n`).join("");
}
