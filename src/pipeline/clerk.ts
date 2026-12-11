import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Clock } from "../clock.js";
import type { EventBus, NewEvent } from "../events/bus.js";
import type { LinkedPull } from "../github/pulls.js";
import { LockTimeoutError, withLock } from "../lock.js";
import { activityJson } from "../sessions/activity.js";
import type { SessionService, SessionState, SessionView } from "../sessions/service.js";
import { activityText, duration } from "../web/shared.js";
import { isStartable, type Ticket } from "../tickets/model.js";
import { formatIssueRef, type IssueRef, parseIssueRef, sameIssue } from "../tickets/ref.js";
import type { TrackRegistry, TrackSwitches } from "../tracks/registry.js";
import type { TrackService } from "../tracks/service.js";
import type { Inbox } from "../decisions/inbox.js";
import type { Decision } from "../decisions/model.js";
import { approvalKey, type ClerkState, type ClerkStateStore } from "./state.js";
import { dependencyChanges, type PullFile } from "./dependencies.js";

/** A PR must stay ready on the same head this long before it merges, so a quick follow-up push is not raced. */
export const SETTLE_MS = 120_000;
/** An approved, green PR that GitHub still blocks this long is reported: a required check that never ran, say. */
export const BLOCKED_REPORT_MS = 30 * 60_000;
/** A green PR whose head lacks the quality gate this long, with its worker still busy, is reported. */
export const GATE_REPORT_MS = 20 * 60_000;
/**
 * A working ticket must lack a live worker this long before it is reported,
 * so a worker the runner starts during a clerk run is not reported as gone.
 */
export const WORKER_GRACE_MS = 10 * 60_000;

const LIVE: ReadonlySet<SessionState> = new Set(["running", "needs-trust", "needs-attention"]);

/** A worker's wait, turn end or silence is reported to its manager once it has lasted this long, so a passing prompt wakes no one. */
export const REPORT_AFTER_MS = 2 * 60_000;
/**
 * A stuck worker the manager was told about and that is still stuck this long
 * after is raised to the owner on the Now page; so is a worker question left
 * unanswered this long.
 */
export const ESCALATE_MS = 20 * 60_000;

/**
 * Activity states in which a manager will act on events. A quiet one may be in
 * a long step and reads its events after; its own health check tells the owner.
 */
const MANAGER_LISTENING: ReadonlySet<string> = new Set(["working", "idle", "quiet"]);

