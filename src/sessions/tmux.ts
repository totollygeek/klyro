import { randomBytes } from "node:crypto";
import type { Clock } from "../clock.js";
import type { Runner } from "../exec.js";
import type { Env } from "../paths.js";

/**
 * Variables a Klyro session must not inherit: Claude Code's own (a session
 * started from inside Claude Code would otherwise take it for its parent,
 * share its session id or messaging socket, or refuse to start as nested)
 * and the owner's tmux pointers.
 */
const INHERITED = /^(CLAUDE|TMUX$|TMUX_PANE$)/;

export function sessionEnv(env: Env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key, value]) => value !== undefined && !INHERITED.test(key)));
}

/**
 * Klyro's sessions live on their own tmux server (`tmux -L klyro`), so they
 * never mix with the owner's own tmux sessions and `kill-server` style
 * mistakes cannot reach them.
 */
export const TMUX_SOCKET = "klyro";

export class TmuxError extends Error {
  constructor(action: string, stderr: string) {
    super(`tmux could not ${action}: ${stderr.trim() || "no reason given"}`);
    this.name = "TmuxError";
  }
}

export interface TmuxSession {
  readonly name: string;
  /** False once the program in it has exited; the pane stays for reading. */
  readonly alive: boolean;
  /** The program's exit code, once it has exited. */
  readonly exitCode?: number;
  readonly createdAt: string;
}

export interface NewSessionOptions {
  readonly name: string;
  readonly cwd: string;
  /** Program and its arguments, run directly without a shell. */
  readonly command: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

/** Pause between pasting a message and pressing Enter, so the TUI takes the paste first. */
const PASTE_SETTLE_MS = 300;

export class Tmux {
  private readonly env: NodeJS.ProcessEnv;

  constructor(
    private readonly run: Runner,
    private readonly clock: Clock,
    env: Env,
  ) {
    // The first tmux call starts Klyro's server, which keeps this environment
    // for every session after it.
    this.env = sessionEnv(env);
  }

  private tmux(args: readonly string[], timeoutMs = 15_000) {
    return this.run("tmux", ["-L", TMUX_SOCKET, ...args], { timeoutMs, env: this.env });
  }

  /**
   * Removes inherited variables from a server that was started before Klyro
   * cleaned its environment, or by hand.
   */
  private async scrubServer(): Promise<void> {
    const shown = await this.tmux(["show-environment", "-g"]);
    if (shown.code !== 0) return; // no server yet: it starts with the clean environment
    for (const line of shown.stdout.split("\n")) {
      const name = line.replace(/^-/, "").split("=")[0] ?? "";
      if (name !== "" && INHERITED.test(name)) await this.tmux(["set-environment", "-g", "-u", name]);
    }
  }

  /**
   * Starts a detached session. The pane is kept after its program exits, so
   * `list` can say how it ended and `capture` can show the last screen.
   */
  async newSession(options: NewSessionOptions): Promise<void> {
    await this.scrubServer();
    // PATH comes from this call, not the server, so a server first started
    // under a scheduled job's short PATH still finds claude, gh and git.
    const vars = { ...(this.env.PATH !== undefined ? { PATH: this.env.PATH } : {}), ...options.env };
    const env = Object.entries(vars).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
    // Several arguments after `--` are run directly, not through a shell.
    const created = await this.tmux([
      "new-session",
      "-d",
      "-s",
      options.name,
      "-c",
      options.cwd,
      "-x",
      "200",
      "-y",
      "50",
      ...env,
      "--",
      ...options.command,
    ]);
    if (created.code !== 0) throw new TmuxError(`start ${options.name}`, created.stderr);
    const kept = await this.tmux(["set-option", "-w", "-t", pane(options.name), "remain-on-exit", "on"]);
    if (kept.code !== 0) {
      await this.kill(options.name).catch(() => false);
      throw new TmuxError(`set up ${options.name}`, kept.stderr);
    }
  }

