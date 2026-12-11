import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import {
  answerBody,
  answeredSchema,
  challengeBody,
  decisionsSchema,
  emptyBody,
  errorSchema,
  feedEventSchema,
  nowSchema,
  passkeyOptionsBody,
  promptBody,
  promptChallengeBody,
  promptResult,
  registerBody,
  registeredSchema,
  roleSetBody,
  roleSetResult,
  rolesSchema,
  sessionsSchema,
  settingsBody,
  settingsResult,
  settingsSchema,
  shippedSchema,
  signChallengeBody,
  updateRunBody,
  updatesSchema,
  webauthnOptionsSchema,
} from "./schemas.js";
import { screenSchema, terminalSocketText } from "./schemas-terminal.js";
import {
  actionResultSchema,
  awayBody,
  awayResultSchema,
  awaySchema,
  clerkBody,
  runnerBody,
  sessionChooseBody,
  sessionPeekBody,
  sessionSendBody,
  sessionStartBody,
  sessionStopBody,
  ticketIssueBody,
  ticketStatusBody,
  trackIssueBody,
  withdrawBody,
} from "./schemas-actions.js";
import {
  adminActionBody,
  adminChallengeBody,
  adminResultSchema,
  configSetBody,
  configSetResult,
  configViewSchema,
  enrollResultSchema,
  healthActionResultSchema,
  healthActionBody,
  healthSchema,
  improveSchema,
  jobsRunSchema,
  passkeyReplaceResult,
  remoteViewSchema,
  signedBody,
} from "./schemas-admin.js";

/**
 * Klyro's JSON API, version 1 (SPEC "API"). This table is the one list of
 * routes: both servers dispatch through it, and `api/openapi.json` is
 * generated from it, so the document cannot list a route the servers do not
 * answer, or miss one they do.
 *
 * Every path is served under /api/v1, and under /api for the web app that
 * predates the version. A request names the version in its path; a later
 * version gets its own prefix and both are served side by side.
 */
export const API_VERSION = "1";
export const API_PREFIX = `/api/v${API_VERSION}`;

/**
 * What a route does over Tailscale (SPEC "Remote access"):
 * - read: answered as it is;
 * - allowed: answered; a decision answer that needs a signature still needs one, from a passkey bound to the Tailscale page;
 * - signed: refused unless the body carries a remote passkey's assertion for exactly this action;
 * - local-only: refused over Tailscale;
 * - remote-only: refused on the localhost page.
 */
export type RemotePolicy = "read" | "allowed" | "signed" | "local-only" | "remote-only";

export interface ApiRoute {
  readonly id: string;
  readonly method: "GET" | "POST";
  /** OpenAPI path template under API_PREFIX, e.g. /decisions/{id}/answer. */
  readonly path: string;
  readonly summary: string;
  readonly body?: z.ZodType;
  readonly query?: Readonly<Record<string, string>>;
  /** The JSON answer, "event-stream" for server-sent events, or "websocket" for a WebSocket upgrade. */
  readonly response: z.ZodType | "event-stream" | "websocket";
  readonly status?: 200 | 202;
  readonly remote: RemotePolicy;
  /** What Tailscale serves, where the policy's default text would be wrong for this route. */
  readonly remoteNote?: string;
}

