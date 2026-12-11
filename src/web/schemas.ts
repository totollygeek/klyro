import { z } from "zod";
import { ASK_FIRST } from "../decisions/model.js";
import {
  CHANGE_TYPES,
  type DecisionsResponse,
  type DecisionViewJson,

  type NowView,
  type RolesView,
  type SessionsResponse,
  type SettingsView,
  type ShippedView,
  SWITCHES,
  TICKET_STATUSES,
  type UpdatesView,
  WEB_CONFIG_KEYS,
} from "./shared.js";
import { awayAction, ownerActionSchema } from "./schemas-actions.js";

/**
 * The API's bodies and answers as zod schemas: the server parses requests
 * with them, and `api/openapi.json` is generated from them (src/web/api.ts),
 * so a Dart client generated from that file matches the server. The answer
 * schemas are checked against the TypeScript types in shared.ts at compile
 * time (the `Matches` checks below) and against real answers in the tests.
 */

const iso = z.string().describe("ISO 8601 time");

export const errorSchema = z.strictObject({ error: z.string() }).meta({ id: "Error" });

const activity = z.strictObject({ state: z.string(), since: iso.optional(), detail: z.string().optional() }).meta({ id: "Activity" });
const sessionRow = z
  .strictObject({
    name: z.string(),
    role: z.string(),
    ref: z.string(),
    state: z.string(),
    startedAt: iso,
    attach: z.string(),
    activity: activity.optional(),
    track: z.string().optional(),
  })
  .meta({ id: "SessionRow" });
const health = z
  .strictObject({ name: z.string(), status: z.enum(["ok", "warn", "fail"]), detail: z.string(), actions: z.array(ownerActionSchema).optional() })
  .meta({ id: "HealthItem" });
const need = z
  .strictObject({
    kind: z.enum(["decision", "held", "session", "ticket", "health"]),
    text: z.string(),
    link: z.string().optional(),
    command: z.string().optional(),
    actions: z.array(ownerActionSchema).optional(),
  })
  .meta({ id: "NeedItem" });
const card = z
  .strictObject({
    ref: z.string(),
    title: z.string(),
    url: z.string(),
    problem: z.string().optional(),
    askBeforeMerge: z.boolean(),
    blocked: z.boolean(),
    activity: activity.optional(),
  })
  .meta({ id: "TicketCard" });
const board = z
  .strictObject({
    ref: z.string(),
    title: z.string(),
    url: z.string(),
    paused: z.boolean(),
    requireSignature: z.boolean(),
    fresh: z.boolean(),
    fetchedAt: iso.optional(),
    error: z.string().optional(),
    columns: z.strictObject(Object.fromEntries(TICKET_STATUSES.map((s) => [s, z.array(card)])) as Record<(typeof TICKET_STATUSES)[number], z.ZodArray<typeof card>>),
  })
  .meta({ id: "TrackBoard" });

export const nowSchema = z
  .strictObject({
    at: iso,
    needsYou: z.array(need),
    tracks: z.array(board),
    sessions: z.array(sessionRow),
    sessionsError: z.string().optional(),
    health: z.array(health),
  })
  .meta({ id: "NowView" });

const shippedItem = z
  .strictObject({ track: z.string(), ticket: z.string().optional(), title: z.string().optional(), pr: z.string().optional(), at: iso, detail: z.string() })
  .meta({ id: "ShippedItem" });
export const shippedSchema = z
  .strictObject({
    days: z.array(z.strictObject({ date: z.string(), items: z.array(shippedItem) })),
    timeZone: z.string(),
    total: z.number().int(),
    unread: z.array(z.string()).optional(),
  })
  .meta({ id: "ShippedView" });

const switches = z
  .strictObject({
    autoMerge: z.boolean(),
    requireSignature: z.boolean(),
    scenarioBeforeMerge: z.boolean(),
    requireBriefReview: z.boolean(),
    paused: z.boolean(),
    readyFloor: z.number().int(),
    qualityGate: z.boolean(),
    holdNewDependencies: z.boolean(),
  })
  .meta({ id: "SwitchValues" });
