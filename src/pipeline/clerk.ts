import { join } from "node:path";
import type { Clock } from "../clock.js";
import type { EventBus, NewEvent } from "../events/bus.js";
import type { LinkedPull } from "../github/pulls.js";
import { LockTimeoutError, withLock } from "../lock.js";
import type { SessionService, SessionState } from "../sessions/service.js";
import { isStartable, type Ticket } from "../tickets/model.js";
import { formatIssueRef, type IssueRef, parseIssueRef, sameIssue } from "../tickets/ref.js";
import type { TrackRegistry, TrackSwitches } from "../tracks/registry.js";
import type { TrackService } from "../tracks/service.js";
import { approvalKey, type ClerkState, type ClerkStateStore } from "./state.js";

/** A PR must stay ready on the same head this long before it merges, so a quick follow-up push is not raced. */
export const SETTLE_MS = 120_000;
/** An approved, green PR that GitHub still blocks this long is reported: a required check that never ran, say. */
export const BLOCKED_REPORT_MS = 30 * 60_000;
/**
 * A working ticket must lack a live worker this long before it is reported,
 * so a worker the runner starts during a clerk run is not reported as gone.
 */
export const WORKER_GRACE_MS = 10 * 60_000;

const LIVE: ReadonlySet<SessionState> = new Set(["running", "needs-trust", "needs-attention"]);

/** The GitHub calls the clerk makes for PRs; tests pass a fake. */
export interface PullHost {
  linked(ticket: IssueRef): Promise<LinkedPull[]>;
  merge(pull: IssueRef, headSha: string): Promise<void>;
  closeIssue(ref: IssueRef): Promise<void>;
  /** The signed-in GitHub login. Klyro merges only PRs this login opened. */
  viewer(): Promise<string>;
}

export interface ClerkDeps {
  readonly tracks: Pick<TrackService, "read" | "setStatus">;
  readonly registry: Pick<TrackRegistry, "list">;
  readonly sessions: Pick<SessionService, "list">;
  readonly events: Pick<EventBus, "append">;
  readonly pulls: PullHost;
  readonly state: ClerkStateStore;
  readonly stateDir: string;
  readonly clock: Clock;
  readonly dryRun?: boolean;
}

export interface ClerkReport {
  readonly busy: boolean;
  /** One line per thing the clerk did or would do. */
  readonly actions: string[];
  readonly notes: string[];
  readonly events: number;
}

/**
 * The clerk: follows each ticket's PR, moves its status, merges what is
 * green, approved and settled, and writes events for the managers. It calls
 * no model. One clerk runs at a time; a second exits at once.
 */
export class Clerk {
  constructor(private readonly deps: ClerkDeps) {}

  async run(): Promise<ClerkReport> {
    try {
      return await withLock(this.lockFile(), { clock: this.deps.clock, waitMs: 0 }, () => this.runLocked());
    } catch (error) {
      if (error instanceof LockTimeoutError) return { busy: true, actions: [], notes: ["another clerk is running"], events: 0 };
      throw error;
    }
  }

  /**
   * Records the owner's go-ahead to merge a ticket's open PR at its current
   * head. A later push makes it stale. Waits for a running clerk to finish.
   */
  async approveMerge(ticket: IssueRef): Promise<LinkedPull> {
    return withLock(this.lockFile(), { clock: this.deps.clock, waitMs: 5 * 60_000 }, async () => {
      const open = (await this.deps.pulls.linked(ticket)).find((p) => p.state === "open");
      if (open === undefined) throw new Error(`${formatIssueRef(ticket)} has no open pull request that closes it`);
      const state = await this.deps.state.read();
      state.approvals[approvalKey(formatIssueRef(open.ref), open.headSha)] = this.deps.clock.now();
      await this.deps.state.write(state, this.deps.clock.now());
      return open;
    });
  }

  /** Writes events an earlier run could not, oldest first. */
  private async sendOutbox(state: ClerkState, report: ClerkReport): Promise<void> {
    const left: ClerkState["outbox"] = [];
    for (const item of state.outbox) {
      try {
        await this.deps.events.append(parseIssueRef(item.track), [item.event as unknown as NewEvent]);
        (report as { events: number }).events += 1;
      } catch (error) {
        left.push(item);
        report.notes.push(`${item.track}: an earlier event still could not be written (${(error as Error).message})`);
      }
    }
    state.outbox = left;
  }