export const API_ROUTES: readonly ApiRoute[] = [
  { id: "getNow", method: "GET", path: "/now", summary: "What needs the owner, the tracks' boards, sessions and health checks", query: { refresh: "1 reads GitHub and the setup checks again now" }, response: nowSchema, remote: "read" },
  { id: "getShipped", method: "GET", path: "/shipped", summary: "Tickets merged in the last 7 days, by day", response: shippedSchema, remote: "read" },
  { id: "getSettings", method: "GET", path: "/settings", summary: "Settings, track switches and the recent changes", response: settingsSchema, remote: "read" },
  { id: "getUpdates", method: "GET", path: "/updates", summary: "What an update would bring, and the last update's status", response: updatesSchema, remote: "read" },
  { id: "getDecisions", method: "GET", path: "/decisions", summary: "Open decisions and answers not acted on yet", query: { all: "1 lists the last 100 decisions" }, response: decisionsSchema, remote: "read" },
  { id: "getSessions", method: "GET", path: "/sessions", summary: "Manager and worker sessions with what each is doing", response: sessionsSchema, remote: "read" },
  { id: "getEvents", method: "GET", path: "/events", summary: "Live updates as server-sent events (FeedEvent): new or changed decisions, stuck or waiting workers, merges", response: "event-stream", remote: "read" },
  { id: "getOpenApi", method: "GET", path: "/openapi.json", summary: "This document", response: z.record(z.string(), z.unknown()), remote: "read" },
  { id: "postDecisionChallenge", method: "POST", path: "/decisions/{id}/challenge", summary: "Passkey options to sign one answer", body: challengeBody, response: webauthnOptionsSchema, remote: "allowed" },
  { id: "postDecisionAnswer", method: "POST", path: "/decisions/{id}/answer", summary: "Answer a decision; one that needs a signature carries the passkey assertion", body: answerBody, response: answeredSchema, remote: "allowed" },
  { id: "postSettings", method: "POST", path: "/settings", summary: "Change one setting or track switch; over Tailscale it must be signed", body: settingsBody, response: settingsResult, remote: "signed" },
  { id: "getRoles", method: "GET", path: "/roles", summary: "Each role's model, effort, shipped prompt and the owner's additions", response: rolesSchema, remote: "local-only" },
  { id: "postRoleSet", method: "POST", path: "/roles", summary: "Set a role's model or effort", body: roleSetBody, response: roleSetResult, remote: "local-only" },
  { id: "postPromptChallenge", method: "POST", path: "/roles/prompt/challenge", summary: "Passkey options to sign one change of a role's prompt additions", body: promptChallengeBody, response: webauthnOptionsSchema, remote: "local-only" },
  { id: "postPrompt", method: "POST", path: "/roles/prompt", summary: "Set a role's prompt additions; once a passkey is registered it must be signed", body: promptBody, response: promptResult, remote: "local-only" },
  { id: "postUpdatesCheck", method: "POST", path: "/updates/check", summary: "Fetch the tracked branch now", body: emptyBody, response: updatesSchema, remote: "local-only" },
  { id: "postUpdatesRun", method: "POST", path: "/updates/run", summary: "Start `klyro update`; over Tailscale it must be signed", body: updateRunBody, response: updatesSchema, status: 202, remote: "signed" },
  { id: "postSignChallenge", method: "POST", path: "/sign/challenge", summary: "Passkey options to sign a settings change or an update", body: signChallengeBody, response: webauthnOptionsSchema, remote: "remote-only" },
  { id: "postPasskeyOptions", method: "POST", path: "/passkey/options", summary: "Options to register a passkey on this page; over Tailscale it needs a one-time code from the local Settings page", body: passkeyOptionsBody, response: webauthnOptionsSchema, remote: "allowed" },
  { id: "postPasskeyRegister", method: "POST", path: "/passkey/register", summary: "Register the passkey the options were made for", body: registerBody, response: registeredSchema, remote: "allowed" },
  // The web terminal (src/web/terminal.ts).
  { id: "getSessionScreen", method: "GET", path: "/sessions/{name}/screen", summary: "A session's visible screen, read-only", query: { ansi: "1 keeps colours and styles as ANSI escapes" }, response: screenSchema, remote: "read" },
  { id: "getSessionTerminal", method: "GET", path: "/sessions/{name}/terminal", summary: "A session's live terminal as a WebSocket: its output, and keys typed into it", response: "websocket", remote: "local-only" },
  // The owner's actions: each runs what its `klyro` command runs and answers with that command.
  { id: "postTrackAdd", method: "POST", path: "/tracks/add", summary: "Run a parent issue as a track (`klyro track add`)", body: trackIssueBody, response: actionResultSchema, remote: "local-only" },
  { id: "postTrackRemove", method: "POST", path: "/tracks/remove", summary: "Stop running a track here (`klyro track remove`)", body: trackIssueBody, response: actionResultSchema, remote: "local-only" },
  { id: "postSessionStart", method: "POST", path: "/sessions/start", summary: "Start a track's manager or a ticket's worker (`klyro session start`)", body: sessionStartBody, response: actionResultSchema, remote: "local-only" },
  { id: "postSessionStop", method: "POST", path: "/sessions/stop", summary: "End a session (`klyro session stop`)", body: sessionStopBody, response: actionResultSchema, remote: "local-only" },
  { id: "postSessionSend", method: "POST", path: "/sessions/send", summary: "Type a message into a session (`klyro session send`)", body: sessionSendBody, response: actionResultSchema, remote: "local-only" },
  { id: "postSessionChoose", method: "POST", path: "/sessions/choose", summary: "Pick an option of the menu a session shows (`klyro session choose`)", body: sessionChooseBody, response: actionResultSchema, remote: "local-only" },
  { id: "postSessionPeek", method: "POST", path: "/sessions/peek", summary: "The last lines of a session's screen (`klyro session peek`)", body: sessionPeekBody, response: actionResultSchema, remote: "local-only" },
  { id: "postTicketStatus", method: "POST", path: "/tickets/status", summary: "Set a ticket's status (`klyro ticket status`)", body: ticketStatusBody, response: actionResultSchema, remote: "local-only" },
  { id: "postTicketClaim", method: "POST", path: "/tickets/claim", summary: "Claim one ready ticket through the runner's checks and start its worker (`klyro runner --ticket`)", body: ticketIssueBody, response: actionResultSchema, remote: "local-only" },
  { id: "postTicketApproveMerge", method: "POST", path: "/tickets/approve-merge", summary: "Let the clerk merge a ticket's PR on a track without signatures (`klyro ticket approve-merge`)", body: ticketIssueBody, response: actionResultSchema, remote: "local-only" },
  { id: "postDecisionWithdraw", method: "POST", path: "/decisions/{id}/withdraw", summary: "Take back an open decision (`klyro decision withdraw`)", body: withdrawBody, response: actionResultSchema, remote: "allowed", remoteNote: "Served over Tailscale for a decision whose answer needs no signature; one that needs a signed answer is withdrawn only on the localhost page." },
  { id: "postRunner", method: "POST", path: "/jobs/runner", summary: "Run the runner now, or with peek show what it would claim (`klyro runner`)", body: runnerBody, response: actionResultSchema, remote: "local-only" },
  { id: "postClerk", method: "POST", path: "/jobs/clerk", summary: "Run the clerk now, or with dryRun show what it would do (`klyro clerk`)", body: clerkBody, response: actionResultSchema, remote: "local-only" },
  { id: "getAway", method: "GET", path: "/away", summary: "Whether away mode is on, and the away hours", response: awaySchema, remote: "read" },
  { id: "postAway", method: "POST", path: "/away", summary: "Turn away mode on or off (`klyro away on|off`); over Tailscale it must be signed", body: awayBody, response: awayResultSchema, remote: "signed" },
  // ---- admin: Health, Improve, and the All settings, Passkey and Remote access sections of Settings; all local-only ----
  { id: "getHealth", method: "GET", path: "/health", summary: "Every setup check with its status, detail and fixes", query: { refresh: "1 runs the checks again now" }, response: healthSchema, remote: "local-only" },
  { id: "postHealthAction", method: "POST", path: "/health/run", summary: "Run one maintenance action: the same code as its klyro command; uninstall is signed once a passkey is registered", body: healthActionBody, response: healthActionResultSchema, remote: "local-only" },
  { id: "getHealthJobs", method: "GET", path: "/health/jobs", summary: "The last `klyro install` or `uninstall` the page started, and its output", response: jobsRunSchema, remote: "local-only" },
  { id: "getImprove", method: "GET", path: "/improve", summary: "The friction log, the triage's runs and cost, and the newest scorecard", response: improveSchema, remote: "local-only" },
  { id: "getConfig", method: "GET", path: "/admin/config", summary: "Every config key with its type, value and default, and where the config and state live", response: configViewSchema, remote: "local-only" },
  { id: "postConfig", method: "POST", path: "/admin/config", summary: "Set one config key; signed once a passkey is registered, and a key that weakens a safety check needs one registered first", body: configSetBody, response: configSetResult, remote: "local-only" },
  { id: "getRemote", method: "GET", path: "/admin/remote", summary: "Remote access, its addresses, the remote passkeys and the local passkey", response: remoteViewSchema, remote: "local-only" },
  { id: "postAdminChallenge", method: "POST", path: "/admin/sign", summary: "Passkey options to sign one admin action, config key or track switch on this page", body: adminChallengeBody, response: webauthnOptionsSchema, remote: "local-only" },
  { id: "postAdminAction", method: "POST", path: "/admin/action", summary: "Remove the passkey, set up or turn off remote access, or remove a remote passkey; signed once a passkey is registered", body: adminActionBody, response: adminResultSchema, remote: "local-only" },
  { id: "postPasskeyReplace", method: "POST", path: "/admin/passkey/replace", summary: "Options to register a new passkey in place of the current one, which signs this first", body: signedBody, response: passkeyReplaceResult, remote: "local-only" },
  { id: "postRemoteEnroll", method: "POST", path: "/admin/remote/enroll", summary: "A one-time code that lets one device register a passkey on the Tailscale page; signed with the passkey", body: signedBody, response: enrollResultSchema, remote: "local-only" },
];