const role = z.strictObject({ model: z.string().nullable(), effort: z.string().nullable() }).meta({ id: "RoleValues" });
export const settingsSchema = z
  .strictObject({
    settings: z.strictObject({
      maxWorkingSessions: z.number().int(),
      timeZone: z.string(),
      awayHours: z.strictObject({ start: z.string(), end: z.string() }).nullable(),
      manager: role,
      worker: role,
      triage: role,
    }),
    tracks: z.array(z.strictObject({ ref: z.string(), switches })),
    log: z.array(z.strictObject({ at: iso, by: z.enum(["page", "cli", "remote"]), command: z.string(), note: z.string().optional() })),
  })
  .meta({ id: "SettingsView" });

const roleView = z
  .strictObject({
    name: z.string(),
    kind: z.enum(["session", "agent"]),
    model: z.string().nullable(),
    effort: z.string().nullable().optional(),
    shippedModel: z.string().optional(),
    tools: z.string().optional(),
    shipped: z.string(),
    additions: z.string(),
  })
  .meta({ id: "RoleView" });
export const rolesSchema = z
  .strictObject({ roles: z.array(roleView), maxAdditions: z.number().int(), passkey: z.boolean() })
  .meta({ id: "RolesView" });

const changeEntry = z
  .strictObject({
    type: z.enum(CHANGE_TYPES),
    text: z.string(),
    file: z.string(),
    commit: z.string(),
    date: iso,
    pr: z.number().int().optional(),
  })
  .meta({ id: "ChangeEntry" });
const updateStatus = z
  .strictObject({
    state: z.enum(["running", "succeeded", "failed", "interrupted"]),
    startedAt: iso,
    finishedAt: iso.optional(),
    by: z.enum(["cli", "page"]),
    pid: z.number().int(),
    from: z.string().optional(),
    to: z.string().optional(),
    message: z.string().optional(),
  })
  .meta({ id: "UpdateStatus" });
export const updatesSchema = z
  .strictObject({
    commit: z.string().optional(),
    built: z.string().optional(),
    upstream: z.string().optional(),
    behind: z.number().int(),
    fetchedAt: iso.optional(),
    available: z.array(changeEntry),
    installed: z.array(changeEntry),
    unlisted: z.number().int(),
    repoUrl: z.string().optional(),
    blocked: z.string().optional(),
    update: updateStatus.optional(),
    fetchFailed: z.boolean().optional(),
    log: z.array(z.string()),
  })
  .meta({ id: "UpdatesView" });

/** A decision as the API sends it; the server may add fields, so it is open. */
const decision = z
  .looseObject({
    status: z.enum(["open", "answered", "withdrawn"]),
    postedAt: iso,
    digest: z.string(),
    posted: z.looseObject({
      id: z.string(),
      track: z.string(),
      ticket: z.string().optional(),
      pr: z.string().optional(),
      session: z.string(),
      question: z.string(),
      why: z.string(),
      evidence: z.array(z.strictObject({ fact: z.string(), source: z.string() })),
      options: z.array(z.strictObject({ id: z.string(), label: z.string(), effect: z.string(), example: z.string() })),
      recommended: z.string(),
      recommendedBecause: z.string(),
      meanwhile: z.string(),
      askFirst: z.enum(ASK_FIRST).optional(),
      important: z.boolean(),
    }),
    blindPick: z
      .discriminatedUnion("state", [
        z.strictObject({ state: z.literal("pending") }),
        z.strictObject({ state: z.literal("done"), picked: z.string(), reason: z.string() }),
        z.strictObject({ state: z.literal("failed"), error: z.string() }),
      ])
      .optional(),
    answer: z.looseObject({ chosen: z.string(), note: z.string(), at: iso, by: z.string() }).optional(),
    acted: z.strictObject({ chosen: z.string(), at: iso }).optional(),
    withdrawn: z.strictObject({ reason: z.string(), at: iso }).optional(),
  })
  .meta({ id: "Decision" });
