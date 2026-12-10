import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { z } from "zod";
import type { Clock } from "../clock.js";
import type { Inbox } from "../decisions/inbox.js";
import { DecisionError } from "../decisions/store.js";
import { isTailnetAddress, type Peer } from "../remote/tailscale.js";
import { close, DEFAULT_UI_DIR, HttpError, listen, parse, readJson, redirect, send, serveApp } from "./server.js";
import type { DecisionsResponse, SessionsResponse } from "./shared.js";
import type { WebViews } from "./views.js";

/** The only pages served over Tailscale. */
export const REMOTE_ROUTES: ReadonlySet<string> = new Set(["/decisions", "/sessions"]);
const ALLOW_TTL_MS = 30_000;
const MAX_WHOIS = 4;

const answerBody = z.strictObject({
  chosen: z.string().min(1).max(64),
  note: z.string().max(2000).default(""),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
});

export interface RemoteServerDeps {
  readonly inbox: Inbox;
  readonly views: Pick<WebViews, "sessionRows">;
  readonly clock: Clock;
  /** The Tailscale address to bind; never a LAN, public or wildcard address. */
  readonly address: string;
  readonly port: number;
  /** Host names the page may be reached as: the address and the MagicDNS name. */
  readonly hosts: readonly string[];
  /** The one Tailscale login let in. */
  readonly login: string;
  readonly whois: (ip: string) => Promise<Peer>;
  /** Tests bind loopback and stand in for the tailnet check. */
  readonly isTailnet?: (ip: string) => boolean;
  readonly uiDir?: string;
  /** Where failures are written on Klyro's machine. */
  readonly log?: (line: string) => void;
}

export interface RunningRemoteServer {
  readonly address: string;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

/**
 * The inbox and the session list for the owner's other devices, on this
 * machine's Tailscale address only. Each request must come from a tailnet
 * address whose `tailscale whois` login is the one recorded at setup, and name
 * this machine in its Host header. Answers that need a passkey are given on
 * the localhost page of the machine Klyro runs on.
 */
export async function startRemoteServer(deps: RemoteServerDeps): Promise<RunningRemoteServer> {
  if (deps.address === "0.0.0.0" || deps.address === "::" || deps.address === "") throw new Error("the remote listener needs one Tailscale address");
  const allowed = new Map<string, number>();
  // One whois per device at a time: requests that arrive together share it.
  const asking = new Map<string, Promise<string | undefined>>();

  const ask = async (ip: string): Promise<string | undefined> => {
    try {
      const peer = await deps.whois(ip);
      if (peer.tagged) return "tagged devices are not let in";
      if (peer.login.toLowerCase() !== deps.login.toLowerCase()) return "this device is signed in to Tailscale as someone else";
      allowed.set(ip, deps.clock.now() + ALLOW_TTL_MS);
      return undefined;
    } catch {
      return "Tailscale could not say who this device belongs to";
    }
  };

  const admit = async (ip: string): Promise<string | undefined> => {
    if (!(deps.isTailnet ?? isTailnetAddress)(ip)) return "only devices on your tailnet are let in";
    const until = allowed.get(ip);
    if (until !== undefined && until > deps.clock.now()) return undefined;
    const running = asking.get(ip);
    if (running !== undefined) return running;
    if (asking.size >= MAX_WHOIS) return "busy; try again";
    const answer = ask(ip).finally(() => asking.delete(ip));
    asking.set(ip, answer);
    return answer;
  };

  const server: Server = createServer((req, res) => {
    handle(req, res, deps, admit).catch((error: unknown) => {
      // The details stay in Klyro's log; the other device hears only that it failed.
      deps.log?.(`remote request ${req.method ?? "?"} ${req.url ?? "?"} failed: ${(error as Error).message}`);
      if (!res.headersSent) send(res, 500, { error: "something went wrong on Klyro's machine; its inbox log has the details" });
    });
  });
  await listen(server, deps.port, deps.address);
  const port = (server.address() as { port: number }).port;
  const shown = deps.address.includes(":") ? `[${deps.address}]` : deps.address;
  return { address: deps.address, port, url: `http://${deps.hosts[0] ?? shown}:${port}/decisions`, close: () => close(server) };
}

async function handle(req: IncomingMessage, res: ServerResponse, deps: RemoteServerDeps, admit: (ip: string) => Promise<string | undefined>): Promise<void> {
  const refused = await admit(req.socket.remoteAddress ?? "");
  if (refused !== undefined) return send(res, 403, { error: refused });
  const port = (req.socket.localPort ?? deps.port).toString();
  const host = (req.headers.host ?? "").toLowerCase();
  if (!deps.hosts.some((h) => host === `${h.toLowerCase()}:${port}`)) return send(res, 421, { error: "this server answers only as this machine's Tailscale name" });
  const url = new URL(req.url ?? "/", `http://${host}`);
  const method = req.method ?? "GET";

  if (method === "GET" && !url.pathname.startsWith("/api/")) {
    if (url.pathname === "/" || url.pathname === "/inbox") return redirect(res, "/decisions");
    return serveApp(res, url.pathname, deps.uiDir ?? DEFAULT_UI_DIR, REMOTE_ROUTES);
  }
  if (req.headers["x-klyro"] !== "1") return send(res, 403, { error: "missing X-Klyro header" });
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://${host}`) return send(res, 403, { error: "requests from other pages are refused" });

  try {
    if (method === "GET" && url.pathname === "/api/decisions") {
      const open = (await deps.inbox.store.list()).filter((d) => d.status === "open" || (d.status === "answered" && d.acted === undefined));
      const views = await Promise.all(open.map((d) => deps.inbox.viewOf(d)));
      const body: DecisionsResponse = { decisions: views.reverse() as never, passkey: false, remote: true };
      return send(res, 200, body);
    }
    if (method === "GET" && url.pathname === "/api/sessions") {
      const rows = await deps.views.sessionRows();
      const body: SessionsResponse = { sessions: rows.rows, ...(rows.error !== undefined ? { error: rows.error } : {}) };
      return send(res, 200, body);
    }
    if (method !== "POST") return send(res, url.pathname.startsWith("/api/") ? 404 : 405, { error: "not found" });
    if (origin === undefined) return send(res, 403, { error: "missing Origin" });
    if (!(req.headers["content-type"] ?? "").startsWith("application/json")) return send(res, 415, { error: "send JSON" });
    const match = /^\/api\/decisions\/([a-z0-9][a-z0-9._-]{0,119})\/answer$/.exec(url.pathname);
    if (match === null) return send(res, 404, { error: "not found" });
    const input = parse(answerBody, await readJson(req));
    const id = match[1] ?? "";
    // The passkey is bound to the localhost page: such answers are given there.
    if ((await deps.inbox.viewOf(await deps.inbox.store.get(id))).needsSignature) {
      return send(res, 403, { error: "this answer needs your passkey; give it on the localhost page of the machine Klyro runs on" });
    }
    const result = await deps.inbox.answer(id, { chosen: input.chosen, note: input.note, digest: input.digest, by: "remote" });
    return send(res, 200, { ...result.view, told: result.told });
  } catch (error) {
    if (error instanceof HttpError) return send(res, error.status, { error: error.message });
    if (error instanceof DecisionError) return send(res, 409, { error: error.message });
    throw error;
  }
}
