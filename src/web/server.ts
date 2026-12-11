import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join } from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import type { z } from "zod";
import type { Clock } from "../clock.js";
import type { Inbox } from "../decisions/inbox.js";
import { type PasskeyStore, SignatureError, type SignedAction, Signer } from "../decisions/passkey.js";
import { DecisionError } from "../decisions/store.js";
import { ConfigError } from "../config.js";
import { isNotFound } from "../fsutil.js";
import type { SettingsService } from "../settings.js";
import { RegistryError } from "../tracks/registry.js";
import { IssueRefError } from "../tickets/ref.js";
import { checkAdditions, RoleError } from "../roles.js";
import type { RolesView } from "./shared.js";
import { ADMIN_ROUTE_IDS, API_ROUTES, apiPath, assertHandlers, type Handlers, matchRoute, openApiText, type RouteHandler, STREAMED } from "./api.js";
import type { LiveFeed } from "./feed.js";
import { withoutPaths } from "./paths-text.js";
import { answerBody, challengeBody, emptyBody, passkeyOptionsBody, promptBody, promptChallengeBody, registerBody, roleSetBody, settingsBody } from "./schemas.js";
import type { WebViews } from "./views.js";
import type { SessionTerminals } from "./terminal.js";
import { UpdateRefused, type UpdatesService } from "../updates.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import { TailscaleError } from "../remote/tailscale.js";
import { EnrollmentError } from "../decisions/remote-keys.js";
import { ServeConfigError } from "../remote/serve.js";
import type { AwayControl, PortalActions } from "./actions.js";
import type {
  awayBody,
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
import { actionCommand } from "./shared-actions.js";
import type { AdminService } from "./admin.js";
import type { adminActionBody, adminChallengeBody, configSetBody, healthActionBody, signedBody } from "./schemas-admin.js";
import { adminCommand, configChangeSigned, switchChangeSigned } from "./shared-admin.js";

/** Where Vite writes the web app: dist/ui beside the compiled dist/web/server.js. */
export const DEFAULT_UI_DIR = fileURLToPath(new URL("../ui/", import.meta.url));

/** Paths the web app handles itself; each serves its index.html. */
export const APP_ROUTES: ReadonlySet<string> = new Set(["/now", "/decisions", "/shipped", "/settings", "/updates", "/inbox", "/sessions", "/health", "/improve"]);

const TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

/** Requests larger than this are refused; an answer with its signature is a few KB. */
export const MAX_BODY = 256 * 1024;

export const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

export interface InboxServerDeps {
  readonly inbox: Inbox;
  readonly passkeys: PasskeyStore;
  readonly clock: Clock;
  readonly views: WebViews;
  readonly settings: SettingsService;
  /** The Roles section of the Settings view; absent, its routes answer 404. */
  readonly roles?: { view(): Promise<RolesView> };
  /** The Updates view; absent, its routes answer 404. */
  readonly updates?: UpdatesService;
  /** Live updates for /api/v1/events; absent, the stream answers 404. */
  readonly feed?: LiveFeed;
  /** The web terminal: sessions' screens and their WebSocket; absent, its routes answer 404. */
  readonly terminal?: Pick<SessionTerminals, "screen" | "upgrade" | "close">;
  /** The owner's actions (tracks, sessions, tickets, jobs); absent, their routes answer 404. */
  readonly actions?: PortalActions;
  /** Away mode; absent, its routes answer 404. */
  readonly away?: AwayControl;
  /** Health, Improve and the admin sections of Settings; absent, their routes answer 404. */
  readonly admin?: AdminService;
  /** 0 picks a free port (tests). */
  readonly port: number;
  /** The built web app; tests pass their own. */
  readonly uiDir?: string;
}

export interface RunningInboxServer {
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Serves the inbox page and its JSON API on the loopback addresses only,
 * never on a LAN or public address. The page is always used as
 * http://localhost:<port>, the origin passkeys are bound to.
 */
export async function startInboxServer(deps: InboxServerDeps): Promise<RunningInboxServer> {
  let port = deps.port;
  let signer: Signer | undefined;
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    if (signer === undefined) return send(res, 503, { error: "starting" });
    handle(req, res, { ...deps, port, signer }).catch((error: unknown) => {
      if (!res.headersSent) send(res, 500, { error: (error as Error).message });
    });
  };
  // A WebSocket upgrade is only ever the web terminal's; terminal.ts checks the rest.
  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (deps.terminal === undefined) return refuseUpgrade(socket, 404, "not found");
    deps.terminal.upgrade(req, socket, head, port).catch(() => socket.destroy());
  };
  const v4 = createServer(handler);
  v4.on("upgrade", upgrade);
  await listen(v4, port, "127.0.0.1");
  port = (v4.address() as { port: number }).port;
  // Browsers may reach "localhost" over IPv6 first; a machine without it just uses IPv4.
  const v6 = createServer(handler);
  v6.on("upgrade", upgrade);
  const hasV6 = await listen(v6, port, "::1").then(
    () => true,
    async (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT") return false;
      // Someone else on [::1]:port would get the browser's "localhost" requests, and the owner's passkey prompts.
      await close(v4);
      throw new Error(`cannot serve on [::1]:${port}: ${error.message}`);
    },
  );
  signer = new Signer({ passkeys: deps.passkeys, clock: deps.clock, origin: `http://localhost:${port}` });
  return {
    port,
    url: `http://localhost:${port}/now`,
    close: async () => {
      deps.terminal?.close();
      await close(v4);
      if (hasV6) await close(v6);
    },
  };
}

