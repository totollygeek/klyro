/**
 * Types shared by the server and the web app's admin pages: Health, Improve,
 * and the Settings page's All settings, Passkey and Remote access sections.
 * Like shared.ts, this file imports nothing, so the browser bundle can use it.
 */

/** What the Health page runs with a button; each is the same code its `klyro` command runs. */
export const HEALTH_ACTIONS = ["install", "uninstall", "janitor-run", "janitor-dry-run", "janitor-status", "snapshot", "triage", "triage-resume", "scorecard"] as const;
export type HealthAction = (typeof HEALTH_ACTIONS)[number];

/** The `klyro` command each Health action runs. */
export const HEALTH_COMMANDS: Readonly<Record<HealthAction, string>> = {
  install: "klyro install",
  uninstall: "klyro uninstall",
  "janitor-run": "klyro janitor run",
  "janitor-dry-run": "klyro janitor run --dry-run",
  "janitor-status": "klyro janitor status",
  snapshot: "klyro snapshot",
  triage: "klyro triage",
  "triage-resume": "klyro triage --resume",
  scorecard: "klyro scorecard",
};

export const HEALTH_LABELS: Readonly<Record<HealthAction, string>> = {
  install: "Install the scheduled jobs",
  uninstall: "Uninstall the scheduled jobs",
  "janitor-run": "Clean up now",
  "janitor-dry-run": "Preview a clean-up",
  "janitor-status": "Last clean-up",
  snapshot: "Take a snapshot now",
  triage: "Start the triage now",
  "triage-resume": "Resume the triage",
  scorecard: "Write the scorecard now",
};

/**
 * How to fix a check that is not ok:
 * - action: a button on the Health page that runs the command;
 * - page: a link to the page that does it (Updates, Settings);
 * - command: something only the operating system or another tool can do,
 *   shown as a command to copy, with why the page cannot run it.
 */
export type CheckFix =
  | { readonly kind: "action"; readonly action: HealthAction; readonly label: string; readonly command: string }
  | { readonly kind: "page"; readonly page: "/updates" | "/settings"; readonly label: string; readonly command: string }
  | { readonly kind: "command"; readonly command: string; readonly why: string };

export function actionFix(action: HealthAction, label: string = HEALTH_LABELS[action]): CheckFix {
  return { kind: "action", action, label, command: HEALTH_COMMANDS[action] };
}

export interface HealthCheck {
  readonly name: string;
  readonly status: "ok" | "warn" | "fail";
  readonly detail: string;
  readonly fixes?: readonly CheckFix[];
}

export interface HealthView {
  readonly at: string;
  readonly checks: readonly HealthCheck[];
  /** Whether a passkey is registered: then uninstalling the jobs is signed. */
  readonly passkey: boolean;
}

/** What a Health action did: the command it ran and its output, line by line. */
export interface ActionResult {
  readonly command: string;
  readonly ok: boolean;
  readonly lines: readonly string[];
  /** Set when the action runs on in the background (install, uninstall); `GET /health/jobs` (`JobsRun`) has its output. */
  readonly started?: boolean;
}

/** The background `klyro install` or `uninstall` the page started, and its output so far. */
export interface JobsRun {
  readonly command: string;
  readonly startedAt: string;
  readonly lines: readonly string[];
}

// ---- Improve ----

export interface FrictionRow {
  readonly id: string;
  readonly at: string;
  readonly session: string;
  readonly what: string;
  readonly workaround: string;
  readonly cause: string;
  readonly status: string;
  readonly detail: string;
  /** Set once the triage handled it. */
  readonly handled?: { readonly outcome: string; readonly detail: string; readonly at: string; readonly by: string };
}

export interface TriageRunRow {
  readonly startedAt: string;
  readonly pending: number;
  readonly handled: Readonly<Record<string, number>>;
  readonly acted: number;
  readonly usage?: { readonly requests: number; readonly inputTokens: number; readonly outputTokens: number };
}

export interface ImproveView {
  readonly enabled: boolean;
  readonly friction: readonly FrictionRow[];
  readonly pending: number;
  readonly runs: readonly TriageRunRow[];
  readonly triage: { readonly paused: boolean; readonly idleRuns: number; readonly stopAfter: number };
  /** The newest scorecard, as written. */
  readonly scorecard?: { readonly file: string; readonly text: string };
}

// ---- All settings ----

export type ConfigFieldType = "boolean" | "integer" | "number" | "string" | "enum" | "list" | "object";

