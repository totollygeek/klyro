import { join } from "node:path";
import type { Clock } from "../clock.js";
import type { EventBus, NewEvent } from "../events/bus.js";
import { LockTimeoutError, withLock } from "../lock.js";
import type { SessionService, SessionState } from "../sessions/service.js";
import { isStartable, type Ticket } from "../tickets/model.js";
import { formatIssueRef, type IssueRef, parseIssueRef, sameIssue } from "../tickets/ref.js";
import type { TrackRegistry } from "../tracks/registry.js";
import type { TrackService } from "../tracks/service.js";

/** States in which a worker holds a working slot (as SessionService counts them). */
const LIVE: ReadonlySet<SessionState> = new Set(["running", "needs-trust", "needs-attention"]);

export interface RunnerDeps {
  readonly tracks: Pick<TrackService, "read" | "setStatus" | "readBrief">;
  readonly registry: Pick<TrackRegistry, "list">;
  readonly sessions: Pick<SessionService, "list" | "startWorker">;
  readonly events: Pick<EventBus, "append">;
  readonly config: { readonly maxWorkingSessions: number };
  readonly stateDir: string;
  readonly clock: Clock;
}

export interface Candidate {
  readonly track: IssueRef;
  readonly ticket: Ticket;
}

export type RunnerOutcome =
  | { readonly kind: "busy" }
  | { readonly kind: "full"; readonly working: number; readonly limit: number }
  | { readonly kind: "nothing"; readonly notes: readonly string[] }
  | { readonly kind: "ran"; readonly claimed: readonly IssueRef[]; readonly failed: readonly string[]; readonly notes: readonly string[] };

/**
 * The runner: claims the top startable ticket of each active track and starts
 * a worker for it, while working slots are free. It calls no model; with
 * nothing to claim it exits after one GitHub read per track.
 */
export class PipelineRunner {
  constructor(private readonly deps: RunnerDeps) {}

  /**
   * What a run would claim, without changing anything. A fresh read of each
   * track; a track GitHub could not answer for right now is skipped, never
   * claimed from a cached copy.
   */
  async peek(): Promise<{ candidates: Candidate[]; notes: string[]; working: number }> {
    const notes: string[] = [];
    const live = (await this.deps.sessions.list()).filter((v) => v.record.role === "worker" && LIVE.has(v.state));
    const busy = live.map((v) => parseIssueRef(v.record.ref));
    const candidates: Candidate[] = [];
    for (const entry of await this.deps.registry.list()) {
      const name = formatIssueRef(entry.ref);
      if (entry.switches.paused) {
        notes.push(`${name}: paused`);
        continue;
      }
      let view;
      try {
        view = await this.deps.tracks.read(entry.ref);
      } catch (error) {
        notes.push(`${name}: could not be read (${(error as Error).message})`);
        continue;
      }
      if (!view.fresh) {
        notes.push(`${name}: GitHub is rate limited; claims nothing from a cached copy`);
        continue;
      }
      if (view.track.closed) {
        notes.push(`${name}: the track issue is closed`);
        continue;
      }
      let ticket: Candidate["ticket"] | undefined;
      for (const t of view.track.tickets) {
        if (!isStartable(t) || busy.some((b) => sameIssue(b, t.ref))) continue;
        // A ready label set by hand skips `klyro brief write`; a worker cannot deliver without a brief.
        const why = await this.briefProblem(t.ref);
        if (why === undefined) {
          ticket = t;
          break;
        }
        notes.push(`${formatIssueRef(t.ref)}: not claimed: ${why}`);
      }
      if (ticket === undefined) notes.push(`${name}: nothing startable`);
      else candidates.push({ track: entry.ref, ticket });
    }
    return { candidates, notes, working: live.length };
  }

  /**
   * One run: at most one claim per track, and never past
   * `maxWorkingSessions`. Only one runner runs at a time; a second exits.
   */
  async run(): Promise<RunnerOutcome> {
    try {
      return await withLock(join(this.deps.stateDir, "runner.lock"), { clock: this.deps.clock, waitMs: 0 }, () =>
        this.runLocked(),
      );
    } catch (error) {
      if (error instanceof LockTimeoutError) return { kind: "busy" };
      throw error;
    }
  }

  private async runLocked(): Promise<RunnerOutcome> {
    const limit = this.deps.config.maxWorkingSessions;
    const { candidates, notes, working } = await this.peek();
    if (working >= limit) return { kind: "full", working, limit };
    if (candidates.length === 0) return { kind: "nothing", notes };
    const claimed: IssueRef[] = [];
    const failed: string[] = [];
    for (const candidate of candidates.slice(0, limit - working)) {
      const result = await this.claim(candidate);
      if (result === undefined) claimed.push(candidate.ticket.ref);
      else failed.push(`${formatIssueRef(candidate.ticket.ref)}: ${result}`);
    }
    return { kind: "ran", claimed, failed, notes };
  }

  /** Why a ticket's brief keeps it from being claimed, or undefined when it is complete. */
  private async briefProblem(ref: IssueRef): Promise<string | undefined> {
    try {
      const brief = await this.deps.tracks.readBrief(ref);
      return brief.brief !== undefined ? undefined : (brief.problem ?? "it has no brief");
    } catch (error) {
      return `its brief could not be read (${(error as Error).message})`;
    }
  }

  /** Claims one ticket and starts its worker; returns why it failed, if it did. */
  private async claim({ track, ticket }: Candidate): Promise<string | undefined> {
    const ref = formatIssueRef(ticket.ref);
    try {
      // Re-read just before the write: refused unless it is still ready.
      await this.deps.tracks.setStatus(ticket.ref, "working", { from: ["ready"] });
    } catch (error) {
      // Someone else moved it first: nothing to undo and nothing to report.
      return `not claimed: ${(error as Error).message}`;
    }
    let session;
    try {
      session = await this.deps.sessions.startWorker(ticket.ref, { track });
    } catch (error) {
      const why = (error as Error).message;
      // Only a worker that did not start gives the ticket back, so the next run can try again.
      const back = await this.deps.tracks.setStatus(ticket.ref, "ready", { from: ["working"] }).then(
        () => "it is ready again",
        (e: unknown) => `it could not be set back to ready (${(e as Error).message}); fix its label`,
      );
      await this.tell(track, { type: "claim-failed", ticket: ref, detail: `the worker for ${ref} did not start: ${why}; ${back}` });
      return `worker did not start: ${why}`;
    }
    await this.tell(track, { type: "claimed", ticket: ref, detail: `worker ${session.record.name} started on ${ref}` });
    return undefined;
  }

  /** An event that cannot be written is reported, never allowed to undo a claim. */
  private async tell(track: IssueRef, event: NewEvent): Promise<void> {
    try {
      await this.deps.events.append(track, [event]);
    } catch (error) {
      process.stderr.write(`klyro runner: could not write a ${event.type} event: ${(error as Error).message}\n`);
    }
  }
}
