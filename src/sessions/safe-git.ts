import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Runner } from "../exec.js";

/**
 * Config for every git call Klyro runs outside the sandbox on a repo a worker
 * could write to (its worktree, and the shared `.git` of Klyro's clone). On
 * the command line it wins over the repo's own config, so the repo cannot
 * name a program for git to run: no hooks, no fsmonitor program, no untracked
 * cache, no global attributes file, no recursing into submodules (a nested
 * repo's own config can name a filter), and no automatic gc or maintenance
 * (`gc.recentObjectsHook` and friends run programs).
 */
export const SAFE_GIT_CONFIG: readonly string[] = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=",
  "-c", "core.untrackedCache=false",
  "-c", "core.attributesFile=/dev/null",
  "-c", "diff.ignoreSubmodules=all",
  "-c", "submodule.recurse=false",
  "-c", "maintenance.auto=false",
  "-c", "gc.auto=0",
];

/** Network calls reach GitHub over HTTPS only, never `ext::` or `file://` transports a config could name. */
export const SAFE_GIT_NETWORK: readonly string[] = [
  "-c", "protocol.allow=never",
  "-c", "protocol.https.allow=always",
  // TLS stays verified and github.com resolves as DNS says (an empty value clears the list).
  "-c", "http.sslVerify=true",
  "-c", "http.curloptResolve=",
];

/** gh's credentials only, whatever helper a repo config names. */
export const GH_CREDENTIALS: readonly string[] = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];

/**
 * The environment for such a call: the caller's without any `GIT_*`
 * variable (GIT_SSH_COMMAND, GIT_DIR, GIT_CONFIG_* and friends run programs
 * or point git elsewhere), no system attributes and no prompt.
 */
export function safeGitEnv(base: Readonly<Record<string, string | undefined>> = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) if (!key.startsWith("GIT_") && value !== undefined) env[key] = value;
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_ATTR_NOSYSTEM = "1";
  return env;
}

/**
 * Repo config keys git or Klyro set, or that only shape what git reads.
 * Anything else in a Klyro clone's config (a filter, hooks path, fsmonitor,
 * ssh command, include, alias, upload-pack...) was put there by someone else,
 * and could make a git call run a program; Klyro then leaves that repo alone.
 */
const ALLOWED_KEYS: readonly RegExp[] = [
  /^core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|autocrlf|safecrlf|eol)$/,
  /^remote\..+\.(url|pushurl|fetch|gh-resolved|tagopt|prune)$/,
  /^branch\..+\.(remote|merge|rebase|pushremote|vscode-merge-base|description)$/,
  /^extensions\.(objectformat|worktreeconfig)$/,
  /^user\.(name|email)$/,
  /^(pull\.(rebase|ff)|fetch\.prune|rebase\.(autosquash|autostash|updaterefs)|rerere\.enabled|init\.defaultbranch|push\.(default|autosetupremote))$/,
  // Named keys only: other gc keys (gc.recentObjectsHook) run programs.
  /^gc\.(auto|autodetach)$/,
];

/** The first config key no allowed pattern covers, or undefined. Reads the file with `git config --file`, which runs nothing. */
export async function unexpectedConfig(run: Runner, file: string): Promise<string | undefined> {
  const exists = await lstat(file).then(() => true, () => false);
  if (!exists) return undefined;
  const listed = await run("git", ["config", "--file", file, "--no-includes", "--name-only", "--list"], { env: safeGitEnv(), timeoutMs: 30_000 });
  if (listed.code !== 0) return `(unreadable: ${listed.stderr.trim().split("\n")[0] ?? ""})`;
  for (const key of listed.stdout.split("\n").map((k) => k.trim().toLowerCase())) {
    if (key !== "" && !ALLOWED_KEYS.some((re) => re.test(key))) return key;
  }
  return undefined;
}

/**
 * Why a Klyro clone's `.git` cannot be trusted for an unsandboxed git call,
 * or undefined. `.git` must be a real folder (not a link or a pointer file),
 * with no `commondir` (which would send git to another repo's config), no
 * `info/attributes` (which could name a filter for every file), and a
 * config of allowed keys only.
 */
export async function cloneProblem(run: Runner, repoDir: string): Promise<string | undefined> {
  const gitDir = join(repoDir, ".git");
  const info = await lstat(gitDir).catch(() => undefined);
  if (info === undefined || !info.isDirectory()) return `${gitDir} is not a plain folder`;
  if (await lstat(join(gitDir, "commondir")).then(() => true, () => false)) return `${gitDir}/commondir points git at another repo`;
  const attributes = await readPlain(join(gitDir, "info", "attributes"));
  if (attributes !== undefined && attributes !== "") return `${gitDir}/info/attributes sets attributes, which Klyro does not set`;
  if ((await lstat(join(gitDir, "info", "attributes")).then((i) => !i.isFile(), () => false))) return `${gitDir}/info/attributes is not a plain file`;
  // Alternates make fetch and push read another repo's objects, and run core.alternateRefsCommand.
  for (const file of ["alternates", "http-alternates"]) {
    const text = await readPlain(join(gitDir, "objects", "info", file));
    const there = await lstat(join(gitDir, "objects", "info", file)).then(() => true, () => false);
    if (there && (text === undefined || text !== "")) return `${gitDir}/objects/info/${file} names other object stores, which Klyro does not set`;
  }
  for (const file of ["config", "config.worktree"]) {
    const key = await unexpectedConfig(run, join(gitDir, file));
    if (key !== undefined) return `${join(gitDir, file)} sets ${key}, which Klyro does not set`;
  }
  return undefined;
}

