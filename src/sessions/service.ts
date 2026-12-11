import { createHash } from "node:crypto";
import { recordSent } from "../away.js";
import { realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Clock } from "../clock.js";
import type { KlyroConfig } from "../config.js";
import { additionsBlock, buildRolePlugin, checkAdditions, readAdditions, RoleError, sessionParams } from "../roles.js";
import { ensurePrivateDir, writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";
import { formatIssueRef, type IssueRef, parseIssueRef, sameIssue } from "../tickets/ref.js";
import {
  activityFile,
  deriveActivity,
  menuOptions,
  readActivity,
  type SessionActivity,
  screenChangedAt,
  transcriptMtime,
} from "./activity.js";
import type { Workspaces } from "./git.js";
import type { Role, SessionRecord, SessionRegistry } from "./registry.js";
import { buildSessionSettings, type SandboxSupport, settingsFile } from "./sandbox.js";
import type { Tmux, TmuxSession } from "./tmux.js";

/** The one triage session's tmux name. */
import { TRIAGE_SESSION } from "../triage-cost.js";
export { TRIAGE_SESSION };

export class SessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionError";
  }
}

export type SessionState = "running" | "needs-trust" | "needs-attention" | "exited" | "gone";

/**
 * Claude Code asks once per repo whether to trust a folder it has not seen,
 * and its default answer is "No, exit". Klyro never answers it: the owner
 * attaches and decides. Until then nothing is sent, so an Enter cannot pick
 * the default.
 */
const TRUST_PROMPT = /Yes, I trust this folder|Do you trust the files in this folder/;

/**
 * Any other Claude Code menu waiting for a choice (a tool permission, a
 * confirmation). An Enter from `send` would pick its default, which may
 * approve a tool call nobody read or end the session, so nothing is sent.
 */
const MENU_PROMPT = /Enter to confirm|Do you want to proceed|❯\s*\d+\.\s/;

/** States in which a worker holds a working slot. */
const LIVE: ReadonlySet<SessionState> = new Set(["running", "needs-trust", "needs-attention"]);

export interface SessionView {
  readonly record: SessionRecord;
  /**
   * running: the program is up; needs-trust: Claude Code waits for the owner
   * to trust the folder; needs-attention: another Claude Code menu waits for
   * a choice; exited: it ended and its screen is kept; gone: no tmux session.
   */
  readonly state: SessionState;
  readonly exitCode?: number;
  /**
   * What the session is doing, from its hook record and its transcript's age
   * (src/sessions/activity.ts). Set by `list`; only "working" means it works.
   */
  readonly activity?: SessionActivity;
}

/** What the service needs from tmux and git; tests pass fakes. */
export type TmuxHost = Pick<Tmux, "newSession" | "list" | "send" | "capture" | "kill" | "attachCommand"> & Partial<Pick<Tmux, "sendKey">>;
export type WorkspaceHost = Pick<Workspaces, "ensureWorktree" | "removeWorktree">;

export interface SessionServiceDeps {
  readonly tmux: TmuxHost;
  readonly workspaces: WorkspaceHost;
  readonly registry: SessionRegistry;
  readonly config: KlyroConfig;
  readonly stateDir: string;
  readonly clock: Clock;
  /** Klyro's plugin folder, passed as `--plugin-dir` when `sessions.plugin` is on. */
  readonly pluginDir?: string;
  /** The Node binary the plugin's hooks and `klyro` shim run with. */
  readonly node?: string;
  /** Wraps the session's command so the machine does not idle-sleep while it works (caffeinate on macOS, systemd-inhibit on Linux). */
  readonly keepAwake?: (argv: readonly string[]) => string[] | Promise<string[]>;
  /**
   * With it, and `sessions.sandbox.enabled` on, each session starts with
   * Klyro's own settings file (`--settings`): deny rules for credentials, and
   * for a worker the Bash sandbox (src/sessions/sandbox.ts).
   */
  readonly sandbox?: SandboxHost;
  /**
   * Runs once a worker is stopped, inside the sessions lock: the janitor's
   * cleanup of what the session left (its files, and its Docker resources
   * unless its worktree is kept). An error here never fails the stop.
   */
  readonly ended?: (record: SessionRecord, options: { readonly keepWorktree: boolean }) => Promise<void>;
  /**
   * With it, each session gets the owner's additions for its role, and loads
   * a generated plugin when a helper agent has a model or additions of the
   * owner's (src/roles.ts).
   */
  readonly roles?: RolesHost;
}

