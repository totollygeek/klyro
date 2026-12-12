import { join } from "node:path";
import type { Clock } from "../clock.js";
import type { EventBus, NewEvent } from "../events/bus.js";
import { LockTimeoutError, withLock } from "../lock.js";
import type { SessionService, SessionState } from "../sessions/service.js";
import { createHash } from "node:crypto";
import { BriefError, parseBrief } from "../tickets/brief.js";
import { isStartable, type Ticket, whyNotStartable } from "../tickets/model.js";
import { Refusal } from "../refusal.js";
import { formatIssueRef, type IssueRef, parseIssueRef, sameIssue } from "../tickets/ref.js";
import type { TrackRegistry } from "../tracks/registry.js";
import type { TrackService } from "../tracks/service.js";

/** States in which a worker holds a working slot (as SessionService counts them). */
const LIVE: ReadonlySet<SessionState> = new Set(["running", "needs-trust", "needs-attention"]);

export interface RunnerDeps {
  readonly tracks: Pick<TrackService, "read" | "setStatus" | "readBrief">;
  readonly registry: Pick<TrackRegistry, "list">;
  readonly sessions: Pick<SessionService, "list" | "startWorker">;
  readonly events: Pick<EventBus, "append" | "read">;
  readonly config: { readonly maxWorkingSessions: number };
  readonly stateDir: string;
  readonly clock: Clock;
}

export interface Candidate {
  readonly track: IssueRef;
  readonly ticket: Ticket;
}

