import { join } from "node:path";
import type { Clock } from "../clock.js";
import type { KlyroConfig } from "../config.js";
import { ensurePrivateDir } from "../fsutil.js";
import { formatIssueRef, type IssueRef, parseIssueRef, sameIssue } from "../tickets/ref.js";
import type { Workspaces } from "./git.js";
import type { Role, SessionRecord, SessionRegistry } from "./registry.js";
import type { Tmux, TmuxSession } from "./tmux.js";

export class SessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionError";
  }
}

export type SessionState = "running" | "needs-trust" | "exited" | "gone";

/**
 * Claude Code asks once per repo whether to trust a folder it has not seen,
 * and its default answer is "No, exit". Klyro never answers it: the owner
 * attaches and decides. Until then nothing is sent, so an Enter cannot pick
 * the default.
 */
const TRUST_PROMPT = /Yes, I trust this folder|Do you trust the files in this folder/;

export interface SessionView {
  readonly record: SessionRecord;
  /**
   * running: the program is up; needs-trust: Claude Code waits for the owner
   * to trust the folder; exited: it ended and its screen is kept; gone: no
   * tmux session.
   */
  readonly state: SessionState;
  readonly exitCode?: number;
}

/** What the service needs from tmux and git; tests pass fakes. */
export type TmuxHost = Pick<Tmux, "newSession" | "list" | "send" | "capture" | "kill" | "attachCommand">;
export type WorkspaceHost = Pick<Workspaces, "ensureWorktree" | "removeWorktree">;

export interface SessionServiceDeps {
  readonly tmux: TmuxHost;
  readonly workspaces: WorkspaceHost;
  readonly registry: SessionRegistry;
  readonly config: KlyroConfig;
  readonly stateDir: string;
  readonly clock: Clock;
}

export interface StartOptions {
  /** The first message. Without one, a short default points the session at its issue. */
  readonly prompt?: string;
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

  static nameFor(role: Role, ref: IssueRef): string {
    // tmux reserves `.` and `:` in targets; keep names to a plain set.
    const slug = `${ref.owner}-${ref.repo}-${ref.number}`.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
    return `klyro-${role}-${slug}`;
  }

  /** Starts the worker for a ticket in the ticket's own worktree. */
  async startWorker(ref: IssueRef, options: StartOptions = {}): Promise<SessionView> {
    const name = SessionService.nameFor("worker", ref);
    await this.refuseIfRunning(name);
    const working = (await this.list()).filter((v) => v.record.role === "worker" && v.state === "running").length;
    const limit = this.deps.config.maxWorkingSessions;
    if (working >= limit) {
      throw new SessionError(
        `${working} workers are running, the most maxWorkingSessions allows (${limit}); stop one or raise the limit`,
      );
    }
    const worktree = await this.deps.workspaces.ensureWorktree(ref);
    const prompt =
      options.prompt ??
      `You are the Klyro worker for ${formatIssueRef(ref)}. Read it with \`gh issue view ${ref.number} --repo ${ref.owner}/${ref.repo}\` and deliver it as one pull request from branch ${worktree.branch}.`;
    return this.launch({ name, role: "worker", ref, cwd: worktree.path, worktree, prompt });
  }

  /** Starts the manager for a track, in its own folder under the state directory. */
  async startManager(ref: IssueRef, options: StartOptions = {}): Promise<SessionView> {
    const name = SessionService.nameFor("manager", ref);
    await this.refuseIfRunning(name);
    const cwd = join(this.deps.stateDir, "managers", ref.owner.toLowerCase(), ref.repo.toLowerCase(), String(ref.number));
    await ensurePrivateDir(cwd);
    const prompt =
      options.prompt ??
      `You are the Klyro manager for the track ${formatIssueRef(ref)}. Read it and its sub-issues with \`gh issue view ${ref.number} --repo ${ref.owner}/${ref.repo}\`.`;
    return this.launch({ name, role: "manager", ref, cwd, prompt });
  }

  /** Every session Klyro started, with what tmux says about it. */
  async list(): Promise<SessionView[]> {
    const [records, live] = await Promise.all([this.deps.registry.list(), this.deps.tmux.list()]);
    const byName = new Map(live.map((s) => [s.name, s]));
    return Promise.all(records.map((record) => this.withTrust(view(record, byName.get(record.name)))));
  }

  private async withTrust(v: SessionView): Promise<SessionView> {
    if (v.state !== "running") return v;
    const screen = await this.deps.tmux.capture(v.record.name, 60).catch(() => "");
    return TRUST_PROMPT.test(screen) ? { ...v, state: "needs-trust" } : v;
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
    const matches = ref === undefined ? [] : all.filter((v) => sameIssue(parseIssueRef(v.record.ref), ref));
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
    if (session.state !== "running") throw new SessionError(`${session.record.name} is ${session.state}; start it again first`);
    await this.deps.tmux.send(session.record.name, text);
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
  async stop(nameOrRef: string, options: StopOptions = {}): Promise<SessionView> {
    const session = await this.find(nameOrRef);
    await this.deps.tmux.kill(session.record.name);
    const { worktree } = session.record;
    if (worktree !== undefined && options.keepWorktree !== true) {
      await this.deps.workspaces.removeWorktree(worktree, options.force === true);
    }
    await this.deps.registry.remove(session.record.name);
    return session;
  }

  attachCommand(name: string): readonly string[] {
    return this.deps.tmux.attachCommand(name);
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
    ref: IssueRef;
    cwd: string;
    worktree?: SessionRecord["worktree"];
    prompt: string;
  }): Promise<SessionView> {
    const { sessions } = this.deps.config;
    const role = sessions[input.role];
    const command = [
      sessions.claude,
      "--name",
      input.name,
      ...(role.model !== null ? ["--model", role.model] : []),
      ...(role.effort !== null ? ["--effort", role.effort] : []),
      ...(sessions.permissionMode !== null ? ["--permission-mode", sessions.permissionMode] : []),
      // `--` ends the options, so a prompt that starts with `-` stays a prompt.
      "--",
      input.prompt,
    ];
    const ref = formatIssueRef(input.ref);
    const record: SessionRecord = {
      name: input.name,
      role: input.role,
      ref,
      cwd: input.cwd,
      ...(input.worktree !== undefined ? { worktree: input.worktree } : {}),
      startedAt: new Date(this.deps.clock.now()).toISOString(),
    };
    // Recorded first: a session that starts is never left untracked.
    await this.deps.registry.put(record);
    try {
      await this.deps.tmux.newSession({
        name: input.name,
        cwd: input.cwd,
        command,
        env: { KLYRO_SESSION: input.name, KLYRO_ROLE: input.role, KLYRO_REF: ref },
      });
    } catch (error) {
      await this.deps.registry.remove(input.name);
      throw error;
    }
    return { record, state: "running" };
  }
}

function view(record: SessionRecord, live: TmuxSession | undefined): SessionView {
  if (live === undefined) return { record, state: "gone" };
  if (live.alive) return { record, state: "running" };
  return { record, state: "exited", ...(live.exitCode !== undefined ? { exitCode: live.exitCode } : {}) };
}
