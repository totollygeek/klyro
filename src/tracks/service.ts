import type { Clock } from "../clock.js";
import type { GitHubClient } from "../github/client.js";
import {
  fetchTicket,
  fetchTrack,
  markTrack,
  type SetStatusOptions,
  setTicketStatus,
  type TicketWithParent,
  unmarkTrack,
} from "../github/issues.js";
import type { SearchCache, SearchResult } from "../github/search-cache.js";
import type { Track } from "../tickets/model.js";
import { formatIssueRef, type IssueRef } from "../tickets/ref.js";
import type { TicketStatus } from "../tickets/status.js";
import type { TrackEntry, TrackRegistry } from "./registry.js";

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
    if (track.closed) throw new Error(`${formatIssueRef(ref)} is closed; reopen it to run it as a track`);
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
}

function trackKey(ref: IssueRef): string {
  return `track:${formatIssueRef(ref).toLowerCase()}`;
}