export function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

export function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

interface Handling extends InboxServerDeps {
  readonly signer: Signer;
}

async function handle(req: IncomingMessage, res: ServerResponse, deps: Handling): Promise<void> {
  const { port } = deps;
  // A page on another site that resolves its own name to 127.0.0.1 (DNS rebinding) sends its own Host: refused.
  const host = (req.headers.host ?? "").toLowerCase();
  const localhost = `localhost:${port}`;
  if (host !== localhost && host !== `127.0.0.1:${port}` && host !== `[::1]:${port}`) {
    return send(res, 421, { error: "this server answers only as localhost" });
  }
  const url = new URL(req.url ?? "/", `http://${localhost}`);
  const method = req.method ?? "GET";

  if (method === "GET" && apiPath(url.pathname) === undefined) {
    // Passkeys are bound to the name "localhost", never to an address.
    if (host !== localhost) return redirect(res, `http://${localhost}${url.pathname === "/" ? "/now" : url.pathname}`);
    if (url.pathname === "/") return redirect(res, "/now");
    // Only the Sessions page runs the terminal; every other page keeps the strict policy.
    return serveApp(res, url.pathname, deps.uiDir ?? DEFAULT_UI_DIR, APP_ROUTES, url.pathname === "/sessions" ? LOCAL_PAGE_CSP : undefined);
  }

  // The API is for the page only: same origin, and a header a plain form or link cannot send.
  if (req.headers["x-klyro"] !== "1") return send(res, 403, { error: "missing X-Klyro header" });
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://${localhost}`) return send(res, 403, { error: "requests from other pages are refused" });
  return dispatch(req, res, url, localHandlers(deps));
}

/**
 * Runs one API request through the route table: the route's method, its
 * Origin and JSON rules for a POST, its body schema, then its handler.
 * Both servers use it, with their own handlers.
 */
export async function dispatch(req: IncomingMessage, res: ServerResponse, url: URL, handlers: Handlers, side: "local" | "remote" = "local"): Promise<void> {
  const method = req.method ?? "GET";
  const path = apiPath(url.pathname);
  const match = path === undefined ? ({ status: 404 } as const) : matchRoute(method, path);
  const handler = match.route !== undefined ? handlers[match.route.id] : undefined;
  if (side === "remote" && match.route?.remote === "local-only") return send(res, 403, { error: "not served over Tailscale; use the localhost page on Klyro's machine" });
  if (match.route === undefined || handler === undefined) {
    return send(res, match.route === undefined && match.status === 405 ? 405 : 404, { error: match.route === undefined && match.status === 405 ? "method not allowed" : "not found" });
  }
  const route = match.route;
  const fail = (status: number, message: string) => send(res, status, { error: side === "remote" ? withoutPaths(message) : message });
  try {
    let body: unknown;
    if (route.method === "POST") {
      if (req.headers.origin === undefined) return send(res, 403, { error: "missing Origin" });
      if (!(req.headers["content-type"] ?? "").startsWith("application/json")) return send(res, 415, { error: "send JSON" });
      body = parse(route.body as z.ZodType, await readJson(req));
    }
    const result = await handler({ req, res, params: match.params, query: url.searchParams, body });
    if (result === STREAMED) return;
    return send(res, route.status ?? 200, result);
  } catch (error) {
    if (error instanceof HttpError) return fail(error.status, error.message);
    if (error instanceof SignatureError) return fail(403, error.message);
    if (
      error instanceof DecisionError ||
      error instanceof UpdateRefused ||
      error instanceof Refusal
    ) {
      return fail(409, error.message);
    }
    if (error instanceof InvalidRequest) return fail(400, error.message);
    if (error instanceof ConfigError || error instanceof RegistryError || error instanceof IssueRefError || error instanceof RoleError) return fail(400, error.message.replace(/^[^:]*config: /, ""));
    throw error;
  }
}

