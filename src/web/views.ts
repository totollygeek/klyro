import type { Clock } from "../clock.js";
import type { KlyroConfig } from "../config.js";
import type { DecisionStore } from "../decisions/store.js";
import type { EventBus } from "../events/bus.js";
import type { Escalation } from "../pipeline/state.js";
import { activityJson } from "../sessions/activity.js";
import type { SessionService } from "../sessions/service.js";
import type { SettingsService } from "../settings.js";
import { whyNotStartable, type Ticket } from "../tickets/model.js";
import { formatIssueRef, type IssueRef } from "../tickets/ref.js";
import type { TrackEntry, TrackRegistry } from "../tracks/registry.js";
import type { TrackService, TrackView } from "../tracks/service.js";
import {
  activityText,
  type HealthItem,
  type NeedItem,
  type NowView,
  type SessionRow,
  type SettingsView,
  type ShippedItem,
  type ShippedView,
  TICKET_STATUSES,
  type TicketCard,
  type TicketStatusName,
  type TrackBoard,
} from "./shared.js";
import type { OwnerAction } from "./shared-actions.js";
import type { HealthCheck } from "./shared-admin.js";

/** A track read from GitHub is reused this long, so a page left open does not use up the GraphQL limit. */
export const TRACK_TTL_MS = 60_000;
/** Setup checks start processes and call GitHub; they change rarely. */
export const HEALTH_TTL_MS = 5 * 60_000;
const SHIPPED_DAYS = 7;

export interface WebViewDeps {
  readonly registry: Pick<TrackRegistry, "list">;
  /** Signs in to GitHub on first use; a failure shows on the page, not at start. */
  readonly tracks: () => Promise<Pick<TrackService, "read">>;
  readonly sessions: () => Promise<Pick<SessionService, "list">>;
  readonly store: Pick<DecisionStore, "list">;
  readonly events: Pick<EventBus, "read" | "cursor">;
  /** The setup checks with their fixes; the Now view shows them without the fixes, the Health view with them. */
  readonly doctor: () => Promise<readonly HealthCheck[]>;
  readonly config: () => Promise<KlyroConfig>;
  readonly settings: Pick<SettingsService, "recent">;
  readonly clock: Clock;
  /** Stuck workers the clerk raised to the owner (clerk.json). */
  readonly escalations?: () => Promise<readonly Escalation[]>;
}

interface Kept<T> {
  readonly at: number;
  readonly value: T;
}

/** Builds what the Now, Shipped and Settings views show. */
export class WebViews {
  private readonly boards = new Map<string, Kept<TrackBoard>>();
  private health: Kept<readonly HealthCheck[]> | undefined;

  constructor(private readonly deps: WebViewDeps) {}

