import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { z } from "zod";
import type { Clock } from "../clock.js";
import type { Inbox } from "../decisions/inbox.js";
import { type SignedAction, SignatureError, Signer } from "../decisions/passkey.js";
import { EnrollmentError, type EnrollmentStore, type RemoteKeyStore } from "../decisions/remote-keys.js";
import { serveOrigin } from "../remote/serve.js";
import { isTailnetAddress, type Peer } from "../remote/tailscale.js";
import type { SettingsService } from "../settings.js";
import type { UpdatesService } from "../updates.js";
import { apiPath, assertHandlers, type Handlers, openApiText, STREAMED } from "./api.js";
import type { LiveFeed } from "./feed.js";
import type { answerBody, challengeBody, passkeyOptionsBody, registerBody, settingsBody, signChallengeBody, updateRunBody } from "./schemas.js";
import { close, DEFAULT_UI_DIR, dispatch, HttpError, listen, redirect, refuseUpgrade, SECURITY_HEADERS, send, serveApp, withdraw } from "./server.js";
import type { SessionTerminals } from "./terminal.js";
import type { awayBody, withdrawBody } from "./schemas-actions.js";
import type { AwayControl } from "./actions.js";
import { actionCommand } from "./shared-actions.js";
import type { WebViews } from "./views.js";

/** The only pages of the React app served over Tailscale. */
export const REMOTE_ROUTES: ReadonlySet<string> = new Set(["/decisions", "/sessions"]);
const ALLOW_TTL_MS = 30_000;
const REFUSED = "this device is not let in: only the owner's Tailscale login, on an untagged device";
const MAX_WHOIS = 4;

export interface RemoteServerDeps {
  readonly inbox: Inbox;
  readonly views: Pick<WebViews, "now" | "shipped" | "settings" | "sessionRows">;
  readonly settings: Pick<SettingsService, "setConfig" | "setSwitch">;
  /** The Updates view; absent, its routes answer 404. */
  readonly updates?: Pick<UpdatesService, "view" | "start">;
  readonly remoteKeys: RemoteKeyStore;
  readonly enrollment: Pick<EnrollmentStore, "take">;
  readonly feed?: LiveFeed;
  /** Sessions' screens, read-only; the terminal's WebSocket and typing are never served here. */
  readonly terminal?: Pick<SessionTerminals, "screen">;
  /** Away mode; absent, its routes answer 404. */
  readonly away?: AwayControl;
  readonly clock: Clock;
  /** The loopback port tailscale serve proxies to (`remote.port`); 0 picks one (tests). */
  readonly port: number;
  /** This machine's MagicDNS name, the page's host and the passkeys' relying party. */
  readonly host: string;
  /** The HTTPS port tailscale serve listens on. */
  readonly httpsPort: number;
  /** The one Tailscale login let in. */
  readonly login: string;
  readonly whois: (ip: string) => Promise<Peer>;
  /** Tests stand in for the tailnet range check. */
  readonly isTailnet?: (ip: string) => boolean;
  readonly uiDir?: string;
  /** Where failures are written on Klyro's machine. */
  readonly log?: (line: string) => void;
}

export interface RunningRemoteServer {
  readonly port: number;
  /** The page as a phone opens it: https://<machine>.ts.net[:port]/decisions. */
  readonly url: string;
  close(): Promise<void>;
}

/**
 * Klyro for the owner's other devices, behind `tailscale serve` (SPEC
 * "Remote access"). It listens on 127.0.0.1 only; tailscale serve gives it
 * HTTPS on this machine's ts.net name and tells it who connected:
 * `X-Forwarded-For` (the device's tailnet address) and `Tailscale-User-Login`
 * (headers tailscaled sets itself, removing any the device sent). Each
 * request must come from a tailnet address whose `tailscale whois` login is
 * the one recorded at setup, on a device with no tags, with that login in
 * the header, and name this machine in its Host header. API calls need the
 * `X-Klyro` header; POSTs need the page's own https Origin.
 *
 * What each API route does here is API_ROUTES' `remote` policy: reads are
 * served, settings changes and updates need a remote passkey's signature
 * over exactly that action, and an answer that needs a signature is signed
 * with a passkey registered on this origin.
 */