function localHandlers(deps: Handling): Handlers {
  const updates = deps.updates;
  const roles = deps.roles;
  const none: RouteHandler = async () => {
    throw new HttpError(404, "not found");
  };
  const signed: SignedCheck = async (action, assertion, what) => {
    if (!(await deps.signer.registered())) return;
    if (assertion === undefined) throw new SignatureError(`${what} needs your passkey`);
    await deps.signer.verifyAction(action, assertion as never);
  };
  const handlers: Handlers = {
    getNow: async ({ query }) => deps.views.now({ refresh: query.get("refresh") === "1" }),
    getShipped: async () => deps.views.shipped(),
    getSettings: async () => deps.views.settings(),
    getUpdates: updates !== undefined ? async () => updates.view() : none,
    getDecisions: async ({ query }) => {
      const all = query.get("all") === "1";
      const decisions = await deps.inbox.store.list();
      const shown = all ? decisions.slice(-100) : decisions.filter((d) => d.status === "open" || (d.status === "answered" && d.acted === undefined));
      const views = await Promise.all(shown.map((d) => deps.inbox.viewOf(d)));
      return { decisions: views.reverse(), passkey: await deps.signer.registered() };
    },
    getSessions: async () => {
      const rows = await deps.views.sessionRows();
      return { sessions: rows.rows, ...(rows.error !== undefined ? { error: rows.error } : {}) };
    },
    getEvents: async ({ req, res }) => {
      if (deps.feed === undefined) throw new HttpError(404, "not found");
      await deps.feed.serve(req, res);
      return STREAMED;
    },
    getOpenApi: async ({ res }) => {
      res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" });
      res.end(openApiText());
      return STREAMED;
    },
    getSessionScreen: async ({ params, query }) => {
      if (deps.terminal === undefined) throw new HttpError(404, "not found");
      return deps.terminal.screen(params.name ?? "", query.get("ansi") === "1");
    },
    getSessionTerminal: async () => {
      throw new HttpError(426, "open this address as a WebSocket");
    },
    postDecisionChallenge: async ({ params, body }) => {
      const input = body as z.infer<typeof challengeBody>;
      const decision = await deps.inbox.store.get(params.id ?? "");
      return deps.signer.answerOptions(decision, input.chosen, input.note.trim());
    },
    postDecisionAnswer: async ({ params, body }) => {
      const input = body as z.infer<typeof answerBody>;
      const result = await deps.inbox.answer(
        params.id ?? "",
        { chosen: input.chosen, note: input.note, digest: input.digest, by: "page", ...(input.assertion !== undefined ? { assertion: input.assertion as never } : {}) },
        deps.signer,
      );
      return { ...result.view, told: result.told };
    },
    postSettings: async ({ body }) => {
      const { assertion, ...change } = body as z.infer<typeof settingsBody>;
      // Turning a track's passkey requirement or quality gate off is signed once a passkey is registered.
      if (change.kind === "switch" && switchChangeSigned(change.name, change.value)) {
        await signed({ kind: "settings", change }, assertion, `turning ${change.name} off`);
      }
      // The schema allows only the page's own keys, none of them signed; the same check as /admin/config stands guard should that list grow.
      if (change.kind === "config" && configChangeSigned(change.key)) await signed({ kind: "settings", change }, assertion, `changing ${change.key}`);
      const result =
        change.kind === "config"
          ? await deps.settings.setConfig(change.key, change.value, "page")
          : await deps.settings.setSwitch(change.track, change.name, change.value, "page");
      return { command: result.command, settings: await deps.views.settings() };
    },
    getRoles: roles !== undefined ? async () => roles.view() : none,
    postRoleSet:
      roles !== undefined
        ? async ({ body }) => {
            const change = body as z.infer<typeof roleSetBody>;
            const result = await deps.settings.setRole(change.role, change.key, change.value, "page");
            return { command: result.command, roles: await roles.view() };
          }
        : none,
    postPromptChallenge:
      roles !== undefined
        ? async ({ body }) => {
            const input = body as z.infer<typeof promptChallengeBody>;
            return deps.signer.promptOptions(input.role, checkAdditions(input.text));
          }
        : none,
    // A prompt change is signed with the passkey once one is registered: the
    // owner's additions reach every later session of that role.
    postPrompt:
      roles !== undefined
        ? async ({ body }) => {
            const input = body as z.infer<typeof promptBody>;
            const text = checkAdditions(input.text);
            if (await deps.signer.registered()) {
              if (input.assertion === undefined) throw new SignatureError("changing a role's prompt needs your passkey");
              await deps.signer.verifyPrompt(input.role, text, input.assertion as never);
            }
            const result = await deps.settings.setPrompt(input.role, text, "page");
            return { command: result.command, added: result.added, removed: result.removed, roles: await roles.view() };
          }
        : none,
    postUpdatesCheck: updates !== undefined ? async () => updates.check() : none,
    postUpdatesRun:
      updates !== undefined
        ? async () => {
            await updates.start();
            return updates.view();
          }
        : none,
    ...actionHandlers(deps.actions, none),
    postDecisionWithdraw: async ({ params, body }) => withdraw(deps.inbox, params.id ?? "", (body as z.infer<typeof withdrawBody>).reason),
    getAway: async () => {
      if (deps.away === undefined) throw new HttpError(404, "not found");
      return deps.away.view();
    },
    postAway: async ({ body }) => {
      if (deps.away === undefined) throw new HttpError(404, "not found");
      const { on } = body as z.infer<typeof awayBody>;
      return { command: actionCommand({ kind: "away", on }), away: await deps.away.set(on) };
    },
    postPasskeyOptions: async ({ body }) => {
      if ((body as z.infer<typeof passkeyOptionsBody>).code !== undefined) throw new HttpError(400, "the localhost page registers its passkey without a code");
      return deps.signer.registrationOptions();
    },
    postPasskeyRegister: async ({ body }) => {
      await deps.signer.register((body as z.infer<typeof registerBody>).response as never);
      return { registered: true };
    },
    ...adminHandlers(deps, signed),
  };
  return handlers;
}