  async now(options: { refresh?: boolean } = {}): Promise<NowView> {
    const entries = await this.deps.registry.list();
    const [boards, sessions, health, decisions] = await Promise.all([
      Promise.all(entries.map((entry) => this.board(entry, options.refresh === true))),
      this.sessionRows(),
      this.checks(options.refresh === true).then((checks) => checks.map(({ name, status, detail }): HealthItem => ({ name, status, detail }))),
      this.deps.store.list({ status: "open" }),
    ]);
    const managers = await Promise.all(
      entries.map((entry) =>
        this.managerCheck(entry, sessions.rows).catch(
          (error: unknown): HealthItem => ({ name: `manager ${formatIssueRef(entry.ref)}`, status: "warn", detail: `its events could not be read: ${(error as Error).message}` }),
        ),
      ),
    );
    const allHealth = [...health, ...managers];
    const now = this.deps.clock.now();

    const needsYou: NeedItem[] = [];
    for (const d of decisions) needsYou.push({ kind: "decision", text: `Decision: ${d.posted.question}`, link: "/decisions" });
    for (const item of await this.stillStuck(sessions.rows)) needsYou.push(item);
    for (const s of sessions.rows) {
      // The triage waiting or quiet; a manager's shows through its health check below.
      if (s.role !== "triage" || s.activity === undefined || !OWNER_NOW.has(s.activity.state)) continue;
      needsYou.push({ kind: "session", text: `${s.name} is ${activityText(s.activity, now)}. Answer it.`, actions: sessionActions(s, ["open-terminal", "peek", "send"]) });
    }
    for (const board of boards) {
      if (board.error !== undefined) needsYou.push({ kind: "health", text: `${board.ref} could not be read: ${board.error}`, link: board.url });
      for (const t of board.columns.held) {
        needsYou.push({
          kind: "held",
          text: `${t.ref} waits for your merge approval: ${t.title}`,
          link: "/decisions",
          // Without the passkey switch an unsigned go-ahead counts; with it, only the signed answer on Decisions does.
          ...(board.requireSignature ? {} : { actions: [{ id: "approve-merge", label: "Approve merge", issue: t.ref }] }),
        });
      }
      for (const status of TICKET_STATUSES) {
        for (const t of board.columns[status]) {
          if (t.problem !== undefined) needsYou.push({ kind: "ticket", text: `${t.ref}: ${t.problem}`, link: t.url, actions: [{ id: "set-status", label: "Set status", issue: t.ref, status }] });
        }
      }
    }
    for (const s of sessions.rows) {
      if (s.state === "needs-trust") {
        // Also the terminal's way in, should the page's terminal not be at hand.
        needsYou.push({ kind: "session", text: `${s.name} waits for you to trust its folder`, command: s.attach, actions: sessionActions(s, ["open-terminal"]) });
      }
    }
    // A setup check is fixed on the Health page; a manager's check names its own command.
    for (const h of health) {
      if (h.status !== "ok") needsYou.push({ kind: "health", text: `${h.name}: ${h.detail}`, link: "/health" });
    }
    for (const h of managers) {
      if (h.status !== "ok") needsYou.push({ kind: "health", text: `${h.name}: ${h.detail}`, ...(h.actions !== undefined ? { actions: h.actions } : {}) });
    }

    return {
      at: new Date(now).toISOString(),
      needsYou,
      tracks: boards.map((board) => withActivity(board, sessions.rows)),
      sessions: sessions.rows,
      ...(sessions.error !== undefined ? { sessionsError: sessions.error } : {}),
      health: allHealth,
    };
  }

  /** Tickets the clerk merged in the last seven days, newest day first, in the owner's time zone. */
  async shipped(): Promise<ShippedView> {
    const { timeZone } = await this.deps.config();
    const since = this.deps.clock.now() - SHIPPED_DAYS * 24 * 60 * 60_000;
    const titles = new Map<string, string>();
    for (const kept of this.boards.values()) {
      for (const status of TICKET_STATUSES) for (const t of kept.value.columns[status]) titles.set(t.ref.toLowerCase(), t.title);
    }
    const items: ShippedItem[] = [];
    const unread: string[] = [];
    for (const entry of await this.deps.registry.list()) {
      // One unreadable log leaves out that track only.
      const events = await this.deps.events.read(entry.ref).catch(() => {
        unread.push(formatIssueRef(entry.ref));
        return [];
      });
      for (const event of events) {
        if (event.type !== "merged" || Date.parse(event.at) < since) continue;
        const title = event.ticket !== undefined ? titles.get(event.ticket.toLowerCase()) : undefined;
        items.push({
          track: formatIssueRef(entry.ref),
          at: event.at,
          detail: event.detail,
          ...(event.ticket !== undefined ? { ticket: event.ticket } : {}),
          ...(event.pr !== undefined ? { pr: event.pr } : {}),
          ...(title !== undefined ? { title } : {}),
        });
      }
    }
    items.sort((a, b) => b.at.localeCompare(a.at));
    const day = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    const days: Array<{ date: string; items: ShippedItem[] }> = [];
    for (const item of items) {
      const date = day.format(new Date(item.at));
      const last = days.at(-1);
      if (last?.date === date) last.items.push(item);
      else days.push({ date, items: [item] });
    }
    return { days, timeZone, total: items.length, ...(unread.length > 0 ? { unread } : {}) };
  }

  async settings(): Promise<SettingsView> {
    const [config, entries, log] = await Promise.all([this.deps.config(), this.deps.registry.list(), this.deps.settings.recent()]);
    return {
      settings: {
        maxWorkingSessions: config.maxWorkingSessions,
        timeZone: config.timeZone,
        awayHours: config.awayHours,
        manager: config.sessions.manager,
        worker: config.sessions.worker,
        triage: config.sessions.triage,
      },
      tracks: entries.map((entry) => ({ ref: formatIssueRef(entry.ref), switches: entry.switches })),
      log,
    };
  }

