import type { Runner } from "../exec.js";
import { parseServeStatus, type ServeStatus } from "./serve.js";

/** The Tailscale CLI: on PATH, or inside the Mac app. */
export const TAILSCALE_CANDIDATES = ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];

export class TailscaleError extends Error {}

export interface TailscaleSelf {
  /** This machine's Tailscale IPv4 address. */
  readonly ipv4: string;
  /** Its MagicDNS name, without the trailing dot; empty when MagicDNS is off. */
  readonly dnsName: string;
  /** The login this machine is signed in to Tailscale as. */
  readonly login: string;
}

export interface Peer {
  readonly login: string;
  /** A tagged node (a server, not a person's device) has no user behind it. */
  readonly tagged: boolean;
}

/** Talks to the local Tailscale daemon through its CLI. */
export class Tailscale {
  private binary: string | undefined;

  constructor(private readonly run: Runner) {}

  /** `closeStdin`: a change that would prompt (it should never) reads end-of-file and fails instead of waiting. */
  private async exec(args: readonly string[], timeoutMs: number, closeStdin = false): Promise<string> {
    const tried = this.binary !== undefined ? [this.binary] : TAILSCALE_CANDIDATES;
    let last = "";
    for (const program of tried) {
      const result = await this.run(program, args, { timeoutMs, ...(closeStdin ? { input: "" } : {}) });
      if (result.code === 127) {
        last = `${program}: not found`;
        continue;
      }
      if (result.code !== 0) throw new TailscaleError(`tailscale ${args[0] ?? ""} failed: ${(result.stderr || result.stdout).trim() || `exit ${result.code}`}`);
      this.binary = program;
      return result.stdout;
    }
    throw new TailscaleError(`the Tailscale CLI was not found (${last}); install Tailscale and sign in`);
  }

  async self(): Promise<TailscaleSelf> {
    const status = JSON.parse(await this.exec(["status", "--json"], 10_000)) as {
      BackendState?: string;
      Self?: { TailscaleIPs?: string[]; DNSName?: string; UserID?: number };
      User?: Record<string, { LoginName?: string }>;
    };
    if (status.BackendState !== "Running") throw new TailscaleError(`Tailscale is ${status.BackendState ?? "not running"}; start it and sign in`);
    const ipv4 = (status.Self?.TailscaleIPs ?? []).find((ip) => isTailnetAddress(ip) && !ip.includes(":"));
    if (ipv4 === undefined) throw new TailscaleError("this machine has no Tailscale IPv4 address");
    const login = status.User?.[String(status.Self?.UserID ?? "")]?.LoginName ?? "";
    return { ipv4, dnsName: (status.Self?.DNSName ?? "").replace(/\.$/, "").toLowerCase(), login };
  }

  /** Who is behind a tailnet address; fails when Tailscale does not know it. */
  async whois(ip: string): Promise<Peer> {
    const info = JSON.parse(await this.exec(["whois", "--json", ip], 2_000)) as {
      UserProfile?: { LoginName?: string };
      Node?: { Tags?: string[] };
    };
    return { login: info.UserProfile?.LoginName ?? "", tagged: (info.Node?.Tags ?? []).length > 0 };
  }

  /** The node's whole serve config: read before every change, so nothing of the owner's is overwritten. */
  async serveStatus(): Promise<ServeStatus> {
    return parseServeStatus(await this.exec(["serve", "status", "--json"], 10_000));
  }

  /**
   * Adds one HTTPS route for `/` on `port` to `backend`, in the background.
   * Only ever called for a port the serve config showed free: Klyro never
   * replaces a route, never resets the config, and never turns on funnel.
   */
  async serveAdd(port: number, backend: string): Promise<void> {
    await this.exec(["serve", "--bg", `--https=${port}`, backend], 30_000, true);
  }

  /** Removes the `/` route on `port`; called only when it is exactly the route Klyro added. */
  async serveRemove(port: number): Promise<void> {
    await this.exec(["serve", `--https=${port}`, "off"], 30_000, true);
  }
}

/** 100.64.0.0/10 (Tailscale's IPv4 range) or fd7a:115c:a1e0::/48 (its IPv6 range). */
export function isTailnetAddress(address: string): boolean {
  const ip = address.toLowerCase().replace(/^::ffff:/, "");
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (v4 !== null) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 100 && b >= 64 && b <= 127;
  }
  return ip.startsWith("fd7a:115c:a1e0:");
}
