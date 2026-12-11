import { join } from "node:path";
import type { Runner } from "../exec.js";
import type { Role } from "./registry.js";

/**
 * Per-session Claude Code settings: deny rules for credentials and Klyro's
 * own secrets, and for workers the Bash sandbox with a network allowlist.
 *
 * What these keys do was checked against Claude Code's documentation
 * (December 2026, Claude Code 2.1.336):
 *
 * - `claude --settings <file-or-json>` loads one extra settings source for one
 *   session, above user, project and local settings and below managed ones;
 *   list keys such as `permissions.deny` merge across sources.
 *   https://code.claude.com/docs/en/settings#change-a-setting-for-one-session
 * - `Read(path)` and `Edit(path)` rules use gitignore patterns: `//path` is
 *   absolute, `~/path` is under the home directory, and `/path` is relative
 *   to the folder of the `--settings` file, so this builder writes only `//`
 *   and `~/` forms. `Edit` rules cover Write and NotebookEdit; `Write(path)`
 *   rules are accepted but match nothing. A `Read` deny also blocks Edit and
 *   Write on that path. Subagents inherit the session's permission rules.
 *   https://code.claude.com/docs/en/permissions#read-and-edit
 *   https://code.claude.com/docs/en/sub-agents
 * - `Read` and `Edit` deny rules are added to the sandbox's `denyRead` and
 *   `denyWrite`, so they also bind every sandboxed command and its children.
 *   https://code.claude.com/docs/en/sandboxing#permission-rules
 * - `sandbox.enabled` sandboxes Bash (Seatbelt on macOS; bubblewrap and
 *   socat on Linux). Sandboxed commands write only to the working directory
 *   (plus a linked worktree's shared `.git`), the session temp directory and
 *   `filesystem.allowWrite`. `allowUnsandboxedCommands: false` ignores the
 *   `dangerouslyDisableSandbox` retry, and set through `--settings` it makes
 *   the sandbox admin-required, so a repository's settings cannot loosen it.
 *   `failIfUnavailable: true` makes Claude Code exit at startup when the
 *   sandbox cannot run. `network.allowedDomains` takes hosts and `*.` wildcards;
 *   `network.strictAllowlist: true` (honoured from `--settings`) refuses every
 *   other host instead of prompting, in every permission mode.
 *   `excludedCommands` run outside the sandbox, only when every command of the
 *   call matches, and go through the normal permission flow. Subagents use
 *   the same sandbox. Hooks run outside it.
 *   https://code.claude.com/docs/en/sandboxing
 *   https://code.claude.com/docs/en/settings-reference#sandbox-settings
 * - `permissions.blockWritesOutsideWorkingDirectories` (v2.1.314+) makes
 *   Write, Edit and NotebookEdit refuse paths outside the working directory
 *   in every permission mode.
 *   https://code.claude.com/docs/en/permissions#block-file-tool-reads-and-writes-outside-the-working-directories
 *
 * - `excludedCommands` entries use `Bash(...)` rule syntax: everything
 *   before the first `*` is matched as written, a `*` matches any text
 *   (spaces included), and a trailing ` *` also matches the bare command, so
 *   `gh pr view *` takes `gh pr view 12 --json x` out of the sandbox but not
 *   `gh api …`. A redirect, `cd`, `$()`, subshell, `sudo`/`eval`/`xargs`
 *   start, or a command name from a variable keeps the call sandboxed.
 *   https://code.claude.com/docs/en/permissions#wildcard-patterns
 *   https://code.claude.com/docs/en/settings-reference#sandbox-excludedcommands
 *
 * The sandbox leaves `gh`'s and git-over-HTTPS credentials readable by
 * default, and the macOS Keychain is not covered at all. Klyro denies
 * `~/.config/gh` to the model, so the few commands that need GitHub's
 * credentials run outside the sandbox as excluded commands, each named by
 * its subcommand: the `gh` reads and PR commands a worker uses, and the
 * `klyro` commands that write Klyro's state or push. A whole `gh *`,
 * `git push *` or `klyro *` is never excluded: `gh alias set --shell`,
 * `gh extension install`, a repo's pre-push hook or `--receive-pack=` would
 * then run code outside the sandbox. Git reaches GitHub only through
 * `klyro worker push` and `klyro worker fetch`, which pin the URL, the
 * protocol and the hooks. Worker deny rules (WORKER_DENY) and the plugin's
 * guard close the rest of those excluded commands' options. Worker `Edit`
 * denies on Klyro's clones (CLONE_PROTECTED) keep the shared `.git`'s
 * config, attributes and hooks out of a sandboxed command's reach, since
 * Klyro runs git on that clone outside the sandbox.
 *
 * The guard hooks fail open: a hook that crashes or cannot start lets the
 * tool call run (Claude Code treats any exit other than 2 as a non-blocking
 * error). The sandbox and the deny rules here do not depend on them.
 */

