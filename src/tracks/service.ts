import type { Clock } from "../clock.js";
import type { GitHubClient } from "../github/client.js";
import {
  commentOnIssue,
  fetchIssueBrief,
  fetchIssueText,
  fetchTicket,
  fetchTrack,
  markTrack,
  type SetStatusOptions,
  setTicketStatus,
  type TicketWithParent,
  unmarkTrack,
  updateIssueBody,
} from "../github/issues.js";
import { type Brief, BriefMarkerError, briefHash, extractBrief, parseBrief, withBrief } from "../tickets/brief.js";
import type { ReviewRecord } from "../tickets/review.js";
import { isTicketStatus, readStatus, STATUSES } from "../tickets/status.js";
import type { SearchCache, SearchResult } from "../github/search-cache.js";
import type { Track } from "../tickets/model.js";
import { formatIssueRef, type IssueRef } from "../tickets/ref.js";
import type { TicketStatus } from "../tickets/status.js";
import type { TrackEntry, TrackRegistry } from "./registry.js";
import { InvalidRequest, Refusal } from "../refusal.js";

export interface TrackServiceDeps {
  readonly client: GitHubClient;
  readonly registry: TrackRegistry;
  /**
   * Reads go through this cache: it keeps the last good copy of each track
   * and serves it while GitHub's GraphQL limit is used up.
   */
  readonly cache: SearchCache;
  readonly clock: Clock;
}

export interface TrackView {
  readonly entry?: TrackEntry;
  readonly track: Track;
  /** False when GitHub was rate limited and this is the last good copy. */
  readonly fresh: boolean;
}

/** Tracks and tickets, read from GitHub and written back as labels. */
export class TrackService {
  constructor(private readonly deps: TrackServiceDeps) {}

  /** Reads a track from GitHub, or its last good copy while rate limited. */
  async read(ref: IssueRef): Promise<TrackView> {
    const result: SearchResult<Track> = await this.deps.cache.search(trackKey(ref), () =>
      fetchTrack(this.deps.client, ref, () => this.deps.clock.now()),
    );
    const entry = await this.deps.registry.get(ref);
    return { track: result.value, fresh: result.fresh, ...(entry ? { entry } : {}) };
  }

  /** Reads every registered track. One that fails is reported, not fatal. */
  async readAll(): Promise<Array<{ entry: TrackEntry; view?: TrackView; error?: Error }>> {
    const results = [];
    for (const entry of await this.deps.registry.list()) {
      try {
        results.push({ entry, view: await this.read(entry.ref) });
      } catch (error) {
        results.push({ entry, error: error as Error });
      }
    }
    return results;
  }

  /**
   * Starts running a parent issue as a track: checks it exists, labels it
   * `klyro:track`, and registers it here.
   */
  async add(ref: IssueRef): Promise<{ view: TrackView; added: boolean }> {
    const track = await fetchTrack(this.deps.client, ref, () => this.deps.clock.now());
    if (track.closed) throw new Refusal(`${formatIssueRef(ref)} is closed; reopen it to run it as a track`);
    if (!track.labelled) await markTrack(this.deps.client, ref);
    const added = await this.deps.registry.add(ref, new Date(this.deps.clock.now()));
    return { view: await this.read(ref), added };
  }

  /**
   * Stops running a track here and removes its `klyro:track` label. Tickets
   * are left as they are. The label goes first: if that fails, the track stays
   * registered, so running remove again retries it.
   */
  async remove(ref: IssueRef): Promise<boolean> {
    await unmarkTrack(this.deps.client, ref);
    return this.deps.registry.remove(ref);
  }

  readTicket(ref: IssueRef): Promise<TicketWithParent> {
    return fetchTicket(this.deps.client, ref);
  }

  setStatus(ref: IssueRef, status: TicketStatus, options: SetStatusOptions = {}): Promise<void> {
    return setTicketStatus(this.deps.client, ref, status, options);
  }

  /**
   * Sets a ticket's status as the owner does (`klyro ticket status` and the
   * web page), with the checks readying needs: a worker can only deliver a
   * ticket whose brief says what to do, and a new ticket needs what
   * `klyro brief write --ready` needs. A ticket sent back to ready from later
   * on keeps the brief it was worked on.
   */
  async setStatusChecked(ref: IssueRef, status: string): Promise<TicketStatus> {
    if (!isTicketStatus(status)) throw new InvalidRequest(`"${status}" is not a status; use one of ${STATUSES.join(", ")}`);
    if (status === "ready") {
      const brief = await this.readBrief(ref);
      const name = formatIssueRef(ref);
      if (brief.brief === undefined) {
        throw new Refusal(
          brief.text === undefined ? `${name} has no brief; write one with \`klyro brief write ${name} --file <file> --reviewed <record> --ready\`` : `${name}: ${brief.problem}`,
        );
      }
      if (brief.status === "new") {
        parseBrief(brief.text ?? "", "write");
        if (brief.review !== "current") {
          throw new Refusal(
            `${name}'s brief is not reviewed${
              brief.review === "stale" ? " (it changed after its review)" : brief.review === "untrusted" ? " (someone other than the owner last edited the issue)" : ""
            }; ` + `check and review it (the klyro:brief skill), then \`klyro brief write ${name} --file <file> --reviewed <record> --ready\``,
          );
        }
      }
    }
    await this.setStatus(ref, status);
    return status;
  }