/** The handlers of the localhost-only action routes, each calling the same service its `klyro` command does. */
export function actionHandlers(actions: PortalActions | undefined, none: RouteHandler): Handlers {
  const ids = ["postTrackAdd", "postTrackRemove", "postSessionStart", "postSessionStop", "postSessionSend", "postSessionChoose", "postSessionPeek", "postTicketStatus", "postTicketClaim", "postTicketApproveMerge", "postRunner", "postClerk"];
  if (actions === undefined) return Object.fromEntries(ids.map((id) => [id, none]));
  return {
    postTrackAdd: async ({ body }) => actions.addTrack((body as z.infer<typeof trackIssueBody>).issue),
    postTrackRemove: async ({ body }) => actions.removeTrack((body as z.infer<typeof trackIssueBody>).issue),
    postSessionStart: async ({ body }) => {
      const input = body as z.infer<typeof sessionStartBody>;
      return actions.startSession(input.role, input.issue, input.track);
    },
    postSessionStop: async ({ body }) => {
      const input = body as z.infer<typeof sessionStopBody>;
      return actions.stopSession(input.session, { keepWorktree: input.keepWorktree, force: input.force });
    },
    postSessionSend: async ({ body }) => {
      const input = body as z.infer<typeof sessionSendBody>;
      return actions.sendSession(input.session, input.text);
    },
    postSessionChoose: async ({ body }) => {
      const input = body as z.infer<typeof sessionChooseBody>;
      return actions.chooseSession(input.session, input.option);
    },
    postSessionPeek: async ({ body }) => {
      const input = body as z.infer<typeof sessionPeekBody>;
      return actions.peekSession(input.session, input.lines);
    },
    postTicketStatus: async ({ body }) => {
      const input = body as z.infer<typeof ticketStatusBody>;
      return actions.setTicketStatus(input.issue, input.status);
    },
    postTicketClaim: async ({ body }) => actions.claimTicket((body as z.infer<typeof ticketIssueBody>).issue),
    postTicketApproveMerge: async ({ body }) => actions.approveMerge((body as z.infer<typeof ticketIssueBody>).issue),
    postRunner: async ({ body }) => actions.runRunner((body as z.infer<typeof runnerBody>).peek),
    postClerk: async ({ body }) => actions.runClerk((body as z.infer<typeof clerkBody>).dryRun),
  };
}

