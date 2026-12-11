import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readChanges } from "./changelog.js";
import type { Clock } from "./clock.js";
import type { Runner } from "./exec.js";
import { writeFileAtomic } from "./fsutil.js";
import { readBuildStamp, short } from "./update.js";
import type { UpdateStatus, UpdatesView } from "./web/shared.js";

export type { UpdateStatus, UpdatesView };

/** Where every `klyro update` run, from the CLI or the page, leaves its status and its output. */
/** The files an update run and the page's request write in the update folder. */
export const UPDATE_FILES = { status: "status.json", requested: "requested.json", log: "update.log" } as const;

export function updateDir(stateDir: string): string {
  return join(stateDir, "update");
}

/** The lock `klyro update` holds while it runs. */
export function updateLock(stateDir: string): string {
  return join(stateDir, "update.lock");
}

/** How long a run the page asked for may take to start and record itself before the page says it did not start. */
export const STARTING_MS = 2 * 60_000;

/** Process liveness, injectable for tests. */
export type IsAlive = (pid: number) => boolean;

export const isAlive: IsAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * Records one update run: its status in status.json and its output in
 * update.log, both replaced when the next run starts.
 */
export class UpdateRecorder {
  private readonly dir: string;
  private status: UpdateStatus;
  /** Lines are appended one after another, so the log keeps their order. */
  private writing: Promise<void> = Promise.resolve();

  private constructor(
    dir: string,
    status: UpdateStatus,
    private readonly clock: Clock,
  ) {
    this.dir = dir;
    this.status = status;
  }

  static async start(stateDir: string, by: UpdateStatus["by"], clock: Clock, pid = process.pid): Promise<UpdateRecorder> {
    const dir = updateDir(stateDir);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(dir, UPDATE_FILES.log), "", { mode: 0o600 });
    const recorder = new UpdateRecorder(dir, { state: "running", startedAt: new Date(clock.now()).toISOString(), by, pid }, clock);
    await recorder.save();
    return recorder;
  }

  /** Appends a line of the update's output; a log that cannot be written never stops the update. */
  line(text: string): Promise<void> {
    this.writing = this.writing.then(() => appendFile(join(this.dir, UPDATE_FILES.log), `${text}\n`)).catch(() => {});
    return this.writing;
  }

  async finish(state: "succeeded" | "failed", details: { from?: string; to?: string; message?: string }): Promise<void> {
    await this.writing;
    this.status = { ...this.status, ...details, state, finishedAt: new Date(this.clock.now()).toISOString() };
    await this.save();
  }

  private save(): Promise<void> {
    return writeFileAtomic(join(this.dir, UPDATE_FILES.status), `${JSON.stringify(this.status)}\n`);
  }
}

export interface StatusReadOptions {
  readonly alive?: IsAlive;
  /** Now, in ms; a run the page asked for is judged against it. */
  readonly now?: number;
}

/**
 * The last update's status. A run counts as running only while its process
 * lives and holds the update lock: a pid reused after a crash or a restart
 * does not keep the page waiting. A run the page asked for that has not
 * recorded itself yet reads as running for STARTING_MS, then as not started.
 */
export async function readUpdateStatus(stateDir: string, options: StatusReadOptions = {}): Promise<UpdateStatus | undefined> {
  const alive = options.alive ?? isAlive;
  const dir = updateDir(stateDir);
  const status = await readJson<UpdateStatus>(join(dir, UPDATE_FILES.status));
  const requested = await readJson<{ at: string }>(join(dir, UPDATE_FILES.requested));
  if (requested !== undefined && (status === undefined || Date.parse(requested.at) > Date.parse(status.startedAt))) {
    const waited = (options.now ?? Date.now()) - Date.parse(requested.at);
    return waited < STARTING_MS
      ? { state: "running", startedAt: requested.at, by: "page", pid: 0, message: "starting" }
      : { state: "interrupted", startedAt: requested.at, by: "page", pid: 0, message: "the update did not start; its output is below" };
  }
  if (status?.state === "running" && (await lockHolder(stateDir) !== status.pid || !alive(status.pid))) {
    return { ...status, state: "interrupted", message: "the update stopped before it finished; see its output" };
  }
  return status;
}

/** The pid in the update lock, if any process holds it. */
export async function lockHolder(stateDir: string): Promise<number | undefined> {
  const holder = Number((await readFile(updateLock(stateDir), "utf8").catch(() => "")).trim());
  return Number.isInteger(holder) && holder > 0 ? holder : undefined;
}

/** Whether a `klyro update` is running now. */
export async function updateRunning(stateDir: string, alive: IsAlive = isAlive): Promise<boolean> {
  const holder = await lockHolder(stateDir);
  return holder !== undefined && alive(holder);
}

/** Notes that the page asked for an update, so it shows as starting until the run records itself. */
export async function recordRequested(stateDir: string, at: number): Promise<void> {
  await writeFileAtomic(join(updateDir(stateDir), UPDATE_FILES.requested), `${JSON.stringify({ at: new Date(at).toISOString() })}\n`);
}

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/** The last lines of the last update's output. */
export async function readUpdateLog(stateDir: string, lines = 200, name: string = UPDATE_FILES.log): Promise<string[]> {
  const text = await readFile(join(updateDir(stateDir), name), "utf8").catch(() => "");
  return text.split("\n").filter((line) => line !== "").slice(-lines);
}

/** What the process the page started printed, kept so an update that never recorded itself still says why. */
export const LAUNCH_LOG = "launch.log";