/** Claude Code version that has every key used here (blockWritesOutsideWorkingDirectories). */
export const MIN_CLAUDE_VERSION: readonly [number, number, number] = [2, 1, 314];

/** Credential locations under the home directory, kept from every session's file tools and from sandboxed commands. */
export const CREDENTIAL_PATHS: readonly string[] = [
  "~/.ssh",
  "~/.aws",
  "~/.gnupg",
  "~/.config/gh",
  "~/.config/gcloud",
  "~/.azure",
  "~/.kube",
  "~/.docker/config.json",
  "~/.netrc",
  "~/.git-credentials",
  "~/.config/git/credentials",
  "~/.pypirc",
  "~/.vault-token",
  "~/.terraform.d/credentials.tfrc.json",
  "~/.claude/.credentials.json",
];

/** Files a worker may read but must never change: a token in them reaches every later build. */
const PROTECTED_WRITES: readonly string[] = ["~/.npmrc", "~/.yarnrc.yml", "~/.gitconfig", "~/.config/git"];

/**
 * Files in the shared `.git` of Klyro's clones (`<state>/repos/<owner>/<repo>`)
 * that a worker must not write: each can name a program (a filter, hook,
 * fsmonitor) that git, run outside the sandbox by Klyro's janitor or
 * worktree setup, would then start as the owner, or point git elsewhere.
 * Objects, refs, logs, the index, HEAD and packed-refs stay writable:
 * committing needs them.
 */
export const CLONE_PROTECTED: readonly string[] = [
  "config",
  "config.worktree",
  "commondir",
  "info",
  "info/**",
  "hooks",
  "hooks/**",
  "objects/info/alternates",
  "objects/info/http-alternates",
  "worktrees/*/config.worktree",
  "worktrees/*/gitdir",
  "worktrees/*/commondir",
];

/** Hosts a worker's sandboxed commands can reach: GitHub and the package registries. */
export const DEFAULT_ALLOWED_DOMAINS: readonly string[] = [
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "*.githubusercontent.com",
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
  "crates.io",
  "index.crates.io",
  "static.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
];

/**
 * The package managers' own caches under the home directory, which installs
 * write to; outside them a sandboxed command writes only in the worktree and
 * temp. Each is named on its own, never a whole `~/.cache`: what a sandboxed
 * command leaves in one of these is used later by builds outside the sandbox.
 */
export const DEFAULT_WRITABLE: readonly string[] = [
  "~/.npm",
  "~/.cache/pip",
  "~/Library/Caches/pip",
  "~/.cache/go-build",
  "~/Library/Caches/go-build",
  "~/go/pkg/mod",
  "~/.cargo/registry",
  // Yarn Berry's global cache and Yarn 1's cache; not ~/.yarn, whose bin/ holds global commands.
  "~/.yarn/berry/cache",
  "~/.cache/yarn",
  "~/Library/Caches/Yarn",
  // pnpm's store and metadata cache (https://pnpm.io/settings/store); not ~/Library/pnpm, which holds global bins.
  "~/Library/pnpm/store",
  "~/.local/share/pnpm/store",
  "~/Library/Caches/pnpm",
  "~/.cache/pnpm",
  "~/.zuke",
  "~/.bun/install/cache",
];

/**
 * Commands that run outside the sandbox: they need credentials the sandbox
 * hides (gh's sign-in, the Keychain) or write Klyro's own state. Claude Code
 * matches the whole call, so they leave the sandbox only as their own command.
 * Each names its subcommand: what a worker's playbook runs, and nothing that
 * runs git hooks, installs code or reaches another host.
 */