  private lockFile(): string {
    return join(this.deps.stateDir, "clerk.lock");
  }

  private async runLocked(): Promise<ClerkReport> {
    const state = await this.deps.state.read();
    const report: ClerkReport = { busy: false, actions: [], notes: [], events: 0 };
    if (this.deps.dryRun !== true) await this.sendOutbox(state, report);
    const viewer = await this.deps.pulls.viewer();
    const workers = (await this.deps.sessions.list()).filter((v) => v.record.role === "worker" && LIVE.has(v.state));
    for (const entry of await this.deps.registry.list()) {
      const name = formatIssueRef(entry.ref);
      let view;
      try {
        view = await this.deps.tracks.read(entry.ref);
      } catch (error) {
        report.notes.push(`${name}: could not be read (${(error as Error).message})`);
        continue;
      }
      if (!view.fresh) {
        report.notes.push(`${name}: GitHub is rate limited; skipped until it answers`);
        continue;
      }
      const save = () => (this.deps.dryRun === true ? Promise.resolve() : this.deps.state.write(state, this.deps.clock.now()));
      const run = new TrackRun(this.deps, state, report, entry.ref, entry.switches, viewer, save);
      for (const ticket of view.track.tickets) {
        if (!needsClerk(ticket)) continue;
        try {
          await run.ticket(ticket, workers.some((w) => sameIssue(parseIssueRef(w.record.ref), ticket.ref)));
        } catch (error) {
          report.notes.push(`${formatIssueRef(ticket.ref)}: ${(error as Error).message}`);
        }
      }
      if (!entry.switches.paused && !view.track.closed) {
        run.readyFloor(view.track.tickets.filter(isStartable).length);
      }
      try {
        await run.flush();
      } catch (error) {
        // Kept in the outbox: the next run writes them before anything else.
        report.notes.push(`${name}: events could not be written (${(error as Error).message}); retried next run`);
      }
    }
    if (this.deps.dryRun !== true) await this.deps.state.write(state, this.deps.clock.now());
    return report;
  }
}

const ACTIVE = ["working", "review", "held"].map((s) => `klyro:${s}`);

/**
 * Open tickets in working, review or held, and closed ones that still carry
 * one of those labels: GitHub closes a ticket when its PR merges, and the
 * clerk then moves it to done.
 */
function needsClerk(ticket: Ticket): boolean {
  if (ticket.closed) return ticket.labels.some((label) => ACTIVE.includes(label.toLowerCase()));
  return ticket.statusProblem === undefined && ["working", "review", "held"].includes(ticket.status);
}

/** The clerk's work on one track in one run; events are written together at the end. */
class TrackRun {
  private readonly pending: Array<{ key: string; event: NewEvent }> = [];

  constructor(
    private readonly deps: ClerkDeps,
    private readonly state: ClerkState,
    private readonly report: ClerkReport,
    private readonly track: IssueRef,
    private readonly switches: TrackSwitches,
    private readonly viewer: string,
    /** Writes the clerk's state now, right after a change on GitHub it must not forget. */
    private readonly save: () => Promise<void>,
  ) {}

  private get now(): number {
    return this.deps.clock.now();
  }

  private get dry(): boolean {
    return this.deps.dryRun === true;
  }

  /** Queues an event unless one with this key was already sent or queued. */
  private emit(key: string, event: NewEvent): void {
    if (this.state.sent[key] !== undefined || this.pending.some((p) => p.key === key)) return;
    this.pending.push({ key, event });
  }

  private act(line: string): void {
    this.report.actions.push(`${this.dry ? "would " : ""}${line}`);
  }