  private async board(entry: TrackEntry, refresh: boolean): Promise<TrackBoard> {
    const key = formatIssueRef(entry.ref).toLowerCase();
    const kept = this.boards.get(key);
    const now = this.deps.clock.now();
    if (!refresh && kept !== undefined && now - kept.at < TRACK_TTL_MS) return { ...kept.value, paused: entry.switches.paused, requireSignature: entry.switches.requireSignature };
    let board: TrackBoard;
    try {
      board = toBoard(entry, await (await this.deps.tracks()).read(entry.ref));
    } catch (error) {
      // Keep showing the last good copy, with the error.
      board = kept !== undefined ? { ...kept.value, fresh: false, error: (error as Error).message } : emptyBoard(entry, (error as Error).message);
    }
    this.boards.set(key, { at: now, value: board });
    return board;
  }

  async sessionRows(): Promise<{ rows: SessionRow[]; error?: string }> {
    try {
      const views = await (await this.deps.sessions()).list();
      return {
        rows: views.map((v) => ({
          name: v.record.name,
          role: v.record.role,
          ref: v.record.ref,
          state: v.state,
          startedAt: v.record.startedAt,
          attach: `klyro session attach ${v.record.name}`,
          ...(v.activity !== undefined ? { activity: activityJson(v.activity) } : {}),
          ...trackOf(v.record),
        })),
      };
    } catch (error) {
      return { rows: [], error: (error as Error).message };
    }
  }

  /**
   * What the clerk raised to the owner, shown only while the worker is still
   * in the same state since the same time: one that moved on drops off at once.
   */
  private async stillStuck(rows: readonly SessionRow[]): Promise<NeedItem[]> {
    const raised = await (this.deps.escalations?.() ?? Promise.resolve([])).catch((): readonly Escalation[] => []);
    const items: NeedItem[] = [];
    for (const e of raised) {
      const row = rows.find((r) => r.name === e.session);
      if (row?.activity === undefined || row.activity.state !== e.state || row.activity.since !== new Date(e.since).toISOString()) continue;
      const next = ESCALATION_ACTION[e.state] ?? ESCALATION_ACTION.quiet;
      items.push({ kind: "session", text: `${e.text}. ${next?.text ?? ""}`, actions: sessionActions(row, next?.actions ?? ["open-terminal"]) });
    }
    return items;
  }

  /** The setup checks, kept for HEALTH_TTL_MS unless `refresh`; the Now and Health views share them. */
  async checks(refresh: boolean): Promise<readonly HealthCheck[]> {
    const now = this.deps.clock.now();
    if (!refresh && this.health !== undefined && now - this.health.at < HEALTH_TTL_MS) return this.health.value;
    try {
      const value = await this.deps.doctor();
      this.health = { at: now, value };
      return value;
    } catch (error) {
      // Not kept: the next view tries again.
      return [{ name: "setup checks", status: "fail", detail: (error as Error).message }];
    }
  }

  /** Whether the track has a manager running, and how many events it has not handled. */
  private async managerCheck(entry: TrackEntry, sessions: readonly SessionRow[]): Promise<HealthItem> {
    const ref = formatIssueRef(entry.ref);
    const name = `manager ${ref}`;
    const manager = sessions.find((s) => s.role === "manager" && s.ref.toLowerCase() === ref.toLowerCase());
    if (entry.switches.paused) return { name, status: "ok", detail: "the track is paused" };
    if (manager === undefined || manager.state === "exited" || manager.state === "gone") {
      return { name, status: "warn", detail: "no manager is running", actions: [{ id: "start-manager", label: "Start manager", issue: ref }] };
    }
    const [events, cursor] = await Promise.all([this.deps.events.read(entry.ref), this.deps.events.cursor(entry.ref)]);
    const waiting = events.filter((e) => e.id > cursor).length;
    // A manager that waits on a prompt or went quiet handles no events: only the owner can clear it.
    if (manager.activity !== undefined && OWNER_NOW.has(manager.activity.state)) {
      return {
        name,
        status: "warn",
        detail: `${manager.name} is ${activityText(manager.activity, this.deps.clock.now())}; it handles no events until this clears`,
        actions: sessionActions(manager, ["open-terminal", "peek", "send"]),
      };
    }
    if (manager.state !== "running") return { name, status: "warn", detail: `${manager.name} is ${manager.state}` };
    return { name, status: "ok", detail: waiting === 0 ? "listening; no events waiting" : `listening; ${waiting} event${waiting === 1 ? "" : "s"} not handled yet` };
  }
}