/** One key of the config schema, as the All settings section edits it. */
export interface ConfigField {
  readonly key: string;
  /** The schema's top-level group, such as "sessions" or "janitor"; "general" for the top-level keys. */
  readonly group: string;
  readonly type: ConfigFieldType;
  readonly nullable: boolean;
  /** The choices of an enum, or of a list of enum values. */
  readonly choices?: readonly string[];
  readonly min?: number;
  readonly max?: number;
  /** The value in use, defaults included, as JSON. */
  readonly value: string;
  /** The default, as JSON; absent when it depends on the machine. */
  readonly default?: string;
  /** Whether the config file sets it; otherwise the default is in use. */
  readonly set: boolean;
  /** A change weakens a safety check, so it needs the passkey once one is registered. */
  readonly signed: boolean;
  /** Edited elsewhere (such as the Roles section), shown read-only here. */
  readonly readOnly?: string;
}

export interface ConfigView {
  readonly configFile: string;
  readonly stateDir: string;
  readonly fields: readonly ConfigField[];
  /** Changes that need a signature need one now: a passkey is registered. */
  readonly passkey: boolean;
}

/** Config keys a change of which weakens a security check: signed with the passkey once one is registered (SPEC "Web UI"). */
export const SIGNED_CONFIG_PREFIXES = [
  "remote.",
  "sessions.sandbox.",
  "sessions.network.",
  "qualityGate.",
  "sessions.permissionMode",
  "sessions.plugin",
  "sessions.claude",
  "janitor.disposableIgnored",
  "selfImprovement.repo",
] as const;

/** A key is signed when it is a signed key, lies under one, or holds one (setting `sessions` whole replaces `sessions.sandbox`). */
export function configChangeSigned(key: string): boolean {
  return SIGNED_CONFIG_PREFIXES.some((p) => {
    const base = p.endsWith(".") ? p.slice(0, -1) : p;
    return key === base || key.startsWith(`${base}.`) || base.startsWith(`${key}.`);
  });
}

/** Track switches whose change to this value weakens a safety check: signed once a passkey is registered. */
export const SIGNED_SWITCHES: Readonly<Record<string, unknown>> = {
  requireSignature: false,
  autoMerge: true,
  requireBriefReview: false,
  qualityGate: false,
  holdNewDependencies: false,
};

/** Parses a switch value the way the track registry does: JSON first, else the raw text. */
function switchValue(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function switchChangeSigned(name: string, value: string): boolean {
  return Object.hasOwn(SIGNED_SWITCHES, name) && SIGNED_SWITCHES[name] === switchValue(value);
}

// ---- Passkey and remote access ----

export interface PasskeyStatus {
  readonly registered: boolean;
  readonly registeredAt?: string;
}

export interface RemoteKeyRow {
  readonly id: string;
  readonly label: string;
  readonly origin: string;
  readonly registeredAt: string;
}

export interface RemoteView {
  readonly enabled: boolean;
  readonly login: string | null;
  /** The local page's address. */
  readonly localUrl: string;
  /** The Tailscale address, while remote access is on and its route is recorded. */
  readonly remoteUrl?: string;
  /** Whether Klyro's route is in place, as tailscale serve says now. */
  readonly route?: { readonly ok: boolean; readonly detail: string };
  readonly httpsPort: number;
  readonly keys: readonly RemoteKeyRow[];
  readonly passkey: PasskeyStatus;
}

/** An admin action the passkey signs on the local page. */
export type AdminAction =
  | { readonly id: "passkey-replace" }
  | { readonly id: "remote-setup"; readonly httpsPort?: number | undefined }
  | { readonly id: "remote-off" }
  | { readonly id: "remote-enroll" }
  | { readonly id: "remote-key-remove"; readonly key: string }
  | { readonly id: "uninstall" };

/**
 * The klyro command an admin action runs, as the owner would type it. No
 * command replaces the passkey: the terminal only removes it (`klyro passkey
 * remove`).
 */
export function adminCommand(action: Exclude<AdminAction, { readonly id: "passkey-replace" }>): string {
  switch (action.id) {
    case "remote-setup":
      return action.httpsPort !== undefined ? `klyro remote setup --https-port ${action.httpsPort}` : "klyro remote setup";
    case "remote-off":
      return "klyro remote off";
    case "remote-enroll":
      return "klyro remote enroll";
    case "remote-key-remove":
      return `klyro remote keys remove ${action.key}`;
    case "uninstall":
      return "klyro uninstall";
  }
}

/** The command for an All settings change; a value is quoted only when the shell needs it. */
export function configCommand(key: string, value: string): string {
  const quote = (word: string) => (/^[A-Za-z0-9_./:#@%+=,-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);
  return ["klyro", "config", "set", key, value].map(quote).join(" ");
}
