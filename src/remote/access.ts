import type { RunningRemoteServer } from "../web/remote.js";
import type { Tailscale, TailscaleSelf } from "./tailscale.js";

export const REBIND_EVERY_MS = 30_000;

/** The `remote` settings, read again on every check. */
export interface RemoteSettings {
  readonly enabled: boolean;
  readonly login: string | null;
  readonly port: number;
}

/**
 * Keeps the remote listener in line with the `remote` settings and this
 * machine's current Tailscale address: started once remote access is on and
 * Tailscale is up, moved when the address, login or port changes, and stopped
 * when remote access is turned off or Tailscale goes down.
 */
export class RemoteAccess {
  private running: { readonly server: RunningRemoteServer; readonly key: string } | undefined;
  private lastProblem: string | undefined;

  constructor(
    private readonly deps: {
      readonly settings: () => Promise<RemoteSettings>;
      readonly tailscale: Pick<Tailscale, "self">;
      readonly start: (self: TailscaleSelf, settings: RemoteSettings & { readonly login: string }) => Promise<RunningRemoteServer>;
      readonly log: (line: string) => void;
    },
  ) {}

  /** One check; the serve command runs it every REBIND_EVERY_MS. */
  async tick(): Promise<void> {
    let settings: RemoteSettings;
    try {
      settings = await this.deps.settings();
    } catch (error) {
      // A config being edited by hand: keep what runs, and say so once.
      this.problem(`remote access keeps its last settings: ${(error as Error).message}`);
      return;
    }
    const login = settings.login;
    if (!settings.enabled || login === null) {
      if (this.running !== undefined) this.deps.log("Remote access is off; stopped serving over Tailscale.");
      await this.stopServing();
      this.lastProblem = undefined;
      return;
    }
    let self: TailscaleSelf;
    try {
      self = await this.deps.tailscale.self();
    } catch (error) {
      await this.stopServing();
      this.problem(`remote access waits for Tailscale: ${(error as Error).message}`);
      return;
    }
    const key = `${self.ipv4}|${self.dnsName}|${login.toLowerCase()}|${settings.port}`;
    if (this.running?.key === key) return;
    await this.stopServing();
    try {
      const server = await this.deps.start(self, { ...settings, login });
      this.running = { server, key };
      this.lastProblem = undefined;
      this.deps.log(`Serving the inbox and sessions over Tailscale at ${server.url}`);
    } catch (error) {
      this.problem(`remote access could not start on ${self.ipv4}: ${(error as Error).message}`);
    }
  }

  async stop(): Promise<void> {
    await this.stopServing();
  }

  private async stopServing(): Promise<void> {
    const running = this.running;
    this.running = undefined;
    if (running !== undefined) await running.server.close();
  }

  /** Each problem is logged once, not every 30 seconds. */
  private problem(line: string): void {
    if (line === this.lastProblem) return;
    this.lastProblem = line;
    this.deps.log(line);
  }
}
