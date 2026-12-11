import { z } from "zod";
import { NEED_ACTIONS } from "./shared-actions.js";
import type { ActionResult, AwayResult, AwayView } from "./shared-actions.js";

/**
 * Bodies and answers of the owner's action routes (tracks, sessions, tickets,
 * withdrawing a decision, running the runner and the clerk, away mode). Kept
 * apart from schemas.ts; the route table in api.ts uses both.
 */

const iso = z.string().describe("ISO 8601 time");
/** `owner/repo#n` or an issue URL, as `klyro` takes it. */
const issue = z.string().trim().min(1).max(300);
/** A session's name, as `klyro session list` shows it. */
const session = z.string().trim().min(1).max(120);

export const ownerActionSchema = z
  .strictObject({ id: z.enum(NEED_ACTIONS), label: z.string(), session: z.string().optional(), role: z.string().optional(), issue: z.string().optional(), track: z.string().optional(), status: z.string().optional() })
  .meta({ id: "OwnerAction" });

export const actionResultSchema = z
  .strictObject({ command: z.string(), text: z.string(), lines: z.array(z.string()).optional(), screen: z.string().optional(), session: z.string().optional() })
  .meta({ id: "ActionResult" });

export const trackIssueBody = z.strictObject({ issue }).meta({ id: "TrackIssueRequest" });
/** `track`, for a worker: the track its ticket belongs to, so its questions reach that track's manager. */
export const sessionStartBody = z.strictObject({ role: z.enum(["manager", "worker"]), issue, track: issue.optional() }).meta({ id: "SessionStartRequest" });
export const sessionStopBody = z
  .strictObject({ session, keepWorktree: z.boolean().default(false), force: z.boolean().default(false) })
  .meta({ id: "SessionStopRequest" });
export const sessionSendBody = z.strictObject({ session, text: z.string().trim().min(1).max(4000) }).meta({ id: "SessionSendRequest" });
export const sessionChooseBody = z.strictObject({ session, option: z.number().int().min(1).max(9) }).meta({ id: "SessionChooseRequest" });
export const sessionPeekBody = z.strictObject({ session, lines: z.number().int().min(1).max(500).default(40) }).meta({ id: "SessionPeekRequest" });
export const ticketStatusBody = z.strictObject({ issue, status: z.string().max(20) }).meta({ id: "TicketStatusRequest" });
export const ticketIssueBody = z.strictObject({ issue }).meta({ id: "TicketIssueRequest" });
export const withdrawBody = z.strictObject({ reason: z.string().trim().min(1).max(500) }).meta({ id: "WithdrawRequest" });
export const runnerBody = z.strictObject({ peek: z.boolean().default(false) }).meta({ id: "RunnerRequest" });
export const clerkBody = z.strictObject({ dryRun: z.boolean().default(false) }).meta({ id: "ClerkRequest" });

/** What a remote device signs to turn away mode on or off. */
export const awayAction = z.strictObject({ kind: z.literal("away"), on: z.boolean() });
/** Turning away mode on or off; over Tailscale it carries an assertion signing `{ "kind": "away", "on": … }`. */
export const awayBody = z
  .strictObject({ on: z.boolean(), assertion: z.record(z.string(), z.unknown()).describe("A WebAuthn assertion, as JSON").optional() })
  .meta({ id: "AwayRequest" });

export const awaySchema = z
  .strictObject({
    away: z.boolean(),
    why: z.enum(["flag", "hours"]).optional(),
    since: iso.optional(),
    hours: z.strictObject({ start: z.string(), end: z.string() }).nullable(),
    timeZone: z.string(),
  })
  .meta({ id: "AwayView" });
export const awayResultSchema = z.strictObject({ command: z.string(), away: awaySchema }).meta({ id: "AwayResult" });

// Compile-time checks, as in schemas.ts: each answer schema describes the type the page reads.
type OptionalKeys<T> = { [K in keyof T]-?: object extends Pick<T, K> ? K : never }[keyof T];
type Flat<T> = { [K in keyof T]: T[K] };
type Mutable<T> = T extends readonly (infer U)[]
  ? Mutable<U>[]
  : T extends object
    ? Flat<{ -readonly [K in Exclude<keyof T, OptionalKeys<T>>]: Mutable<T[K]> } & { -readonly [K in OptionalKeys<T>]?: Mutable<Exclude<T[K], undefined>> | undefined }>
    : T;
type Matches<S, T> = [Mutable<S>] extends [Mutable<T>] ? ([Mutable<T>] extends [Mutable<S>] ? true : false) : false;
type Assert<T extends true> = T;
export type ActionSchemaChecks = [
  Assert<Matches<z.infer<typeof actionResultSchema>, ActionResult>>,
  Assert<Matches<z.infer<typeof awaySchema>, AwayView>>,
  Assert<Matches<z.infer<typeof awayResultSchema>, AwayResult>>,
];
