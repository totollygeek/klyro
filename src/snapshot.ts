import { chmod, mkdir, readdir, realpath, rename, rm, stat, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Clock } from "./clock.js";
import type { KlyroConfig } from "./config.js";
import type { Runner } from "./exec.js";
import { ensurePrivateDir, isNotFound, PRIVATE_DIR_MODE } from "./fsutil.js";
import type { KlyroPaths } from "./paths.js";

/** Not in a snapshot: clones, worktrees, logs and caches are rebuilt or are not Klyro's state. */
export const SNAPSHOT_SKIPS = new Set(["repos", "worktrees", "logs", "cache", "sent", "triage"]);
const NAME = /^klyro-snapshot-(\d{4}-\d{2}-\d{2})\.tar\.gz$/;
/** The Now view warns when the newest snapshot is older than this. */
export const SNAPSHOT_STALE_MS = 2 * 24 * 60 * 60_000;

export interface SnapshotDeps {
  readonly paths: KlyroPaths;
  readonly config: KlyroConfig;
  readonly run: Runner;
  readonly clock: Clock;
  /** Klyro's own install folder; snapshots must not go inside it. */
  readonly installDir?: string;
  readonly home?: string;
}

export interface SnapshotResult {
  readonly file?: string;
  readonly skipped?: string;
  readonly removed: readonly string[];
}

export class SnapshotError extends Error {}

/**
 * The folder snapshots go to, checked to be outside every folder Klyro owns.
 * Links are resolved first, so a link into the state folder is caught too.
 */
export async function snapshotDir(deps: Pick<SnapshotDeps, "paths" | "config" | "installDir" | "home">): Promise<string> {
  const dir = resolve(deps.config.snapshots.dir ?? join(deps.home ?? homedir(), "klyro-snapshots"));
  const real = await realPath(dir);
  for (const own of [deps.paths.stateDir, deps.paths.configDir, deps.installDir]) {
    if (own === undefined) continue;
    const rel = relative(await realPath(resolve(own)), real);
    if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
      throw new SnapshotError(`snapshots.dir ${dir} is inside ${own}; pick a folder outside Klyro's own`);
    }
  }
  return dir;
}

/** realpath, for a path that may not exist yet: its nearest existing parent is resolved. */
async function realPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!isNotFound(error) || dirname(path) === path) return path;
    return join(await realPath(dirname(path)), basename(path));
  }
}

/** Today's date in the owner's time zone, as YYYY-MM-DD. */
export function localDate(at: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(at));
}

/**
 * Writes klyro-snapshot-<date>.tar.gz of the state directory (less clones,
 * worktrees, logs and caches) plus config.json and tracks.json, then removes
 * snapshots older than snapshots.keepDays. `ifDue` skips a day that has one.
 */
export async function takeSnapshot(deps: SnapshotDeps, options: { ifDue?: boolean } = {}): Promise<SnapshotResult> {
  const dir = await snapshotDir(deps);
  // A folder Klyro creates is owner-only; one the owner already has keeps its
  // permissions. Each archive is owner-only either way.
  await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  const today = localDate(deps.clock.now(), deps.config.timeZone);
  const file = join(dir, `klyro-snapshot-${today}.tar.gz`);
  const exists = await stat(file).then(
    () => true,
    () => false,
  );
  if (exists && options.ifDue === true) return { skipped: `today's snapshot exists: ${file}`, removed: await prune(dir, today, deps.config.snapshots.keepDays, deps.clock.now()) };

  const stateEntries = (await readdir(deps.paths.stateDir).catch(() => [])).filter((name) => !SNAPSHOT_SKIPS.has(name) && !name.endsWith(".lock")).sort();
  const configEntries = [];
  for (const name of ["config.json", "tracks.json"]) {
    if (await stat(join(deps.paths.configDir, name)).then(() => true, () => false)) configEntries.push(name);
  }
  if (stateEntries.length === 0 && configEntries.length === 0) return { skipped: "nothing to snapshot yet", removed: [] };

  // config/ and state/ inside the archive keep the two folders apart. A staging
  // folder holds two links named so; tar resolves them as path parts only, and
  // stores any link inside the state as a link, never following it.
  const staging = join(dir, `.staging-${process.pid}`);
  await rm(staging, { recursive: true, force: true });
  await ensurePrivateDir(staging);
  const tmp = `${file}.tmp`;
  try {
    await symlink(deps.paths.configDir, join(staging, "config"));
    await symlink(deps.paths.stateDir, join(staging, "state"));
    const operands = [...configEntries.map((n) => `config/${n}`), ...stateEntries.map((n) => `state/${n}`)];
    // Lock files at any depth stay out: a restored lock would make writers wait for a holder that is gone.
    const result = await deps.run("tar", ["-czf", tmp, "--exclude", "*.lock", "--exclude", ".lock", "-C", staging, ...operands]);
    if (result.code !== 0) {
      await rm(tmp, { force: true });
      throw new SnapshotError(`tar failed: ${result.stderr.trim() || `exit ${result.code}`}`);
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  await chmod(tmp, 0o600);
  await rename(tmp, file);
  return { file, removed: await prune(dir, today, deps.config.snapshots.keepDays, deps.clock.now()) };
}

/** A staging folder or half-written archive this old was left by a run that died. */
const LEFTOVER_AFTER_MS = 60 * 60_000;
const LEFTOVER = /^(\.staging-\d+|klyro-snapshot-\d{4}-\d{2}-\d{2}\.tar\.gz\.tmp)$/;

async function prune(dir: string, today: string, keepDays: number, now: number): Promise<string[]> {
  const cutoff = Date.parse(`${today}T00:00:00Z`) - keepDays * 24 * 60 * 60_000;
  const removed: string[] = [];
  for (const name of await readdir(dir)) {
    const date = NAME.exec(name)?.[1];
    if (date !== undefined && Date.parse(`${date}T00:00:00Z`) <= cutoff) {
      await rm(join(dir, name), { force: true });
      removed.push(name);
    } else if (LEFTOVER.test(name)) {
      const info = await stat(join(dir, name)).catch(() => undefined);
      if (info !== undefined && now - info.mtimeMs > LEFTOVER_AFTER_MS) {
        await rm(join(dir, name), { recursive: true, force: true });
        removed.push(name);
      }
    }
  }
  return removed;
}

/** The newest snapshot's date and age, for the Now view's warning. */
export async function newestSnapshot(dir: string): Promise<{ name: string; mtimeMs: number } | undefined> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  const newest = names.filter((n) => NAME.test(n)).sort().at(-1);
  if (newest === undefined) return undefined;
  return { name: newest, mtimeMs: (await stat(join(dir, newest))).mtimeMs };
}
