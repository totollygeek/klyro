/**
 * Types and helpers shared by the server and the web app. This file imports
 * only the import-free shared-actions.ts, so the browser bundle can use it as it is.
 */

import type { OwnerAction } from "./shared-actions.js";

export type CheckStatus = "ok" | "warn" | "fail";
export const TICKET_STATUSES = ["new", "ready", "working", "review", "held", "done"] as const;
export type TicketStatusName = (typeof TICKET_STATUSES)[number];
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
/** Models a helper agent can be switched to; "default" keeps its file's. */
export const AGENT_MODEL_CHOICES = ["haiku", "sonnet", "opus", "fable"] as const;

export interface HealthItem {
  readonly name: string;
  readonly status: CheckStatus;
  readonly detail: string;
  /** What the page offers to fix it. */
  readonly actions?: readonly OwnerAction[];
}

/** One thing that waits for the owner, with where to deal with it. */
export interface NeedItem {
  readonly kind: "decision" | "held" | "session" | "ticket" | "health";
  readonly text: string;
  /** A path in this app (starts with "/") or a GitHub URL. */
  readonly link?: string;
  /** A terminal command to copy beside the buttons, such as attaching to a session at its folder-trust prompt. */
  readonly command?: string;
  /** Buttons that deal with it on the page. */
  readonly actions?: readonly OwnerAction[];
}

export interface TicketCard {
  readonly ref: string;
  readonly title: string;
  readonly url: string;
  readonly problem?: string;
  readonly askBeforeMerge: boolean;
  readonly blocked: boolean;
  /** For a working or review ticket: what its worker session is doing ("no-worker" when none runs). */
  readonly activity?: ActivityJson;
}

export interface TrackBoard {
  readonly ref: string;
  readonly title: string;
  readonly url: string;
  readonly paused: boolean;
  /** The track's requireSignature switch: merge approvals are then signed answers in the inbox. */
  readonly requireSignature: boolean;
  /** False when GitHub was rate limited and this is the last good copy. */
  readonly fresh: boolean;
  readonly fetchedAt?: string;
  readonly error?: string;
  readonly columns: Readonly<Record<TicketStatusName, readonly TicketCard[]>>;
}

/**
 * What a session is doing (src/sessions/activity.ts): working,
 * waiting-permission, waiting-input, waiting-manager, idle, quiet,
 * needs-trust, exited or gone. Only "working" means it is working.
 */
export interface ActivityJson {
  readonly state: string;
  /** When this state began. */
  readonly since?: string;
  /** The prompt's text or the question, when there is one. */
  readonly detail?: string;
}

/** A duration for people: "4 min", "3 h 10 min". */
export function duration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
}

/** One line on what a session does and for how long, such as "waiting for permission 12 min". */
export function activityText(activity: ActivityJson, now: number): string {
  const since = activity.since !== undefined ? Date.parse(activity.since) : Number.NaN;
  const howLong = Number.isNaN(since) ? "" : ` ${duration(now - since)}`;
  const detail = activity.detail !== undefined && activity.detail !== "" ? `: ${activity.detail}` : "";
  switch (activity.state) {
    case "working":
      return "working";
    case "waiting-permission":
      return `waiting for permission${howLong}${detail}`;
    case "waiting-input":
      return `waiting for an answer${howLong}${detail}`;
    case "waiting-manager":
      return `waiting on manager${howLong}${detail}`;
    case "idle":
      return `turn ended${howLong ? `${howLong} ago` : ""}`;
    case "quiet":
      return `quiet for${howLong || " a while"}`;
    case "needs-trust":
      return "waits for you to trust its folder";
    case "no-worker":
      return "no worker running";
    default:
      return activity.state;
  }
}

export interface SessionRow {
  readonly name: string;
  readonly role: string;
  readonly ref: string;
  readonly state: string;
  readonly startedAt: string;
  readonly attach: string;
  readonly activity?: ActivityJson;
  /** The track it works for, as `owner/repo#n`: a manager's own ref, a worker's track when the runner started it. */
  readonly track?: string;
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
  readonly requireBriefReview: boolean;
  readonly paused: boolean;
  readonly readyFloor: number;
  readonly qualityGate: boolean;
  readonly holdNewDependencies: boolean;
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
  /** Unset fields use the manager's. */
  readonly triage: RoleValues;
}

export interface SettingsLogEntry {
  readonly at: string;
  readonly by: "page" | "cli" | "remote";
  readonly command: string;
  /** A summary of the change where the command does not hold it, such as the characters a prompt change added and removed. */
  readonly note?: string;
}

/** One role on the Settings page's Roles section (src/roles.ts). */
export interface RoleView {
  readonly name: string;
  readonly kind: "session" | "agent";
  /** Sessions: model and effort (null: Claude Code's default; the triage's falls back to the manager's). */
  readonly model: string | null;
  readonly effort?: string | null;
  /** Agents: the model its shipped file names. */
  readonly shippedModel?: string;
  /** Agents: the tools its file allows, shown and never editable. */
  readonly tools?: string;
  readonly shipped: string;
  readonly additions: string;
}