export const EXCLUDED_COMMANDS: readonly string[] = [
  "gh pr view *",
  "gh pr list *",
  "gh pr create *",
  "gh pr edit *",
  "gh pr ready *",
  "gh pr checks *",
  "gh pr comment *",
  "gh pr diff *",
  "gh pr status *",
  "gh issue view *",
  "gh issue list *",
  "gh run view *",
  "gh run list *",
  "gh run rerun *",
  "gh run watch *",
  "gh repo view *",
  "gh api graphql *",
  "gh api repos/*",
  "gh api /repos/*",
  "klyro worker *",
  "klyro brief show *",
  "klyro events *",
  "klyro friction *",
  // The quality gate: the scanners read the worktree, and the reports set
  // commit statuses with the owner's GitHub token from the Keychain.
  "klyro check *",
];

/**
 * Bash commands a worker never runs, sandboxed or not: gh commands that run
 * code in the owner's shell, print or change gh's sign-in, upload files, or
 * reach another host; and Klyro commands that change switches, away mode,
 * remote access, the jobs or decisions. Deny rules match past leading
 * variable assignments and inside compound commands.
 */
export const WORKER_DENY: readonly string[] = [
  "Bash(gh alias *)",
  "Bash(gh extension *)",
  "Bash(gh ext *)",
  "Bash(gh config *)",
  "Bash(gh gist *)",
  "Bash(gh auth *)",
  "Bash(gh pr checkout *)",
  "Bash(gh api *--hostname*)",
  "Bash(gh * --hostname*)",
  "Bash(klyro track add *)",
  "Bash(klyro track remove *)",
  "Bash(klyro track set *)",
  "Bash(klyro config *)",
  "Bash(klyro away *)",
  "Bash(klyro remote *)",
  "Bash(klyro install*)",
  "Bash(klyro uninstall*)",
  "Bash(klyro update*)",
  "Bash(klyro decision *)",
  "Bash(klyro passkey *)",
  "Bash(klyro ticket *)",
  "Bash(klyro session *)",
  "Bash(klyro runner*)",
  "Bash(klyro clerk*)",
  "Bash(klyro role *)",
  "Bash(klyro janitor*)",
];

export interface SessionSettingsInput {
  readonly role: Role;
  readonly stateDir: string;
  readonly configDir: string;
  /** Turn the Bash sandbox on (workers). */
  readonly sandbox: boolean;
  /** With the sandbox on: Claude Code exits at startup when it cannot run it. */
  readonly failIfUnavailable: boolean;
  /** Hosts the owner added (`sessions.network.allow`). */
  readonly allowDomains: readonly string[];
  /** Folders the owner added (`sessions.sandbox.writable`). */
  readonly writable: readonly string[];
  /** `stateDir` and `configDir` mapped to their real paths, where a symlink makes them differ. */
  readonly realPaths?: Readonly<Record<string, string>>;
}

/** The settings JSON passed to `claude --settings` for one session. */
export function buildSessionSettings(input: SessionSettingsInput): Record<string, unknown> {
  // Each Klyro path by the name it was given and, behind a symlink, by its real one: the sandbox matches real paths.
  const both = (dir: string) => unique([dir, input.realPaths?.[dir] ?? dir]).map(trimSlash);
  const states = both(input.stateDir);
  const klyroSecrets = [
    ...states.flatMap((d) => [`//${d}/decisions/**`, `//${d}/passkey.json`, `//${d}/remote-keys.json`, `//${d}/remote-enroll.json`, `//${d}/remote-serve.json`, `//${d}/clerk.json`]),
    ...both(input.configDir).map((d) => `//${d}/**`),
  ];
  const credentials = CREDENTIAL_PATHS.flatMap((p) => [p, `${p}/**`]);
  const deny = [
    ...credentials.map((p) => `Read(${p})`),
    ...credentials.map((p) => `Edit(${p})`),
    ...klyroSecrets.map((p) => `Read(${p})`),
    ...klyroSecrets.map((p) => `Edit(${p})`),
    ...PROTECTED_WRITES.map((p) => `Edit(${p})`),
    // The generated plugin copies (src/roles.ts) hold the hooks every later session runs.
    `Edit(//${trimSlash(input.stateDir)}/role-plugin/**)`,
    ...(input.role === "worker" ? WORKER_DENY : []),
    ...(input.role === "worker" ? states.flatMap((d) => CLONE_PROTECTED.map((p) => `Edit(//${d}/repos/*/*/.git/${p})`)) : []),
  ];
  if (!input.sandbox) return { permissions: { deny } };
  return {
    permissions: { deny, blockWritesOutsideWorkingDirectories: true },
    sandbox: {
      enabled: true,
      failIfUnavailable: input.failIfUnavailable,
      allowUnsandboxedCommands: false,
      excludedCommands: [...EXCLUDED_COMMANDS],
      filesystem: { allowWrite: unique([...DEFAULT_WRITABLE, ...input.writable]) },
      network: { allowedDomains: unique([...DEFAULT_ALLOWED_DOMAINS, ...input.allowDomains]), strictAllowlist: true },
    },
  };
}