export interface RolesHost {
  /** Holds `prompts/<role>.md`. */
  readonly configDir: string;
  /** The clone's dist/bin.js, which a generated plugin's hooks run. */
  readonly bin: string;
}

export interface SandboxHost {
  readonly configDir: string;
  /** Whether Claude Code's Bash sandbox can run on this machine; probed when a worker starts. */
  readonly support: () => Promise<SandboxSupport>;
}

export interface StartOptions {
  /** The first message. Without one, a short default points the session at its issue. */
  readonly prompt?: string;
  /** The track a worker's ticket belongs to, kept on its record so `klyro worker ask` knows whom to ask. */
  readonly track?: IssueRef;
}

export interface StopOptions {
  /** Keep the worker's worktree, so a later start picks up where it left off. */
  readonly keepWorktree?: boolean;
  /** Remove the worktree even with changes that are not committed. They are lost. */
  readonly force?: boolean;
}

/** Starts, lists, messages and stops Klyro's `claude` sessions under tmux. */
export class SessionService {
  constructor(private readonly deps: SessionServiceDeps) {}

  /**
   * tmux reserves `.` and `:` in targets, so names keep to a plain set. The
   * readable part can be the same for two issues (`a-b/c#1`, `a/b-c#1`), so
   * a short hash of the issue keeps each name to one issue.
   */
  static nameFor(role: Role, ref: IssueRef): string {
    const key = formatIssueRef(ref).toLowerCase();
    const slug = `${ref.owner}-${ref.repo}-${ref.number}`.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
    const hash = createHash("sha256").update(key).digest("hex").slice(0, 6);
    return `klyro-${role}-${slug}-${hash}`;
  }

