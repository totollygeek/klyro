import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Clock } from "../clock.js";
import type { Decision } from "../decisions/model.js";
import type { DecisionStore } from "../decisions/store.js";
import type { EventBus, KlyroEvent } from "../events/bus.js";
import type { TrackRegistry } from "../tracks/registry.js";
import type { FeedEvent } from "./schemas.js";
import type { FeedChange } from "./shared.js";
import { SECURITY_HEADERS } from "./server.js";

/** How often the feed looks at the files while someone listens. Code only: no model runs. */
export const FEED_POLL_MS = 5_000;
/** A comment line keeps proxies (tailscale serve) from closing a quiet stream. */
export const FEED_HEARTBEAT_MS = 25_000;
/** Events kept for clients that reconnect with Last-Event-ID. */
const KEEP = 200;
/** Open streams per server; a phone and a laptop need a handful. */
export const MAX_LISTENERS = 8;

const SESSION_EVENTS = new Set(["worker-question", "worker-waiting", "worker-idle", "worker-quiet"]);

export interface LiveFeedDeps {
  readonly store: Pick<DecisionStore, "list">;
  readonly registry: Pick<TrackRegistry, "list">;
  readonly events: Pick<EventBus, "read">;
  readonly clock: Clock;
  /**
   * Files and folders a view shows with no event of their own; a change to any
   * of a group's paths sends one `changed` event naming the group. Only their
   * stamps are read (one stat each), in the same look as the rest.
   */
  readonly watch?: ReadonlyArray<{ readonly what: FeedChange; readonly paths: readonly string[] }>;
  /** A path's change stamp, "" when it is missing; tests pass their own. */
  readonly stamp?: (path: string) => Promise<string>;
  /** Starts the poll timer; tests pass their own and call poll() themselves. */
  readonly every?: (ms: number, fn: () => void) => () => void;
  readonly log?: (line: string) => void;
}

interface Listener {
  readonly send: (id: number, event: FeedEvent) => void;
  readonly ping: () => void;
}

/**
 * Live updates for the API's /events stream (SPEC "API"): a new or changed
 * decision, a worker the session watch reported as asking, waiting, idle or
 * quiet, a merge, and a change to a file a view shows (`changed`). It reads
 * the decision files and the tracks' event logs the clerk and the inbox
 * already write, and stats the watched files, only while a client listens, so
 * an app needs no polling and an idle server reads nothing.
 */
export class LiveFeed {
  private readonly listeners = new Set<Listener>();
  private readonly recent: Array<{ readonly id: number; readonly event: FeedEvent }> = [];
  private nextId = 1;
  private seen: Map<string, string> | undefined;
  private readonly cursors = new Map<string, number>();
  private readonly stamps = new Map<string, string>();
  private stopTimer: (() => void) | undefined;
  private polling: Promise<void> = Promise.resolve();
  private sincePing = 0;

  constructor(private readonly deps: LiveFeedDeps) {}

  get listening(): number {
    return this.listeners.size;
  }