  /**
   * Reads a ticket's brief. `brief` is undefined when the body has none;
   * `problem` says why one that exists does not parse. `review` says whether
   * the brief as it stands now was reviewed: `stale` when it changed after,
   * `untrusted` when someone other than the owner last edited the issue body
   * (anyone can recompute the marker, so only the owner's own write counts).
   * One GraphQL request reads the body, its last editor and the owner's login.
   */
  async readBrief(ref: IssueRef): Promise<{ text?: string; brief?: Brief; problem?: string; review?: BriefReview; status: TicketStatus }> {
    const issue = await fetchIssueBrief(this.deps.client, ref);
    const status = readStatus(issue.labels, issue.closed).status;
    const found = extractBrief(issue.body);
    if (found.kind === "none") return { status };
    if (found.kind === "unterminated") return { text: "", problem: new BriefMarkerError().message, status };
    try {
      const brief = parseBrief(found.text);
      const byOwner = issue.editor !== undefined && issue.editor.toLowerCase() === issue.viewer.toLowerCase();
      const review: BriefReview = !byOwner
        ? "untrusted"
        : found.reviewed === undefined
          ? "missing"
          : found.reviewed === briefHash(brief, ref)
            ? "current"
            : "stale";
      return { text: found.text, brief, review, status };
    } catch (error) {
      return { text: found.text, problem: (error as Error).message, status };
    }
  }

  /**
   * Writes a brief into the ticket's body, in place of the old one. A brief
   * that replaces another needs `note`, which goes into a comment saying what
   * changed. With `ready`, a ticket in `new` moves to `ready` afterwards.
   *
   * The brief must pass the write checks (BriefMode). `review` is the
   * manager's record of the premise check and review; it must name this
   * brief's hash, and its hash is kept in the body. `ready` needs it, and so
   * does revising a ticket that is already ready, so no ready ticket carries
   * an unreviewed brief. A write without one drops the old review marker.
   *
   * Every check runs before anything is written. GitHub has no conditional
   * update for issue bodies, so the body is read again just before the write
   * and the write is refused if it changed meanwhile; that narrows the window
   * for losing someone's edit to the moment of the write.
   */
  async writeBrief(
    ref: IssueRef,
    text: string,
    options: { note?: string; ready?: boolean; review?: ReviewRecord } = {},
  ): Promise<{ revised: boolean; readied: boolean }> {
    const brief = parseBrief(text, "write");
    const hash = briefHash(brief, ref);
    const name = formatIssueRef(ref);
    if (options.review !== undefined && options.review.briefSha256 !== hash) {
      throw new Error(
        `the review record is for another brief text (reviewed ${options.review.briefSha256.slice(0, 12)}, this brief ${hash.slice(0, 12)}); ` +
          "the brief changed after its review, so check and review it again and write a new record",
      );
    }
    if (options.ready === true && options.review === undefined) {
      throw new Error(`--ready needs --reviewed <file>: the premise check and review of this brief (the klyro:brief skill)`);
    }
    const issue = await fetchIssueText(this.deps.client, ref);
    if (issue.closed) throw new Error(`${name} is closed; reopen it before briefing it`);
    const revised = extractBrief(issue.body).kind !== "none";
    const note = options.note?.trim() ?? "";
    if (revised && note === "") throw new Error(`${name} already has a brief; say what changed with --note, so the worker can see it`);
    const status = readStatus(issue.labels, issue.closed);
    if (options.ready === true) {
      if ((status.status !== "new" && status.status !== "ready") || status.problem !== undefined) {
        throw new Error(`${name} is ${status.status}${status.problem ? ` (${status.problem})` : ""}; --ready moves only a new ticket`);
      }
    }
    if (status.status === "ready" && options.review === undefined) {
      throw new Error(`${name} is ready; a revised brief needs a new review before a worker picks it up: pass --reviewed <file>`);
    }
    const body = withBrief(issue.body, brief, options.review !== undefined ? hash : undefined);
    const again = await fetchIssueText(this.deps.client, ref);
    if (again.body !== issue.body) throw new Error(`${name}'s body changed while the brief was being written; run the command again`);
    await updateIssueBody(this.deps.client, ref, body);
    let readied = false;
    if (options.ready === true) {
      try {
        await setTicketStatus(this.deps.client, ref, "ready", { from: ["new", "ready"] });
      } catch (error) {
        const comment = revised ? ` The comment saying what changed was not posted; add it by hand.` : "";
        throw new Error(
          `the brief of ${name} was written, but the ticket could not be made ready (${(error as Error).message}); run \`klyro ticket status ${name} ready\`.${comment}`,
        );
      }
      readied = true;
    }
    if (revised) {
      try {
        await commentOnIssue(this.deps.client, ref, `Klyro: the brief was revised. ${note}`);
      } catch (error) {
        const state = readied ? " The ticket is ready." : "";
        throw new Error(`the brief of ${name} was revised, but the comment saying what changed failed (${(error as Error).message}); add it by hand.${state}`);
      }
    }
    return { revised, readied };
  }
}

/** Whether the brief as it stands was reviewed: `stale` when it changed after its review. */
export type BriefReview = "current" | "stale" | "missing" | "untrusted";

/** The cache key a track is kept under. */
export function trackKey(ref: IssueRef): string {
  return `track:${formatIssueRef(ref).toLowerCase()}`;
}