export type RouteParams = Readonly<Record<string, string>>;

/** The path under the API prefix, or undefined when `pathname` is not an API path. */
export function apiPath(pathname: string): string | undefined {
  if (pathname.startsWith(`${API_PREFIX}/`)) return pathname.slice(API_PREFIX.length);
  if (pathname.startsWith("/api/")) return pathname.slice("/api".length);
  return undefined;
}

const PARAM = /^[a-z0-9][a-z0-9._-]{0,119}$/;

export type RouteMatch = { readonly route: ApiRoute; readonly params: RouteParams } | { readonly route?: undefined; readonly status: 404 | 405 };

export function matchRoute(method: string, path: string, routes: readonly ApiRoute[] = API_ROUTES): RouteMatch {
  let pathMatched = false;
  for (const route of routes) {
    const params = matchPath(route.path, path);
    if (params === undefined) continue;
    pathMatched = true;
    if (route.method === method) return { route, params };
  }
  return { status: pathMatched ? 405 : 404 };
}

function matchPath(template: string, path: string): RouteParams | undefined {
  const want = template.split("/");
  const got = path.split("/");
  if (want.length !== got.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const w = want[i] ?? "";
    const g = got[i] ?? "";
    if (w.startsWith("{") && w.endsWith("}")) {
      if (!PARAM.test(g)) return undefined;
      params[w.slice(1, -1)] = g;
    } else if (w !== g) return undefined;
  }
  return params;
}

