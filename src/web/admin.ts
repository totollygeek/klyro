import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { configSchema, getConfigValue, type KlyroConfig, loadConfig, type RawConfig } from "../config.js";
import type { PasskeyStore } from "../decisions/passkey.js";
import type { EnrollmentStore, RemoteKeyStore } from "../decisions/remote-keys.js";
import type { FrictionEntry } from "../friction.js";
import { ensurePrivateDir, writeFileAtomic } from "../fsutil.js";
import { type RemoteAdminDeps, remoteOff, remoteSetup, remoteState } from "../remote/admin.js";
import { reportsDir } from "../scorecard.js";
import type { TriageRun } from "../triage-cost.js";
import {
  type ActionResult,
  type ConfigField,
  type ConfigFieldType,
  type ConfigView,
  configChangeSigned,
  type FrictionRow,
  HEALTH_COMMANDS,
  type HealthAction,
  type HealthCheck,
  type HealthView,
  type ImproveView,
  type JobsRun,
  type PasskeyStatus,
  type RemoteView,
} from "./shared-admin.js";
import { Refusal } from "../refusal.js";
import { LockTimeoutError, withLock } from "../lock.js";

/** The actions that run in this process and report their lines; install and uninstall run apart from it. */
export type InProcessAction = Exclude<HealthAction, "install" | "uninstall">;

export interface AdminDeps {
  readonly clock: Clock;
  readonly configFile: string;
  readonly stateDir: string;
  /** The doctor's checks, kept for a few minutes unless `refresh`. */
  readonly health: (refresh: boolean) => Promise<readonly HealthCheck[]>;
  /** What each in-process action runs: the same function its `klyro` command calls. */
  readonly actions: Readonly<Record<InProcessAction, () => Promise<readonly string[]>>>;
  /**
   * Starts `klyro <args>` apart from this server, its output appended to
   * `log`: installing or removing the jobs restarts or stops the inbox job
   * this server runs in.
   */
  readonly launch: (args: readonly string[], log: string) => Promise<void>;
  readonly friction: () => Promise<readonly FrictionEntry[]>;
  /** The triage's runs and its stop rule, as `klyro scorecard` reads them. */
  readonly triage: () => Promise<{ readonly runs: readonly TriageRun[]; readonly paused: boolean; readonly idleRuns: number }>;
  readonly remote: RemoteAdminDeps;
  readonly remoteKeys: Pick<RemoteKeyStore, "list" | "remove">;
  readonly enrollment: Pick<EnrollmentStore, "issue">;
  readonly passkeys: Pick<PasskeyStore, "read">;
}

const JOBS_DIR = "admin";
const JOBS_FILE = "jobs.json";
const JOBS_LOG = "jobs.log";
/** A second install or uninstall waits this long after the last one started. */
const JOBS_BUSY_MS = 2 * 60_000;
const JOBS_LOCK = "jobs.lock";
const FRICTION_SHOWN = 200;
const SCORECARD_MAX = 200_000;

/**
 * What the Health and Improve pages and the admin sections of Settings read
 * and do. Every action calls the code its `klyro` command calls; this class
 * only gathers what the pages show. Signatures are checked by the server
 * before it calls a method that needs one.
 */
export class AdminService {
  constructor(private readonly deps: AdminDeps) {}

  async health(refresh: boolean): Promise<HealthView> {
    const checks = await this.deps.health(refresh);
    const { registered } = await this.passkey();
    return { at: new Date(this.deps.clock.now()).toISOString(), checks, passkey: registered };
  }

  /** Runs one Health action; a failure is reported in its lines, not thrown. */
  async run(action: HealthAction): Promise<ActionResult> {
    const command = HEALTH_COMMANDS[action];
    if (action === "install" || action === "uninstall") {
      const dir = join(this.deps.stateDir, JOBS_DIR);
      const log = join(dir, JOBS_LOG);
      const busy = (started: string): ActionResult => ({ command, ok: false, lines: [`\`${started}\` started less than ${JOBS_BUSY_MS / 60_000} minutes ago; wait for it, or read ${log}.`] });
      // The check and the record are one step under a lock, so two clicks cannot both start a run.
      let failed: ActionResult | undefined;
      try {
        failed = await withLock(join(dir, JOBS_LOCK), { clock: this.deps.clock, waitMs: 0 }, async () => {
          const last = await this.jobs();
          const since = last === undefined ? Infinity : this.deps.clock.now() - Date.parse(last.startedAt);
          if (since >= 0 && since < JOBS_BUSY_MS) return busy(last?.command ?? command);
          await ensurePrivateDir(dir);
          await writeFile(log, "", { mode: 0o600 });
          const jobs = join(dir, JOBS_FILE);
          await writeFileAtomic(jobs, `${JSON.stringify({ command, startedAt: new Date(this.deps.clock.now()).toISOString() })}\n`);
          try {
            await this.deps.launch([action], log);
          } catch (error) {
            await rm(jobs, { force: true });
            return { command, ok: false, lines: [`\`${command}\` did not start: ${(error as Error).message}`] };
          }
          return undefined;
        });
      } catch (error) {
        if (error instanceof LockTimeoutError) return busy(command);
        throw error;
      }
      if (failed !== undefined) return failed;
      const note = action === "install" ? "the page reloads once the inbox job is back" : "the inbox job stops too, so this page stops answering until you install the jobs again";
      return {
        command,
        ok: true,
        started: true,
        lines: [`Started \`${command}\`; ${note}.`, `Its output goes to ${log}. If this page does not come back, run \`klyro install\` in a terminal.`],
      };
    }
    try {
      return { command, ok: true, lines: [...(await this.deps.actions[action]())] };
    } catch (error) {
      return { command, ok: false, lines: [(error as Error).message] };
    }
  }

