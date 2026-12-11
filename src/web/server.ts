import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Clock } from "../clock.js";
import type { Inbox } from "../decisions/inbox.js";
import { type PasskeyStore, SignatureError, Signer } from "../decisions/passkey.js";
import { DecisionError } from "../decisions/store.js";
import { ConfigError } from "../config.js";
import { isNotFound } from "../fsutil.js";
import type { SettingsService } from "../settings.js";
import { RegistryError } from "../tracks/registry.js";
import { IssueRefError } from "../tickets/ref.js";
import { checkAdditions, RoleError } from "../roles.js";
import { type RolesView, SWITCHES, WEB_CONFIG_KEYS } from "./shared.js";
import type { WebViews } from "./views.js";
import { UpdateRefused, type UpdatesService } from "../updates.js";

/** Where Vite writes the web app: dist/ui beside the compiled dist/web/server.js. */
export const DEFAULT_UI_DIR = fileURLToPath(new URL("../ui/", import.meta.url));

/** Paths the web app handles itself; each serves its index.html. */
export const APP_ROUTES: ReadonlySet<string> = new Set(["/now", "/decisions", "/shipped", "/settings", "/updates", "/inbox"]);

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

const answerBody = z.strictObject({
  chosen: z.string().min(1).max(40),
  note: z.string().max(4000).default(""),
  digest: z.string().max(100),
  assertion: z.record(z.string(), z.unknown()).optional(),
});
const challengeBody = z.strictObject({ chosen: z.string().min(1).max(40), note: z.string().max(4000).default("") });
const emptyBody = z.strictObject({});
const registerBody = z.strictObject({ response: z.record(z.string(), z.unknown()) });
const settingsBody = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("config"), key: z.enum(WEB_CONFIG_KEYS), value: z.string().max(200) }),
  z.strictObject({ kind: z.literal("switch"), track: z.string().max(300), name: z.enum(SWITCHES), value: z.string().max(20) }),
]);

