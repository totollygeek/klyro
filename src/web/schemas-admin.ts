import { z } from "zod";
import type { Mutable } from "./schema-checks.js";
import { webauthnOptionsSchema } from "./schemas.js";
import {
  type ActionResult,
  type ConfigView,
  HEALTH_ACTIONS,
  type HealthView,
  type ImproveView,
  type JobsRun,
  type PasskeyStatus,
  type RemoteView,
} from "./shared-admin.js";

/**
 * Bodies and answers of the admin routes (Health, Improve, and the All
 * settings, Passkey and Remote access sections of Settings). Every one of
 * these routes is local-only: none is served over Tailscale.
 */

const iso = z.string().describe("ISO 8601 time");
const webauthnResponse = z.record(z.string(), z.unknown());

export const checkFixSchema = z
  .discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("action"), action: z.enum(HEALTH_ACTIONS), label: z.string(), command: z.string() }),
    z.strictObject({ kind: z.literal("page"), page: z.enum(["/updates", "/settings"]), label: z.string(), command: z.string() }),
    z.strictObject({ kind: z.literal("command"), command: z.string(), why: z.string() }),
  ])
  .meta({ id: "CheckFix" });
const healthCheck = z
  .strictObject({ name: z.string(), status: z.enum(["ok", "warn", "fail"]), detail: z.string(), fixes: z.array(checkFixSchema).optional() })
  .meta({ id: "HealthCheck" });
export const healthSchema = z.strictObject({ at: iso, checks: z.array(healthCheck), passkey: z.boolean() }).meta({ id: "HealthView" });

/** One Health action; uninstalling the jobs carries an assertion once a passkey is registered. */
export const healthActionBody = z.strictObject({ action: z.enum(HEALTH_ACTIONS), assertion: webauthnResponse.optional() }).meta({ id: "HealthActionRequest" });
export const healthActionResultSchema = z
  .strictObject({ command: z.string(), ok: z.boolean(), lines: z.array(z.string()), started: z.boolean().optional() })
  .meta({ id: "HealthActionResult" });
export const jobsRunSchema = z
  .strictObject({ run: z.strictObject({ command: z.string(), startedAt: iso, lines: z.array(z.string()) }).optional() })
  .meta({ id: "JobsRunResponse" });

const frictionRow = z
  .strictObject({
    id: z.string(),
    at: z.string(),
    session: z.string(),
    what: z.string(),
    workaround: z.string(),
    cause: z.string(),
    status: z.string(),
    detail: z.string(),
    handled: z.strictObject({ outcome: z.string(), detail: z.string(), at: z.string(), by: z.string() }).optional(),
  })
  .meta({ id: "FrictionRow" });
const triageRun = z
  .strictObject({
    startedAt: iso,
    pending: z.number().int(),
    handled: z.record(z.string(), z.number().int()),
    acted: z.number().int(),
    usage: z.strictObject({ requests: z.number().int(), inputTokens: z.number().int(), outputTokens: z.number().int() }).optional(),
  })
  .meta({ id: "TriageRunRow" });
export const improveSchema = z
  .strictObject({
    enabled: z.boolean(),
    friction: z.array(frictionRow),
    pending: z.number().int(),
    runs: z.array(triageRun),
    triage: z.strictObject({ paused: z.boolean(), idleRuns: z.number().int(), stopAfter: z.number().int() }),
    scorecard: z.strictObject({ file: z.string(), text: z.string() }).optional(),
  })
  .meta({ id: "ImproveView" });

const configField = z
  .strictObject({
    key: z.string(),
    group: z.string(),
    type: z.enum(["boolean", "integer", "number", "string", "enum", "list", "object"]),
    nullable: z.boolean(),
    choices: z.array(z.string()).optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    value: z.string(),
    default: z.string().optional(),
    set: z.boolean(),
    signed: z.boolean(),
    readOnly: z.string().optional(),
  })
  .meta({ id: "ConfigField" });
export const configViewSchema = z
  .strictObject({ configFile: z.string(), stateDir: z.string(), fields: z.array(configField), passkey: z.boolean() })
  .meta({ id: "ConfigView" });