  /** The last `klyro install` or `uninstall` the page started, and its output. */
  async jobs(): Promise<JobsRun | undefined> {
    const dir = join(this.deps.stateDir, JOBS_DIR);
    const started = await readFile(join(dir, JOBS_FILE), "utf8").then(
      (text) => z.strictObject({ command: z.string(), startedAt: z.string() }).parse(JSON.parse(text)),
      () => undefined,
    );
    if (started === undefined) return undefined;
    const text = await readFile(join(dir, JOBS_LOG), "utf8").catch(() => "");
    return { ...started, lines: text.split("\n").filter((l) => l !== "").slice(-200) };
  }

  async improve(): Promise<ImproveView> {
    const [{ config }, entries, triage] = await Promise.all([loadConfig(this.deps.configFile), this.deps.friction(), this.deps.triage()]);
    const handledBy = new Map<string, FrictionEntry>();
    for (const e of entries) if (e.handles !== undefined) handledBy.set(e.handles, e);
    const own = entries.filter((e) => e.handles === undefined);
    const friction: FrictionRow[] = own
      .slice(-FRICTION_SHOWN)
      .reverse()
      .map((e) => {
        const h = handledBy.get(e.id);
        return {
          id: e.id,
          at: e.at,
          session: e.session,
          what: e.what,
          workaround: e.workaround,
          cause: e.cause,
          status: e.status,
          detail: e.detail,
          ...(h !== undefined ? { handled: { outcome: h.status, detail: h.detail, at: h.at, by: h.session } } : {}),
        };
      });
    const pending = own.filter((e) => e.status !== "expected" && !handledBy.has(e.id)).length;
    const scorecard = await this.newestScorecard();
    return {
      enabled: config.selfImprovement.enabled,
      friction,
      pending,
      runs: [...triage.runs].reverse().map((r) => ({
        startedAt: new Date(r.startedAt).toISOString(),
        pending: r.pending,
        handled: r.handled,
        acted: r.acted,
        ...(r.usage !== undefined ? { usage: r.usage } : {}),
      })),
      triage: { paused: triage.paused, idleRuns: triage.idleRuns, stopAfter: config.selfImprovement.triageStopAfter },
      ...(scorecard !== undefined ? { scorecard } : {}),
    };
  }

  private async newestScorecard(): Promise<{ file: string; text: string } | undefined> {
    const dir = reportsDir(this.deps.stateDir);
    const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => /^scorecard-\d{4}-\d{2}-\d{2}\.md$/.test(n)).sort();
    const newest = names.at(-1);
    if (newest === undefined) return undefined;
    const text = await readFile(join(dir, newest), "utf8").catch(() => undefined);
    return text === undefined ? undefined : { file: join(dir, newest), text: text.slice(0, SCORECARD_MAX) };
  }

  async config(passkey: boolean): Promise<ConfigView> {
    const { config, raw } = await loadConfig(this.deps.configFile);
    return { configFile: this.deps.configFile, stateDir: this.deps.stateDir, fields: configFields(config, raw), passkey };
  }

  async passkey(): Promise<PasskeyStatus> {
    const key = await this.deps.passkeys.read();
    return key === undefined ? { registered: false } : { registered: true, registeredAt: key.registeredAt };
  }

  async remote(localUrl: string): Promise<RemoteView> {
    const [state, keys, passkey] = await Promise.all([remoteState(this.deps.remote), this.deps.remoteKeys.list(), this.passkey()]);
    return {
      enabled: state.enabled,
      login: state.login,
      localUrl,
      ...(state.origin !== undefined ? { remoteUrl: `${state.origin}/decisions` } : {}),
      ...(state.route !== undefined ? { route: state.route } : {}),
      httpsPort: state.httpsPort,
      keys: keys.map((k) => ({ id: k.id, label: k.label, origin: k.origin, registeredAt: k.registeredAt })),
      passkey,
    };
  }

  remoteSetup(httpsPort: number | undefined): Promise<string[]> {
    return remoteSetup(this.deps.remote, httpsPort !== undefined ? { httpsPort } : {}, "page");
  }

  remoteOff(): Promise<string[]> {
    return remoteOff(this.deps.remote, "page");
  }

  /** A one-time code for one device's passkey; shown once, only its hash is kept. */
  async enroll(): Promise<{ code: string; expires: string; url: string }> {
    const state = await remoteState(this.deps.remote);
    if (!state.enabled || state.origin === undefined) throw new Refusal("remote access is off; set it up first");
    const { code, expires } = await this.deps.enrollment.issue();
    return { code, expires: new Date(expires).toISOString(), url: `${state.origin}/decisions` };
  }

  async removeRemoteKey(id: string): Promise<string[]> {
    const removed = await this.deps.remoteKeys.remove(id);
    if (removed === undefined) throw new Refusal(`no remote passkey matches ${id}`);
    return [`Removed ${removed.label} (${removed.id.slice(0, 12)}).`];
  }
}