/** Where a session's settings file is written: beside its activity record, removed when the session stops. */
export function settingsFile(stateDir: string, session: string): string {
  return join(stateDir, "sessions", session, "settings.json");
}

export interface SandboxSupport {
  readonly ok: boolean;
  readonly detail: string;
}

/** Whether Claude Code's Bash sandbox can run here: Seatbelt on macOS, bubblewrap and socat on Linux. */
export async function sandboxSupport(platform: NodeJS.Platform, run: Runner): Promise<SandboxSupport> {
  if (platform === "darwin") {
    const probe = await run("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], { timeoutMs: 10_000 });
    return probe.code === 0
      ? { ok: true, detail: "Seatbelt (sandbox-exec) works" }
      : { ok: false, detail: "sandbox-exec does not run, so Claude Code cannot sandbox Bash" };
  }
  if (platform === "linux") {
    const missing: string[] = [];
    if ((await run("bwrap", ["--version"], { timeoutMs: 10_000 })).code !== 0) missing.push("bubblewrap");
    if ((await run("socat", ["-V"], { timeoutMs: 10_000 })).code !== 0) missing.push("socat");
    return missing.length === 0
      ? { ok: true, detail: "bubblewrap and socat found" }
      : { ok: false, detail: `${missing.join(" and ")} missing; install them (e.g. \`sudo apt-get install bubblewrap socat\`) so Claude Code can sandbox Bash` };
  }
  return { ok: false, detail: `Claude Code has no Bash sandbox on ${platform}` };
}

/**
 * Whether a worker can get the sandbox Klyro asks for: the OS sandbox runs,
 * and Claude Code is new enough to honour every key (an older one would
 * ignore `strictAllowlist` or `blockWritesOutsideWorkingDirectories`
 * without a word).
 */
export async function sandboxReadiness(platform: NodeJS.Platform, run: Runner, claude: string): Promise<SandboxSupport> {
  const support = await sandboxSupport(platform, run);
  if (!support.ok) return support;
  const result = await run(claude, ["--version"], { timeoutMs: 15_000 });
  const version = parseClaudeVersion(result.stdout);
  if (version === undefined) return { ok: false, detail: `could not read Claude Code's version from \`${claude} --version\`` };
  if (!versionAtLeast(version, MIN_CLAUDE_VERSION)) {
    return { ok: false, detail: `Claude Code ${version.join(".")} is older than ${MIN_CLAUDE_VERSION.join(".")}, which Klyro's sandbox settings need; update it` };
  }
  return { ok: true, detail: `${support.detail}; Claude Code ${version.join(".")}` };
}

/** Reads `claude --version` output ("2.1.336 (Claude Code)"); undefined when it cannot. */
export function parseClaudeVersion(text: string): [number, number, number] | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function versionAtLeast(version: readonly [number, number, number], min: readonly [number, number, number]): boolean {
  for (let i = 0; i < 3; i += 1) {
    const a = version[i] ?? 0;
    const b = min[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

function trimSlash(path: string): string {
  return path.replace(/^\/+/, "").replace(/\/+$/, "");
}

function unique(items: readonly string[]): string[] {
  return [...new Set(items)];
}