  /** Every session on Klyro's tmux server; none when the server is not running. */
  async list(): Promise<TmuxSession[]> {
    const result = await this.tmux([
      "list-panes",
      "-a",
      "-F",
      // tmux prints a tab in a format as "_", so fields are split on "|",
      // which a Klyro session name never holds.
      "#{session_name}|#{pane_dead}|#{pane_dead_status}|#{session_created}",
    ]);
    if (result.code !== 0) {
      if (/no server running|error connecting|no such file/i.test(result.stderr)) return [];
      throw new TmuxError("list sessions", result.stderr);
    }
    const sessions = new Map<string, TmuxSession>();
    for (const line of result.stdout.split("\n")) {
      if (line === "") continue;
      const [name = "", dead = "0", status = "", created = "0"] = line.split("|");
      if (sessions.has(name)) continue; // one pane per Klyro session; the first one counts
      const exited = dead === "1";
      sessions.set(name, {
        name,
        alive: !exited,
        ...(exited && status !== "" ? { exitCode: Number(status) } : {}),
        createdAt: new Date(Number(created) * 1000).toISOString(),
      });
    }
    return [...sessions.values()];
  }

  /**
   * Types a message into the session and submits it. The text goes in as one
   * bracketed paste, so newlines stay part of the message instead of
   * submitting it early, and nothing in it is read as a tmux key name.
   */
  async send(name: string, text: string): Promise<void> {
    // Own buffer per send, so two sends at once never swap their texts.
    const buffer = `klyro-${randomBytes(6).toString("hex")}`;
    const set = await this.tmux(["set-buffer", "-b", buffer, "--", text]);
    if (set.code !== 0) throw new TmuxError(`send to ${name}`, set.stderr);
    const pasted = await this.tmux(["paste-buffer", "-p", "-d", "-b", buffer, "-t", pane(name)]);
    if (pasted.code !== 0) throw new TmuxError(`send to ${name}`, pasted.stderr);
    await this.clock.sleep(PASTE_SETTLE_MS);
    const entered = await this.tmux(["send-keys", "-t", pane(name), "Enter"]);
    if (entered.code !== 0) throw new TmuxError(`send to ${name}`, entered.stderr);
  }

  /** Presses one key in the session, such as a menu's option number; no Enter follows. */
  async sendKey(name: string, key: string): Promise<void> {
    // -l sends the text literally, so it is never read as a tmux key name.
    const result = await this.tmux(["send-keys", "-t", pane(name), "-l", "--", key]);
    if (result.code !== 0) throw new TmuxError(`send to ${name}`, result.stderr);
  }

  /** The visible screen, or with `lines` that many lines of scrollback too. */
  async capture(name: string, lines?: number): Promise<string> {
    const history = lines === undefined ? [] : ["-S", `-${lines}`];
    const result = await this.tmux(["capture-pane", "-p", "-J", "-t", pane(name), ...history]);
    if (result.code !== 0) throw new TmuxError(`read ${name}`, result.stderr);
    return result.stdout;
  }

  /** Ends a session. Returns false when it was already gone. */
  async kill(name: string): Promise<boolean> {
    const result = await this.tmux(["kill-session", "-t", target(name)]);
    if (result.code === 0) return true;
    if (/can't find session|no server running|error connecting|no such file/i.test(result.stderr)) return false;
    throw new TmuxError(`stop ${name}`, result.stderr);
  }

  /** The command that attaches a terminal to a session. */
  attachCommand(name: string): readonly string[] {
    return ["tmux", "-L", TMUX_SOCKET, "attach-session", "-t", target(name)];
  }
}

/** `=name` makes tmux match the session name exactly, not as a prefix. */
function target(name: string): string {
  return `=${name}`;
}

/** The session's current window and pane, for commands that take a window or pane target. */
function pane(name: string): string {
  return `=${name}:`;
}