const roleSetBody = z.strictObject({ kind: z.literal("set"), role: z.string().max(80), key: z.enum(["model", "effort"]), value: z.string().max(200) });
const promptChallengeBody = z.strictObject({ role: z.string().max(80), text: z.string().max(16_000) });
const promptBody = z.strictObject({ role: z.string().max(80), text: z.string().max(16_000), assertion: z.record(z.string(), z.unknown()).optional() });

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
  const v4 = createServer(handler);
  await listen(v4, port, "127.0.0.1");
  port = (v4.address() as { port: number }).port;
  // Browsers may reach "localhost" over IPv6 first; a machine without it just uses IPv4.
  const v6 = createServer(handler);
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

  if (method === "GET" && !url.pathname.startsWith("/api/")) {
    // Passkeys are bound to the name "localhost", never to an address.
    if (host !== localhost) return redirect(res, `http://${localhost}${url.pathname === "/" ? "/now" : url.pathname}`);
    if (url.pathname === "/") return redirect(res, "/now");
    return serveApp(res, url.pathname, deps.uiDir ?? DEFAULT_UI_DIR);
  }

  // The API is for the page only: same origin, and a header a plain form or link cannot send.
  if (req.headers["x-klyro"] !== "1") return send(res, 403, { error: "missing X-Klyro header" });
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://${localhost}`) return send(res, 403, { error: "requests from other pages are refused" });

  try {
    if (method === "GET" && url.pathname === "/api/now") return send(res, 200, await deps.views.now({ refresh: url.searchParams.get("refresh") === "1" }));
    if (method === "GET" && url.pathname === "/api/shipped") return send(res, 200, await deps.views.shipped());
    if (method === "GET" && url.pathname === "/api/settings") return send(res, 200, await deps.views.settings());
    if (method === "GET" && url.pathname === "/api/roles" && deps.roles !== undefined) return send(res, 200, await deps.roles.view());
    if (method === "GET" && url.pathname === "/api/updates" && deps.updates !== undefined) return send(res, 200, await deps.updates.view());
    if (method === "GET" && url.pathname === "/api/decisions") {
      const all = url.searchParams.get("all") === "1";
      const decisions = await deps.inbox.store.list();
      const shown = all ? decisions.slice(-100) : decisions.filter((d) => d.status === "open" || (d.status === "answered" && d.acted === undefined));
      const views = await Promise.all(shown.map((d) => deps.inbox.viewOf(d)));
      return send(res, 200, { decisions: views.reverse(), passkey: await deps.signer.registered() });
    }
    if (method !== "POST") return send(res, 405, { error: "method not allowed" });
    if (origin === undefined) return send(res, 403, { error: "missing Origin" });
    if (!(req.headers["content-type"] ?? "").startsWith("application/json")) return send(res, 415, { error: "send JSON" });
    const body = await readJson(req);

    const match = /^\/api\/decisions\/([a-z0-9][a-z0-9._-]{0,119})\/(challenge|answer)$/.exec(url.pathname);
    if (match !== null) {
      const id = match[1] ?? "";
      if (match[2] === "challenge") {
        const input = parse(challengeBody, body);
        const decision = await deps.inbox.store.get(id);
        return send(res, 200, await deps.signer.answerOptions(decision, input.chosen, input.note.trim()));
      }
      const input = parse(answerBody, body);
      const result = await deps.inbox.answer(
        id,
        {
          chosen: input.chosen,
          note: input.note,
          digest: input.digest,
          by: "page",
          ...(input.assertion !== undefined ? { assertion: input.assertion as never } : {}),
        },
        deps.signer,
      );
      return send(res, 200, { ...result.view, told: result.told });
    }
    if (url.pathname === "/api/settings") {
      const change = parse(settingsBody, body);
      const result =
        change.kind === "config"
          ? await deps.settings.setConfig(change.key, change.value, "page")
          : await deps.settings.setSwitch(change.track, change.name, change.value, "page");
      return send(res, 200, { command: result.command, settings: await deps.views.settings() });
    }
    if (url.pathname === "/api/roles" && deps.roles !== undefined) {
      const change = parse(roleSetBody, body);
      const result = await deps.settings.setRole(change.role, change.key, change.value, "page");
      return send(res, 200, { command: result.command, roles: await deps.roles.view() });
    }
    // A prompt change is signed with the passkey once one is registered: the
    // owner's additions reach every later session of that role.
    if (url.pathname === "/api/roles/prompt/challenge" && deps.roles !== undefined) {
      const input = parse(promptChallengeBody, body);
      return send(res, 200, await deps.signer.promptOptions(input.role, checkAdditions(input.text)));
    }
    if (url.pathname === "/api/roles/prompt" && deps.roles !== undefined) {
      const input = parse(promptBody, body);
      const text = checkAdditions(input.text);
      if (await deps.signer.registered()) {
        if (input.assertion === undefined) throw new SignatureError("changing a role's prompt needs your passkey");
        await deps.signer.verifyPrompt(input.role, text, input.assertion as never);
      }
      const result = await deps.settings.setPrompt(input.role, text, "page");
      return send(res, 200, { command: result.command, added: result.added, removed: result.removed, roles: await deps.roles.view() });
    }
    if (url.pathname === "/api/updates/check" && deps.updates !== undefined) {
      parse(emptyBody, body);
      return send(res, 200, await deps.updates.check());
    }
    if (url.pathname === "/api/updates/run" && deps.updates !== undefined) {
      parse(emptyBody, body);
      await deps.updates.start();
      return send(res, 202, await deps.updates.view());
    }
    if (url.pathname === "/api/passkey/options") return send(res, 200, await deps.signer.registrationOptions());
    if (url.pathname === "/api/passkey/register") {
      const input = parse(registerBody, body);
      await deps.signer.register(input.response as never);
      return send(res, 200, { registered: true });
    }
    return send(res, 404, { error: "not found" });
  } catch (error) {
    if (error instanceof HttpError) return send(res, error.status, { error: error.message });
    if (error instanceof SignatureError) return send(res, 403, { error: error.message });
    if (error instanceof DecisionError || error instanceof UpdateRefused) return send(res, 409, { error: error.message });
    if (error instanceof ConfigError || error instanceof RegistryError || error instanceof IssueRefError || error instanceof RoleError) return send(res, 400, { error: error.message.replace(/^[^:]*config: /, "") });
    throw error;
  }
}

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

export function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

/**
 * Serves the built web app: index.html for each of its routes, and the files
 * Vite wrote. File names are checked against a strict pattern, so a request
 * never reaches outside the app's folder.
 */
export async function serveApp(res: ServerResponse, path: string, uiDir: string, routes: ReadonlySet<string> = APP_ROUTES): Promise<void> {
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
    "Content-Type": type,
    ...(immutable ? { "Cache-Control": "public, max-age=31536000, immutable" } : {}),
  });
  res.end(body);
}

export function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { ...SECURITY_HEADERS, Location: location });
  res.end();
}