/** Takes back an open decision, as `klyro decision withdraw` does; both servers use it. */
export async function withdraw(inbox: Pick<Inbox, "store">, id: string, reason: string): Promise<{ command: string; text: string }> {
  await inbox.store.withdraw(id, reason);
  return { command: actionCommand({ kind: "decision-withdraw", id, reason }), text: `Withdrew ${id}.` };
}

/** Checks, once a passkey is registered, that `assertion` signs exactly `action`; with none registered, nothing is needed. */
type SignedCheck = (action: SignedAction, assertion: unknown, what: string) => Promise<void>;

/**
 * The admin routes: Health, Improve, and the All settings, Passkey and
 * Remote access sections of Settings. All are local-only. Each change that
 * weakens a safety check is signed with the passkey once one is registered.
 */
function adminHandlers(deps: Handling, signed: SignedCheck): Handlers {
  const admin = deps.admin;
  if (admin === undefined) {
    const none: RouteHandler = async () => {
      throw new HttpError(404, "not found");
    };
    return Object.fromEntries(
      ADMIN_ROUTE_IDS.map((id) => [id, none]),
    );
  }
  const localUrl = `http://localhost:${deps.port}/now`;
  // Tailscale, its serve config or an enrollment code refusing is the owner's to read (409); any other error stays a server error.
  const refused = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof TailscaleError || error instanceof ServeConfigError || error instanceof EnrollmentError) throw new Refusal(error.message);
      throw error;
    }
  };
  // A key or action that weakens a safety check needs a passkey to exist first: until then a local process could change it with nothing asked.
  const signedAdmin: SignedCheck = async (action, assertion, what) => {
    if (!(await deps.signer.registered())) throw new Refusal(`${what} needs your passkey; register one on the Decisions page first`);
    await signed(action, assertion, what);
  };
  return {
    getHealth: async ({ query }) => admin.health(query.get("refresh") === "1"),
    postHealthAction: async ({ body }) => {
      const { action, assertion } = body as z.infer<typeof healthActionBody>;
      // Uninstalling stops every job and this page: once a passkey exists, a local process cannot do it unasked.
      if (action === "uninstall") await signed({ kind: "admin", action: { id: "uninstall" } }, assertion, "klyro uninstall");
      return admin.run(action);
    },
    getHealthJobs: async () => {
      const run = await admin.jobs();
      return run !== undefined ? { run } : {};
    },
    getImprove: async () => admin.improve(),
    getConfig: async () => admin.config(await deps.signer.registered()),
    postConfig: async ({ body }) => {
      const { key, value, assertion } = body as z.infer<typeof configSetBody>;
      // Only a key the page lists: a parent such as `sessions` would replace signed keys under it in one write.
      const field = (await admin.config(false)).fields.find((f) => f.key === key);
      if (field === undefined) throw new HttpError(400, `${key} is not a setting this page changes; pick one from the list`);
      if (field.readOnly !== undefined) throw new HttpError(400, `${key}: ${field.readOnly}`);
      // Every write is signed once a passkey exists; a key that weakens a safety check also needs one to exist.
      await (configChangeSigned(key) ? signedAdmin : signed)({ kind: "settings", change: { kind: "config", key, value } }, assertion, `changing ${key}`);
      const result = await deps.settings.setConfig(key, value, "page");
      return { command: result.command, config: await admin.config(await deps.signer.registered()) };
    },
    getRemote: async () => admin.remote(localUrl),
    postAdminChallenge: async ({ body }) => {
      const { action } = body as z.infer<typeof adminChallengeBody>;
      if (action.kind === "admin") return deps.signer.actionOptions({ kind: "admin", action: action.action });
      const { kind: _kind, ...rest } = action;
      return deps.signer.actionOptions({ kind: "settings", change: { kind: action.kind, ...rest } });
    },
    postAdminAction: async ({ body }) => {
      const { action, assertion } = body as z.infer<typeof adminActionBody>;
      if (action.id === "passkey-replace" || action.id === "remote-enroll" || action.id === "uninstall") throw new HttpError(400, `${action.id} has its own route`);
      const command = adminCommand(action);
      // Turning remote access on opens a way in; turning it off or removing a key only closes one.
      await (action.id === "remote-setup" ? signedAdmin : signed)({ kind: "admin", action }, assertion, command);
      let lines: string[];
      if (action.id === "remote-setup") lines = await refused(() => admin.remoteSetup(action.httpsPort));
      else if (action.id === "remote-off") lines = await refused(() => admin.remoteOff());
      else lines = await refused(() => admin.removeRemoteKey(action.key));
      return { command, lines, remote: await admin.remote(localUrl) };
    },
    // Sign with the current passkey, then register the new one with the options this returns.
    postPasskeyReplace: async ({ body }) => {
      const { assertion } = body as z.infer<typeof signedBody>;
      if (!(await deps.signer.registered())) throw new Refusal("no passkey is registered; register one on the Decisions page");
      await signed({ kind: "admin", action: { id: "passkey-replace" } }, assertion, "replacing the passkey");
      return { command: adminCommand({ id: "passkey-replace" }), options: await deps.signer.replaceOptions() };
    },
    // A code lets a device sign as the owner, so it is always signed: a session that reaches this page cannot make one.
    postRemoteEnroll: async ({ body }) => {
      const { assertion } = body as z.infer<typeof signedBody>;
      await signedAdmin({ kind: "admin", action: { id: "remote-enroll" } }, assertion, "an enrollment code");
      const enrolled = await refused(() => admin.enroll());
      return { command: adminCommand({ id: "remote-enroll" }), ...enrolled, remote: await admin.remote(localUrl) };
    },
  };
}

