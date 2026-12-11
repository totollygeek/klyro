import { appendFile, lstat, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { sentFile } from "../away.js";
import type { Clock } from "../clock.js";
import type { KlyroConfig } from "../config.js";
import type { EventBus, NewEvent } from "../events/bus.js";
import type { Runner } from "../exec.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { LockTimeoutError, withLock } from "../lock.js";
import type { ClerkState } from "../pipeline/state.js";
import type { SessionRecord, SessionRegistry } from "../sessions/registry.js";
import { cloneProblem, driverOff, GH_CREDENTIALS, guardRepo, readPlain, SAFE_GIT_CONFIG, SAFE_GIT_NETWORK, safeGitEnv, unexpectedConfig } from "../sessions/safe-git.js";
import { SessionService, type SessionState, type SessionView } from "../sessions/service.js";
import { parseIssueRef } from "../tickets/ref.js";
import { DANGLING_AFTER_MS, type DockerItem, DockerJanitor } from "./docker.js";

/** States in which a session counts as live: its worktree and containers are in use. */
const LIVE: ReadonlySet<SessionState> = new Set(["running", "needs-trust", "needs-attention"]);

/** How long the janitor waits for a session start or stop to finish before it leaves the rest for the next sweep. */
const SESSIONS_LOCK_WAIT_MS = 5 * 60_000;

/** Measuring sizes stops after this long in one sweep, and one folder after DU_ONE_MS; the rest read "size unknown". */
const DU_BUDGET_MS = 10 * 60_000;
const DU_ONE_MS = 5 * 60_000;

/** Where a fetched PR head is kept in Klyro's clone; never a branch or a remote ref. */
const PULL_REFS = "refs/klyro/pull";

const keptSchema = z.strictObject({
  path: z.string(),
  /** The ticket, as `owner/repo#n` in lower case. */
  ticket: z.string(),
  reason: z.string(),
  /** Unset when it could not be measured in time. */
  bytes: z.number().optional(),
  /** The newest of the folder's, its index's and its HEAD log's change times, epoch ms. */
  untouchedSince: z.number(),
  head: z.string().optional(),
});

/** A worktree the janitor left in place because removing it could lose work. */
export type KeptWorktree = z.infer<typeof keptSchema>;

const countsSchema = z.strictObject({
  worktrees: z.number().default(0),
  branches: z.number().default(0),
  sessionFiles: z.number().default(0),
  docker: z.number().default(0),
  bytes: z.number().default(0),
});

export type JanitorCounts = z.infer<typeof countsSchema>;

const stateSchema = z.strictObject({
  version: z.literal(1),
  /** When the last sweep ran, epoch ms. */
  lastRun: z.number().optional(),
  /** Every worktree folder left, and what the ones not in use hold. */
  worktrees: z.strictObject({ count: z.number(), bytes: z.number() }).default({ count: 0, bytes: 0 }),
  kept: z.array(keptSchema).default([]),
  /** What the last sweep removed. */
  last: countsSchema.prefault({}),
  /** What every sweep removed, added up. */
  total: countsSchema.prefault({}),
  /** Kept worktrees already reported to a manager, keyed `<path>@<head>`; kept until the folder is gone. */
  reported: z.record(z.string(), z.number()).default({}),
  /** Why Docker was skipped on the last sweep, when it was. */
  docker: z.string().optional(),
  /** Folder sizes, kept while the folder's change time stays the same. */
  sizes: z.record(z.string(), z.strictObject({ mtime: z.number(), bytes: z.number() })).default({}),
  /** Tickets whose PR heads were fetched once into refs/klyro/pull/, so they are not fetched again. */
  fetched: z.record(z.string(), z.number()).default({}),
});

export type JanitorState = z.infer<typeof stateSchema>;

function emptyState(): JanitorState {
  return stateSchema.parse({ version: 1 });
}

export function janitorStateFile(stateDir: string): string {
  return join(stateDir, "janitor.json");
}

/** The state, and whether a file was there but could not be read (then nothing already reported is reported again). */
async function loadState(stateDir: string): Promise<{ state: JanitorState; unreadable: boolean }> {
  let text: string;
  try {
    text = await readFile(janitorStateFile(stateDir), "utf8");
  } catch (error) {
    if (isNotFound(error)) return { state: emptyState(), unreadable: false };
    throw error;
  }
  try {
    const parsed = stateSchema.safeParse(JSON.parse(text));
    if (parsed.success) return { state: parsed.data, unreadable: false };
  } catch {
    // below
  }
  return { state: emptyState(), unreadable: true };
}

/** The janitor's last results, or an empty state when it never ran or the file is broken. */
export async function readJanitorState(stateDir: string): Promise<JanitorState> {
  return (await loadState(stateDir)).state;
}

export interface JanitorDeps {
  readonly run: Runner;
  readonly stateDir: string;
  readonly clock: Clock;
  readonly config: KlyroConfig["janitor"];
  readonly sessions: Pick<SessionService, "list">;
  readonly registry: Pick<SessionRegistry, "list" | "remove">;
  /** The clerk's last read of each ticket and its PR heads; no GitHub call. */
  readonly clerkState: () => Promise<Pick<ClerkState, "tickets" | "pullHeads">>;
  /** `read` finds the PRs of a ticket the clerk saw before it kept PR heads. */
  readonly events?: Pick<EventBus, "append" | "read">;
}

export interface SweepOptions {
  /** List what would go and the bytes it frees; change nothing. */
  readonly dryRun?: boolean;
  /** Sweep now, even if the last sweep was less than `janitor.intervalMinutes` ago. */
  readonly force?: boolean;
}

export interface JanitorReport {
  /** Another sweep holds the lock. */
  readonly busy: boolean;
  /** Set when the sweep did not run, with why. */
  readonly skipped?: string;
  /** One line per thing removed, or that would be. */
  readonly actions: string[];
  readonly kept: KeptWorktree[];
  readonly notes: string[];
  readonly counts: JanitorCounts;
}

interface Candidate {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly path: string;
  /** Lower-case `owner/repo#n`. */
  readonly ticket: string;
  readonly session: string;
}

/** Where git keeps a linked worktree's own files in the clone, once its pointers check out. */
interface Trusted {
  readonly admin: string;
  readonly branch?: string;
}

interface GitTarget {
  /** Klyro's clone, checked again before each call. */
  readonly repoDir: string;
  readonly gitDir: string;
  readonly workTree?: string;
}

type Tickets = Pick<ClerkState, "tickets" | "pullHeads">;

/**
 * The janitor: removes what Klyro's workers leave behind once nothing needs
 * it, and only what Klyro made. Pure code, no model call.
 *
 * - Worktrees under `<state>/worktrees` with no live session whose ticket is
 *   not being worked on, when they hold no uncommitted change, no ignored file
 *   outside `janitor.disposableIgnored`, no commit made on a detached HEAD
 *   that nothing else holds, and every commit is on GitHub (a remote branch,
 *   a PR head the clerk saw, or one fetched into refs/klyro/pull/). Others are
 *   kept and reported.
 * - `klyro/<n>` branches in Klyro's own clones whose ticket is done or
 *   closed, once their tip is on GitHub; then `git worktree prune`.
 * - Session folders and sent-message files of sessions Klyro no longer lists.
 * - Docker resources of worker sessions that are not live (see docker.ts).
 *
 * A worker's sandbox can write its worktree and the clone's shared `.git`,
 * and the janitor runs git outside it. So it never follows a worktree's
 * `.git` file: it finds the worktree's folder in the clone itself, checks the
 * pointers both ways, refuses a clone whose config names anything Klyro did
 * not set, and runs every git call with an explicit git dir and work tree,
 * no hooks, fsmonitor or filters, and no GIT_* variables.
 *
 * Each removal runs under the sessions lock and checks everything again
 * there, so a session that started, or a commit made, meanwhile is kept.
 */
export class Janitor {
  private lockBlocked = false;
  private filters: string[] | undefined;
  private readonly clones = new Map<string, string | undefined>();

  constructor(private readonly deps: JanitorDeps) {}

  private get worktreesDir(): string {
    return join(this.deps.stateDir, "worktrees");
  }

  private get now(): number {
    return this.deps.clock.now();
  }

  async sweep(options: SweepOptions = {}): Promise<JanitorReport> {
    const empty = { actions: [], kept: [], notes: [], counts: countsSchema.parse({}) };
    try {
      return await withLock(join(this.deps.stateDir, "janitor.lock"), { clock: this.deps.clock, waitMs: 0 }, () => this.sweepLocked(options));
    } catch (error) {
      if (error instanceof LockTimeoutError) return { busy: true, ...empty, notes: ["another janitor is running"] };
      throw error;
    }
  }

  private async sweepLocked(options: SweepOptions): Promise<JanitorReport> {
    const dry = options.dryRun === true;
    const { state, unreadable } = await loadState(this.deps.stateDir);
    const interval = this.deps.config.intervalMinutes * 60_000;
    if (options.force !== true && !dry && state.lastRun !== undefined && this.now - state.lastRun < interval) {
      return { busy: false, skipped: "swept less than janitor.intervalMinutes ago", actions: [], kept: [], notes: [], counts: countsSchema.parse({}) };
    }
    this.lockBlocked = false;
    this.clones.clear();
    const report = { busy: false, actions: [] as string[], kept: [] as KeptWorktree[], notes: [] as string[], counts: countsSchema.parse({}) };
    const clerk = await this.deps.clerkState();
    const live = liveNames(await this.deps.sessions.list());

    const folders = await this.worktreeFolders();
    // Only folders the janitor may act on are looked at or measured; a live or working one is left be.
    const inspected = folders.filter((c) => !live.has(c.session) && !isWorking(clerk, c.ticket));
    const sizes = await this.sizes(inspected, state);
    const removedPaths = new Set<string>();

    for (const c of inspected) {
      const info = clerk.tickets[c.ticket];
      const bytes = sizes.get(c.path);
      const keep = (reason: string, trusted?: Trusted, head?: string) => this.keep(report, c, bytes, reason, trusted, head);
      if (info === undefined) {
        await keep("its ticket is not on a track Klyro reads, so the janitor cannot tell whether it is still needed");
        continue;
      }
      const trusted = await this.trust(c);
      if (typeof trusted === "string") {
        await keep(trusted);
        continue;
      }
      const finished = info.closed || info.status === "done";
      let verdict = await this.checkWork(c, trusted, clerk);
      if (verdict.unpushed === true && finished && !dry && (await this.fetchPulls(c, clerk, state, report))) verdict = await this.checkWork(c, trusted, clerk);
      if (verdict.reason !== undefined) {
        await keep(verdict.reason, trusted, verdict.head);
        continue;
      }
      const real = await realpath(c.path).catch(() => c.path);
      if (dry) {
        removedPaths.add(c.path).add(real);
        this.count(report, "worktrees", `would remove worktree ${c.path} (${sizeText(bytes)})`, bytes);
        continue;
      }
      const done = await this.withSessionsLock(report, async () => {
        if (liveNames(await this.deps.sessions.list()).has(c.session)) return false;
        // Checked again under the lock: a commit or file made since the scan keeps it.
        const again = await this.trust(c);
        if (typeof again === "string") {
          await keep(again);
          return false;
        }
        const recheck = await this.checkWork(c, again, clerk);
        if (recheck.reason !== undefined) {
          await keep(recheck.reason, again, recheck.head);
          return false;
        }
        const removed = await this.git(this.cloneTarget(c.owner, c.repo), ["worktree", "remove", c.path]);
        if (removed.code !== 0) {
          await keep(`git would not remove it: ${firstLine(removed.stderr)}`, again, recheck.head);
          return false;
        }
        await this.forgetGoneWorker(c, finished);
        return true;
      });
      if (done === true) {
        removedPaths.add(c.path).add(real);
        this.count(report, "worktrees", `removed worktree ${c.path} (${sizeText(bytes)})`, bytes);
      }
    }

    await this.sweepBranches(report, clerk, dry, removedPaths, state);
    await this.sweepSessionFiles(report, dry);
    if (this.deps.config.docker) await this.sweepDocker(report, folders, removedPaths, clerk, dry, state);

    if (!dry) {
      const left = inspected.filter((c) => !removedPaths.has(c.path));
      state.worktrees = { count: folders.length - (inspected.length - left.length), bytes: left.reduce((sum, c) => sum + (sizes.get(c.path) ?? 0), 0) };
      await this.reportKept(report, state, clerk, unreadable);
      state.lastRun = this.now;
      state.kept = report.kept;
      state.last = { ...report.counts };
      for (const key of Object.keys(report.counts) as Array<keyof JanitorCounts>) state.total[key] += report.counts[key];
      await writeFileAtomic(janitorStateFile(this.deps.stateDir), `${JSON.stringify(state, null, 2)}\n`);
      if (report.actions.length > 0) await logLine(this.deps.stateDir, { at: new Date(this.now).toISOString(), ...report.counts, removed: report.actions });
    }
    return report;
  }

  private count(report: JanitorReport, what: keyof JanitorCounts, line: string, bytes?: number): void {
    report.actions.push(line);
    report.counts[what] += 1;
    report.counts.bytes += bytes ?? 0;
  }

  /** No git call: a worktree kept for an altered pointer is not looked into at all. */
  private async keep(report: { kept: KeptWorktree[] }, c: Candidate, bytes: number | undefined, reason: string, trusted?: Trusted, head?: string): Promise<void> {
    const times = [c.path, ...(trusted !== undefined ? [join(trusted.admin, "index"), join(trusted.admin, "logs", "HEAD")] : [])];
    const untouchedSince = Math.max(0, ...(await Promise.all(times.map((p) => stat(p).then((s) => s.mtimeMs, () => 0)))));
    report.kept.push({ path: c.path, ticket: c.ticket, reason, untouchedSince, ...(bytes !== undefined ? { bytes } : {}), ...(head !== undefined ? { head } : {}) });
  }

  /**
   * The worktree's folder in Klyro's clone, found from the clone's side and
   * checked both ways; or why it cannot be trusted. Its own `.git` file is
   * only compared, never followed.
   */
  private async trust(c: Candidate): Promise<Trusted | string> {
    const repoDir = this.repoDir(c.owner, c.repo);
    const problem = await this.cloneProblem(repoDir);
    if (problem !== undefined) return `Klyro's clone cannot be trusted: ${problem}`;
    const commonDir = join(repoDir, ".git");
    const real = await realpath(c.path).catch(() => c.path);
    const pointers = new Set([join(c.path, ".git"), join(real, ".git")]);
    const admins: string[] = [];
    for (const id of await dirs(join(commonDir, "worktrees"))) {
      const admin = join(commonDir, "worktrees", id);
      const gitdir = await readPlain(join(admin, "gitdir"));
      if (gitdir !== undefined && pointers.has(gitdir)) admins.push(admin);
    }
    if (admins.length === 0) return "it is not a worktree of Klyro's clone; look at it and delete it by hand";
    const [admin] = admins;
    if (admins.length > 1 || admin === undefined) return "git pointer altered: several worktree records name it";
    const realAdmin = await realpath(admin).catch(() => admin);
    const pointer = await readPlain(join(c.path, ".git"));
    if (pointer !== `gitdir: ${admin}` && pointer !== `gitdir: ${realAdmin}`) return "git pointer altered: its .git does not point at its record in Klyro's clone";
    const adminInfo = await lstat(admin).catch(() => undefined);
    const common = await readPlain(join(admin, "commondir"));
    const realCommon = await realpath(commonDir).catch(() => commonDir);
    const commonReal = common === undefined ? undefined : await realpath(resolve(admin, common)).catch(() => undefined);
    if (adminInfo?.isDirectory() !== true || commonReal !== realCommon) return "git pointer altered: its record does not point back at Klyro's clone";
    const key = await unexpectedConfig(this.deps.run, join(admin, "config.worktree"));
    if (key !== undefined) return `its git config sets ${key}, which Klyro does not set`;
    const head = await readPlain(join(admin, "HEAD"));
    const branch = head?.startsWith("ref: refs/heads/") === true ? head.slice("ref: refs/heads/".length) : undefined;
    return { admin, ...(branch !== undefined ? { branch } : {}) };
  }

  private async cloneProblem(repoDir: string): Promise<string | undefined> {
    if (!this.clones.has(repoDir)) this.clones.set(repoDir, await cloneProblem(this.deps.run, repoDir));
    return this.clones.get(repoDir);
  }

  /**
   * Whether removing the worktree could lose work: an uncommitted change
   * (untracked files count), an ignored file that is not a dependency or
   * build folder, a commit not on GitHub, or a commit made on a detached
   * HEAD that no branch, remote branch or PR head holds.
   */
  private async checkWork(c: Candidate, trusted: Trusted, clerk: Tickets): Promise<{ reason?: string; head?: string; unpushed?: boolean }> {
    const at = { repoDir: this.repoDir(c.owner, c.repo), gitDir: trusted.admin, workTree: c.path };
    // A submodule's own repo (its config, its attributes) is the worker's: git is never let near it.
    const files = await this.git(at, ["ls-files", "--stage"]);
    if (files.code !== 0) return { reason: `git could not list its files: ${firstLine(files.stderr)}` };
    if (files.stdout.split("\n").some((l) => l.startsWith("160000 "))) return { reason: "contains a submodule; look at it and delete it by hand" };
    const status = await this.git(at, ["status", "--porcelain", "--untracked-files=normal", "--ignored", "--ignore-submodules=all"]);
    if (status.code !== 0) return { reason: `git could not read its status: ${firstLine(status.stderr)}` };
    const lines = status.stdout.split("\n").filter((l) => l.trim() !== "");
    const changed = lines.filter((l) => !l.startsWith("!! ")).length;
    const local = lines.filter((l) => l.startsWith("!! ")).map((l) => unquote(l.slice(3))).filter((p) => !this.disposable(p));
    const headRead = await this.git(at, ["rev-parse", "--verify", "HEAD"]);
    const head = headRead.code === 0 ? headRead.stdout.trim() : "";
    const withHead = head !== "" ? { head } : {};
    if (changed > 0) return { reason: `${changed} uncommitted change${changed === 1 ? "" : "s"}`, ...withHead };
    if (local.length > 0) return { reason: `local-only files: ${local.slice(0, 3).join(", ")}${local.length > 3 ? ` and ${local.length - 3} more` : ""}`, ...withHead };
    if (head === "") return { reason: "git could not read its HEAD" };
    const heads = clerk.pullHeads[c.ticket]?.heads ?? [];
    const unpushed = await this.notOnGitHub(at, [head], heads, false);
    if (unpushed > 0) return { reason: `${unpushed} commit${unpushed === 1 ? "" : "s"} not on GitHub`, head, unpushed: true };
    const detached = await this.detachedCommits(at, trusted.branch, heads);
    if (detached > 0) return { reason: `local-only commits: ${detached} made on a detached HEAD that no branch holds`, head };
    return { head };
  }

  /**
   * How many commits reachable from `shas` are held by no remote branch, no
   * fetched PR head and no PR head the clerk saw (and, with `branches`, no
   * local branch); 0 means all are. Unknown heads are skipped.
   */
  private async notOnGitHub(at: GitTarget, shas: readonly string[], heads: readonly string[], branches: boolean): Promise<number> {
    const counted = await this.git(at, [
      "rev-list", "--count", "--ignore-missing", ...shas, "--not", "--remotes", `--glob=${PULL_REFS}/*`, ...(branches ? ["--branches"] : []), ...heads.filter(isSha),
    ]);
    const count = counted.code === 0 ? Number(counted.stdout.trim()) : Number.NaN;
    return Number.isFinite(count) ? count : Math.max(1, shas.length);
  }

  /** Commits in HEAD's reflog but not its branch's (made while detached) that nothing else holds. */
  private async detachedCommits(at: GitTarget, branch: string | undefined, heads: readonly string[]): Promise<number> {
    const log = async (ref: string) => {
      const read = await this.git(at, ["log", "-g", "--format=%H", ref]);
      return read.code === 0 ? read.stdout.split("\n").map((l) => l.trim()).filter(isSha) : [];
    };
    const onBranch = new Set(branch !== undefined ? await log(`refs/heads/${branch}`) : []);
    const only = [...new Set(await log("HEAD"))].filter((sha) => !onBranch.has(sha)).slice(0, 500);
    if (only.length === 0) return 0;
    return this.notOnGitHub(at, only, heads, true);
  }

  private disposable(path: string): boolean {
    const parts = path.replace(/\/+$/, "").split("/");
    const name = parts.at(-1) ?? "";
    return this.deps.config.disposableIgnored.some((p) => (p.startsWith("*.") ? name.endsWith(p.slice(1)) : parts.includes(p)));
  }

  /**
   * A finished ticket's commits that are on no remote branch may be in a PR
   * GitHub merged before the clerk kept PR heads. Fetches each of its PRs'
   * heads once into refs/klyro/pull/<n>, from github.com over HTTPS only.
   * Returns whether anything was fetched.
   */
  private async fetchPulls(c: Candidate, clerk: Tickets, state: JanitorState, report: { notes: string[] }): Promise<boolean> {
    if (state.fetched[c.ticket] !== undefined) return false;
    state.fetched[c.ticket] = this.now;
    let any = false;
    for (const n of await this.pullNumbers(c, clerk)) {
      const fetched = await this.git(
        this.cloneTarget(c.owner, c.repo),
        [
          ...SAFE_GIT_NETWORK,
          ...GH_CREDENTIALS,
          "fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head",
          `https://github.com/${c.owner}/${c.repo}.git`,
          `+refs/pull/${n}/head:${PULL_REFS}/${n}`,
        ],
        5 * 60_000,
      );
      if (fetched.code === 0) any = true;
      else report.notes.push(`could not fetch PR #${n}'s head for ${c.ticket}: ${firstLine(fetched.stderr)}`);
    }
    return any;
  }

  /** The ticket's PRs in its own repo, from the track's events (`merged`, `pr-opened`, `pr-closed`). */
  private async pullNumbers(c: Candidate, clerk: Tickets): Promise<number[]> {
    const track = clerk.tickets[c.ticket]?.track;
    if (track === undefined || this.deps.events === undefined) return [];
    const events = await this.deps.events.read(parseIssueRef(track), 0).catch(() => []);
    const numbers = new Set<number>();
    for (const e of events) {
      if (e.ticket?.toLowerCase() !== c.ticket || e.pr === undefined) continue;
      try {
        const pr = parseIssueRef(e.pr);
        if (pr.owner.toLowerCase() === c.owner && pr.repo.toLowerCase() === c.repo) numbers.add(pr.number);
      } catch {
        // not a PR ref
      }
    }
    return [...numbers];
  }

  /** A gone worker record of a finished ticket is forgotten with its folder; a running or exited one is the owner's. */
  private async forgetGoneWorker(c: Candidate, finished: boolean): Promise<void> {
    if (!finished) return;
    for (const v of await this.deps.sessions.list()) {
      if (v.record.role !== "worker" || v.state !== "gone" || v.record.name !== c.session) continue;
      await this.deps.registry.remove(v.record.name);
    }
  }

  /** `gone` holds the worktrees this sweep removed, or would remove in a dry run: their branches are free. */
  private async sweepBranches(report: JanitorReport, clerk: Tickets, dry: boolean, gone: ReadonlySet<string>, state: JanitorState): Promise<void> {
    for (const { owner, repo, dir } of await this.cloneDirs()) {
      const problem = await this.cloneProblem(dir);
      if (problem !== undefined) {
        report.notes.push(`left ${dir} alone: ${problem}`);
        continue;
      }
      const at = this.cloneTarget(owner, repo);
      if (!dry) await this.git(at, ["worktree", "prune"]);
      const refs = await this.git(at, ["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads/klyro/"]);
      if (refs.code !== 0) continue;
      const checkedOut = new Set((await this.worktreeList(at)).filter((e) => !gone.has(e.path)).map((e) => e.branch));
      for (const line of refs.stdout.split("\n")) {
        const [branch = "", sha = ""] = line.trim().split(" ");
        const number = /^klyro\/(\d+)$/.exec(branch)?.[1];
        if (number === undefined || !isSha(sha) || checkedOut.has(branch)) continue;
        const ticket = `${owner}/${repo}#${number}`;
        const info = clerk.tickets[ticket];
        if (info === undefined || !(info.closed || info.status === "done")) continue;
        const heads = clerk.pullHeads[ticket]?.heads ?? [];
        const candidate: Candidate = { owner, repo, number: Number(number), path: "", ticket, session: SessionService.nameFor("worker", parseIssueRef(ticket)) };
        let unpushed = await this.notOnGitHub(at, [sha], heads, false);
        if (unpushed > 0 && !dry && (await this.fetchPulls(candidate, clerk, state, report))) unpushed = await this.notOnGitHub(at, [sha], heads, false);
        if (unpushed > 0) {
          report.notes.push(`kept ${branch} in ${dir}: ${ticket} is finished but ${unpushed} commit${unpushed === 1 ? " is" : "s are"} not on GitHub`);
          continue;
        }
        if (dry) {
          this.count(report, "branches", `would delete branch ${branch} in ${dir}`);
          continue;
        }
        const deleted = await this.withSessionsLock(report, async () => {
          if (liveNames(await this.deps.sessions.list()).has(candidate.session)) return false;
          // Checked again under the lock: the branch must still be where the check saw it.
          const tip = await this.git(at, ["rev-parse", "--verify", `refs/heads/${branch}`]);
          if (tip.code !== 0 || tip.stdout.trim() !== sha || (await this.notOnGitHub(at, [sha], heads, false)) > 0) {
            report.notes.push(`kept ${branch} in ${dir}: it changed while the janitor looked`);
            return false;
          }
          // -D: a squash merge leaves the branch unmerged in git's eyes; the check above saw every commit on GitHub.
          const result = await this.git(at, ["branch", "-D", branch]);
          if (result.code !== 0) report.notes.push(`git would not delete ${branch} in ${dir}: ${firstLine(result.stderr)}`);
          return result.code === 0;
        });
        if (deleted === true) this.count(report, "branches", `deleted branch ${branch} in ${dir}`);
      }
    }
  }

  /** `sessions/<name>/` folders and `sent/` files of sessions no longer in sessions.json. */
  private async sweepSessionFiles(report: JanitorReport, dry: boolean): Promise<void> {
    const work = async () => {
      const names = new Set((await this.deps.registry.list()).map((r) => r.name));
      const sent = new Set([...names].map((n) => sentFile(this.deps.stateDir, n)));
      const stale: string[] = [];
      for (const dir of await readdir(join(this.deps.stateDir, "sessions")).catch((): string[] => [])) {
        if (/^[A-Za-z0-9_-]{1,200}$/.test(dir) && !names.has(dir)) stale.push(join(this.deps.stateDir, "sessions", dir));
      }
      for (const file of await readdir(join(this.deps.stateDir, "sent")).catch((): string[] => [])) {
        const path = join(this.deps.stateDir, "sent", file);
        if (/^[0-9a-f]{16}(\.lock)?$/.test(file) && !sent.has(path.replace(/\.lock$/, ""))) stale.push(path);
      }
      for (const path of stale) {
        if (!dry) await rm(path, { recursive: true, force: true });
        report.counts.sessionFiles += 1;
      }
      if (stale.length > 0) report.actions.push(`${dry ? "would remove" : "removed"} ${stale.length} leftover session file${stale.length === 1 ? "" : "s"}`);
    };
    if (dry) await work();
    else await this.withSessionsLock(report, work);
  }

  /**
   * Removes the Docker resources of sessions that are not live. A session
   * whose worktree is still there and whose ticket is not finished may come
   * back (a stopped or paused worker resumes): only its stopped containers
   * go; its networks, volumes and images stay until the worktree is gone or
   * the ticket is done or closed.
   */
  private async sweepDocker(report: JanitorReport, folders: readonly Candidate[], removed: ReadonlySet<string>, clerk: Tickets, dry: boolean, state: JanitorState): Promise<void> {
    const sessions = new Map<string, { ticket: string; worktree: boolean }>();
    for (const r of await this.deps.registry.list()) {
      if (r.role === "worker") sessions.set(r.name, { ticket: r.ref.toLowerCase(), worktree: false });
    }
    for (const c of folders) sessions.set(c.session, { ticket: c.ticket, worktree: !removed.has(c.path) });
    const docker = new DockerJanitor(this.deps.run, await dockerRoots(this.deps.stateDir));
    const found = await docker.find(new Set(sessions.keys()));
    if (!found.available) {
      // Docker is optional: absent or stopped, nothing of it is cleaned and nothing fails.
      if (found.note !== undefined) report.notes.push(`docker skipped: ${found.note}`);
      if (!dry) state.docker = found.note;
      return;
    }
    if (!dry) delete state.docker;
    for (const line of found.ambiguous) report.notes.push(`left docker ${line}`);
    const pick = (live: ReadonlySet<string>): DockerItem[] =>
      found.items.filter((i) => {
        if (i.kind === "image" && i.dangling === true && i.createdAt !== undefined && this.now - i.createdAt >= DANGLING_AFTER_MS) return true;
        if (live.has(i.session)) return false;
        const info = sessions.get(i.session);
        const ticket = info === undefined ? undefined : clerk.tickets[info.ticket];
        const finished = ticket !== undefined && (ticket.closed || ticket.status === "done");
        if (finished || info?.worktree !== true) return true;
        return i.kind === "container" && i.running !== true;
      });
    const describe = (i: DockerItem) => `${i.kind} ${i.name}${i.bytes !== undefined ? ` (${formatBytes(i.bytes)})` : ""}`;
    if (dry) {
      for (const i of pick(liveNames(await this.deps.sessions.list()))) this.count(report, "docker", `would remove docker ${describe(i)}`, i.bytes);
      return;
    }
    await this.withSessionsLock(report, async () => {
      const items = pick(liveNames(await this.deps.sessions.list()));
      if (items.length === 0) return;
      const result = await docker.remove(items);
      report.notes.push(...result.notes);
      for (const i of result.removed) this.count(report, "docker", `removed docker ${describe(i)}`, i.bytes);
    });
  }

  /**
   * Tells a track's manager once about a kept worktree nothing touched for
   * `reportKeptAfterDays`, so someone decides about the work in it. A report
   * is remembered until the folder is gone; with an unreadable state file,
   * every kept worktree counts as reported, so no manager is woken twice.
   */
  private async reportKept(report: JanitorReport, state: JanitorState, clerk: Pick<ClerkState, "tickets">, unreadable: boolean): Promise<void> {
    const after = this.deps.config.reportKeptAfterDays * 24 * 60 * 60_000;
    for (const key of Object.keys(state.reported)) {
      const path = key.slice(0, key.lastIndexOf("@"));
      if (!(await stat(path).then(() => true, () => false))) delete state.reported[key];
    }
    const byTrack = new Map<string, Array<{ key: string; event: NewEvent }>>();
    for (const k of report.kept) {
      const key = `${k.path}@${k.head ?? ""}`;
      if (unreadable) state.reported[key] ??= this.now;
      const track = clerk.tickets[k.ticket]?.track;
      if (track === undefined || this.now - k.untouchedSince < after || state.reported[key] !== undefined) continue;
      const list = byTrack.get(track) ?? [];
      list.push({
        key,
        event: {
          type: "worktree-kept",
          ticket: k.ticket,
          detail: `${k.path} (${sizeText(k.bytes)}) has had no change for ${Math.floor((this.now - k.untouchedSince) / 86_400_000)} days and is kept: ${k.reason}. Push or drop that work, then the janitor removes it`,
        },
      });
      byTrack.set(track, list);
    }
    for (const [track, items] of byTrack) {
      try {
        await this.deps.events?.append(parseIssueRef(track), items.map((i) => i.event));
        for (const { key } of items) state.reported[key] = this.now;
      } catch (error) {
        report.notes.push(`${track}: could not tell the manager about kept worktrees (${(error as Error).message})`);
      }
    }
  }

  /** Runs `fn` under the sessions lock; once the lock could not be had, the rest waits for the next sweep. */
  private async withSessionsLock<T>(report: { notes: string[] }, fn: () => Promise<T>): Promise<T | undefined> {
    if (this.lockBlocked) return undefined;
    try {
      return await withLock(join(this.deps.stateDir, "sessions.lock"), { clock: this.deps.clock, waitMs: SESSIONS_LOCK_WAIT_MS }, fn);
    } catch (error) {
      if (!(error instanceof LockTimeoutError)) throw error;
      this.lockBlocked = true;
      report.notes.push("a session start or stop held the sessions lock; the rest is left for the next sweep");
      return undefined;
    }
  }

  private repoDir(owner: string, repo: string): string {
    return join(this.deps.stateDir, "repos", owner, repo);
  }

  private cloneTarget(owner: string, repo: string): GitTarget {
    return { repoDir: this.repoDir(owner, repo), gitDir: join(this.repoDir(owner, repo), ".git") };
  }

  /** Klyro's clones, `<state>/repos/<owner>/<repo>`; never a checkout of the owner's own. */
  private async cloneDirs(): Promise<Array<{ owner: string; repo: string; dir: string }>> {
    const out: Array<{ owner: string; repo: string; dir: string }> = [];
    const root = join(this.deps.stateDir, "repos");
    for (const owner of await dirs(root)) {
      for (const repo of await dirs(join(root, owner))) {
        const dir = join(root, owner, repo);
        if (await stat(join(dir, ".git")).then(() => true, () => false)) out.push({ owner, repo, dir });
      }
    }
    return out;
  }

  /** `<state>/worktrees/<owner>/<repo>/<n>` folders. */
  private async worktreeFolders(): Promise<Candidate[]> {
    const out: Candidate[] = [];
    for (const owner of await dirs(this.worktreesDir)) {
      for (const repo of await dirs(join(this.worktreesDir, owner))) {
        for (const n of await dirs(join(this.worktreesDir, owner, repo))) {
          if (!/^\d+$/.test(n)) continue;
          const number = Number(n);
          out.push({
            owner,
            repo,
            number,
            path: join(this.worktreesDir, owner, repo, n),
            ticket: `${owner}/${repo}#${number}`.toLowerCase(),
            session: SessionService.nameFor("worker", { owner, repo, number }),
          });
        }
      }
    }
    return out;
  }

  private async worktreeList(at: GitTarget): Promise<Array<{ path: string; branch?: string }>> {
    const listed = await this.git(at, ["worktree", "list", "--porcelain"]);
    if (listed.code !== 0) return [];
    const out: Array<{ path: string; branch?: string }> = [];
    for (const line of listed.stdout.split("\n")) {
      if (line.startsWith("worktree ")) out.push({ path: line.slice("worktree ".length) });
      else if (line.startsWith("branch refs/heads/") && out.length > 0) {
        const last = out[out.length - 1];
        if (last !== undefined) out[out.length - 1] = { ...last, branch: line.slice("branch refs/heads/".length) };
      }
    }
    return out;
  }

  /**
   * Each folder's size in bytes, from `du -sk` one folder at a time: a size
   * is reused while the folder's change time stays the same, one folder gets
   * DU_ONE_MS and the sweep DU_BUDGET_MS. Past that a size is unknown.
   */
  private async sizes(candidates: readonly Candidate[], state: JanitorState): Promise<Map<string, number>> {
    const sizes = new Map<string, number>();
    const kept: JanitorState["sizes"] = {};
    const deadline = this.now + DU_BUDGET_MS;
    for (const c of candidates) {
      const mtime = await stat(c.path).then((s) => s.mtimeMs, () => undefined);
      if (mtime === undefined) continue;
      const cached = state.sizes[c.path];
      if (cached !== undefined && cached.mtime === mtime) {
        sizes.set(c.path, cached.bytes);
        kept[c.path] = cached;
        continue;
      }
      const left = deadline - this.now;
      if (left <= 0) continue;
      // du does not follow links; a folder it cannot read in full still prints its total.
      const result = await this.deps.run("du", ["-sk", c.path], { timeoutMs: Math.min(DU_ONE_MS, left) });
      const kb = /^(\d+)\s/.exec(result.stdout)?.[1];
      if (result.code === 124 || kb === undefined) continue;
      const bytes = Number(kb) * 1024;
      sizes.set(c.path, bytes);
      kept[c.path] = { mtime, bytes };
    }
    state.sizes = kept;
    return sizes;
  }

  /**
   * Every call: the clone checked again just before it (another worker may
   * have changed it since the scan), an explicit git dir (and work tree), no
   * hooks, fsmonitor, untracked cache, submodules, gc or filters, no GIT_*
   * variables.
   */
  private async git(at: GitTarget, args: readonly string[], timeoutMs = 10 * 60_000) {
    const filters = await this.ownerFilters();
    const guard = await guardRepo(this.deps.run, at.repoDir, at.workTree !== undefined ? at.gitDir : undefined);
    if ("problem" in guard) return { code: 1, stdout: "", stderr: `Klyro's clone cannot be trusted: ${guard.problem}` };
    return this.deps.run(
      "git",
      [`--git-dir=${at.gitDir}`, ...(at.workTree !== undefined ? [`--work-tree=${at.workTree}`] : []), ...SAFE_GIT_CONFIG, ...filters, ...guard.args, ...args],
      { timeoutMs, env: safeGitEnv(), cwd: at.workTree ?? at.gitDir },
    );
  }

  /**
   * Filter drivers the owner's global or system config defines (git-lfs,
   * say) are turned off for the janitor's calls: a worktree's
   * `.gitattributes` could name one.
   */
  private async ownerFilters(): Promise<string[]> {
    if (this.filters !== undefined) return this.filters;
    const drivers = new Set<string>();
    for (const scope of ["--system", "--global"]) {
      const listed = await this.deps.run("git", ["config", scope, "--includes", "--name-only", "--get-regexp", "^filter\\."], {
        env: safeGitEnv(),
        cwd: this.deps.stateDir,
        timeoutMs: 30_000,
      });
      for (const key of listed.stdout.split("\n")) {
        const match = /^filter\.(.+)\.[^.]+$/.exec(key.trim());
        if (match?.[1] !== undefined) drivers.add(match[1]);
      }
    }
    this.filters = [...drivers].flatMap((d) => driverOff("filter", d));
    return this.filters;
  }
}

/**
 * What a stopped worker leaves that its stop does not remove: its sent-message
 * file and, once its worktree is gone, its Docker resources. A worker stopped
 * with its worktree kept may resume, so its containers and volumes stay. The
 * caller holds the sessions lock. Never throws; what it noted is written to
 * janitor.log.
 */
export async function cleanEndedSession(
  deps: Pick<JanitorDeps, "run" | "stateDir" | "config" | "clock">,
  record: SessionRecord,
  options: { readonly keepWorktree?: boolean } = {},
): Promise<void> {
  if (!deps.config.enabled) return;
  const notes: string[] = [];
  try {
    await rm(sentFile(deps.stateDir, record.name), { force: true });
    await rm(`${sentFile(deps.stateDir, record.name)}.lock`, { force: true });
    if (!deps.config.docker || options.keepWorktree === true) return;
    if (record.worktree !== undefined && (await stat(record.worktree.path).then(() => true, () => false))) return;
    const docker = new DockerJanitor(deps.run, await dockerRoots(deps.stateDir));
    const found = await docker.find(new Set([record.name]));
    if (found.note !== undefined) notes.push(`docker skipped: ${found.note}`);
    notes.push(...found.ambiguous.map((a) => `left docker ${a}`));
    const mine = found.items.filter((i) => i.session === record.name);
    if (mine.length > 0) {
      const result = await docker.remove(mine);
      notes.push(...result.notes, ...result.removed.map((i) => `removed docker ${i.kind} ${i.name}`));
    }
  } catch (error) {
    notes.push(`cleanup failed: ${(error as Error).message}`);
  } finally {
    if (notes.length > 0) {
      await logLine(deps.stateDir, { at: new Date(deps.clock.now()).toISOString(), session: record.name, notes }).catch(() => undefined);
    }
  }
}

/** The worktrees folder as Klyro names it and as the system resolves it, for paths Docker reports. */
async function dockerRoots(stateDir: string): Promise<string[]> {
  const dir = join(stateDir, "worktrees");
  const real = await realpath(dir).catch(() => dir);
  return real === dir ? [dir] : [dir, real];
}

async function logLine(stateDir: string, line: Record<string, unknown>): Promise<void> {
  await appendFile(join(stateDir, "janitor.log"), `${JSON.stringify(line)}\n`, { mode: 0o600 });
}

function isWorking(clerk: Pick<ClerkState, "tickets">, ticket: string): boolean {
  const info = clerk.tickets[ticket];
  return info !== undefined && !info.closed && info.status === "working";
}

function isSha(text: string): boolean {
  return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(text);
}

/** git quotes a path with unusual characters in porcelain output. */
function unquote(path: string): string {
  return path.startsWith('"') && path.endsWith('"') ? path.slice(1, -1) : path;
}

function liveNames(sessions: readonly SessionView[]): Set<string> {
  return new Set(sessions.filter((v) => LIVE.has(v.state)).map((v) => v.record.name));
}

async function dirs(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

/** Bytes as people read them: "1.2 GB", "340 MB". */
export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${unit === 0 || value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** A size, or "size unknown" when it could not be measured in time. */
export function sizeText(bytes: number | undefined): string {
  return bytes === undefined ? "size unknown" : formatBytes(bytes);
}