/** The GitHub calls the clerk makes for PRs; tests pass a fake. */
export interface PullHost {
  linked(ticket: IssueRef): Promise<LinkedPull[]>;
  merge(pull: IssueRef, headSha: string): Promise<void>;
  closeIssue(ref: IssueRef): Promise<void>;
  /** The signed-in GitHub login. Klyro merges only PRs this login opened. */
  viewer(): Promise<string>;
  /** The PR's changed files with their patches; with it, a PR that adds or changes a dependency waits for the owner. */
  files?(pull: IssueRef): Promise<PullFile[]>;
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
  /**
   * The decision inbox. With it, a merge that waits for the owner is asked
   * there and needs a signed answer when the track requires signatures;
   * without it, only `klyro ticket approve-merge` releases one.
   */
  readonly inbox?: Pick<Inbox, "post" | "viewOf" | "store" | "url">;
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
    const sessions = await this.deps.sessions.list();
    const workers = sessions.filter((v) => v.record.role === "worker" && LIVE.has(v.state));
    const entries = await this.deps.registry.list();
    let viewer: string | undefined;
    try {
      viewer = await this.deps.pulls.viewer();
    } catch (error) {
      // PRs wait for the next run; the session watch below needs no GitHub.
      report.notes.push(`GitHub could not be reached (${(error as Error).message}); PRs are followed next run`);
    }
    for (const entry of entries) {
      if (viewer === undefined) break;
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
      // What the session watch reads: each ticket as GitHub shows it now.
      for (const [key, info] of Object.entries(state.tickets)) if (info.track.toLowerCase() === name.toLowerCase()) delete state.tickets[key];
      for (const ticket of view.track.tickets) {
        state.tickets[formatIssueRef(ticket.ref).toLowerCase()] = { track: name, status: ticket.status, closed: ticket.closed, ciPending: false };
      }
      const save = () => (this.deps.dryRun === true ? Promise.resolve() : this.deps.state.write(state, this.deps.clock.now()));
      const run = new TrackRun(this.deps, state, report, entry.ref, entry.switches, viewer, save);
      for (const ticket of view.track.tickets) {
        if (!needsClerk(ticket)) continue;
        try {
          const worker = workers.find((w) => sameIssue(parseIssueRef(w.record.ref), ticket.ref));
          await run.ticket(ticket, worker !== undefined, worker?.activity?.state);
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
    await this.watchSessions(state, report, sessions, entries.map((e) => formatIssueRef(e.ref)));
    if (this.deps.dryRun !== true) await this.deps.state.write(state, this.deps.clock.now());
    return report;
  }

  /**
   * Watches each worker by what its session does (its hooks, transcript and
   * screen; no model call), with each ticket's last-known status, so it runs
   * even when GitHub cannot be read. A worker that waits on a prompt, ended
   * its turn while its ticket is still being built, or went quiet is reported
   * to its track's manager once per cause. When it is still stuck ESCALATE_MS
   * later, or no manager is listening, it is raised to the owner. A worker
   * question is already an event (`klyro worker ask`); it is raised when left
   * unanswered.
   */
  private async watchSessions(state: ClerkState, report: ClerkReport, sessions: readonly SessionView[], tracks: readonly string[]): Promise<void> {
    const now = this.deps.clock.now();
    const pending = new Map<string, Array<{ key: string; event: NewEvent }>>();
    state.escalated = {};
    for (const worker of sessions) {
      const activity = worker.activity;
      if (worker.record.role !== "worker" || !LIVE.has(worker.state) || activity === undefined) continue;
      const t = worker.record.ref;
      const info = state.tickets[t.toLowerCase()];
      const track = tracks.find((name) => name.toLowerCase() === (info?.track ?? worker.record.track ?? "").toLowerCase());
      if (track === undefined || info?.closed === true) continue;
      // Waiting in the background for its PR's checks is how a worker should wait: not idle.
      const building = info?.status === "working" && !info.ciPending;
      const cause = causeOf(activity.state, building);
      if (cause === undefined || now - activity.since < REPORT_AFTER_MS) continue;
      const name = worker.record.name;
      const key = `${cause}:${name.toLowerCase()}:${activity.since}`;
      const text = activityText(activityJson(activity), now);
      if (cause !== "worker-question" && state.sent[key] === undefined) {
        const list = pending.get(track) ?? [];
        list.push({ key, event: { type: cause, ticket: t, session: name, detail: managerHint(cause, name, t, text) } });
        pending.set(track, list);
      }
      // A question was sent when it was asked; another cause when this clerk first reported it.
      const told = cause === "worker-question" ? activity.since : (state.sent[key] ?? now);
      const manager = sessions.find((s) => s.record.role === "manager" && s.record.ref.toLowerCase() === track.toLowerCase());
      // A quiet manager may be in a long step; its events wait for it, and its own health check warns the owner.
      const listening =
        manager !== undefined && manager.state === "running" && (manager.activity === undefined || MANAGER_LISTENING.has(manager.activity.state));
      if (listening && now - told < ESCALATE_MS) continue;
      const why = listening
        ? `the manager has not cleared it in ${duration(now - told)}`
        : `no manager is listening on ${track}${manager === undefined ? "" : ` (${manager.record.name} is ${manager.activity !== undefined ? activityText(activityJson(manager.activity), now) : manager.state})`}`;
      state.escalated[key] = { track, ticket: t, session: name, state: activity.state, since: activity.since, at: now, text: `${t}: worker ${text}; ${why}` };
    }
    for (const [track, items] of pending) {
      for (const { key } of items) state.sent[key] = now;
      try {
        if (this.deps.dryRun !== true) await this.deps.events.append(parseIssueRef(track), items.map((i) => i.event));
        (report as { events: number }).events += items.length;
      } catch (error) {
        for (const { event } of items) state.outbox.push({ track, event: { ...event } });
        report.notes.push(`${track}: session events could not be written (${(error as Error).message}); retried next run`);
      }
    }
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

  /** `workerActivity` is the live worker's activity state, when its hooks recorded one. */
  async ticket(ticket: Ticket, workerLive: boolean, workerActivity?: string): Promise<void> {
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
    // The janitor reads these to tell a pushed branch after GitHub deletes it.
    if (pulls.length > 0) this.state.pullHeads[t.toLowerCase()] = { at: this.now, heads: pulls.map((p) => p.headSha) };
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
    if (ticket.closed) {
      for (const p of pulls) await this.withdrawStaleMergeQuestions(p, `${t} was closed`, true);
      return;
    }

    if (open === undefined) {
      const closed = pulls.find((p) => p.state === "closed");
      if (closed !== undefined) await this.withdrawStaleMergeQuestions(closed, `${formatIssueRef(closed.ref)} was closed without merging`, true);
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
    await this.withdrawStaleMergeQuestions(open, `${formatIssueRef(open.ref)} has a new head, ${open.headSha.slice(0, 7)}`);
    // A reopened or new PR: forget that an earlier one was closed.
    for (const p of pulls) if (p.state === "closed") delete this.state.sent[`pr-closed:${formatIssueRef(p.ref).toLowerCase()}`];
    this.workerSeen(t);
    const known = this.state.tickets[t.toLowerCase()];
    if (known !== undefined) known.ciPending = open.checks === "pending";
    if (open.draft) return;

    const pr = formatIssueRef(open.ref);
    if (ticket.status === "working") {
      this.act(`move ${t} to review (${pr} is open)`);
      if (known !== undefined) known.status = "review";
      if (!this.dry) await this.deps.tracks.setStatus(ticket.ref, "review", { from: ["working"] });
    }
    // Keyed by PR, so a run that failed to write it tries again.
    this.emit(`pr-opened:${pr.toLowerCase()}`, { type: "pr-opened", ticket: t, pr, detail: `${pr} is open for ${t}` });
    await this.assess(ticket, open, workerLive && workerActivity !== "idle");
  }

  /** `workerBusy`: a live worker that has not ended its turn, so it may still be running the quality gate. */
  private async assess(ticket: Ticket, pull: LinkedPull, workerBusy: boolean): Promise<void> {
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
    const gateGaps = this.switches.qualityGate ? qualityGateGaps(pull, this.viewer) : [];
    this.watchGate(t, pr, pull, gateGaps, green, workerBusy);

    if (!(approved && green && mergeable)) {
      // Blocked while green, or blocked with checks pending: a required check
      // that never reports shows as expected, which reads as pending.
      const stuck =
        approved && (pull.checks === "none" || ((green || pull.checks === "pending") && pull.mergeState === "blocked"));
      this.watchStuck(t, pr, pull, stuck);
      return this.notReady(key, stuck);
    }
    delete this.state.blockedSince[key];
    if (gateGaps.length > 0) return this.notReady(key);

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

    const dependencies = await this.newDependencies(pull);
    if (dependencies === undefined) return;
    if (!this.switches.autoMerge || ticket.askBeforeMerge || dependencies.length > 0) {
      // `klyro ticket approve-merge` is an unsigned go-ahead: it counts only where the track does not require signatures.
      const cliApproved =
        this.state.approvals[approvalKey(pr, pull.headSha)] !== undefined && (this.deps.inbox === undefined || !this.switches.requireSignature);
      if (!cliApproved) {
        if (this.deps.inbox === undefined) return this.askOwner(ticket, pull, undefined, dependencies);
        if (!(await this.askInbox(ticket, pull, dependencies))) return;
      }
    }
    await this.merge(ticket, pull);
  }

  /**
   * Asks the owner in the inbox whether to merge this PR at this head, and
   * reads the answer. Returns true when a settled answer says merge (signed,
   * where the track requires it); otherwise the ticket is held and waits.
   */
  /**
   * The dependencies this PR adds or changes, read once per head from its
   * files and kept in the clerk's state. Undefined when they could not be
   * read: the PR then waits for the next run instead of merging unread.
   */
  private async newDependencies(pull: LinkedPull): Promise<string[] | undefined> {
    const files = this.deps.pulls.files;
    if (!this.switches.holdNewDependencies || files === undefined) return [];
    const key = formatIssueRef(pull.ref).toLowerCase();
    const kept = this.state.dependencies[key];
    if (kept !== undefined && kept.head === pull.headSha) return kept.changes;
    let changes: string[];
    try {
      changes = dependencyChanges(await files.call(this.deps.pulls, pull.ref));
    } catch (error) {
      this.report.notes.push(`${formatIssueRef(pull.ref)}: could not read its files to check dependencies (${(error as Error).message}); not merged this run`);
      return undefined;
    }
    this.state.dependencies[key] = { head: pull.headSha, at: this.now, changes };
    return changes;
  }

  private async askInbox(ticket: Ticket, pull: LinkedPull, dependencies: readonly string[] = []): Promise<boolean> {
    const inbox = this.deps.inbox;
    if (inbox === undefined) return false;
    const t = formatIssueRef(ticket.ref);
    const pr = formatIssueRef(pull.ref);
    const base = mergeQuestionId(pull);
    let decision = await inbox.store.latest(base);
    // Set when an earlier question under this id was settled and must be asked again.
    let askAgain = decision !== undefined && (decision.status === "withdrawn" || decision.acted !== undefined);

    if (decision?.status === "answered" && decision.answer !== undefined) {
      const view = await inbox.viewOf(decision);
      const chosen = decision.answer.chosen;
      if (!view.settled) {
        this.report.notes.push(
          `${pr}: the answer to ${decision.posted.id} is not signed (${view.signature.state === "invalid" ? view.signature.why : "no signature"}); answer it again on the inbox page`,
        );
      } else if (chosen === "merge") {
        // Marked before the merge: a merge that fails is tried again on the same answer.
        if (!this.dry && decision.acted === undefined) await inbox.store.acted(decision.posted.id, "merge");
        return true;
      } else if (decision.acted === undefined) {
        this.act(`keep ${t} held: you answered ${decision.posted.id} with "${chosen}"`);
        if (!this.dry) await inbox.store.acted(decision.posted.id, chosen);
      } else if (ticket.status === "held") {
        return false;
      } else {
        // The owner set a held ticket back to review: ask again.
        askAgain = true;
      }
    }

    if (decision === undefined || askAgain) {
      this.act(`ask in the inbox whether to merge ${pr}`);
      if (!this.dry) decision = (await inbox.post(this.mergeQuestion(ticket, pull, base, dependencies), { fresh: askAgain })).decision;
    }
    await this.askOwner(ticket, pull, decision?.posted.id, dependencies);
    return false;
  }

  /** Why a merge waits for the owner, as a clause. */
  private holdReason(ticket: Ticket, dependencies: readonly string[]): string {
    if (ticket.askBeforeMerge) return `${formatIssueRef(ticket.ref)} is labelled klyro:ask-before-merge`;
    if (!this.switches.autoMerge) return `auto_merge is off on the track ${formatIssueRef(this.track)}`;
    return `it adds or changes ${dependencies.length === 1 ? "a dependency" : `${dependencies.length} dependencies`} (hold_new_dependencies is on)`;
  }

  private mergeQuestion(ticket: Ticket, pull: LinkedPull, id: string, dependencies: readonly string[] = []): Record<string, unknown> {
    const t = formatIssueRef(ticket.ref);
    const pr = formatIssueRef(pull.ref);
    const why = this.holdReason(ticket, dependencies);
    return {
      id,
      track: formatIssueRef(this.track),
      ticket: t,
      pr,
      session: "clerk",
      kind: "approval",
      question: `Merge ${pr} for ${t} into ${pull.baseRef}?`,
      why: `${why}, so Klyro merges only with your go-ahead.`,
      evidence: [
        { fact: `Checks passed on the head commit ${pull.headSha.slice(0, 7)}`, source: pull.url },
        { fact: "A reviewer with write access approved this head, and no change request stands", source: `${pull.url}/files` },
        { fact: `GitHub reports the merge as ${pull.mergeState}, into the default branch ${pull.baseRef}`, source: pull.url },
        ...(this.switches.qualityGate
          ? [{ fact: "Klyro's security gate and code review passed on this head (klyro/security, klyro/review)", source: `${pull.url}#security-and-review` }]
          : []),
        ...dependencies.map((change) => ({ fact: `Dependency: ${change}`, source: `${pull.url}/files` })),
      ],
      options: [
        {
          id: "merge",
          label: "Merge it",
          effect: `The clerk squash-merges ${pr} at ${pull.headSha.slice(0, 7)} on its next run and closes ${t}.`,
          example: `${t} moves to done within about ten minutes.`,
        },
        {
          id: "hold",
          label: "Hold it",
          effect: `${pr} stays open and ${t} stays held until you set it back to review.`,
          example: "You look at the change yourself first, then set the ticket back to klyro:review to be asked again.",
        },
      ],
      recommended: "merge",
      recommendedBecause: "It is green, approved on its head and has settled; nothing the clerk checks stands in the way.",
      meanwhile: "The ticket stays held. A new push withdraws this question and asks again for the new head.",
      askFirst: "merge",
    };
  }

  /** Withdraws the clerk's merge questions for this PR that were asked about another head, or about a PR that is gone. */
  private async withdrawStaleMergeQuestions(pull: LinkedPull, reason: string, all = false): Promise<void> {
    const inbox = this.deps.inbox;
    if (inbox === undefined || this.dry) return;
    const current = mergeQuestionId(pull);
    for (const decision of await inbox.store.list({ pr: formatIssueRef(pull.ref) })) {
      if (!isClerkMergeQuestion(decision) || decision.status === "withdrawn" || decision.acted !== undefined) continue;
      if (!all && (decision.posted.id === current || decision.posted.id.startsWith(`${current}-`))) continue;
      this.act(`withdraw ${decision.posted.id}: ${reason}`);
      await inbox.store.withdraw(decision.posted.id, reason);
    }
  }

  /**
   * Tells the manager once per head that the quality gate has not passed, but
   * only when the worker cannot be on it: once CI is green, and either no live
   * worker is busy or the head has waited GATE_REPORT_MS. A push the worker is
   * still scanning and reviewing wakes no one.
   */
  private watchGate(t: string, pr: string, pull: LinkedPull, gaps: readonly string[], green: boolean, workerBusy: boolean): void {
    const key = pr.toLowerCase();
    if (gaps.length === 0 || !green) {
      delete this.state.gateMissingSince[key];
      return;
    }
    const since = this.state.gateMissingSince[key];
    if (since === undefined || since.head !== pull.headSha) this.state.gateMissingSince[key] = { head: pull.headSha, since: this.now };
    const waited = this.now - (this.state.gateMissingSince[key]?.since ?? this.now);
    if (workerBusy && waited < GATE_REPORT_MS) return;
    this.emit(`quality-gate-missing:${key}:${pull.headSha}`, {
      type: "quality-gate-missing",
      ticket: t,
      pr,
      detail: `${pr}: the quality gate has not passed on ${pull.headSha.slice(0, 7)} (${gaps.join("; ")}); the worker runs \`klyro check scan\`, the security and code reviews, and \`klyro check report\` for this head`,
    });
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

  private async askOwner(ticket: Ticket, pull: LinkedPull, decisionId?: string, dependencies: readonly string[] = []): Promise<void> {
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
    const why = this.holdReason(ticket, dependencies);
    this.emit(`merge-needs-approval:${pr.toLowerCase()}:${pull.headSha}`, {
      type: "merge-needs-approval",
      ticket: t,
      pr,
      detail:
        decisionId !== undefined && this.deps.inbox !== undefined
          ? `${pr} is ready to merge and waits for you, because ${why}: answer ${decisionId} at ${this.deps.inbox.url}`
          : `${pr} is ready to merge and waits for you, because ${why}: \`klyro ticket approve-merge ${t}\``,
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
    await this.withdrawStaleMergeQuestions(pull, `${pr} merged`, true);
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
      delete this.state.gateMissingSince[pr.toLowerCase()];
      delete this.state.dependencies[pr.toLowerCase()];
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

type WorkerCause = "worker-question" | "worker-waiting" | "worker-idle" | "worker-quiet";

/** Which event a worker's activity calls for; a turn end matters only while the ticket is still being built. */
function causeOf(state: string, building: boolean): WorkerCause | undefined {
  switch (state) {
    case "waiting-manager":
      return "worker-question";
    case "waiting-permission":
    case "waiting-input":
      return "worker-waiting";
    case "idle":
      return building ? "worker-idle" : undefined;
    case "quiet":
      return "worker-quiet";
    default:
      return undefined;
  }
}

/** What the manager reads in the event: what is wrong and the commands that look and act. */
function managerHint(cause: Exclude<WorkerCause, "worker-question">, name: string, ticket: string, text: string): string {
  const peek = `read it with \`klyro session peek ${name}\``;
  switch (cause) {
    case "worker-waiting":
      return `${name} (${ticket}) is ${text}; ${peek}, then pick an option with \`klyro session choose ${name} <n>\` or answer with \`klyro session send ${name} "<text>"\`, or post a decision if only the owner can say`;
    case "worker-idle":
      return `${name} (${ticket}) ${text} and ${ticket} has no ready PR; ${peek} and tell it what to do next with \`klyro session send ${name} "<text>"\``;
    case "worker-quiet":
      return `${name} (${ticket}) is ${text} without ending its turn, so it may hang on a command; ${peek}`;
  }
}

/** The commit statuses the quality gate needs on a PR's head (SPEC "Quality gate"). */
export const QUALITY_CONTEXTS = ["klyro/security", "klyro/review"] as const;

/**
 * What keeps a PR from passing the quality gate, one line per status. Only a
 * status the owner's login set counts: anyone with write access, or an app,
 * could set one with the same name.
 */
export function qualityGateGaps(pull: Pick<LinkedPull, "statuses">, viewer: string): string[] {
  // Without the owner's login no creator can be checked, so nothing passes.
  if (viewer.trim() === "") return QUALITY_CONTEXTS.map((context) => `${context} cannot be checked: the GitHub login is unknown`);
  const gaps: string[] = [];
  for (const context of QUALITY_CONTEXTS) {
    const status = pull.statuses.find((s) => s.context === context);
    if (status === undefined) gaps.push(`${context} not reported`);
    else if (status.creator.toLowerCase() !== viewer.toLowerCase()) gaps.push(`${context} was set by ${status.creator || "an unknown account"}, not ${viewer}`);
    else if (status.state !== "success") gaps.push(`${context} is ${status.state}`);
  }
  return gaps;
}


function isClerkMergeQuestion(decision: Decision): boolean {
  return decision.posted.session === "clerk" && decision.posted.kind === "approval" && decision.posted.id.startsWith("merge-");
}

/** The base id of the clerk's merge question for one PR at one head. */
export function mergeQuestionId(pull: Pick<LinkedPull, "ref" | "headSha">): string {
  // A hash of the repo keeps the id short whatever its name; the PR number keeps it readable.
  const repo = createHash("sha256").update(formatIssueRef(pull.ref).toLowerCase()).digest("hex").slice(0, 10);
  return `merge-${pull.ref.number}-${repo}-${pull.headSha.slice(0, 12).toLowerCase()}`;
}