  /** Serves one stream; returns once the client goes away. */
  async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.listeners.size >= MAX_LISTENERS) {
      res.writeHead(503, { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8", "Retry-After": "30" });
      res.end(JSON.stringify({ error: "too many open event streams" }));
      return;
    }
    res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "text/event-stream; charset=utf-8", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.write("retry: 5000\n\n");
    const last = Number(req.headers["last-event-id"]);
    if (Number.isInteger(last) && last > 0) for (const r of this.recent) if (r.id > last) res.write(frame(r.id, r.event));
    const listener: Listener = {
      send: (id, event) => res.write(frame(id, event)),
      ping: () => res.write(": ping\n\n"),
    };
    // Listen for the close before anything waits, so a client that leaves during the first look is not kept.
    const closed = new Promise<void>((resolve) => {
      req.once("close", () => resolve());
      res.once("close", () => resolve());
    });
    this.listeners.add(listener);
    if (this.listeners.size === 1) await this.start();
    await closed;
    this.listeners.delete(listener);
    if (this.listeners.size === 0) this.stop();
  }

  /** Ends every stream; the server calls it before it closes. */
  close(): void {
    this.stop();
    this.listeners.clear();
  }

  /** One look at the files; the timer runs it every FEED_POLL_MS while someone listens. */
  poll(): Promise<void> {
    this.polling = this.polling.then(() => this.pollNow()).catch((error: unknown) => this.deps.log?.(`event stream: ${(error as Error).message}`));
    return this.polling;
  }

  private async start(): Promise<void> {
    // The first look only learns what is there, so a new client is not sent the past.
    await this.poll();
    const every = this.deps.every ?? defaultEvery;
    this.stopTimer = every(FEED_POLL_MS, () => void this.poll());
  }

  private stop(): void {
    this.stopTimer?.();
    this.stopTimer = undefined;
    this.seen = undefined;
    this.cursors.clear();
    this.stamps.clear();
  }

  private async pollNow(): Promise<void> {
    if (this.listeners.size === 0) return;
    const first = this.seen === undefined;
    const out: FeedEvent[] = [];
    const changes = new Set<FeedChange>();

    const decisions = await this.deps.store.list();
    const seen = new Map<string, string>();
    for (const d of decisions) {
      const state = d.status;
      seen.set(d.posted.id, state);
      const before = this.seen?.get(d.posted.id);
      if (first || before === state) continue;
      if (before === undefined && state !== "open") continue;
      out.push(decisionEvent(d, before === undefined ? "posted" : state === "open" ? "posted" : state));
    }
    this.seen = seen;

    for (const entry of await this.deps.registry.list()) {
      const key = `${entry.ref.owner}/${entry.ref.repo}#${entry.ref.number}`;
      const known = this.cursors.has(key);
      const after = this.cursors.get(key) ?? 0;
      let events: KlyroEvent[];
      try {
        events = await this.deps.events.read(entry.ref, after);
      } catch {
        continue;
      }
      const newest = events.reduce((max, e) => Math.max(max, e.id), after);
      this.cursors.set(key, newest);
      // A track's first read only finds where its log ends.
      if (!known) continue;
      for (const e of events) {
        const event = trackEvent(e);
        // Any other event of a track (a claim, a PR opened, a failed check) changes its board.
        if (event !== undefined) out.push(event);
        else changes.add("tracks");
      }
    }

    const stamp = this.deps.stamp ?? fileStamp;
    for (const group of this.deps.watch ?? []) {
      for (const path of group.paths) {
        const now = await stamp(path);
        const before = this.stamps.get(path);
        this.stamps.set(path, now);
        if (before !== undefined && before !== now) changes.add(group.what);
      }
    }
    const at = new Date(this.deps.clock.now()).toISOString();
    for (const what of changes) out.push({ type: "changed", what, at });

    for (const event of out) {
      const id = this.nextId++;
      this.recent.push({ id, event });
      if (this.recent.length > KEEP) this.recent.shift();
      for (const l of this.listeners) l.send(id, event);
    }
    this.sincePing += FEED_POLL_MS;
    if (this.sincePing >= FEED_HEARTBEAT_MS) {
      this.sincePing = 0;
      for (const l of this.listeners) l.ping();
    }
  }
}

function decisionEvent(d: Decision, change: "posted" | "answered" | "withdrawn"): FeedEvent {
  return {
    type: "decision",
    change,
    id: d.posted.id,
    track: d.posted.track,
    question: d.posted.question,
    ...(d.posted.askFirst !== undefined ? { askFirst: d.posted.askFirst } : {}),
    at: change === "answered" ? (d.answer?.at ?? d.postedAt) : change === "withdrawn" ? (d.withdrawn?.at ?? d.postedAt) : d.postedAt,
  };
}

function trackEvent(e: KlyroEvent): FeedEvent | undefined {
  const where = { track: e.track, ...(e.ticket !== undefined ? { ticket: e.ticket } : {}) };
  if (e.type === "merged") return { type: "merged", ...where, ...(e.pr !== undefined ? { pr: e.pr } : {}), detail: e.detail, at: e.at };
  if (SESSION_EVENTS.has(e.type)) {
    return { type: "session", change: e.type as "worker-question", ...where, ...(e.session !== undefined ? { session: e.session } : {}), detail: e.detail, at: e.at };
  }
  return undefined;
}

/** What changes when a file or folder is written, renamed over or removed. */
async function fileStamp(path: string): Promise<string> {
  const info = await stat(path).catch(() => undefined);
  return info === undefined ? "" : `${info.ino}:${info.size}:${info.mtimeMs}`;
}

function frame(id: number, event: FeedEvent): string {
  return `id: ${id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function defaultEvery(ms: number, fn: () => void): () => void {
  const timer = setInterval(fn, ms);
  timer.unref();
  return () => clearInterval(timer);
}