/** A ready ticket skipped because its brief is not reviewed as it stands; its manager hears once per brief text. */
interface Unreviewed {
  readonly track: IssueRef;
  readonly ticket: IssueRef;
  readonly why: string;
  /** sha256 of the brief text as it is on GitHub; any edit gives a new one. */
  readonly textHash: string;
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
  async peek(): Promise<{ candidates: Candidate[]; notes: string[]; working: number; unreviewed: Unreviewed[] }> {
    const notes: string[] = [];
    const unreviewed: Unreviewed[] = [];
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
        const problem = await this.briefProblem(t.ref, entry.switches.requireBriefReview);
        if (problem === undefined) {
          ticket = t;
          break;
        }
        notes.push(`${formatIssueRef(t.ref)}: not claimed: ${problem.why}`);
        if (problem.textHash !== undefined) unreviewed.push({ track: entry.ref, ticket: t.ref, why: problem.why, textHash: problem.textHash });
      }
      if (ticket === undefined) notes.push(`${name}: nothing startable`);
      else candidates.push({ track: entry.ref, ticket });
    }
    return { candidates, notes, working: live.length, unreviewed };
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

  /**
   * Claims one named ticket now and starts its worker (`klyro runner
   * --ticket`, and the web page's Start worker on a ready ticket), with every
   * check a run makes: a free working slot, a fresh read of its track, the
   * track not paused or closed, the ticket startable and its brief as the
   * track's switches want it, then the ready-to-working claim and its
   * `claimed` event. Each refusal says why.
   */
  async claimTicket(ref: IssueRef): Promise<{ track: IssueRef; ticket: IssueRef; session: string }> {
    try {
      return await withLock(join(this.deps.stateDir, "runner.lock"), { clock: this.deps.clock, waitMs: 0 }, () => this.claimTicketLocked(ref));
    } catch (error) {
      if (error instanceof LockTimeoutError) throw new Refusal("another runner is running; try again in a moment");
      throw error;
    }
  }

  private async claimTicketLocked(ref: IssueRef): Promise<{ track: IssueRef; ticket: IssueRef; session: string }> {
    const name = formatIssueRef(ref);
    const live = (await this.deps.sessions.list()).filter((v) => v.record.role === "worker" && LIVE.has(v.state));
    if (live.some((v) => sameIssue(parseIssueRef(v.record.ref), ref))) throw new Refusal(`${name} already has a running worker`);
    const limit = this.deps.config.maxWorkingSessions;
    if (live.length >= limit) throw new Refusal(`${live.length} workers are running, the limit (${limit}); stop one or raise the limit`);
    // Another track that cannot be read does not keep this ticket from starting.
    const unread: string[] = [];
    for (const entry of await this.deps.registry.list()) {
      let view;
      try {
        view = await this.deps.tracks.read(entry.ref);
      } catch (error) {
        unread.push(`${formatIssueRef(entry.ref)} could not be read (${(error as Error).message})`);
        continue;
      }
      const ticket = view.track.tickets.find((t) => sameIssue(t.ref, ref));
      if (ticket === undefined) continue;
      const track = formatIssueRef(entry.ref);
      if (entry.switches.paused) throw new Refusal(`${track} is paused; resume it first`);
      if (!view.fresh) throw new Refusal(`GitHub is rate limited; ${name} is not claimed from a cached copy`);
      if (view.track.closed) throw new Refusal(`the track ${track} is closed`);
      const why = whyNotStartable(ticket);
      if (why !== undefined) throw new Refusal(`${name} cannot start: ${why}`);
      const problem = await this.briefProblem(ticket.ref, entry.switches.requireBriefReview);
      if (problem !== undefined) throw new Refusal(`${name} is not claimed: ${problem.why}`);
      const result = await this.claim({ track: entry.ref, ticket });
      if ("failed" in result) throw new Refusal(`${name}: ${result.failed}`);
      return { track: entry.ref, ticket: ticket.ref, session: result.session };
    }
    if (unread.length > 0) throw new Refusal(`${name} was not found: ${unread.join("; ")}`);
    throw new Refusal(`${name} is not a ticket of any track here`);
  }

  private async runLocked(): Promise<RunnerOutcome> {
    const limit = this.deps.config.maxWorkingSessions;
    const { candidates, notes, working, unreviewed } = await this.peek();
    await this.tellUnreviewed(unreviewed);
    if (working >= limit) return { kind: "full", working, limit };
    if (candidates.length === 0) return { kind: "nothing", notes };
    const claimed: IssueRef[] = [];
    const failed: string[] = [];
    for (const candidate of candidates.slice(0, limit - working)) {
      const result = await this.claim(candidate);
      if ("session" in result) claimed.push(candidate.ticket.ref);
      else failed.push(`${formatIssueRef(candidate.ticket.ref)}: ${result.failed}`);
    }
    return { kind: "ran", claimed, failed, notes };
  }

  /**
   * Why a ticket's brief keeps it from being claimed, or undefined when it may
   * be. With `requireReview` (the track's `requireBriefReview` switch) the
   * brief must be reviewed as it stands: its marker matches it, and the owner
   * last edited the issue. A reviewed brief is not judged again here, so a
   * later tightening of the write checks never stalls reviewed tickets. Such a
   * skip has `textHash`, so its manager hears.
   */
  private async briefProblem(ref: IssueRef, requireReview: boolean): Promise<{ why: string; textHash?: string } | undefined> {
    let brief;
    try {
      brief = await this.deps.tracks.readBrief(ref);
    } catch (error) {
      return { why: `its brief could not be read (${(error as Error).message})` };
    }
    if (brief.brief === undefined) return { why: brief.problem ?? "it has no brief" };
    if (!requireReview || brief.review === "current") return undefined;
    const textHash = createHash("sha256").update(brief.text ?? "").digest("hex");
    if (brief.review === "stale") return { why: "brief not reviewed: it changed after its review", textHash };
    if (brief.review === "untrusted") return { why: "brief not reviewed: someone other than the owner last edited the issue", textHash };
    try {
      parseBrief(brief.text ?? "", "write");
    } catch (error) {
      if (!(error instanceof BriefError)) throw error;
      const more = error.problems.length > 1 ? ` (and ${error.problems.length - 1} more)` : "";
      return { why: `brief not reviewed, and it does not pass the write checks: ${error.problems[0] ?? ""}${more}`, textHash };
    }
    return { why: "brief not reviewed", textHash };
  }

  /**
   * Tells each manager about its skipped unreviewed briefs once per ticket
   * and brief text. The event log is the memory, read once per track: a run
   * that finds an event already there writes nothing, and an edit to the
   * brief gives a new key.
   */
  private async tellUnreviewed(skipped: readonly Unreviewed[]): Promise<void> {
    const byTrack = new Map<string, Unreviewed[]>();
    for (const s of skipped) byTrack.set(formatIssueRef(s.track), [...(byTrack.get(formatIssueRef(s.track)) ?? []), s]);
    for (const group of byTrack.values()) {
      const track = group[0]?.track;
      if (track === undefined) continue;
      let past: Awaited<ReturnType<RunnerDeps["events"]["read"]>> = [];
      try {
        past = await this.deps.events.read(track);
      } catch {
        // An unreadable log: tell() reports the write failure, if any.
      }
      for (const { ticket, why, textHash } of group) {
        const ref = formatIssueRef(ticket);
        const mark = `[brief ${textHash.slice(0, 16)}]`;
        if (past.some((e) => e.type === "brief-not-reviewed" && e.ticket === ref && e.detail.endsWith(mark))) continue;
        await this.tell(track, {
          type: "brief-not-reviewed",
          ticket: ref,
          detail: `${ref} is ready but not claimed: ${why}. Check and review the brief (the klyro:brief skill), then \`klyro brief write ${ref} --file <file> --reviewed <record> --note "<why>"\`. ${mark}`,
        });
      }
    }
  }

  /** Claims one ticket and starts its worker: the session's name, or why it failed. */
  private async claim({ track, ticket }: Candidate): Promise<{ session: string } | { failed: string }> {
    const ref = formatIssueRef(ticket.ref);
    try {
      // Re-read just before the write: refused unless it is still ready.
      await this.deps.tracks.setStatus(ticket.ref, "working", { from: ["ready"] });
    } catch (error) {
      // Someone else moved it first: nothing to undo and nothing to report.
      return { failed: `not claimed: ${(error as Error).message}` };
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
      return { failed: `worker did not start: ${why}` };
    }
    await this.tell(track, { type: "claimed", ticket: ref, detail: `worker ${session.record.name} started on ${ref}` });
    return { session: session.record.name };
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