export interface UpdatesDeps {
  /** The clone Klyro runs from. */
  readonly root: string;
  readonly stateDir: string;
  readonly run: Runner;
  /** Starts `argv` so it outlives this process and the job it runs in; its output is appended to `log`. */
  readonly launch: (argv: readonly string[], options: { readonly log: string }) => Promise<void>;
  /** The Node that runs Klyro. */
  readonly node: string;
  readonly alive?: IsAlive;
  /** Now, in ms; tests pass a fixed one. */
  readonly now?: () => number;
}

export class UpdateRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpdateRefused";
  }
}

const INSTALLED_SHOWN = 15;

/** What the Updates page reads and does. */
export class UpdatesService {
  constructor(private readonly deps: UpdatesDeps) {}

  async view(): Promise<UpdatesView> {
    const git = (...args: string[]) => this.git(args);
    const update = await this.status();
    // A run the page asked for that never recorded itself left only what its process printed.
    const log = await readUpdateLog(this.deps.stateDir, 200, update?.state === "interrupted" && update.pid === 0 ? LAUNCH_LOG : UPDATE_FILES.log);
    const base = { available: [], installed: [], behind: 0, unlisted: 0, log, ...(update !== undefined ? { update } : {}) };
    const top = await git("rev-parse", "--show-toplevel");
    if (top.code !== 0) return { ...base, blocked: `${this.deps.root} is not a git checkout; update it by hand` };
    const commit = (await git("rev-parse", "HEAD")).stdout.trim();
    const stamp = await readBuildStamp(this.deps.root);
    const installed = await readChanges({ root: this.deps.root, run: this.deps.run, range: "HEAD", limit: INSTALLED_SHOWN }).catch(() => []);
    const repoUrl = githubUrl((await git("remote", "get-url", "origin")).stdout.trim());
    const here = { ...base, commit, installed, ...(stamp !== undefined ? { built: stamp.commit } : {}), ...(repoUrl !== undefined ? { repoUrl } : {}) };
    const upstream = await git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}");
    if (upstream.code !== 0) return { ...here, blocked: "the checked-out branch tracks no remote branch; check out main" };
    const fetchedAt = await this.fetchedAt();
    const behind = Number((await git("rev-list", "--count", "--first-parent", "HEAD..@{u}")).stdout.trim()) || 0;
    const ahead = Number((await git("rev-list", "--count", "@{u}..HEAD")).stdout.trim()) || 0;
    const available = await readChanges({ root: this.deps.root, run: this.deps.run, range: "HEAD..@{u}" });
    const unlisted = Math.max(0, behind - new Set(available.map((c) => c.commit)).size);
    const dirty = (await git("status", "--porcelain")).stdout.trim() !== "";
    const blocked = dirty
      ? `${this.deps.root} has local changes; commit or discard them first`
      : ahead > 0
        ? `this checkout has ${ahead} commit${ahead === 1 ? "" : "s"} ${upstream.stdout.trim()} does not; update it by hand`
        : undefined;
    return {
      ...here,
      upstream: upstream.stdout.trim(),
      behind,
      available,
      unlisted,
      ...(fetchedAt !== undefined ? { fetchedAt } : {}),
      ...(blocked !== undefined ? { blocked } : {}),
    };
  }

  /** Fetches the tracked branch, so the page lists what an update would bring. */
  async check(): Promise<UpdatesView> {
    // An update fetches too; two fetches at once can fail on git's ref locks.
    if (await updateRunning(this.deps.stateDir, this.deps.alive)) return this.view();
    const fetched = await fetchQuietly(this.deps.run, this.deps.root);
    const view = await this.view();
    return fetched ? view : { ...view, fetchFailed: true };
  }

  /**
   * Starts `klyro update` apart from this server: the update re-installs the
   * jobs, which restarts the server that started it.
   */
  async start(): Promise<UpdatesView> {
    const before = await this.view();
    if (before.update?.state === "running") throw new UpdateRefused("an update is already running");
    if (before.blocked !== undefined) throw new UpdateRefused(before.blocked);
    if (before.behind === 0 && before.built === before.commit) throw new UpdateRefused(`already up to date at ${short(before.commit ?? "")}`);
    // Recorded first, so the page shows the update starting before the new process has recorded itself.
    await recordRequested(this.deps.stateDir, this.now());
    const log = join(updateDir(this.deps.stateDir), LAUNCH_LOG);
    await writeFile(log, "", { mode: 0o600 });
    await this.deps.launch([this.deps.node, join(this.deps.root, "dist", "bin.js"), "update", "--from-page"], { log });
    return before;
  }

  private status(): Promise<UpdateStatus | undefined> {
    return readUpdateStatus(this.deps.stateDir, { now: this.now(), ...(this.deps.alive !== undefined ? { alive: this.deps.alive } : {}) });
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private git(args: readonly string[]) {
    return this.deps.run("git", ["-C", this.deps.root, ...args], { timeoutMs: 30_000, env: QUIET_GIT_ENV });
  }

  private async fetchedAt(): Promise<string | undefined> {
    const dir = (await this.git(["rev-parse", "--absolute-git-dir"])).stdout.trim();
    if (dir === "") return undefined;
    const info = await stat(join(dir, "FETCH_HEAD")).catch(() => undefined);
    return info?.mtime.toISOString();
  }
}

/** Never stop at a password, passphrase or host-key prompt: these run unattended. */
const QUIET_GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" };

/** Fetches the clone's remote; returns whether it worked. */
export async function fetchQuietly(run: Runner, root: string): Promise<boolean> {
  const result = await run("git", ["-C", root, "fetch", "--quiet"], { timeoutMs: 60_000, env: QUIET_GIT_ENV });
  return result.code === 0;
}

/** `git@github.com:o/r.git` or `https://github.com/o/r.git` as `https://github.com/o/r`; other hosts are not linked. */
export function githubUrl(remote: string): string | undefined {
  const match = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(remote);
  return match === null ? undefined : `https://github.com/${match[1]}`;
}
