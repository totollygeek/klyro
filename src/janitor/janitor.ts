import { appendFile, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { join } from "node:path";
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
import { SessionService, type SessionState, type SessionView } from "../sessions/service.js";
import { parseIssueRef } from "../tickets/ref.js";
import { DANGLING_AFTER_MS, type DockerItem, DockerJanitor } from "./docker.js";

/** States in which a session counts as live: its worktree and containers are in use. */
const LIVE: ReadonlySet<SessionState> = new Set(["running", "needs-trust", "needs-attention"]);

/** How long the janitor waits for a session start or stop to finish before it leaves the rest for the next sweep. */
const SESSIONS_LOCK_WAIT_MS = 5 * 60_000;

const keptSchema = z.strictObject({
  path: z.string(),
  /** The ticket, as `owner/repo#n` in lower case. */
  ticket: z.string(),
  reason: z.string(),
  bytes: z.number(),
  /** The newer of the folder's change time and its last commit, epoch ms. */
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
  /** Every worktree folder as last measured. */
  worktrees: z.strictObject({ count: z.number(), bytes: z.number() }).default({ count: 0, bytes: 0 }),
  kept: z.array(keptSchema).default([]),
  /** What the last sweep removed. */
  last: countsSchema.prefault({}),
  /** What every sweep removed, added up. */
  total: countsSchema.prefault({}),
  /** Kept worktrees already reported to a manager, keyed `<path>@<head>`. */
  reported: z.record(z.string(), z.number()).default({}),
  /** Why Docker was skipped on the last sweep, when it was. */
  docker: z.string().optional(),
});

export type JanitorState = z.infer<typeof stateSchema>;

function emptyState(): JanitorState {
  return stateSchema.parse({ version: 1 });
}

export function janitorStateFile(stateDir: string): string {
  return join(stateDir, "janitor.json");
}

/** The janitor's last results, or an empty state when it never ran or the file is broken. */
export async function readJanitorState(stateDir: string): Promise<JanitorState> {
  let text: string;
  try {
    text = await readFile(janitorStateFile(stateDir), "utf8");
  } catch (error) {
    if (isNotFound(error)) return emptyState();
    throw error;
  }
  try {
    const parsed = stateSchema.safeParse(JSON.parse(text));
    if (parsed.success) return parsed.data;
  } catch {
    // a broken file starts over
  }
  return emptyState();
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
  readonly events?: Pick<EventBus, "append">;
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

/**
 * The janitor: removes what Klyro's workers leave behind once nothing needs
 * it, and only what Klyro made. Pure code, no model call.
 *
 * - Worktrees under `<state>/worktrees` with no live session whose ticket is
 *   not being worked on, when they hold no uncommitted change and every
 *   commit is on GitHub (on a remote branch, or a PR head the clerk saw).
 *   Others are kept and reported.
 * - `klyro/<n>` branches in Klyro's own clones whose ticket is done or
 *   closed, once their tip is on GitHub; then `git worktree prune`.
 * - Session folders and sent-message files of sessions Klyro no longer lists.
 * - Docker resources of worker sessions that are not live (see docker.ts).
 *
 * Each removal runs under the sessions lock and checks again that no session
 * of that ticket started meanwhile, so a fresh worktree is never removed.
 */
export class Janitor {
  private readonly docker: DockerJanitor;
  private lockBlocked = false;

  constructor(private readonly deps: JanitorDeps) {
    this.docker = new DockerJanitor(deps.run, [this.worktreesDir]);
  }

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
    const state = await readJanitorState(this.deps.stateDir);
    const interval = this.deps.config.intervalMinutes * 60_000;
    if (options.force !== true && !dry && state.lastRun !== undefined && this.now - state.lastRun < interval) {
      return { busy: false, skipped: "swept less than janitor.intervalMinutes ago", actions: [], kept: [], notes: [], counts: countsSchema.parse({}) };
    }
    this.lockBlocked = false;
    const report = { busy: false, actions: [] as string[], kept: [] as KeptWorktree[], notes: [] as string[], counts: countsSchema.parse({}) };
    const clerk = await this.deps.clerkState();
    const sessions = await this.deps.sessions.list();
    const live = liveNames(sessions);

    const candidates = await this.worktreeFolders();
    const sizes = await this.sizes(candidates.map((c) => c.path));
    const listed = new Map<string, Array<{ path: string; branch?: string }>>();
    const worktreesOf = async (owner: string, repo: string) => {
      const key = `${owner}/${repo}`;
      let entries = listed.get(key);
      if (entries === undefined) {
        entries = await this.worktreeList(this.repoDir(owner, repo));
        listed.set(key, entries);
      }
      return entries;
    };

    const removedPaths = new Set<string>();
    for (const c of candidates) {
      if (live.has(c.session)) continue;
      const info = clerk.tickets[c.ticket];
      // Being worked on: a worker may start again in it at any moment.
      if (info !== undefined && !info.closed && info.status === "working") continue;
      const bytes = sizes.get(c.path) ?? 0;
      const keep = (reason: string, head?: string) => this.keep(report, c, bytes, reason, head);
      if (info === undefined) {
        await keep("its ticket is not on a track Klyro reads, so the janitor cannot tell whether it is still needed");
        continue;
      }
      const entries = await worktreesOf(c.owner, c.repo);
      const real = await realpath(c.path).catch(() => c.path);
      if (!entries.some((e) => e.path === c.path || e.path === real)) {
        await keep("it is not a worktree of Klyro's clone; look at it and delete it by hand");
        continue;
      }
      const verdict = await this.checkWork(c.path, clerk.pullHeads[c.ticket]?.heads ?? []);
      if (verdict.reason !== undefined) {
        await keep(verdict.reason, verdict.head);
        continue;
      }
      if (dry) {
        removedPaths.add(c.path).add(real);
        report.actions.push(`would remove worktree ${c.path} (${formatBytes(bytes)})`);
        report.counts.worktrees += 1;
        report.counts.bytes += bytes;
        continue;
      }
      const done = await this.withSessionsLock(report, async () => {
        if (liveNames(await this.deps.sessions.list()).has(c.session)) return false;
        const removed = await this.git(this.repoDir(c.owner, c.repo), ["worktree", "remove", c.path]);
        if (removed.code !== 0) {
          await keep(`git would not remove it: ${firstLine(removed.stderr)}`, verdict.head);
          return false;
        }
        await this.forgetGoneWorker(c, info.closed || info.status === "done");
        return true;
      });
      if (done === true) {
        removedPaths.add(c.path).add(real);
        report.actions.push(`removed worktree ${c.path} (${formatBytes(bytes)})`);
        report.counts.worktrees += 1;
        report.counts.bytes += bytes;
      }
    }

    await this.sweepBranches(report, clerk, dry, removedPaths);
    await this.sweepSessionFiles(report, dry);
    if (this.deps.config.docker) await this.sweepDocker(report, candidates, dry, state);

    if (!dry) {
      const remaining = candidates.filter((c) => !removedPaths.has(c.path));
      state.worktrees = { count: remaining.length, bytes: remaining.reduce((sum, c) => sum + (sizes.get(c.path) ?? 0), 0) };
      await this.reportKept(report, state, clerk);
      state.lastRun = this.now;
      state.kept = report.kept;
      state.last = { ...report.counts };
      for (const key of Object.keys(report.counts) as Array<keyof JanitorCounts>) state.total[key] += report.counts[key];
      await writeFileAtomic(janitorStateFile(this.deps.stateDir), `${JSON.stringify(state, null, 2)}\n`);
      if (report.actions.length > 0) {
        const line = { at: new Date(this.now).toISOString(), ...report.counts, removed: report.actions };
        await appendFile(join(this.deps.stateDir, "janitor.log"), `${JSON.stringify(line)}\n`, { mode: 0o600 });
      }
    }
    return report;
  }

  private async keep(report: { kept: KeptWorktree[] }, c: Candidate, bytes: number, reason: string, head?: string): Promise<void> {
    const folder = await stat(c.path).then((s) => s.mtimeMs, () => 0);
    const committed = Number((await this.git(c.path, ["log", "-1", "--format=%ct"])).stdout.trim()) * 1000;
    const untouchedSince = Math.max(folder, Number.isFinite(committed) ? committed : 0);
    report.kept.push({ path: c.path, ticket: c.ticket, reason, bytes, untouchedSince, ...(head !== undefined ? { head } : {}) });
  }

  /**
   * Whether removing the worktree could lose work: an uncommitted change
   * (untracked files count; ignored ones such as node_modules do not) or a
   * commit that is on no remote branch and is no PR head the clerk saw.
   */
  private async checkWork(path: string, heads: readonly string[]): Promise<{ reason?: string; head?: string }> {
    const status = await this.git(path, ["status", "--porcelain", "--untracked-files=normal"]);
    if (status.code !== 0) return { reason: `git could not read its status: ${firstLine(status.stderr)}` };
    const changed = status.stdout.split("\n").filter((l) => l.trim() !== "").length;
    const head = (await this.git(path, ["rev-parse", "HEAD"])).stdout.trim();
    if (changed > 0) return { reason: `${changed} uncommitted change${changed === 1 ? "" : "s"}`, ...(head !== "" ? { head } : {}) };
    if (head === "") return { reason: "git could not read its HEAD" };
    const unpushed = await this.unpushed(path, head, heads);
    if (unpushed > 0) return { reason: `${unpushed} commit${unpushed === 1 ? "" : "s"} not on GitHub`, head };
    return { head };
  }

  /** How many commits up to `sha` are on GitHub neither as a remote branch nor under a PR head; 0 means all are. */
  private async unpushed(dir: string, sha: string, heads: readonly string[]): Promise<number> {
    const counted = await this.git(dir, ["rev-list", "--count", sha, "--not", "--remotes"]);
    const count = counted.code === 0 ? Number(counted.stdout.trim()) : Number.NaN;
    if (count === 0) return 0;
    for (const h of heads) {
      if (h === sha) return 0;
      if ((await this.git(dir, ["merge-base", "--is-ancestor", sha, h])).code === 0) return 0;
    }
    return Number.isFinite(count) && count > 0 ? count : 1;
  }

  /** A gone worker record of a finished ticket is forgotten with its folder; a running or exited one is the owner's. */
  private async forgetGoneWorker(c: Candidate, finished: boolean): Promise<void> {
    if (!finished) return;
    const sessions = await this.deps.sessions.list();
    for (const v of sessions) {
      if (v.record.role !== "worker" || v.state !== "gone" || v.record.name !== c.session) continue;
      await this.deps.registry.remove(v.record.name);
    }
  }

  /** `gone` holds the worktrees this sweep removed, or would remove in a dry run: their branches are free. */
  private async sweepBranches(report: JanitorReport, clerk: Pick<ClerkState, "tickets" | "pullHeads">, dry: boolean, gone: ReadonlySet<string>): Promise<void> {
    for (const { owner, repo, dir } of await this.clones()) {
      if (!dry) await this.git(dir, ["worktree", "prune"]);
      const refs = await this.git(dir, ["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads/klyro/"]);
      if (refs.code !== 0) continue;
      const checkedOut = new Set((await this.worktreeList(dir)).filter((e) => !gone.has(e.path)).map((e) => e.branch));
      for (const line of refs.stdout.split("\n")) {
        const [branch = "", sha = ""] = line.trim().split(" ");
        const number = /^klyro\/(\d+)$/.exec(branch)?.[1];
        if (number === undefined || sha === "" || checkedOut.has(branch)) continue;
        const ticket = `${owner}/${repo}#${number}`;
        const info = clerk.tickets[ticket];
        if (info === undefined || !(info.closed || info.status === "done")) continue;
        const unpushed = await this.unpushed(dir, sha, clerk.pullHeads[ticket]?.heads ?? []);
        if (unpushed > 0) {
          report.notes.push(`kept ${branch} in ${dir}: ${ticket} is finished but ${unpushed} commit${unpushed === 1 ? " is" : "s are"} not on GitHub`);
          continue;
        }
        if (dry) {
          report.actions.push(`would delete branch ${branch} in ${dir}`);
          report.counts.branches += 1;
          continue;
        }
        const deleted = await this.withSessionsLock(report, async () => {
          if (liveNames(await this.deps.sessions.list()).has(SessionService.nameFor("worker", parseIssueRef(ticket)))) return false;
          // -D: a squash merge leaves the branch unmerged in git's eyes; the check above saw every commit on GitHub.
          const result = await this.git(dir, ["branch", "-D", branch]);
          if (result.code !== 0) report.notes.push(`git would not delete ${branch} in ${dir}: ${firstLine(result.stderr)}`);
          return result.code === 0;
        });
        if (deleted === true) {
          report.actions.push(`deleted branch ${branch} in ${dir}`);
          report.counts.branches += 1;
        }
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

  private async sweepDocker(report: JanitorReport, candidates: readonly Candidate[], dry: boolean, state: JanitorState): Promise<void> {
    const known = new Set<string>([
      ...candidates.map((c) => c.session),
      ...(await this.deps.registry.list()).filter((r) => r.role === "worker").map((r) => r.name),
    ]);
    const found = await this.docker.find(known);
    if (!found.available) {
      // Docker is optional: absent or stopped, nothing of it is cleaned and nothing fails.
      if (found.note !== undefined) report.notes.push(`docker skipped: ${found.note}`);
      if (!dry) state.docker = found.note;
      return;
    }
    if (!dry) delete state.docker;
    for (const line of found.ambiguous) report.notes.push(`left docker ${line}`);
    const pick = (live: ReadonlySet<string>): DockerItem[] =>
      found.items.filter((i) =>
        i.kind === "image" && i.dangling === true && i.createdAt !== undefined && this.now - i.createdAt >= DANGLING_AFTER_MS ? true : !live.has(i.session),
      );
    const describe = (i: DockerItem) => `${i.kind} ${i.name}${i.bytes !== undefined ? ` (${formatBytes(i.bytes)})` : ""}`;
    if (dry) {
      for (const i of pick(liveNames(await this.deps.sessions.list()))) {
        report.actions.push(`would remove docker ${describe(i)}`);
        report.counts.docker += 1;
        report.counts.bytes += i.bytes ?? 0;
      }
      return;
    }
    await this.withSessionsLock(report, async () => {
      const items = pick(liveNames(await this.deps.sessions.list()));
      if (items.length === 0) return;
      const { removed, notes } = await this.docker.remove(items);
      report.notes.push(...notes);
      for (const i of removed) {
        report.actions.push(`removed docker ${describe(i)}`);
        report.counts.docker += 1;
        report.counts.bytes += i.bytes ?? 0;
      }
    });
  }

  /**
   * Tells a track's manager once about a kept worktree nothing touched for
   * `reportKeptAfterDays`, so someone decides about the work in it.
   */
  private async reportKept(report: JanitorReport, state: JanitorState, clerk: Pick<ClerkState, "tickets">): Promise<void> {
    const after = this.deps.config.reportKeptAfterDays * 24 * 60 * 60_000;
    const keys = new Set<string>();
    const byTrack = new Map<string, Array<{ key: string; event: NewEvent }>>();
    for (const k of report.kept) {
      const key = `${k.path}@${k.head ?? ""}`;
      keys.add(key);
      const track = clerk.tickets[k.ticket]?.track;
      if (track === undefined || this.now - k.untouchedSince < after || state.reported[key] !== undefined) continue;
      const list = byTrack.get(track) ?? [];
      list.push({
        key,
        event: {
          type: "worktree-kept",
          ticket: k.ticket,
          detail: `${k.path} (${formatBytes(k.bytes)}) has had no change for ${Math.floor((this.now - k.untouchedSince) / 86_400_000)} days and is kept: ${k.reason}. Push or drop that work, then the janitor removes it`,
        },
      });
      byTrack.set(track, list);
    }
    for (const key of Object.keys(state.reported)) if (!keys.has(key)) delete state.reported[key];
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

  /** Klyro's clones, `<state>/repos/<owner>/<repo>`; never a checkout of the owner's own. */
  private async clones(): Promise<Array<{ owner: string; repo: string; dir: string }>> {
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

  private async worktreeList(repoDir: string): Promise<Array<{ path: string; branch?: string }>> {
    const listed = await this.git(repoDir, ["worktree", "list", "--porcelain"]);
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

  /** Each folder's size in bytes, from one `du -sk` call. */
  private async sizes(paths: readonly string[]): Promise<Map<string, number>> {
    const sizes = new Map<string, number>();
    if (paths.length === 0) return sizes;
    // A folder du cannot read in full still prints its total; the exit code is ignored.
    const result = await this.deps.run("du", ["-sk", ...paths], { timeoutMs: 30 * 60_000 });
    for (const line of result.stdout.split("\n")) {
      const match = /^(\d+)\s+(.+)$/.exec(line);
      if (match?.[1] !== undefined && match[2] !== undefined) sizes.set(match[2], Number(match[1]) * 1024);
    }
    return sizes;
  }

  private git(dir: string, args: readonly string[]) {
    return this.deps.run("git", ["-C", dir, ...args], { timeoutMs: 10 * 60_000 });
  }
}

/**
 * What a stopped worker leaves that its stop does not remove: its Docker
 * resources and its sent-message file. The caller holds the sessions lock;
 * docker absent or stopped is skipped.
 */
export async function cleanEndedSession(
  deps: Pick<JanitorDeps, "run" | "stateDir" | "config">,
  record: SessionRecord,
): Promise<void> {
  if (!deps.config.enabled) return;
  await rm(sentFile(deps.stateDir, record.name), { force: true });
  await rm(`${sentFile(deps.stateDir, record.name)}.lock`, { force: true });
  if (!deps.config.docker) return;
  const docker = new DockerJanitor(deps.run, [join(deps.stateDir, "worktrees")]);
  const found = await docker.find(new Set([record.name]));
  const mine = found.items.filter((i) => i.session === record.name);
  if (mine.length > 0) await docker.remove(mine);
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