export async function startRemoteServer(deps: RemoteServerDeps): Promise<RunningRemoteServer> {
  const origin = serveOrigin(deps.host, deps.httpsPort);
  const signer = new Signer({ clock: deps.clock, origin, remoteKeys: deps.remoteKeys, passkeys: deps.inbox.passkeys });
  const handlers = remoteHandlers(deps, signer);
  assertHandlers(handlers, "remote");
  const allowed = new Map<string, number>();
  // One whois per device at a time: requests that arrive together share it.
  const asking = new Map<string, Promise<string | undefined>>();

  const ask = async (ip: string): Promise<string | undefined> => {
    try {
      const peer = await deps.whois(ip);
      // One answer for every refusal, so it says nothing about other devices or logins.
      if (peer.tagged || peer.login.toLowerCase() !== deps.login.toLowerCase()) return REFUSED;
      allowed.set(ip, deps.clock.now() + ALLOW_TTL_MS);
      return undefined;
    } catch {
      return REFUSED;
    }
  };

  const admit = async (req: IncomingMessage): Promise<string | undefined> => {
    // Only tailscale serve on this machine connects here; it names the device.
    const ip = lastForwarded(req.headers["x-forwarded-for"]);
    if (ip === undefined || !(deps.isTailnet ?? isTailnetAddress)(ip)) return REFUSED;
    const login = req.headers["tailscale-user-login"];
    if (typeof login !== "string" || login.toLowerCase() !== deps.login.toLowerCase()) return REFUSED;
    const until = allowed.get(ip);
    if (until !== undefined && until > deps.clock.now()) return undefined;
    const running = asking.get(ip);
    if (running !== undefined) return running;
    if (asking.size >= MAX_WHOIS) return "busy; try again";
    const answer = ask(ip).finally(() => asking.delete(ip));
    asking.set(ip, answer);
    return answer;
  };

  const hosts = new Set([deps.httpsPort === 443 ? deps.host : `${deps.host}:${deps.httpsPort}`, `${deps.host}:${deps.httpsPort}`].map((h) => h.toLowerCase()));
  const server: Server = createServer((req, res) => {
    handle(req, res, { deps, admit, hosts, origin, handlers }).catch((error: unknown) => {
      // The details stay in Klyro's log; the other device hears only that it failed.
      deps.log?.(`remote request ${req.method ?? "?"} ${req.url ?? "?"} failed: ${(error as Error).message}`);
      if (!res.headersSent) send(res, 500, { error: "something went wrong on Klyro's machine; its inbox log has the details" });
    });
  });
  // No WebSocket over Tailscale: typing into a session is for the localhost page only.
  server.on("upgrade", (_req, socket) => refuseUpgrade(socket, 403, "not served over Tailscale; use the localhost page on Klyro's machine"));
  await listen(server, deps.port, "127.0.0.1");
  const port = (server.address() as { port: number }).port;
  return {
    port,
    url: `${origin}/decisions`,
    close: async () => {
      await close(server);
    },
  };
}

/** The device's address: tailscale serve sets X-Forwarded-For; anything a device sent before it comes first. */
function lastForwarded(header: string | string[] | undefined): string | undefined {
  const value = Array.isArray(header) ? header[header.length - 1] : header;
  const last = value?.split(",").pop()?.trim();
  return last === undefined || last === "" ? undefined : last;
}

interface Handling {
  readonly deps: RemoteServerDeps;
  readonly admit: (req: IncomingMessage) => Promise<string | undefined>;
  readonly hosts: ReadonlySet<string>;
  readonly origin: string;
  readonly handlers: Handlers;
}

async function handle(req: IncomingMessage, res: ServerResponse, h: Handling): Promise<void> {
  const local = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
  if (local !== "127.0.0.1") return send(res, 403, { error: "only tailscale serve on this machine connects here" });
  const refused = await h.admit(req);
  if (refused !== undefined) return send(res, 403, { error: refused });
  const host = (req.headers.host ?? "").toLowerCase();
  // tailscaled keeps the device's Host. Should a version send its backend address instead, only that exact
  // address counts, with the name in X-Forwarded-Host: a page that rebinds its own name to 127.0.0.1 sends
  // its own name as Host and is refused.
  const forwardedHost = typeof req.headers["x-forwarded-host"] === "string" ? req.headers["x-forwarded-host"].toLowerCase() : "";
  const backendHost = `127.0.0.1:${req.socket.localPort ?? 0}`;
  if (!h.hosts.has(host) && !(host === backendHost && h.hosts.has(forwardedHost))) {
    return send(res, 421, { error: "this server answers only as this machine's Tailscale name" });
  }
  const url = new URL(req.url ?? "/", h.origin);
  const method = req.method ?? "GET";

  if (method === "GET" && apiPath(url.pathname) === undefined) {
    if (url.pathname === "/" || url.pathname === "/inbox") return redirect(res, "/decisions");
    return serveApp(res, url.pathname, h.deps.uiDir ?? DEFAULT_UI_DIR, REMOTE_ROUTES);
  }
  if (req.headers["x-klyro"] !== "1") return send(res, 403, { error: "missing X-Klyro header" });
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== h.origin) return send(res, 403, { error: "requests from other pages are refused" });
  try {
    return await dispatch(req, res, url, h.handlers, "remote");
  } catch (error) {
    if (error instanceof EnrollmentError) return send(res, 403, { error: error.message });
    throw error;
  }
}