export const decisionViewSchema = z
  .strictObject({
    decision,
    needsSignature: z.boolean(),
    signature: z.strictObject({ state: z.enum(["signed", "unsigned", "invalid"]), why: z.string().optional() }),
    settled: z.boolean(),
  })
  .meta({ id: "DecisionView" });
export const answeredSchema = decisionViewSchema.extend({ told: z.boolean() }).meta({ id: "AnsweredDecision" });
export const decisionsSchema = z
  .strictObject({
    decisions: z.array(decisionViewSchema),
    /** Whether a passkey that signs on this page is registered. */
    passkey: z.boolean(),
    remote: z.boolean().optional(),
  })
  .meta({ id: "DecisionsResponse" });
export const sessionsSchema = z.strictObject({ sessions: z.array(sessionRow), error: z.string().optional() }).meta({ id: "SessionsResponse" });

/** WebAuthn options as @simplewebauthn builds them, passed straight to the platform's passkey API. */
export const webauthnOptionsSchema = z.record(z.string(), z.unknown()).meta({ id: "WebAuthnOptions", description: "PublicKeyCredentialCreationOptionsJSON or PublicKeyCredentialRequestOptionsJSON" });
/** A WebAuthn response (registration or assertion) as JSON. */
const webauthnResponse = z.record(z.string(), z.unknown()).meta({ id: "WebAuthnResponse" });

// ---- request bodies ----

export const challengeBody = z.strictObject({ chosen: z.string().min(1).max(40), note: z.string().max(4000).default("") }).meta({ id: "AnswerChallengeRequest" });
export const answerBody = z
  .strictObject({
    chosen: z.string().min(1).max(40),
    note: z.string().max(4000).default(""),
    digest: z.string().max(100),
    /** A WebAuthn assertion for the challenge issued for this answer; needed when the answer must be signed. */
    assertion: webauthnResponse.optional(),
  })
  .meta({ id: "AnswerRequest" });

export const settingsChange = z
  .discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("config"), key: z.enum(WEB_CONFIG_KEYS), value: z.string().max(200) }),
    z.strictObject({ kind: z.literal("switch"), track: z.string().max(300), name: z.enum(SWITCHES), value: z.string().max(20) }),
  ])
  .meta({ id: "SettingsChange" });
/** A settings change; over Tailscale it carries an assertion signing exactly this change. */
export const settingsBody = z
  .discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("config"), key: z.enum(WEB_CONFIG_KEYS), value: z.string().max(200), assertion: webauthnResponse.optional() }),
    z.strictObject({ kind: z.literal("switch"), track: z.string().max(300), name: z.enum(SWITCHES), value: z.string().max(20), assertion: webauthnResponse.optional() }),
  ])
  .meta({ id: "SettingsRequest" });
export const settingsResult = z.strictObject({ command: z.string(), settings: settingsSchema }).meta({ id: "SettingsResult" });
export const emptyBody = z.strictObject({}).meta({ id: "Empty" });
/** Starting an update; over Tailscale it carries an assertion signing `{ "kind": "update" }`. */
export const updateRunBody = z.strictObject({ assertion: webauthnResponse.optional() }).meta({ id: "UpdateRunRequest" });
/** What a remote device asks to sign before a signed settings change or update. */
export const signChallengeBody = z
  .strictObject({
    action: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("settings"), change: settingsChange }), z.strictObject({ kind: z.literal("update") }), awayAction]),
  })
  .meta({ id: "SignChallengeRequest" });
/** Registering a passkey; over Tailscale, `code` is the one-time code from `klyro remote enroll`. */
export const passkeyOptionsBody = z.strictObject({ code: z.string().max(40).optional() }).meta({ id: "PasskeyOptionsRequest" });
export const registerBody = z
  .strictObject({ response: webauthnResponse, label: z.string().max(80).optional() })
  .meta({ id: "PasskeyRegisterRequest" });