export interface RouteContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly params: RouteParams;
  readonly query: URLSearchParams;
  /** The parsed body, for a POST. */
  readonly body: unknown;
}

/** A handler answers JSON, or "streamed" when it wrote the response itself (server-sent events). */
export type RouteHandler = (ctx: RouteContext) => Promise<unknown>;
export const STREAMED: unique symbol = Symbol("streamed");
export type Handlers = Readonly<Partial<Record<string, RouteHandler>>>;

/** The admin routes (Health, Improve, and Settings' admin sections): a server without the admin service answers each with 404. */
export const ADMIN_ROUTE_IDS: readonly string[] = API_ROUTES.filter((r) => /^\/(health|improve|admin)(\/|$)/.test(r.path)).map((r) => r.id);

// ---- OpenAPI ----

const REMOTE_TEXT: Record<RemotePolicy, string> = {
  read: "Served over Tailscale.",
  allowed: "Served over Tailscale; an answer that needs a signature is signed with a passkey registered on the Tailscale page.",
  signed: "Over Tailscale, refused unless `assertion` signs exactly this action (see postSignChallenge).",
  "local-only": "Refused over Tailscale.",
  "remote-only": "Served only over Tailscale.",
};

/**
 * The OpenAPI 3.1 document for API_ROUTES, generated from the zod schemas.
 * `./zuke openapi` writes it to api/openapi.json; the servers serve it at
 * /api/v1/openapi.json; a test fails when the committed file is stale.
 */