/** Activity states of a manager or the triage that only the owner can clear. */
const OWNER_NOW: ReadonlySet<string> = new Set(["waiting-permission", "waiting-input", "quiet"]);

/** What to do about each raised worker state, and the buttons that do it. */
const ESCALATION_ACTION: Readonly<Record<string, { readonly text: string; readonly actions: readonly SessionActionId[] }>> = {
  "waiting-permission": { text: "Pick an option, or tell the manager what to allow.", actions: ["peek", "choose", "open-terminal"] },
  "waiting-input": { text: "Answer it.", actions: ["send", "peek", "open-terminal"] },
  "waiting-manager": { text: "Answer it, or check the track's manager.", actions: ["send", "peek"] },
  idle: { text: "Read its last lines and tell it what to do next.", actions: ["peek", "send"] },
  quiet: { text: "Check the command it runs; stop it if it hangs.", actions: ["peek", "open-terminal", "stop"] },
};

type SessionActionId = "open-terminal" | "peek" | "send" | "choose" | "stop";
const SESSION_LABELS: Readonly<Record<SessionActionId, string>> = {
  "open-terminal": "Open terminal",
  peek: "Peek",
  send: "Send message",
  choose: "Choose option",
  stop: "Stop",
};

/** Buttons for one session, in the order given. */
function sessionActions(row: Pick<SessionRow, "name" | "role">, ids: readonly SessionActionId[]): OwnerAction[] {
  return ids.map((id) => ({ id, label: SESSION_LABELS[id], session: row.name, role: row.role }));
}

/** Puts each worker's activity on its working and review cards; a working ticket with no worker says so. */
function withActivity(board: TrackBoard, rows: readonly SessionRow[]): TrackBoard {
  const decorate = (status: TicketStatusName) =>
    board.columns[status].map((card): TicketCard => {
      const row = rows.find((r) => r.role === "worker" && r.ref.toLowerCase() === card.ref.toLowerCase() && r.state !== "exited" && r.state !== "gone");
      if (row?.activity !== undefined) return { ...card, activity: row.activity };
      return status === "working" ? { ...card, activity: { state: "no-worker" } } : card;
    });
  return { ...board, columns: { ...board.columns, working: decorate("working"), review: decorate("review") } };
}

function toBoard(entry: TrackEntry, view: TrackView): TrackBoard {
  const columns = emptyColumns();
  for (const ticket of view.track.tickets) columns[ticket.status].push(toCard(ticket));
  return {
    ref: formatIssueRef(entry.ref),
    title: view.track.title,
    url: view.track.url,
    paused: entry.switches.paused,
    requireSignature: entry.switches.requireSignature,
    fresh: view.fresh,
    fetchedAt: view.track.fetchedAt,
    columns,
  };
}

function toCard(ticket: Ticket): TicketCard {
  const why = ticket.status === "ready" ? whyNotStartable(ticket) : undefined;
  return {
    ref: formatIssueRef(ticket.ref),
    title: ticket.title,
    url: ticket.url,
    askBeforeMerge: ticket.askBeforeMerge,
    blocked: why !== undefined,
    ...(ticket.statusProblem !== undefined ? { problem: ticket.statusProblem } : {}),
  };
}

function emptyColumns(): Record<TicketStatusName, TicketCard[]> {
  return { new: [], ready: [], working: [], review: [], held: [], done: [] };
}

function emptyBoard(entry: TrackEntry, error: string): TrackBoard {
  const ref: IssueRef = entry.ref;
  return {
    ref: formatIssueRef(ref),
    title: "",
    url: `https://github.com/${ref.owner}/${ref.repo}/issues/${ref.number}`,
    paused: entry.switches.paused,
    requireSignature: entry.switches.requireSignature,
    fresh: false,
    error,
    columns: emptyColumns(),
  };
}

/** The track a session works for: a manager's own ref, a worker's track when the runner recorded it. */
function trackOf(record: { readonly role: string; readonly ref: string; readonly track?: string | undefined }): { track?: string } {
  const track = record.role === "manager" ? record.ref : record.track;
  return track !== undefined ? { track } : {};
}
