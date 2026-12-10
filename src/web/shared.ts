/**
 * Types and helpers shared by the server and the web app. This file imports
 * nothing, so the browser bundle can use it as it is.
 */

export type CheckStatus = "ok" | "warn" | "fail";
export const TICKET_STATUSES = ["new", "ready", "working", "review", "held", "done"] as const;
export type TicketStatusName = (typeof TICKET_STATUSES)[number];
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export interface HealthItem {
  readonly name: string;
  readonly status: CheckStatus;
  readonly detail: string;
}

/** One thing that waits for the owner, with where to deal with it. */
export interface NeedItem {
  readonly kind: "decision" | "held" | "session" | "ticket" | "health";
  readonly text: string;
  /** A path in this app (starts with "/") or a GitHub URL. */
  readonly link?: string;
  /** A command to run in a terminal, such as attaching to a session. */
  readonly command?: string;
}

export interface TicketCard {
  readonly ref: string;
  readonly title: string;
  readonly url: string;
  readonly problem?: string;
  readonly askBeforeMerge: boolean;
  readonly blocked: boolean;
}

export interface TrackBoard {
  readonly ref: string;
  readonly title: string;
  readonly url: string;
  readonly paused: boolean;
  /** False when GitHub was rate limited and this is the last good copy. */
  readonly fresh: boolean;
  readonly fetchedAt?: string;
  readonly error?: string;
  readonly columns: Readonly<Record<TicketStatusName, readonly TicketCard[]>>;
}

export interface SessionRow {
  readonly name: string;
  readonly role: string;
  readonly ref: string;
  readonly state: string;
  readonly startedAt: string;
  readonly attach: string;
}

export interface NowView {
  readonly at: string;
  readonly needsYou: readonly NeedItem[];
  readonly tracks: readonly TrackBoard[];
  readonly sessions: readonly SessionRow[];
  readonly sessionsError?: string;
  readonly health: readonly HealthItem[];
}

export interface ShippedItem {
  readonly track: string;
  readonly ticket?: string;
  readonly title?: string;
  readonly pr?: string;
  readonly at: string;
  readonly detail: string;
}

export interface ShippedView {
  readonly days: ReadonlyArray<{ readonly date: string; readonly items: readonly ShippedItem[] }>;
  readonly timeZone: string;
  readonly total: number;
  /** Tracks whose event log could not be read. */
  readonly unread?: readonly string[];
}

export interface SwitchValues {
  readonly autoMerge: boolean;
  readonly requireSignature: boolean;
  readonly scenarioBeforeMerge: boolean;
  readonly paused: boolean;
  readonly readyFloor: number;
}

export interface RoleValues {
  readonly model: string | null;
  readonly effort: string | null;
}

/** The settings the web page shows and changes. */
export interface WebSettings {
  readonly maxWorkingSessions: number;
  readonly timeZone: string;
  readonly awayHours: { readonly start: string; readonly end: string } | null;
  readonly manager: RoleValues;
  readonly worker: RoleValues;
}

export interface SettingsLogEntry {
  readonly at: string;
  readonly by: "page" | "cli" | "remote";
  readonly command: string;
}

export interface SettingsView {
  readonly settings: WebSettings;
  readonly tracks: ReadonlyArray<{ readonly ref: string; readonly switches: SwitchValues }>;
  readonly log: readonly SettingsLogEntry[];
}

/** The config keys the page may change; the CLI can change any. */
export const WEB_CONFIG_KEYS = [
  "maxWorkingSessions",
  "timeZone",
  "awayHours",
  "sessions.manager.model",
  "sessions.manager.effort",
  "sessions.worker.model",
  "sessions.worker.effort",
] as const;
export type WebConfigKey = (typeof WEB_CONFIG_KEYS)[number];

export const SWITCHES = ["autoMerge", "requireSignature", "scenarioBeforeMerge", "paused", "readyFloor"] as const;
export type SwitchKey = (typeof SWITCHES)[number];

export type SettingsChange =
  | { readonly kind: "config"; readonly key: WebConfigKey; readonly value: string }
  | { readonly kind: "switch"; readonly track: string; readonly name: SwitchKey; readonly value: string };

/** Quotes one shell word only when it needs it, so commands stay readable. */
export function shellQuote(word: string): string {
  if (/^[A-Za-z0-9_./:#@%+=,-]+$/.test(word)) return word;
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/** The klyro command that makes a change, as the owner would type it. */
export function changeCommand(change: SettingsChange): string {
  const words =
    change.kind === "config"
      ? ["klyro", "config", "set", change.key, change.value]
      : ["klyro", "track", "set", change.track, change.name, change.value];
  return words.map(shellQuote).join(" ");
}

/** A decision as /api/decisions sends it (src/decisions/model.ts holds the full schema). */
export interface DecisionJson {
  readonly status: "open" | "answered" | "withdrawn";
  readonly postedAt: string;
  readonly digest: string;
  readonly posted: {
    readonly id: string;
    readonly track: string;
    readonly ticket?: string;
    readonly pr?: string;
    readonly session: string;
    readonly question: string;
    readonly why: string;
    readonly evidence: ReadonlyArray<{ readonly fact: string; readonly source: string }>;
    readonly options: ReadonlyArray<{ readonly id: string; readonly label: string; readonly effect: string; readonly example: string }>;
    readonly recommended: string;
    readonly recommendedBecause: string;
    readonly meanwhile: string;
    readonly askFirst?: string;
    readonly important: boolean;
  };
  readonly blindPick?:
    | { readonly state: "pending" }
    | { readonly state: "done"; readonly picked: string; readonly reason: string }
    | { readonly state: "failed"; readonly error: string };
  readonly answer?: { readonly chosen: string; readonly note: string; readonly at: string; readonly by: string };
  readonly acted?: { readonly chosen: string; readonly at: string };
  readonly withdrawn?: { readonly reason: string; readonly at: string };
}

export interface DecisionViewJson {
  readonly decision: DecisionJson;
  readonly needsSignature: boolean;
  readonly signature: { readonly state: "signed" | "unsigned" | "invalid"; readonly why?: string };
  readonly settled: boolean;
}

export interface DecisionsResponse {
  readonly decisions: readonly DecisionViewJson[];
  readonly passkey: boolean;
  /** Served over Tailscale: answers that need a passkey are given on the localhost page. */
  readonly remote?: boolean;
}

export interface SessionsResponse {
  readonly sessions: readonly SessionRow[];
  readonly error?: string;
}