  /** One start or stop at a time across every klyro process. */
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(join(this.deps.stateDir, "sessions.lock"), { clock: this.deps.clock }, fn);
  }

  /** Starts the worker for a ticket in the ticket's own worktree. */
  startWorker(ref: IssueRef, options: StartOptions = {}): Promise<SessionView> {
    return this.locked(() => this.startWorkerLocked(ref, options));
  }

  private async startWorkerLocked(ref: IssueRef, options: StartOptions): Promise<SessionView> {
    const name = SessionService.nameFor("worker", ref);
    await this.refuseIfRunning(name);
    const working = (await this.list()).filter((v) => v.record.role === "worker" && LIVE.has(v.state)).length;
    const limit = this.deps.config.maxWorkingSessions;
    if (working >= limit) {
      throw new SessionError(
        `${working} workers are running, the most maxWorkingSessions allows (${limit}); stop one or raise the limit`,
      );
    }
    // Before the worktree: a worker refused for a missing sandbox leaves nothing behind.
    const settings = await this.writeSettings(name, "worker");
    const worktree = await this.deps.workspaces.ensureWorktree(ref);
    const prompt =
      options.prompt ??
      `You are the Klyro worker for ${formatIssueRef(ref)}. Load the klyro:worker skill and follow it to deliver this ticket as one pull request from branch ${worktree.branch}.`;
    return this.launch({
      name,
      role: "worker",
      ref: formatIssueRef(ref),
      cwd: worktree.path,
      worktree,
      prompt,
      settings,
      ...(options.track !== undefined ? { track: formatIssueRef(options.track) } : {}),
    });
  }

  /** Starts the manager for a track, in its own folder under the state directory. */
  startManager(ref: IssueRef, options: StartOptions = {}): Promise<SessionView> {
    return this.locked(() => this.startManagerLocked(ref, options));
  }

  private async startManagerLocked(ref: IssueRef, options: StartOptions): Promise<SessionView> {
    const name = SessionService.nameFor("manager", ref);
    await this.refuseIfRunning(name);
    const cwd = join(this.deps.stateDir, "managers", ref.owner.toLowerCase(), ref.repo.toLowerCase(), String(ref.number));
    await ensurePrivateDir(cwd);
    const prompt =
      options.prompt ??
      `You are the Klyro manager for the track ${formatIssueRef(ref)}. Load the klyro:manager skill and follow it.`;
    return this.launch({ name, role: "manager", ref: formatIssueRef(ref), cwd, prompt });
  }

  /** Starts the daily friction triage, in its own folder under the state directory. */
  startTriage(prompt: string): Promise<SessionView> {
    return this.locked(async () => {
      const name = TRIAGE_SESSION;
      await this.refuseIfRunning(name);
      const cwd = join(this.deps.stateDir, "triage");
      await ensurePrivateDir(cwd);
      return this.launch({ name, role: "triage", ref: "friction", cwd, prompt });
    });
  }

  /** Every session Klyro started, with what tmux says about it. */
  async list(): Promise<SessionView[]> {
    const [records, live] = await Promise.all([this.deps.registry.list(), this.deps.tmux.list()]);
    const byName = new Map(live.map((s) => [s.name, s]));
    return Promise.all(records.map((record) => this.withScreen(view(record, byName.get(record.name)))));
  }

  /**
   * Reads a running session's screen once: a prompt at its bottom sets the
   * state, and whether it changed since the last look counts as a sign of life.
   * Then adds what the session is doing; anything that cannot be read counts as none.
   */
  private async withScreen(v: SessionView): Promise<SessionView> {
    const now = this.deps.clock.now();
    let state = v.state;
    let changedAt: number | undefined;
    if (v.state === "running") {
      const screen = await this.deps.tmux.capture(v.record.name).catch(() => undefined);
      if (screen !== undefined) {
        state = screenState(screen);
        changedAt = await screenChangedAt(this.deps.stateDir, v.record.name, screen, now).catch(() => undefined);
      }
    }
    const record = await readActivity(this.deps.stateDir, v.record.name).catch(() => undefined);
    const mtime = await transcriptMtime(record?.transcriptPath);
    const activity = deriveActivity({
      tmux: state,
      ...(record !== undefined ? { record } : {}),
      ...(mtime !== undefined ? { transcriptMtime: mtime } : {}),
      ...(changedAt !== undefined ? { screenChangedAt: changedAt } : {}),
      startedAt: Date.parse(v.record.startedAt),
      now,
    });
    return { ...v, state, activity };
  }

  /** Finds a session by its name, or by the ticket or track it runs. */
  async find(nameOrRef: string): Promise<SessionView> {
    const all = await this.list();
    const byName = all.find((v) => v.record.name === nameOrRef);
    if (byName !== undefined) return byName;
    let ref: IssueRef | undefined;
    try {
      ref = parseIssueRef(nameOrRef);
    } catch {
      ref = undefined;
    }
    const matches = ref === undefined ? [] : all.filter((v) => v.record.role !== "triage" && sameIssue(parseIssueRef(v.record.ref), ref));
    if (matches.length === 1 && matches[0] !== undefined) return matches[0];
    if (matches.length > 1) {
      throw new SessionError(`${nameOrRef} has several sessions: ${matches.map((m) => m.record.name).join(", ")}; name one`);
    }
    throw new SessionError(`no Klyro session is named or runs ${nameOrRef}; \`klyro session list\` shows them`);
  }

  async send(nameOrRef: string, text: string): Promise<SessionView> {
    if (text.trim() === "") throw new SessionError("the message is empty");
    const session = await this.find(nameOrRef);
    if (session.state === "needs-trust") {
      throw new SessionError(
        `${session.record.name} waits for you to trust its folder; \`klyro session attach ${session.record.name}\` and answer Claude Code's prompt first`,
      );
    }
    if (session.state === "needs-attention") {
      throw new SessionError(
        `${session.record.name} shows a Claude Code menu waiting for a choice; \`klyro session attach ${session.record.name}\` and answer it first`,
      );
    }
    if (session.state !== "running") throw new SessionError(`${session.record.name} is ${session.state}; start it again first`);
    await recordSent(this.deps.stateDir, session.record.name, text);
    await this.deps.tmux.send(session.record.name, text);
    return session;
  }

  /**
   * Picks option `option` of the Claude Code menu a session shows, such as a
   * tool permission prompt. It works only while the screen shows a menu that
   * lists that option (never the folder-trust prompt, which is the owner's),
   * and presses that one digit key, nothing else.
   */
  async choose(nameOrRef: string, option: number): Promise<SessionView> {
    if (!Number.isInteger(option) || option < 1 || option > 9) throw new SessionError("the option is a number from 1 to 9, as the menu shows it");
    if (this.deps.tmux.sendKey === undefined) throw new SessionError("this tmux host cannot send a key");
    const session = await this.find(nameOrRef);
    if (session.state === "exited" || session.state === "gone") throw new SessionError(`${session.record.name} is ${session.state}`);
    // One read decides, right before the key: the menu shown now, not the one `find` saw.
    const screen = await this.deps.tmux.capture(session.record.name);
    const state = screenState(screen);
    if (state === "needs-trust") {
      throw new SessionError(`${session.record.name} waits for the owner to trust its folder; only the owner answers that`);
    }
    const options = state === "needs-attention" ? menuOptions(screen) : [];
    if (options.length === 0) throw new SessionError(`${session.record.name} shows no menu that waits for a choice`);
    if (!options.includes(option)) {
      throw new SessionError(`${session.record.name}'s menu has no option ${option}; read it with \`klyro session peek ${session.record.name}\``);
    }
    await this.deps.tmux.sendKey(session.record.name, String(option));
    return session;
  }

  async capture(nameOrRef: string, lines?: number): Promise<string> {
    const session = await this.find(nameOrRef);
    if (session.state === "gone") throw new SessionError(`${session.record.name} has no tmux session left to read`);
    return this.deps.tmux.capture(session.record.name, lines);
  }

  /**
   * Ends a session and forgets it. A worker's worktree is removed unless
   * `keepWorktree` is set; git refuses when it has changes that are not
   * committed, and then the session is still ended but stays listed, so
   * nothing is lost and stopping again with `force` or `keepWorktree` finishes.
   */
  stop(nameOrRef: string, options: StopOptions = {}): Promise<SessionView> {
    return this.locked(() => this.stopLocked(nameOrRef, options));
  }

  private async stopLocked(nameOrRef: string, options: StopOptions): Promise<SessionView> {
    const session = await this.find(nameOrRef);
    await this.deps.tmux.kill(session.record.name);
    const { worktree } = session.record;
    if (worktree !== undefined && options.keepWorktree !== true) {
      await this.deps.workspaces.removeWorktree(worktree, options.force === true);
    }
    await this.deps.registry.remove(session.record.name);
    // A later session of this name starts with no activity record.
    try {
      await rm(dirname(activityFile(this.deps.stateDir, session.record.name)), { recursive: true, force: true });
    } catch {
      // A leftover record is older than the next start, so it does not count.
    }
    if (session.record.role === "worker") {
      await this.deps.ended?.(session.record, { keepWorktree: options.keepWorktree === true }).catch(() => undefined);
    }
    return session;
  }

  attachCommand(name: string): readonly string[] {
    return this.deps.tmux.attachCommand(name);
  }

  private writeSettings(name: string, role: Role): Promise<string | undefined> {
    return sessionSettings(this.deps, name, role);
  }

  /** The owner's additions for a session role, checked again: the file may have been edited by hand. */
  private async additions(role: Role): Promise<string> {
    if (this.deps.roles === undefined) return "";
    try {
      return checkAdditions(await readAdditions(this.deps.roles.configDir, role));
    } catch (error) {
      if (!(error instanceof RoleError)) throw error;
      throw new SessionError(`the owner's additions for ${role} are not valid (${error.message}); fix them with \`klyro role prompt ${role}\``);
    }
  }

  /** The plugin folder to load: the shipped one, or a generated copy with the owner's agent settings. */
  private async plugin(): Promise<string | undefined> {
    const { pluginDir, roles } = this.deps;
    if (pluginDir === undefined || roles === undefined) return pluginDir;
    const inUse = (await this.deps.registry.list()).flatMap((r) => (r.plugin !== undefined ? [r.plugin] : []));
    try {
      return await buildRolePlugin({ pluginDir, stateDir: this.deps.stateDir, configDir: roles.configDir, config: this.deps.config, bin: roles.bin, inUse, now: this.deps.clock.now() });
    } catch (error) {
      if (error instanceof RoleError) throw new SessionError(error.message);
      throw error;
    }
  }

  private async refuseIfRunning(name: string): Promise<void> {
    const live = (await this.deps.tmux.list()).find((s) => s.name === name);
    if (live?.alive === true) throw new SessionError(`${name} is already running`);
    // An exited pane kept for reading would block a new session of that name.
    if (live !== undefined) await this.deps.tmux.kill(name);
  }

  private async launch(input: {
    name: string;
    role: Role;
    ref: string;
    cwd: string;
    worktree?: SessionRecord["worktree"];
    prompt: string;
    track?: string;
    /** Set when the caller wrote the settings already (a worker, before its worktree); undefined there means none. */
    settings?: string | undefined;
  }): Promise<SessionView> {
    const { sessions } = this.deps.config;
    // The triage session uses the manager's model and effort for what it leaves unset.
    const role = sessionParams(this.deps.config, input.role);
    const settings = "settings" in input ? input.settings : await this.writeSettings(input.name, input.role);
    const additions = await this.additions(input.role);
    const plugin = sessions.plugin ? await this.plugin() : undefined;
    const claude = [
      sessions.claude,
      "--name",
      input.name,
      ...(role.model !== null ? ["--model", role.model] : []),
      ...(role.effort !== null ? ["--effort", role.effort] : []),
      ...(sessions.permissionMode !== null ? ["--permission-mode", sessions.permissionMode] : []),
      ...(plugin !== undefined ? ["--plugin-dir", plugin] : []),
      ...(settings !== undefined ? ["--settings", settings] : []),
      ...(additions !== "" ? ["--append-system-prompt", additionsBlock(input.role, additions)] : []),
      // `--` ends the options, so a prompt that starts with `-` stays a prompt.
      "--",
      input.prompt,
    ];
    const command = this.deps.keepAwake !== undefined ? await this.deps.keepAwake(claude) : claude;
    const ref = input.ref;
    const record: SessionRecord = {
      name: input.name,
      role: input.role,
      ref,
      cwd: input.cwd,
      ...(input.worktree !== undefined ? { worktree: input.worktree } : {}),
      ...(input.track !== undefined ? { track: input.track } : {}),
      ...(plugin !== undefined && plugin !== this.deps.pluginDir ? { plugin } : {}),
      startedAt: new Date(this.deps.clock.now()).toISOString(),
    };
    // Recorded first: a session that starts is never left untracked.
    await this.deps.registry.put(record);
    // The first prompt is Klyro's, not the owner's: it must not end away mode.
    await recordSent(this.deps.stateDir, input.name, input.prompt);
    try {
      await this.deps.tmux.newSession({
        name: input.name,
        cwd: input.cwd,
        command,
        env: {
          KLYRO_SESSION: input.name,
          KLYRO_ROLE: input.role,
          KLYRO_REF: ref,
          // The folder the session started in; the guard keeps .env files outside it from the session.
          KLYRO_ROOT: input.cwd,
          ...(input.track !== undefined ? { KLYRO_TRACK: input.track } : {}),
          // A worker's `docker compose` runs as a project named for it, so the janitor can find what it made.
          ...(input.role === "worker" ? { COMPOSE_PROJECT_NAME: input.name } : {}),
          ...(this.deps.node !== undefined ? { KLYRO_NODE: this.deps.node } : {}),
        },
      });
    } catch (error) {
      // Forget the record only when no session of that name exists.
      const live = await this.deps.tmux.list().catch(() => []);
      if (!live.some((s) => s.name === input.name)) await this.deps.registry.remove(input.name);
      throw error;
    }
    return { record, state: "running" };
  }
}