type JsonSchema = {
  type?: string;
  anyOf?: JsonSchema[];
  enum?: unknown[];
  const?: unknown;
  properties?: Record<string, JsonSchema>;
  additionalProperties?: JsonSchema | boolean;
  items?: JsonSchema;
  minimum?: number;
  maximum?: number;
  default?: unknown;
};

/** Keys edited in another section, shown read-only here. */
const ELSEWHERE: Readonly<Record<string, string>> = { "sessions.agents": "Set each helper agent's model in the Roles section." };

/**
 * Every setting in the config schema, in the schema's order and groups, with
 * the type, choices and range the schema allows: the All settings section
 * builds its inputs from these, so a new setting shows up without page work.
 */
export function configFields(config: KlyroConfig, raw: RawConfig): ConfigField[] {
  const root = z.toJSONSchema(configSchema, { io: "input", unrepresentable: "any" }) as JsonSchema;
  const fields: ConfigField[] = [];
  const walk = (schema: JsonSchema, path: readonly string[]) => {
    for (const [name, child] of Object.entries(schema.properties ?? {})) {
      const keyPath = [...path, name];
      const key = keyPath.join(".");
      if (key === "version") continue;
      const nested = child.type === "object" && child.properties !== undefined && ELSEWHERE[key] === undefined;
      if (nested) {
        walk(child, keyPath);
        continue;
      }
      fields.push(field(key, keyPath, child, config, raw));
    }
  };
  walk(root, []);
  return fields;
}

function field(key: string, path: readonly string[], schema: JsonSchema, config: KlyroConfig, raw: RawConfig): ConfigField {
  const options = schema.anyOf ?? [schema];
  const nullable = options.some((o) => o.type === "null");
  const main = options.find((o) => o.type !== "null") ?? schema;
  let type: ConfigFieldType;
  let choices: readonly string[] | undefined;
  if (main.enum !== undefined) {
    type = "enum";
    choices = main.enum.map(String);
  } else if (main.type === "boolean") type = "boolean";
  else if (main.type === "integer") type = "integer";
  else if (main.type === "number") type = "number";
  else if (main.type === "string") type = "string";
  else if (main.type === "array") {
    type = "list";
    if (main.items?.enum !== undefined) choices = main.items.enum.map(String);
  } else type = "object";
  const readOnly = ELSEWHERE[key];
  return {
    key,
    group: path.length === 1 ? "general" : (path[0] ?? "general"),
    type,
    nullable,
    ...(choices !== undefined ? { choices } : {}),
    ...(main.minimum !== undefined ? { min: main.minimum } : {}),
    ...(main.maximum !== undefined ? { max: main.maximum } : {}),
    value: JSON.stringify(getConfigValue(config, key)),
    // The time zone's default is the machine's own, so it is not one value to show.
    ...(schema.default !== undefined && key !== "timeZone" ? { default: JSON.stringify(schema.default) } : {}),
    set: isSet(raw, path),
    signed: configChangeSigned(key),
    ...(readOnly !== undefined ? { readOnly } : {}),
  };
}

function isSet(raw: RawConfig, path: readonly string[]): boolean {
  let node: unknown = raw;
  for (const key of path) {
    if (typeof node !== "object" || node === null || Array.isArray(node) || !Object.hasOwn(node, key)) return false;
    node = (node as Record<string, unknown>)[key];
  }
  return true;
}