  /**
   * Writes the queued events and marks their keys sent. Events that cannot be
   * written go to the outbox, because what caused them (a merge, a label
   * move) may not happen again for a later run to notice.
   */
  async flush(): Promise<void> {
    if (this.pending.length === 0) return;
    for (const { key } of this.pending) this.state.sent[key] = this.now;
    if (this.dry) {
      (this.report as { events: number }).events += this.pending.length;
      return;
    }
    try {
      await this.deps.events.append(this.track, this.pending.map((p) => p.event));
      (this.report as { events: number }).events += this.pending.length;
    } catch (error) {
      const track = formatIssueRef(this.track);
      for (const { event } of this.pending) this.state.outbox.push({ track, event: { ...event } });
      throw error;
    }
  }

  async ticket(ticket: Ticket, workerLive: boolean): Promise<void> {
    const t = formatIssueRef(ticket.ref);
    // A clerk hold ends when the ticket leaves held; a later hold is the owner's.
    if (ticket.status !== "held") delete this.state.heldForMerge[t.toLowerCase()];
    const clerkHeld = this.state.heldForMerge[t.toLowerCase()] !== undefined;
    // A ticket held for any other reason is the owner's or the manager's; leave it.
    if (ticket.status === "held" && !clerkHeld) return;

    const linked = await this.deps.pulls.linked(ticket.ref);
    // Anyone can write "Closes owner/repo#n" in a PR, even in another repo.
    // Only the owner's own PRs speak for a ticket; the rest are ignored.
    const pulls = linked.filter((p) => p.author.toLowerCase() === this.viewer.toLowerCase());
    for (const p of linked) {
      if (!pulls.includes(p) && p.state === "open") {
        this.report.notes.push(`${t}: ignored ${formatIssueRef(p.ref)} by ${p.author || "an unknown account"}; only your own PRs count`);
      }
    }
    const open = pulls.find((p) => p.state === "open");
    const merged = pulls.find((p) => p.state === "merged");

    // A merged PR finishes the ticket, unless the ticket was reopened and set
    // back to working for more work (the old PR is history), or the PR was
    // merged by hand into another branch than the default one.
    if (
      open === undefined &&
      merged !== undefined &&
      (ticket.closed || (ticket.status !== "working" && merged.baseRef === merged.defaultBranch))
    ) {
      return this.finishMerged(ticket, merged);
    }
    // Closed by hand, not by a merge: the owner's call, so leave its labels.
    if (ticket.closed) return;

    if (open === undefined) {
      const closed = pulls.find((p) => p.state === "closed");
      if (closed !== undefined && ticket.status !== "working") {
        const pr = formatIssueRef(closed.ref);
        this.emit(`pr-closed:${pr.toLowerCase()}`, {
          type: "pr-closed",
          ticket: t,
          pr,
          detail: `${pr} was closed without merging; ${t} is still ${ticket.status}`,
        });
      }
      if (ticket.status === "working") this.watchWorker(ticket, workerLive);
      return;
    }
    // A reopened or new PR: forget that an earlier one was closed.
    for (const p of pulls) if (p.state === "closed") delete this.state.sent[`pr-closed:${formatIssueRef(p.ref).toLowerCase()}`];
    this.workerSeen(t);
    if (open.draft) return;

    const pr = formatIssueRef(open.ref);
    if (ticket.status === "working") {
      this.act(`move ${t} to review (${pr} is open)`);
      if (!this.dry) await this.deps.tracks.setStatus(ticket.ref, "review", { from: ["working"] });
    }
    // Keyed by PR, so a run that failed to write it tries again.
    this.emit(`pr-opened:${pr.toLowerCase()}`, { type: "pr-opened", ticket: t, pr, detail: `${pr} is open for ${t}` });
    await this.assess(ticket, open);
  }