/** A role's model or effort; "default" returns to Klyro's default. */
export const roleSetBody = z
  .strictObject({ kind: z.literal("set"), role: z.string().max(80), key: z.enum(["model", "effort"]), value: z.string().max(200) })
  .meta({ id: "RoleSetRequest" });
export const roleSetResult = z.strictObject({ command: z.string(), roles: rolesSchema }).meta({ id: "RoleSetResult" });
/** A role's prompt additions to sign ("" clears them). */
export const promptChallengeBody = z.strictObject({ role: z.string().max(80), text: z.string().max(16_000) }).meta({ id: "PromptChallengeRequest" });
/** A role's prompt additions; once a passkey is registered it carries an assertion signing this role and text. */
export const promptBody = z
  .strictObject({ role: z.string().max(80), text: z.string().max(16_000), assertion: webauthnResponse.optional() })
  .meta({ id: "PromptRequest" });
export const promptResult = z
  .strictObject({ command: z.string(), added: z.number().int(), removed: z.number().int(), roles: rolesSchema })
  .meta({ id: "PromptResult" });
export const registeredSchema = z.strictObject({ registered: z.literal(true) }).meta({ id: "PasskeyRegistered" });


// ---- compile-time checks: each answer schema describes the type the server sends ----

type OptionalKeys<T> = { [K in keyof T]-?: object extends Pick<T, K> ? K : never }[keyof T];
type Flat<T> = { [K in keyof T]: T[K] };
/** Drops readonly and lets an optional field hold undefined, the way zod infers it, all the way down. */
type Mutable<T> = T extends readonly (infer U)[]
  ? Mutable<U>[]
  : T extends object
    ? Flat<{ -readonly [K in Exclude<keyof T, OptionalKeys<T>>]: Mutable<T[K]> } & { -readonly [K in OptionalKeys<T>]?: Mutable<Exclude<T[K], undefined>> | undefined }>
    : T;
type Matches<S, T> = [Mutable<S>] extends [Mutable<T>] ? ([Mutable<T>] extends [Mutable<S>] ? true : false) : false;
type Assert<T extends true> = T;
export type SchemaChecks = [
  Assert<Matches<z.infer<typeof nowSchema>, NowView>>,
  Assert<Matches<z.infer<typeof shippedSchema>, ShippedView>>,
  Assert<Matches<z.infer<typeof settingsSchema>, SettingsView>>,
  Assert<Matches<z.infer<typeof updatesSchema>, UpdatesView>>,
  Assert<Matches<z.infer<typeof sessionsSchema>, SessionsResponse>>,
  Assert<Matches<z.infer<typeof rolesSchema>, RolesView>>,
  // Decisions are open objects: only the schema's side must fit the type.
  Assert<[Mutable<z.infer<typeof decisionsSchema>>] extends [Mutable<DecisionsResponse>] ? true : false>,
  Assert<[Mutable<z.infer<typeof decisionViewSchema>>] extends [Mutable<DecisionViewJson>] ? true : false>,
];

// ---- the live event stream (GET /api/v1/events) ----

/** One server-sent event's data; the SSE `event:` field repeats `type`. */
export const feedEventSchema = z
  .discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("decision"),
      /** "posted" for a new open decision; "answered" or "withdrawn" when it changes. */
      change: z.enum(["posted", "answered", "withdrawn"]),
      id: z.string(),
      track: z.string(),
      question: z.string(),
      askFirst: z.string().optional(),
      at: iso,
    }),
    z.strictObject({
      type: z.literal("session"),
      /** The clerk's session-watch event: a worker that asks, waits on a prompt, ended its turn, or went quiet. */
      change: z.enum(["worker-question", "worker-waiting", "worker-idle", "worker-quiet"]),
      track: z.string(),
      ticket: z.string().optional(),
      session: z.string().optional(),
      detail: z.string(),
      at: iso,
    }),
    z.strictObject({ type: z.literal("merged"), track: z.string(), ticket: z.string().optional(), pr: z.string().optional(), detail: z.string(), at: iso }),
  ])
  .meta({ id: "FeedEvent" });
export type FeedEvent = z.infer<typeof feedEventSchema>;