/** What the bottom of a running session's screen says: a trust prompt, another menu, or neither. */
function screenState(screen: string): SessionState {
  const bottom = screen.trimEnd().split("\n").slice(-25).join("\n");
  if (TRUST_PROMPT.test(bottom)) return "needs-trust";
  if (MENU_PROMPT.test(bottom)) return "needs-attention";
  return "running";
}

/**
 * Writes the session's settings file and returns its path, or undefined when
 * Klyro adds no settings. A worker where the sandbox cannot run is refused,
 * unless `sessions.sandbox.whenUnavailable` is "guard-only".
 */
async function sessionSettings(deps: SessionServiceDeps, name: string, role: Role): Promise<string | undefined> {
  const { sandbox: host, config, stateDir } = deps;
  const options = config.sessions.sandbox;
  if (host === undefined || !options.enabled) return undefined;
  let sandbox = false;
  let failIfUnavailable = false;
  if (role === "worker") {
    const support = await host.support();
    if (support.ok) {
      sandbox = true;
      failIfUnavailable = true;
    } else if (options.whenUnavailable === "refuse") {
      throw new SessionError(
        `no worker starts without the Bash sandbox: ${support.detail}; or set sessions.sandbox.whenUnavailable to "guard-only" to run workers with the guard alone`,
      );
    }
  }
  // Seatbelt matches real paths: a state or config folder behind a symlink is denied by both names.
  const real = async (path: string) => {
    const resolved = await realpath(path).catch(() => path);
    return resolved !== path ? { [path]: resolved } : {};
  };
  const settings = buildSessionSettings({
    role,
    stateDir,
    configDir: host.configDir,
    realPaths: { ...(await real(stateDir)), ...(await real(host.configDir)) },
    sandbox,
    failIfUnavailable,
    allowDomains: config.sessions.network.allow,
    writable: options.writable,
  });
  const file = settingsFile(stateDir, name);
  await ensurePrivateDir(dirname(file));
  await writeFileAtomic(file, `${JSON.stringify(settings, null, 2)}\n`);
  return file;
}

function view(record: SessionRecord, live: TmuxSession | undefined): SessionView {
  if (live === undefined) return { record, state: "gone" };
  if (live.alive) return { record, state: "running" };
  return { record, state: "exited", ...(live.exitCode !== undefined ? { exitCode: live.exitCode } : {}) };
}
