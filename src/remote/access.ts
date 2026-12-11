import type { RunningRemoteServer } from "../web/remote.js";
import type { ServeRecord } from "./serve.js";

export const REBIND_EVERY_MS = 30_000;

/** The `remote` settings, read again on every check. */
export interface RemoteSettings {
  readonly enabled: boolean;
  readonly login: string | null;
  readonly port: number;
  readonly httpsPort: number;
}

/**
 * Keeps the remote listener in line with the `remote` settings and the route
 * `klyro remote setup` added to tailscale serve: started once remote access
 * is on and the route is recorded, moved when the name, port or login
 * changes, and stopped when remote access is turned off or the route is
 * forgotten.
 */
export class RemoteAccess {
  private running: { readonly server: RunningRemoteServer; readonly key: string } | undefined;
  private lastProblem: string | undefined;

  constructor(
    private readonly deps: {
      readonly settings: () => Promise<RemoteSettings>;
      /** What `klyro remote setup` recorded; absent until it ran. */
      readonly record: () => Promise<ServeRecord | undefined>;
      readonly start: (record: ServeRecord, login: string) => Promise<RunningRemoteServer>;
      readonly log: (line: string) => void;
    },
  ) {}

  /** One check; the serve command runs it every REBIND_EVERY_MS. */
  async tick(): Promise<void> {
    let settings: RemoteSettings;
    let record: ServeRecord | undefined;
    try {
      settings = await this.deps.settings();
      record = await this.deps.record();
    } catch (error) {
      // A file being edited by hand: keep what runs, and say so once.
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
    if (record === undefined) {
      await this.stopServing();
      this.problem("remote access is on but has no HTTPS route yet; run `klyro remote setup`");
      return;
    }
    const key = `${record.host}|${record.port}|${record.backend}|${login.toLowerCase()}`;
    if (this.running?.key === key) return;
    await this.stopServing();
    try {
      const server = await this.deps.start(record, login);
      this.running = { server, key };
      this.lastProblem = undefined;
      this.deps.log(`Serving Klyro over Tailscale at ${server.url}`);
    } catch (error) {
      this.problem(`remote access could not start on ${record.backend}: ${(error as Error).message}`);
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
