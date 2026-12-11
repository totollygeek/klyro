import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Runner } from "../exec.js";

/**
 * Config for every git call Klyro runs outside the sandbox on a repo a worker
 * could write to (its worktree, and the shared `.git` of Klyro's clone). On
 * the command line it wins over the repo's own config, so the repo cannot
 * name a program for git to run: no hooks, no fsmonitor program, no untracked
 * cache, no global attributes file.
 */
export const SAFE_GIT_CONFIG: readonly string[] = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=",
  "-c", "core.untrackedCache=false",
  "-c", "core.attributesFile=/dev/null",
];

/** Network calls reach GitHub over HTTPS only, never `ext::` or `file://` transports a config could name. */
export const SAFE_GIT_NETWORK: readonly string[] = ["-c", "protocol.allow=never", "-c", "protocol.https.allow=always"];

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
  /^(gc|pack|index)\.[a-z0-9]+$/,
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
 * with no `commondir` (which would send git to another repo's config), and a
 * config of allowed keys only.
 */
export async function cloneProblem(run: Runner, repoDir: string): Promise<string | undefined> {
  const gitDir = join(repoDir, ".git");
  const info = await lstat(gitDir).catch(() => undefined);
  if (info === undefined || !info.isDirectory()) return `${gitDir} is not a plain folder`;
  if (await lstat(join(gitDir, "commondir")).then(() => true, () => false)) return `${gitDir}/commondir points git at another repo`;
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
