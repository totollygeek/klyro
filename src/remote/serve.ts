import { readFile, rm } from "node:fs/promises";
import { z } from "zod";
import { isNotFound, writeFileAtomic } from "../fsutil.js";

/**
 * Klyro's one route in `tailscale serve` (SPEC "Remote access"). The owner
 * may already serve or funnel other things from this machine, so Klyro reads
 * the serve config first, adds its route only on an HTTPS port nothing else
 * uses, records exactly what it added, and removes only that. It never resets
 * the config, never replaces a route, and never turns funnel on.
 *
 * Everything here is pure: it works on the JSON `tailscale serve status
 * --json` prints, so the rules are tested against fake configs.
 */

/** The HTTPS port Klyro tries first; a node's web-facing default. */
export const PREFERRED_HTTPS_PORT = 443;

const handlerSchema = z.looseObject({
  Proxy: z.string().optional(),
  Path: z.string().optional(),
  Text: z.string().optional(),
});

const tcpSchema = z.looseObject({
  HTTPS: z.boolean().optional(),
  HTTP: z.boolean().optional(),
  TCPForward: z.string().optional(),
  TerminateTLS: z.string().optional(),
});

interface ServeConfig {
  readonly TCP?: Record<string, z.infer<typeof tcpSchema> | null> | null | undefined;
  readonly Web?: Record<string, { readonly Handlers?: Record<string, z.infer<typeof handlerSchema> | null> | null | undefined } | null> | null | undefined;
  readonly AllowFunnel?: Record<string, boolean> | null | undefined;
  readonly Foreground?: Record<string, ServeConfig | null> | null | undefined;
}

const serveConfigSchema: z.ZodType<ServeConfig> = z.lazy(() =>
  z.looseObject({
    TCP: z.record(z.string(), tcpSchema.nullable()).nullish(),
    Web: z.record(z.string(), z.looseObject({ Handlers: z.record(z.string(), handlerSchema.nullable()).nullish() }).nullable()).nullish(),
    AllowFunnel: z.record(z.string(), z.boolean()).nullish(),
    Foreground: z.record(z.string(), serveConfigSchema.nullable()).nullish(),
  }),
);

export type ServeStatus = ServeConfig;

export class ServeConfigError extends Error {}

/** Parses `tailscale serve status --json`; an empty config prints `{}`. */
export function parseServeStatus(text: string): ServeStatus {
  const trimmed = text.trim();
  if (trimmed === "") return {};
  let json: unknown;
  try {
    json = JSON.parse(trimmed);
  } catch {
    throw new ServeConfigError("`tailscale serve status --json` did not print JSON");
  }
  const parsed = serveConfigSchema.safeParse(json);
  if (!parsed.success) throw new ServeConfigError(`unexpected \`tailscale serve status --json\`: ${parsed.error.issues[0]?.message ?? "unreadable"}`);
  return parsed.data;
}

/** What Klyro added to the serve config, in `<state>/remote-serve.json`. */
const recordSchema = z.strictObject({
  /** This machine's MagicDNS name, e.g. mac.tail1234.ts.net. */
  host: z.string().min(1),
  /** The HTTPS port on the tailnet. */
  port: z.number().int().min(1).max(65535),
  /** Where tailscale serve sends requests: Klyro's loopback listener. */
  backend: z.string().regex(/^http:\/\/127\.0\.0\.1:\d{1,5}$/),
  /** True when an identical route was already there: Klyro uses it but never removes it. */
  adopted: z.boolean(),
  addedAt: z.iso.datetime(),
});
export type ServeRecord = z.infer<typeof recordSchema>;

export class ServeRecordStore {
  constructor(readonly file: string) {}

  async read(): Promise<ServeRecord | undefined> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
    return recordSchema.parse(JSON.parse(text));
  }

  async save(record: ServeRecord): Promise<void> {
    await writeFileAtomic(this.file, `${JSON.stringify(recordSchema.parse(record), null, 2)}\n`);
  }

  async remove(): Promise<void> {
    await rm(this.file, { force: true });
  }
}

/** The address a phone opens: the port is left out for 443. */
export function serveOrigin(host: string, port: number): string {
  return port === 443 ? `https://${host}` : `https://${host}:${port}`;
}

export function backendUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}

/** Ports some part of the config already uses, each with what uses it. */
export function portsInUse(config: ServeStatus): Map<number, string[]> {
  const used = new Map<number, string[]>();
  const add = (port: number, what: string) => {
    if (!Number.isInteger(port)) return;
    used.set(port, [...(used.get(port) ?? []), what]);
  };
  const walk = (c: ServeStatus, where: string) => {
    for (const [port, handler] of Object.entries(c.TCP ?? {})) {
      const kind = handler?.TCPForward !== undefined ? `TCP forward to ${handler.TCPForward}` : handler?.HTTPS ? "HTTPS" : handler?.HTTP ? "HTTP" : "a TCP handler";
      add(Number(port), `${kind}${where}`);
    }
    for (const [hostPort, web] of Object.entries(c.Web ?? {})) {
      const paths = Object.entries(web?.Handlers ?? {}).map(([path, h]) => `${path} → ${h?.Proxy ?? h?.Path ?? (h?.Text !== undefined ? "text" : "?")}`);
      add(portOf(hostPort), `${paths.length > 0 ? paths.join(", ") : "a web handler"}${where}`);
    }
    for (const [hostPort, on] of Object.entries(c.AllowFunnel ?? {})) if (on) add(portOf(hostPort), `funnel is on${where}`);
    for (const [session, fg] of Object.entries(c.Foreground ?? {})) if (fg !== null) walk(fg, ` (a foreground \`tailscale serve\`, session ${session})`);
  };
  walk(config, "");
  return used;
}