export function buildOpenApi(routes: readonly ApiRoute[] = API_ROUTES): Record<string, unknown> {
  const output = componentSchemas("output");
  const input = componentSchemas("input");
  const components: Record<string, unknown> = { ...output };
  const ref = (schema: z.ZodType, io: "input" | "output"): Record<string, unknown> => {
    const id = z.globalRegistry.get(schema)?.id;
    if (id !== undefined) {
      if (io === "input") components[id] = input[id];
      return { $ref: `#/components/schemas/${id}` };
    }
    return clean(z.toJSONSchema(schema, { target: "draft-2020-12", io, unrepresentable: "any" }));
  };
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of routes) {
    const parameters = [
      ...[...route.path.matchAll(/\{([a-z]+)\}/g)].map((m) => ({ name: m[1], in: "path", required: true, schema: { type: "string", pattern: PARAM.source } })),
      ...Object.entries(route.query ?? {}).map(([name, description]) => ({ name, in: "query", required: false, description, schema: { type: "string" } })),
      ...(route.response === "websocket"
        ? [
            { name: "Upgrade", in: "header", required: true, schema: { type: "string", enum: ["websocket"] } },
            { name: "Origin", in: "header", required: true, description: "The page's own origin, http://localhost:<inbox.port>", schema: { type: "string" } },
          ]
        : []),
    ];
    const success =
      route.response === "event-stream"
        ? { description: "A stream of server-sent events; each `data:` line is one FeedEvent as JSON, `id:` resumes with Last-Event-ID", content: { "text/event-stream": { schema: { $ref: "#/components/schemas/FeedEvent" } } } }
        : route.response === "websocket"
          ? { description: `Switching Protocols. ${terminalSocketText}` }
          : { description: "OK", content: { "application/json": { schema: ref(route.response, "output") } } };
    paths[route.path] ??= {};
    (paths[route.path] as Record<string, unknown>)[route.method.toLowerCase()] = {
      operationId: route.id,
      summary: route.summary,
      description: route.remoteNote ?? REMOTE_TEXT[route.remote],
      "x-klyro-remote": route.remote,
      // A browser cannot send X-Klyro on a WebSocket; the Origin check stands in for it.
      ...(route.response === "websocket" ? { security: [] } : {}),
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(route.body !== undefined ? { requestBody: { required: true, content: { "application/json": { schema: ref(route.body, "input") } } } } : {}),
      responses: {
        [String(route.response === "websocket" ? 101 : (route.status ?? 200))]: success,
        default: { description: "An error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
      },
    };
  }
  components.Error = output.Error;
  components.FeedEvent = output.FeedEvent;
  return {
    openapi: "3.1.0",
    info: {
      title: "Klyro API",
      version: API_VERSION,
      description:
        "The API of Klyro's web server, on http://localhost:<inbox.port> and, with remote access on, on https://<machine>.ts.net[:port] through tailscale serve. " +
        "Every request sends `X-Klyro: 1`; every POST sends JSON and the page's own Origin. Over Tailscale only the owner's Tailscale login gets in. " +
        "`x-klyro-remote` on each operation says what it does over Tailscale.",
    },
    servers: [{ url: API_PREFIX }],
    security: [{ klyroHeader: [] }],
    paths,
    components: {
      securitySchemes: { klyroHeader: { type: "apiKey", in: "header", name: "X-Klyro", description: "Always `1`; a plain link or form cannot send it." } },
      schemas: Object.fromEntries(Object.entries(components).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    },
  };
}

function componentSchemas(io: "input" | "output"): Record<string, unknown> {
  // Importing the schemas above registered every schema with an id.
  void [errorSchema, feedEventSchema];
  const generated = z.toJSONSchema(z.globalRegistry, { target: "draft-2020-12", io, unrepresentable: "any", uri: (id) => `#/components/schemas/${id}` }) as {
    schemas: Record<string, unknown>;
  };
  return Object.fromEntries(Object.entries(generated.schemas).map(([id, schema]) => [id, clean(schema)]));
}

/** Drops the per-schema `$schema`, `$id` and `id` keys OpenAPI does not want inside components. */
function clean(schema: unknown): Record<string, unknown> {
  const { $schema: _s, $id: _d, id: _i, ...rest } = schema as Record<string, unknown>;
  return rest;
}

/** The document as written to api/openapi.json. */
export function openApiText(): string {
  return `${JSON.stringify(buildOpenApi(), null, 2)}\n`;
}

/** Throws when a server lacks a handler for a route it must serve, or has one the table does not list. */
export function assertHandlers(handlers: Handlers, side: "local" | "remote"): void {
  const ids = new Set(API_ROUTES.map((r) => r.id));
  for (const id of Object.keys(handlers)) if (!ids.has(id)) throw new Error(`${side} server handles ${id}, which API_ROUTES does not list`);
  for (const route of API_ROUTES) {
    const serves = side === "local" ? route.remote !== "remote-only" : route.remote !== "local-only";
    if (serves && handlers[route.id] === undefined) throw new Error(`${side} server has no handler for ${route.id}`);
    if (!serves && handlers[route.id] !== undefined) throw new Error(`${side} server must not handle ${route.id}`);
  }
}

export { errorSchema };