function remoteHandlers(deps: RemoteServerDeps, signer: Signer): Handlers {
  const updates = deps.updates;
  const assertionOf = (body: { assertion?: Record<string, unknown> | undefined }, what: string) => {
    if (body.assertion === undefined) throw new SignatureError(`over Tailscale, ${what} needs your passkey's signature`);
    return body.assertion as never;
  };
  return {
    getNow: async ({ query }) => deps.views.now({ refresh: query.get("refresh") === "1" }),
    getShipped: async () => deps.views.shipped(),
    getSettings: async () => deps.views.settings(),
    getUpdates: async () => {
      if (updates === undefined) throw new HttpError(404, "not found");
      return updates.view();
    },
    getDecisions: async ({ query }) => {
      const all = query.get("all") === "1";
      const decisions = await deps.inbox.store.list();
      const shown = all ? decisions.slice(-100) : decisions.filter((d) => d.status === "open" || (d.status === "answered" && d.acted === undefined));
      const views = await Promise.all(shown.map((d) => deps.inbox.viewOf(d)));
      return { decisions: views.reverse(), passkey: await signer.registered(), remote: true };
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
    postDecisionChallenge: async ({ params, body }) => {
      const input = body as z.infer<typeof challengeBody>;
      return signer.answerOptions(await deps.inbox.store.get(params.id ?? ""), input.chosen, input.note.trim());
    },
    postDecisionAnswer: async ({ params, body }) => {
      const input = body as z.infer<typeof answerBody>;
      // An answer that needs a signature is checked against a passkey registered on this origin.
      const result = await deps.inbox.answer(
        params.id ?? "",
        { chosen: input.chosen, note: input.note, digest: input.digest, by: "remote", ...(input.assertion !== undefined ? { assertion: input.assertion as never } : {}) },
        signer,
      );
      return { ...result.view, told: result.told };
    },
    postSettings: async ({ body }) => {
      const { assertion, ...change } = body as z.infer<typeof settingsBody>;
      await signer.verifyAction({ kind: "settings", change }, assertionOf({ assertion }, "a settings change"));
      const result =
        change.kind === "config"
          ? await deps.settings.setConfig(change.key, change.value, "remote")
          : await deps.settings.setSwitch(change.track, change.name, change.value, "remote");
      return { command: result.command, settings: await deps.views.settings() };
    },
    postUpdatesRun: async ({ body }) => {
      if (updates === undefined) throw new HttpError(404, "not found");
      await signer.verifyAction({ kind: "update" }, assertionOf(body as z.infer<typeof updateRunBody>, "an update"));
      await updates.start();
      return updates.view();
    },
    postDecisionWithdraw: async ({ params, body }) => {
      const id = params.id ?? "";
      // A decision whose answer needs a passkey is the owner's signed checkpoint; over Tailscale it is not withdrawn unsigned.
      if ((await deps.inbox.view(id)).needsSignature) throw new HttpError(403, `${id} needs a signed answer; withdraw it on the localhost page on Klyro's machine`);
      return withdraw(deps.inbox, id, (body as z.infer<typeof withdrawBody>).reason);
    },
    getAway: async () => {
      if (deps.away === undefined) throw new HttpError(404, "not found");
      return deps.away.view();
    },
    postAway: async ({ body }) => {
      if (deps.away === undefined) throw new HttpError(404, "not found");
      const { on, assertion } = body as z.infer<typeof awayBody>;
      await signer.verifyAction({ kind: "away", on }, assertionOf({ assertion }, "turning away mode on or off"));
      return { command: actionCommand({ kind: "away", on }), away: await deps.away.set(on) };
    },
    postSignChallenge: async ({ body }) => signer.actionOptions((body as z.infer<typeof signChallengeBody>).action as SignedAction),
    postPasskeyOptions: async ({ body }) => {
      const code = (body as z.infer<typeof passkeyOptionsBody>).code;
      if (code === undefined) throw new EnrollmentError("registering a passkey over Tailscale needs a code: run `klyro remote enroll` on Klyro's machine");
      await deps.enrollment.take(code);
      return signer.registrationOptions();
    },
    postPasskeyRegister: async ({ body }) => {
      const input = body as z.infer<typeof registerBody>;
      await signer.register(input.response as never, input.label ?? "remote passkey");
      return { registered: true };
    },
  };
}