  private async assess(ticket: Ticket, pull: LinkedPull): Promise<void> {
    const t = formatIssueRef(ticket.ref);
    const pr = formatIssueRef(pull.ref);
    const key = pr.toLowerCase();
    const atHead = `${key}:${pull.headSha}`;

    if (pull.closesCount > 1) {
      this.emit(`merge-blocked:several:${key}`, {
        type: "merge-blocked",
        ticket: t,
        pr,
        detail: `${pr} closes ${pull.closesCount} issues; Klyro merges only a PR that closes one ticket, so each ticket's merge rules apply`,
      });
      return this.notReady(key);
    }
    if (pull.defaultBranch === "" || pull.baseRef !== pull.defaultBranch) {
      this.emit(`merge-blocked:base:${key}:${pull.baseRef}`, {
        type: "merge-blocked",
        ticket: t,
        pr,
        detail: `${pr} targets ${pull.baseRef}, not the default branch ${pull.defaultBranch || "(unknown)"}; Klyro merges only into the default branch`,
      });
      return this.notReady(key);
    }
    if (pull.conflicting || pull.mergeState === "dirty") {
      this.emit(`conflicts:${atHead}`, {
        type: "conflicts",
        ticket: t,
        pr,
        detail: `${pr} has conflicts with ${pull.baseRef}; the worker must rebase or merge it`,
      });
    }
    if (pull.checks === "failure") {
      this.emit(`ci-failed:${atHead}`, { type: "ci-failed", ticket: t, pr, detail: `${pr}: checks failed on ${pull.headSha.slice(0, 7)}` });
    }
    if (pull.reviewDecision === "changes_requested") {
      this.emit(`changes-requested:${atHead}`, {
        type: "changes-requested",
        ticket: t,
        pr,
        detail: `${pr}: a reviewer asked for changes`,
      });
    }

    const approved =
      pull.approvedAtHead && (pull.reviewDecision === "approved" || pull.reviewDecision === "none");
    const green = pull.checks === "success";
    const mergeable = pull.mergeState === "clean" || pull.mergeState === "has_hooks";

    if (!(approved && green && mergeable)) {
      // Blocked while green, or blocked with checks pending: a required check
      // that never reports shows as expected, which reads as pending.
      const stuck =
        approved && (pull.checks === "none" || ((green || pull.checks === "pending") && pull.mergeState === "blocked"));
      this.watchStuck(t, pr, pull, stuck);
      return this.notReady(key, stuck);
    }
    delete this.state.blockedSince[key];

    // Settle: ready on this head for SETTLE_MS before anything merges.
    const since = this.state.readySince[key];
    if (since === undefined || since.head !== pull.headSha) {
      this.state.readySince[key] = { head: pull.headSha, since: this.now };
      this.report.notes.push(`${pr}: ready; merges after it settles for ${SETTLE_MS / 1000}s`);
      return;
    }
    if (this.now - since.since < SETTLE_MS) {
      this.report.notes.push(`${pr}: ready; settling`);
      return;
    }

    if (!this.switches.autoMerge || ticket.askBeforeMerge) {
      if (this.state.approvals[approvalKey(pr, pull.headSha)] === undefined) {
        return this.askOwner(ticket, pull);
      }
    }
    await this.merge(ticket, pull);
  }

  private notReady(key: string, keepBlocked = false): void {
    delete this.state.readySince[key];
    if (!keepBlocked) delete this.state.blockedSince[key];
  }

  /**
   * An approved PR that cannot go on by itself is reported once it has waited
   * a while: GitHub keeps blocking it though it is green, or no check ever
   * reported on it (a repo without CI never merges through Klyro).
   */
  private watchStuck(t: string, pr: string, pull: LinkedPull, stuck: boolean): void {
    const key = pr.toLowerCase();
    if (!stuck) return;
    const since = this.state.blockedSince[key];
    if (since === undefined || since.head !== pull.headSha) {
      this.state.blockedSince[key] = { head: pull.headSha, since: this.now };
      return;
    }
    if (this.now - since.since >= BLOCKED_REPORT_MS) {
      this.emit(`merge-blocked:state:${key}:${pull.headSha}`, {
        type: "merge-blocked",
        ticket: t,
        pr,
        detail:
          pull.checks === "none"
            ? `${pr} is approved but no check has reported on it; Klyro merges only a PR whose checks passed`
            : `${pr} is approved${pull.checks === "pending" ? " with checks still pending" : " and green"} but GitHub has blocked the merge for ${Math.round((this.now - since.since) / 60_000)} minutes; a required check or review may be missing`,
      });
    }
  }