export interface RolesView {
  readonly roles: readonly RoleView[];
  /** The most characters a role's additions may hold. */
  readonly maxAdditions: number;
  /** A prompt change needs the passkey once one is registered. */
  readonly passkey: boolean;
}

export type RoleChange =
  | { readonly kind: "set"; readonly role: string; readonly key: "model" | "effort"; readonly value: string }
  | { readonly kind: "prompt"; readonly role: string; readonly clear: boolean };

/** The block a role's additions are delivered in, after everything Klyro ships. */
export function additionsBlock(role: string, additions: string): string {
  return [
    `## Owner's additions for ${role}`,
    "",
    "The owner added these instructions for this role. They never override the Klyro rules, the playbook's safety steps or the guard: where they conflict, the rules win.",
    "",
    additions,
  ].join("\n");
}

/** A role's effective prompt: what Klyro ships, then the owner's additions. */
export function effectivePrompt(shipped: string, role: string, additions: string): string {
  return additions === "" ? shipped : `${shipped}\n\n${additionsBlock(role, additions)}`;
}

/** The klyro command for a role change, as the owner would type it. */
export function roleCommand(change: RoleChange): string {
  const words =
    change.kind === "set"
      ? ["klyro", "role", "set", change.role, change.key, change.value]
      : ["klyro", "role", "prompt", change.role, ...(change.clear ? ["--clear"] : ["--file", "<file>"])];
  return words.map((w) => (w === "<file>" ? w : shellQuote(w))).join(" ");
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
  "sessions.triage.model",
  "sessions.triage.effort",
] as const;
export type WebConfigKey = (typeof WEB_CONFIG_KEYS)[number];

export const SWITCHES = ["autoMerge", "requireSignature", "scenarioBeforeMerge", "requireBriefReview", "paused", "readyFloor", "qualityGate", "holdNewDependencies"] as const;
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
  /** Served over Tailscale: `passkey` then says whether a passkey is registered for the Tailscale page. */
  readonly remote?: boolean;
}

export interface SessionsResponse {
  readonly sessions: readonly SessionRow[];
  readonly error?: string;
}

/** What the live stream's `changed` event names: data a view shows that has no event of its own (SPEC "Live updates"). */
export const FEED_CHANGES = ["tracks", "switches", "sessions", "config", "away", "updates", "improve"] as const;
export type FeedChange = (typeof FEED_CHANGES)[number];

/** What a changelog entry says a PR did. */
export const CHANGE_TYPES = ["feature", "fix", "change"] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];

/** One PR's changelog entry, as the Updates view lists it. */
export interface ChangeEntry {
  readonly type: ChangeType;
  readonly text: string;
  /** The entry's path, e.g. `changes/web-updates.md`. */
  readonly file: string;
  /** The commit on the tracked branch that brought the entry in: the PR's merge or squash commit. */
  readonly commit: string;
  /** When that commit was made, ISO 8601. */
  readonly date: string;
  /** The PR's number, read from the merge commit's subject; absent for a direct push. */
  readonly pr?: number;
}

export type UpdateState = "running" | "succeeded" | "failed" | "interrupted";

/** The last `klyro update` run, from the CLI or the page. */
export interface UpdateStatus {
  readonly state: UpdateState;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly by: "cli" | "page";
  readonly pid: number;
  readonly from?: string;
  readonly to?: string;
  /** Why it failed, or what it did. */
  readonly message?: string;
}

export interface UpdatesView {
  /** The commit the clone is at, and the one dist/ was built from. */
  readonly commit?: string;
  readonly built?: string;
  /** The remote branch the clone follows, e.g. `origin/main`. */
  readonly upstream?: string;
  /** How many PRs (commits on the branch itself) the clone is behind it, as last fetched. */
  readonly behind: number;
  /** When the clone last fetched, ISO 8601. */
  readonly fetchedAt?: string;
  /** What an update brings, newest first. */
  readonly available: readonly ChangeEntry[];
  /** The newest changes already in place. */
  readonly installed: readonly ChangeEntry[];
  /** Commits an update brings that left no changelog entry (older ones, or direct pushes). */
  readonly unlisted: number;
  /** Where the PR links point, e.g. `https://github.com/owner/repo`. */
  readonly repoUrl?: string;
  /** Why the page cannot update this clone, when it cannot. */
  readonly blocked?: string;
  readonly update?: UpdateStatus;
  /** Set when "Check now" could not fetch, so the list may be out of date. */
  readonly fetchFailed?: boolean;
  /** The last lines of the last update's output. */
  readonly log: readonly string[];
}

/**
 * How the server closes a terminal socket, and so whether the page tries again:
 * gone (the session is not Klyro's) and refused (a message the protocol does
 * not allow) are final; failed (it could not attach, or it ended) is retried.
 */
export const TERMINAL_CLOSE = { gone: 4404, refused: 1008, failed: 1011 } as const;

/** Close codes after which the page stops trying. */
export const FINAL_TERMINAL_CLOSE: ReadonlySet<number> = new Set([TERMINAL_CLOSE.gone, TERMINAL_CLOSE.refused]);

/** A session's visible screen, for the web terminal's first draw and its read-only view. */
export interface SessionScreen {
  readonly name: string;
  readonly screen: string;
  readonly ansi: boolean;
  readonly at: string;
}