/** One config key; a key that weakens a safety check carries an assertion once a passkey is registered. */
export const configSetBody = z
  .strictObject({ key: z.string().min(1).max(100), value: z.string().max(4000), assertion: webauthnResponse.optional() })
  .meta({ id: "ConfigSetRequest" });
export const configSetResult = z.strictObject({ command: z.string(), config: configViewSchema }).meta({ id: "ConfigSetResult" });

const passkeyStatus = z.strictObject({ registered: z.boolean(), registeredAt: iso.optional() }).meta({ id: "PasskeyStatus" });
export const remoteViewSchema = z
  .strictObject({
    enabled: z.boolean(),
    login: z.string().nullable(),
    localUrl: z.string(),
    remoteUrl: z.string().optional(),
    route: z.strictObject({ ok: z.boolean(), detail: z.string() }).optional(),
    httpsPort: z.number().int(),
    keys: z.array(z.strictObject({ id: z.string(), label: z.string(), origin: z.string(), registeredAt: iso })),
    passkey: passkeyStatus,
  })
  .meta({ id: "RemoteView" });

/** The actions `POST /admin/action` runs. */
const remoteActions = [
  z.strictObject({ id: z.literal("remote-setup"), httpsPort: z.number().int().min(1).max(65535).optional() }),
  z.strictObject({ id: z.literal("remote-off") }),
  z.strictObject({ id: z.literal("remote-key-remove"), key: z.string().min(6).max(200) }),
] as const;
/** An admin action to sign on the local page: those, and the ones with a route of their own. */
export const adminActionSchema = z
  .discriminatedUnion("id", [
    ...remoteActions,
    z.strictObject({ id: z.literal("passkey-replace") }),
    z.strictObject({ id: z.literal("remote-enroll") }),
    z.strictObject({ id: z.literal("uninstall") }),
  ])
  .meta({ id: "AdminAction" });
/** What the local page asks to sign: an admin action, a config key, or a track switch. */
export const adminChallengeBody = z
  .strictObject({
    action: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("admin"), action: adminActionSchema }),
      z.strictObject({ kind: z.literal("config"), key: z.string().min(1).max(100), value: z.string().max(4000) }),
      z.strictObject({ kind: z.literal("switch"), track: z.string().max(300), name: z.string().max(40), value: z.string().max(20) }),
    ]),
  })
  .meta({ id: "AdminChallengeRequest" });
/** A remote access action, with the passkey's assertion over exactly it once a passkey is registered. */
export const adminActionBody = z
  .strictObject({ action: z.discriminatedUnion("id", remoteActions), assertion: webauthnResponse.optional() })
  .meta({ id: "AdminActionRequest" });
export const adminResultSchema = z
  .strictObject({ command: z.string(), lines: z.array(z.string()), remote: remoteViewSchema })
  .meta({ id: "AdminResult" });
export const enrollResultSchema = z
  .strictObject({ command: z.string(), code: z.string(), expires: iso, url: z.string(), remote: remoteViewSchema })
  .meta({ id: "EnrollResult" });
/** A request whose only content is the passkey's assertion over it. */
export const signedBody = z.strictObject({ assertion: webauthnResponse.optional() }).meta({ id: "SignedRequest" });
export const passkeyReplaceResult = z
  .strictObject({ command: z.string(), options: webauthnOptionsSchema })
  .meta({ id: "PasskeyReplaceResult" });

type Matches<S, T> = [Mutable<S>] extends [Mutable<T>] ? ([Mutable<T>] extends [Mutable<S>] ? true : false) : false;
type Assert<T extends true> = T;
export type AdminSchemaChecks = [
  Assert<Matches<z.infer<typeof healthSchema>, HealthView>>,
  Assert<Matches<z.infer<typeof healthActionResultSchema>, ActionResult>>,
  Assert<Matches<NonNullable<z.infer<typeof jobsRunSchema>["run"]>, JobsRun>>,
  Assert<Matches<z.infer<typeof improveSchema>, ImproveView>>,
  Assert<Matches<z.infer<typeof configViewSchema>, ConfigView>>,
  Assert<Matches<z.infer<typeof remoteViewSchema>, RemoteView>>,
  Assert<Matches<z.infer<typeof passkeyStatus>, PasskeyStatus>>,
];