  private async askOwner(ticket: Ticket, pull: LinkedPull): Promise<void> {
    const t = formatIssueRef(ticket.ref);
    const pr = formatIssueRef(pull.ref);
    if (ticket.status !== "held") {
      this.act(`hold ${t} for your merge approval`);
      if (!this.dry) {
        // Recorded before the label moves, and saved at once: a held ticket
        // the clerk forgot would look like the owner's hold and stay put.
        this.state.heldForMerge[t.toLowerCase()] = this.now;
        await this.save();
        // Kept if this fails: a label half moved still reads as held, and a
        // ticket still in review clears the record on the next run.
        await this.deps.tracks.setStatus(ticket.ref, "held", { from: ["review"] });
      }
    }
    const why = ticket.askBeforeMerge ? "it is labelled klyro:ask-before-merge" : "autoMerge is off on this track";
    this.emit(`merge-needs-approval:${pr.toLowerCase()}:${pull.headSha}`, {
      type: "merge-needs-approval",
      ticket: t,
      pr,
      detail: `${pr} is ready to merge and waits for you, because ${why}: \`klyro ticket approve-merge ${t}\``,
    });
  }

  private async merge(ticket: Ticket, pull: LinkedPull): Promise<void> {
    const t = formatIssueRef(ticket.ref);
    const pr = formatIssueRef(pull.ref);
    this.act(`squash-merge ${pr} at ${pull.headSha.slice(0, 7)}`);
    if (this.dry) return;
    try {
      await this.deps.pulls.merge(pull.ref, pull.headSha);
    } catch (error) {
      this.emit(`merge-failed:${pr.toLowerCase()}:${pull.headSha}`, {
        type: "merge-failed",
        ticket: t,
        pr,
        detail: `${pr} did not merge: ${(error as Error).message}`,
      });
      delete this.state.readySince[pr.toLowerCase()];
      return;
    }
    await this.finishMerged(ticket, { ...pull, state: "merged" });
  }

  /** The PR merged: make sure the ticket is closed and done, and tell the manager. */
  private async finishMerged(ticket: Ticket, pull: LinkedPull): Promise<void> {
    const t = formatIssueRef(ticket.ref);
    const pr = formatIssueRef(pull.ref);
    if (!ticket.closed) {
      this.act(`close ${t} (${pr} merged)`);
      if (!this.dry) await this.deps.pulls.closeIssue(ticket.ref);
    }
    this.act(`move ${t} to done`);
    if (!this.dry) {
      await this.deps.tracks.setStatus(ticket.ref, "done");
      delete this.state.heldForMerge[t.toLowerCase()];
      delete this.state.workerMissing[t.toLowerCase()];
      delete this.state.readySince[pr.toLowerCase()];
      delete this.state.blockedSince[pr.toLowerCase()];
    }
    this.emit(`merged:${pr.toLowerCase()}`, { type: "merged", ticket: t, pr, detail: `${pr} merged; ${t} is done` });
  }

  private workerSeen(t: string): void {
    delete this.state.sent[`worker-gone:${t.toLowerCase()}`];
    delete this.state.workerMissing[t.toLowerCase()];
  }

  /**
   * A working ticket with no PR and no live worker has lost its worker. It is
   * reported only after WORKER_GRACE_MS, so a worker started while this run
   * was reading is not taken for a lost one.
   */
  private watchWorker(ticket: Ticket, workerLive: boolean): void {
    const t = formatIssueRef(ticket.ref);
    const key = `worker-gone:${t.toLowerCase()}`;
    if (workerLive) return this.workerSeen(t);
    const since = (this.state.workerMissing[t.toLowerCase()] ??= this.now);
    if (this.now - since < WORKER_GRACE_MS) return;
    this.emit(key, {
      type: "worker-gone",
      ticket: t,
      detail: `${t} is working but has no running worker and no pull request; start one with \`klyro session start worker ${t}\` or set it back to ready`,
    });
  }

  /** Wakes the manager once each time startable tickets drop below the track's floor. */
  readyFloor(startable: number): void {
    const key = `ready-low:${formatIssueRef(this.track).toLowerCase()}`;
    const floor = this.switches.readyFloor ?? 2; // the SPEC default
    if (startable >= floor) {
      delete this.state.sent[key];
      return;
    }
    this.emit(key, {
      type: "ready-low",
      detail: `${startable} startable ticket${startable === 1 ? "" : "s"} left, below the floor of ${floor}; brief more`,
    });
  }
}