// Fails at startup, not on a request, if the table and the handlers ever disagree.
assertHandlers(
  Object.fromEntries(API_ROUTES.filter((r) => r.remote !== "remote-only").map((r) => [r.id, async () => undefined])),
  "local",
);
void emptyBody;

export function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return parsed.data;
}

export async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "request too large");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "the body is not JSON");
  }
}

/**
 * The localhost Sessions page's own policy. The web terminal (xterm.js) sizes its cells
 * with <style> elements and colours 24-bit text with style attributes it writes
 * itself, so inline styles are allowed there; scripts still come only from this
 * origin. Every other page and answer, and the Tailscale page, keep SECURITY_HEADERS.
 */
export const LOCAL_PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; style-src-elem 'self' 'unsafe-inline'; style-src-attr 'unsafe-inline'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

/**
 * Serves the built web app: index.html for each of its routes, and the files
 * Vite wrote. File names are checked against a strict pattern, so a request
 * never reaches outside the app's folder.
 */
export async function serveApp(res: ServerResponse, path: string, uiDir: string, routes: ReadonlySet<string> = APP_ROUTES, pageCsp?: string): Promise<void> {
  let file: string;
  let type: string;
  let immutable = false;
  if (routes.has(path)) {
    file = join(uiDir, "index.html");
    type = "text/html; charset=utf-8";
  } else {
    const match = /^\/(assets\/)?([A-Za-z0-9_-][A-Za-z0-9_.-]*)$/.exec(path);
    const ext = match === null ? "" : extname(match[2] ?? "");
    const known = TYPES[ext];
    if (match === null || known === undefined) return send(res, 404, { error: "not found" });
    file = join(uiDir, match[1] ?? "", match[2] ?? "");
    type = known;
    // Vite puts a content hash in every name under assets/.
    immutable = match[1] !== undefined;
  }
  let body: Buffer;
  try {
    body = await readFile(file);
  } catch (error) {
    if (!isNotFound(error)) throw error;
    if (type.startsWith("text/html")) {
      res.writeHead(503, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
      res.end("The Klyro web app is not built. Run ./zuke in the klyro checkout, then reload.\n");
      return;
    }
    return send(res, 404, { error: "not found" });
  }
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    ...(pageCsp !== undefined && type.startsWith("text/html") ? { "Content-Security-Policy": pageCsp } : {}),
    "Content-Type": type,
    ...(immutable ? { "Cache-Control": "public, max-age=31536000, immutable" } : {}),
  });
  res.end(body);
}

export function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { ...SECURITY_HEADERS, Location: location });
  res.end();
}

const STATUS_TEXT: Readonly<Record<number, string>> = { 403: "Forbidden", 404: "Not Found", 421: "Misdirected Request", 503: "Service Unavailable" };

/** Answers an upgrade request with a plain HTTP error and closes the connection. */
export function refuseUpgrade(socket: Duplex, status: 403 | 404 | 421 | 503, error: string): void {
  const body = JSON.stringify({ error });
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? ""}\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
  socket.once("finish", () => socket.destroy());
}
