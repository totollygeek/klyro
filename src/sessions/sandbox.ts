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
 * The sandbox leaves `gh`'s and git-over-HTTPS credentials readable by
 * default, and the macOS Keychain is not covered at all. Klyro denies
 * `~/.config/gh` to the model, so `gh`, `git push`/`fetch`/`pull` and `klyro`
 * run outside the sandbox as excluded commands: they read their own
 * credentials as processes, while the Read tool and sandboxed commands such
 * as `cat` cannot. The plugin's guard keeps those excluded commands from
 * naming a credential path, printing a token, or pushing to another host.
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
  "~/.yarn",
  "~/.cache/yarn",
  "~/Library/Caches/Yarn",
  "~/Library/pnpm",
  "~/.local/share/pnpm",
  "~/.zuke",
  "~/.bun/install/cache",
];

/**
 * Commands that run outside the sandbox: they need credentials the sandbox
 * hides (gh's sign-in, the Keychain) or write Klyro's own state. Claude Code
 * matches the whole call, so they leave the sandbox only as their own command.
 */
export const EXCLUDED_COMMANDS: readonly string[] = ["gh *", "git push *", "git push", "git fetch *", "git pull *", "klyro *"];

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
}

/** The settings JSON passed to `claude --settings` for one session. */
export function buildSessionSettings(input: SessionSettingsInput): Record<string, unknown> {
  const klyroSecrets = [
    `//${trimSlash(input.stateDir)}/decisions/**`,
    `//${trimSlash(input.stateDir)}/passkey.json`,
    `//${trimSlash(input.stateDir)}/clerk.json`,
    `//${trimSlash(input.configDir)}/**`,
  ];
  const credentials = CREDENTIAL_PATHS.flatMap((p) => [p, `${p}/**`]);
  const deny = [
    ...credentials.map((p) => `Read(${p})`),
    ...credentials.map((p) => `Edit(${p})`),
    ...klyroSecrets.map((p) => `Read(${p})`),
    ...klyroSecrets.map((p) => `Edit(${p})`),
    ...PROTECTED_WRITES.map((p) => `Edit(${p})`),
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
