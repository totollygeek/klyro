import { readFile } from "node:fs/promises";
import { z } from "zod";
import { isNotFound, writeFileAtomic } from "../fsutil.js";

const headSince = z.strictObject({ head: z.string(), since: z.number() });

const escalationSchema = z.strictObject({
  track: z.string(),
  ticket: z.string().optional(),
  session: z.string(),
  /** The session's activity state and since when (epoch ms) when it was raised; the page shows it only while both still hold. */
  state: z.string(),
  since: z.number(),
  /** When the clerk raised it to the owner. */
  at: z.number(),
  text: z.string(),
});

/** A stuck worker raised to the owner: its manager did not clear it in time, or no manager is listening. */
export type Escalation = z.infer<typeof escalationSchema>;

const stateSchema = z.strictObject({
  version: z.literal(1),
  /** Dedupe keys of events already written, with when, so each is sent once. */
  sent: z.record(z.string(), z.number()).default({}),
  /** Per PR: since when it has been ready to merge on this head. */
  readySince: z.record(z.string(), headSince).default({}),
  /** Per PR: since when GitHub has blocked an approved, green PR on this head. */
  blockedSince: z.record(z.string(), headSince).default({}),
  /** Per PR: since when its head has been green without passing the quality gate. */
  gateMissingSince: z.record(z.string(), headSince).default({}),
  /** Tickets the clerk moved to held to ask the owner about a merge. */
  heldForMerge: z.record(z.string(), z.number()).default({}),
  /** Per working ticket: when the clerk first saw it without a live worker or a PR. */
  workerMissing: z.record(z.string(), z.number()).default({}),
  /** Events that could not be written yet, per track; written first on the next run. */
  outbox: z
    .array(z.strictObject({ track: z.string(), event: z.record(z.string(), z.unknown()) }))
    .default([]),
  /** Owner merge approvals, keyed `<pr>@<head sha>`: a push makes them stale. */
  approvals: z.record(z.string(), z.number()).default({}),
  /** Stuck workers raised to the owner, keyed by cause; rebuilt on each run. */
  escalated: z.record(z.string(), escalationSchema).default({}),
  /**
   * Each ticket as last read from GitHub, keyed by its lowercased ref, so the
   * session watch runs on local inputs even when GitHub cannot be reached.
   */
  tickets: z
    .record(
      z.string(),
      z.strictObject({
        track: z.string(),
        status: z.string(),
        closed: z.boolean(),
        /** It has an open PR whose checks are still running: a worker that waits on them is not idle. */
        ciPending: z.boolean(),
      }),
    )
    .default({}),
  /** Per PR: the dependencies its head adds or changes, read once per push. */
  dependencies: z.record(z.string(), z.strictObject({ head: z.string(), at: z.number(), changes: z.array(z.string()) })).default({}),
  /**
   * Per ticket, keyed by its lowercased ref: the head commits of the owner's
   * PRs for it as last read. The janitor counts a branch as pushed when its
   * tip is one of them, after GitHub deleted the merged branch.
   */
  pullHeads: z.record(z.string(), z.strictObject({ at: z.number(), heads: z.array(z.string()) })).default({}),
});

export type ClerkState = z.infer<typeof stateSchema>;

/** Dedupe keys older than this are dropped, so the file stays small. */
const SENT_RETENTION_MS = 30 * 24 * 60 * 60_000;

export function emptyState(): ClerkState {
  return { version: 1, sent: {}, readySince: {}, blockedSince: {}, gateMissingSince: {}, heldForMerge: {}, workerMissing: {}, outbox: [], approvals: {}, escalated: {}, tickets: {}, dependencies: {}, pullHeads: {} };
}

/**
 * The clerk's memory between runs, in `<state>/clerk.json`. Losing it sends
 * some events again and restarts settle windows. A ticket the clerk held for
 * a merge approval then reads as an owner's hold and stays held until the
 * owner sets it back to review.
 */
export class ClerkStateStore {
  constructor(private readonly file: string) {}

  async read(): Promise<ClerkState> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return emptyState();
      throw error;
    }
    try {
      const parsed = stateSchema.safeParse(JSON.parse(text));
      if (parsed.success) return parsed.data;
    } catch {
      // fall through: a broken file starts over
    }
    return emptyState();
  }

  async write(state: ClerkState, now: number): Promise<void> {
    for (const [key, at] of Object.entries(state.sent)) {
      if (now - at > SENT_RETENTION_MS) delete state.sent[key];
    }
    for (const map of [state.approvals, state.workerMissing]) {
      for (const [key, at] of Object.entries(map)) if (now - at > SENT_RETENTION_MS) delete map[key];
    }
    // Timers of PRs that closed or merged elsewhere.
    for (const map of [state.readySince, state.blockedSince, state.gateMissingSince]) {
      for (const [key, entry] of Object.entries(map)) if (now - entry.since > SENT_RETENTION_MS) delete map[key];
    }
    for (const [key, entry] of Object.entries(state.dependencies)) if (now - entry.at > SENT_RETENTION_MS) delete state.dependencies[key];
    for (const [key, entry] of Object.entries(state.pullHeads)) if (now - entry.at > SENT_RETENTION_MS) delete state.pullHeads[key];
    await writeFileAtomic(this.file, `${JSON.stringify(state, null, 2)}\n`);
  }
}

export function approvalKey(pull: string, headSha: string): string {
  return `${pull.toLowerCase()}@${headSha}`;
}