function portOf(hostPort: string): number {
  const match = /:(\d{1,5})$/.exec(hostPort);
  return match === null ? Number.NaN : Number(match[1]);
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/**
 * True only when `port` serves exactly Klyro's route and nothing else: HTTPS
 * on the port, one web handler for `/` on this host proxying to `backend`,
 * no funnel, and no foreground serve on it.
 */
export function isKlyroRoute(config: ServeStatus, port: number, host: string, backend: string): boolean {
  const tcp = config.TCP?.[String(port)];
  if (tcp === undefined || tcp === null || tcp.HTTPS !== true || tcp.HTTP === true || tcp.TCPForward !== undefined || tcp.TerminateTLS !== undefined) return false;
  const webKeys = Object.keys(config.Web ?? {}).filter((k) => portOf(k) === port);
  if (webKeys.length !== 1 || webKeys[0]?.toLowerCase() !== `${host.toLowerCase()}:${port}`) return false;
  const handlers = Object.entries(config.Web?.[webKeys[0]]?.Handlers ?? {});
  if (handlers.length !== 1) return false;
  const [path, handler] = handlers[0] ?? ["", null];
  if (path !== "/" || handler?.Proxy === undefined || handler.Path !== undefined || handler.Text !== undefined) return false;
  if (trimSlash(handler.Proxy) !== trimSlash(backend)) return false;
  if (Object.entries(config.AllowFunnel ?? {}).some(([k, on]) => on && portOf(k) === port)) return false;
  const foreground = Object.values(config.Foreground ?? {}).filter((fg): fg is ServeStatus => fg !== null);
  return !foreground.some((fg) => portsInUse(fg).has(port));
}

export type ServePlan =
  | { readonly action: "keep"; readonly port: number; readonly adopted: boolean }
  | { readonly action: "add"; readonly port: number }
  | { readonly action: "refuse"; readonly reason: string };

export interface ServePlanInput {
  readonly host: string;
  readonly backend: string;
  /** Ports to try in order: 443 then `remote.httpsPort`, or just the one the owner named. */
  readonly ports: readonly number[];
  readonly record?: ServeRecord;
}

/** Decides where Klyro's route goes, without touching anything. */
export function planServe(status: ServeStatus, input: ServePlanInput): ServePlan {
  const { host, backend, record } = input;
  if (record !== undefined && record.host === host && record.backend === backend && isKlyroRoute(status, record.port, host, backend)) {
    return { action: "keep", port: record.port, adopted: record.adopted };
  }
  const used = portsInUse(status);
  const taken: string[] = [];
  for (const port of input.ports) {
    if (isKlyroRoute(status, port, host, backend)) return { action: "keep", port, adopted: true };
    const users = used.get(port);
    if (users === undefined) return { action: "add", port };
    taken.push(`${port} (${users.join("; ")})`);
  }
  return {
    action: "refuse",
    reason:
      `tailscale serve already uses HTTPS port ${taken.join(" and ")} on this machine; Klyro changes nothing there. ` +
      "Pick a free port with `klyro remote setup --https-port <port>`.",
  };
}

export type RemovalPlan = { readonly action: "remove"; readonly port: number } | { readonly action: "forget"; readonly reason: string } | { readonly action: "leave"; readonly reason: string };

/** Decides what `klyro remote off` may take away: only the route Klyro added, as Klyro added it. */
export function planRemoval(config: ServeStatus, record: ServeRecord | undefined): RemovalPlan {
  if (record === undefined) return { action: "leave", reason: "Klyro added no tailscale serve route" };
  if (record.adopted) return { action: "forget", reason: `the route on port ${record.port} was there before Klyro; it stays` };
  if (isKlyroRoute(config, record.port, record.host, record.backend)) return { action: "remove", port: record.port };
  const users = portsInUse(config).get(record.port);
  if (users === undefined) return { action: "forget", reason: `Klyro's route on port ${record.port} is already gone` };
  return { action: "leave", reason: `port ${record.port} no longer serves only Klyro's route (${users.join("; ")}); it was left as it is` };
}

export type ServeHealth = { readonly ok: true; readonly detail: string } | { readonly ok: false; readonly detail: string };

/** For `klyro doctor`: is Klyro's route there, unchanged and pointing at Klyro? */
export function checkServe(config: ServeStatus, record: ServeRecord | undefined, host: string, backend: string): ServeHealth {
  if (record === undefined) return { ok: false, detail: "remote access is on but Klyro has no tailscale serve route; run `klyro remote setup`" };
  const origin = serveOrigin(record.host, record.port);
  const funnel = Object.entries(config.AllowFunnel ?? {}).some(([k, on]) => on && portOf(k) === record.port);
  if (funnel) return { ok: false, detail: `funnel is on for ${origin}: Klyro is reachable from the internet. Turn it off with \`tailscale funnel --https=${record.port} off\`` };
  if (host !== "" && record.host !== host) return { ok: false, detail: `the route was set up for ${record.host}, but this machine is now ${host}; run \`klyro remote setup\`` };
  if (record.backend !== backend) return { ok: false, detail: `the route points at ${record.backend}, but remote.port is now ${backend}; run \`klyro remote setup\`` };
  if (isKlyroRoute(config, record.port, record.host, record.backend)) return { ok: true, detail: `${origin} → ${record.backend}` };
  const users = portsInUse(config).get(record.port);
  if (users === undefined) return { ok: false, detail: `Klyro's route on ${origin} is missing; run \`klyro remote setup\`` };
  return { ok: false, detail: `${origin} was changed or points elsewhere (${users.join("; ")}); Klyro leaves it alone. Run \`klyro remote setup\` to pick a free port` };
}