/** Reads a small text file, trimmed; undefined when it is missing or not a plain file. */
export async function readPlain(path: string): Promise<string | undefined> {
  const info = await lstat(path).catch(() => undefined);
  if (info === undefined || !info.isFile()) return undefined;
  return (await readFile(path, "utf8").catch(() => undefined))?.trim();
}

/**
 * Checks a clone again right before a git call and returns the options that
 * call needs: the clone may have changed since the last check (another live
 * worker writes the same `.git`). Besides refusing an unexpected key, every
 * filter, diff or merge driver the repo's config (or the worktree's own
 * `config.worktree`, in `admin`) names at this moment is turned off on the
 * command line, so a driver added after this read and before git runs is
 * the only window left.
 */
export async function guardRepo(run: Runner, repoDir: string, admin?: string): Promise<{ problem: string } | { args: string[] }> {
  const problem = await cloneProblem(run, repoDir);
  if (problem !== undefined) return { problem };
  if (admin !== undefined) {
    const key = await unexpectedConfig(run, join(admin, "config.worktree"));
    if (key !== undefined) return { problem: `${join(admin, "config.worktree")} sets ${key}, which Klyro does not set` };
  }
  const args: string[] = [];
  const seen = new Set<string>();
  for (const file of [join(repoDir, ".git", "config"), ...(admin !== undefined ? [join(admin, "config.worktree")] : [])]) {
    if (!(await lstat(file).then(() => true, () => false))) continue;
    const listed = await run("git", ["config", "--file", file, "--no-includes", "--name-only", "--get-regexp", "^(filter|diff|merge)\\."], {
      env: safeGitEnv(),
      timeoutMs: 30_000,
    });
    for (const key of listed.stdout.split("\n").map((k) => k.trim())) {
      const match = /^(filter|diff|merge)\.(.+)\.[^.]+$/i.exec(key);
      const [, section = "", name = ""] = match ?? [];
      const id = `${section.toLowerCase()}.${name}`;
      if (match === null || seen.has(id)) continue;
      seen.add(id);
      args.push(...driverOff(section.toLowerCase(), name));
    }
  }
  return { args };
}

/** Command-line config that turns a named filter, diff or merge driver into one that runs nothing. */
export function driverOff(section: string, name: string): string[] {
  const keys =
    section === "filter" ? ["clean=", "smudge=", "process=", "required=false"] : section === "diff" ? ["textconv=", "command="] : ["driver="];
  return keys.flatMap((k) => ["-c", `${section}.${name}.${k}`]);
}

/** Where git keeps a linked worktree's own files in Klyro's clone, once its pointers check out. */
export interface TrustedWorktree {
  readonly admin: string;
  readonly branch?: string;
}

/**
 * A worktree's folder in Klyro's clone, found from the clone's side and
 * checked both ways; or why it cannot be trusted. Its own `.git` file, which
 * a sandboxed worker can rewrite, is only compared, never followed. Runs
 * git only to read config files, which starts no program.
 */
export async function trustWorktree(run: Runner, repoDir: string, path: string): Promise<TrustedWorktree | string> {
  const problem = await cloneProblem(run, repoDir);
  if (problem !== undefined) return `Klyro's clone cannot be trusted: ${problem}`;
  const commonDir = join(repoDir, ".git");
  const real = await realpath(path).catch(() => path);
  const pointers = new Set([join(path, ".git"), join(real, ".git")]);
  const admins: string[] = [];
  const ids = await readdir(join(commonDir, "worktrees"), { withFileTypes: true }).catch(() => []);
  for (const id of ids.filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
    const admin = join(commonDir, "worktrees", id);
    const gitdir = await readPlain(join(admin, "gitdir"));
    if (gitdir !== undefined && pointers.has(gitdir)) admins.push(admin);
  }
  if (admins.length === 0) return "it is not a worktree of Klyro's clone; look at it and delete it by hand";
  const [admin] = admins;
  if (admins.length > 1 || admin === undefined) return "git pointer altered: several worktree records name it";
  const realAdmin = await realpath(admin).catch(() => admin);
  const pointer = await readPlain(join(path, ".git"));
  if (pointer !== `gitdir: ${admin}` && pointer !== `gitdir: ${realAdmin}`) return "git pointer altered: its .git does not point at its record in Klyro's clone";
  const adminInfo = await lstat(admin).catch(() => undefined);
  const common = await readPlain(join(admin, "commondir"));
  const realCommon = await realpath(commonDir).catch(() => commonDir);
  const commonReal = common === undefined ? undefined : await realpath(resolve(admin, common)).catch(() => undefined);
  if (adminInfo?.isDirectory() !== true || commonReal !== realCommon) return "git pointer altered: its record does not point back at Klyro's clone";
  const key = await unexpectedConfig(run, join(admin, "config.worktree"));
  if (key !== undefined) return `its git config sets ${key}, which Klyro does not set`;
  const head = await readPlain(join(admin, "HEAD"));
  const branch = head?.startsWith("ref: refs/heads/") === true ? head.slice("ref: refs/heads/".length) : undefined;
  return { admin, ...(branch !== undefined ? { branch } : {}) };
}
