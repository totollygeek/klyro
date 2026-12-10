import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { Env } from "../paths.js";

/** Klyro's Claude Code plugin, shipped beside dist/ in the package. */
export function pluginDir(): string {
  return fileURLToPath(new URL("../../plugin", import.meta.url));
}

/** Claude Code caps the context a SessionStart hook may add. */
const CONTEXT_LIMIT = 10_000;

export interface SessionStartInput {
  /** startup, resume, clear or compact. */
  readonly source?: string;
}

/**
 * What a Klyro session learns when it starts or resumes: the rules, its role,
 * its issue, and which playbook skill to load. It reads only the environment
 * Klyro set and the rules file, so it is fast and needs no network.
 */
export async function sessionStartContext(
  env: Env,
  input: SessionStartInput,
  rulesFile = join(pluginDir(), "rules", "KLYRO-RULES.md"),
  away = false,
): Promise<string> {
  const rules = await readFile(rulesFile, "utf8");
  const role = env.KLYRO_ROLE === "manager" ? "manager" : env.KLYRO_ROLE === "triage" ? "triage" : "worker";
  const ref = env.KLYRO_REF ?? "(unknown)";
  const lines = [
    rules.trim(),
    "",
    "## This session",
    "",
    `- Role: ${role}. Session: ${env.KLYRO_SESSION ?? "(unknown)"}.`,
    role === "manager" ? `- Track: ${ref}.` : role === "triage" ? "- You triage the friction log." : `- Ticket: ${ref}.`,
    `- Before anything else, load the \`klyro:${role}\` skill and follow it.`,
  ];
  if (away) lines.push("- The owner is away now: never ask in chat. Decide where the evidence decides it, and post anything else to the decision inbox.");
  if (input.source === "compact") {
    lines.push(
      role === "manager"
        ? "- You were just compacted: re-read `current-state.md`, and make sure exactly one `klyro events wait` watcher is running."
        : "- You were just compacted: re-read the brief (`klyro brief show`) and your PR's state before going on.",
    );
  }
  const text = lines.join("\n");
  return text.length > CONTEXT_LIMIT ? `${text.slice(0, CONTEXT_LIMIT - 40)}\n\n(rules cut short at the size limit)` : text;
}

export interface GuardInput {
  readonly tool_name?: string;
  readonly tool_input?: {
    readonly command?: unknown;
    readonly dangerouslyDisableSandbox?: unknown;
    readonly file_path?: unknown;
    readonly notebook_path?: unknown;
  };
  /** The session's current folder, as Claude Code sends it to every hook. */
  readonly cwd?: unknown;
}

/** Where the guard resolves paths: the owner's home, Klyro's state, and the folder the session started in. */
export interface GuardContext {
  readonly home?: string;
  readonly stateDir?: string;
  /** The session's own folder (a worker's worktree); a `.env` file outside it is refused. */
  readonly root?: string;
  /** The folder relative paths start from; the root when unset. */
  readonly cwd?: string;
}

/**
 * Why a Bash command is refused for this role, or undefined when it may run.
 * A seatbelt for cooperative sessions, not a security boundary: it catches
 * the plain forms of commands the rules forbid. The OS-level limits are the
 * worker's Bash sandbox and deny rules (src/sessions/sandbox.ts).
 */
export function guardBash(command: string, role: string | undefined, context: GuardContext = {}): string | undefined {
  const stripped = withoutQuoted(command);
  // A download piped or substituted into a shell runs code nobody read. Checked
  // before the split, which would cut the pipe in two.
  if (DOWNLOAD_TO_SHELL.some((pattern) => pattern.test(stripped))) return DOWNLOAD_REASON;
  // Each part of a chain or pipe is checked on its own, after heredoc bodies
  // are removed and quoted text is made one word (see withoutQuoted).
  for (const part of stripped.split(/&&|\|\||;|\||\n/)) {
    const reason = guardOne(part.trim(), role) ?? guardPaths(part, context);
    if (reason !== undefined) return reason;
  }
  return undefined;
}

/** Why a file tool's path is refused, or undefined when it may be used. */
export function guardFile(path: string, context: GuardContext = {}): string | undefined {
  return path === "" ? undefined : pathReason(path, context);
}

const SHELLS = String.raw`(?:sudo\s+)?(?:env\s+(?:\S+=\S*\s+)*)?(?:\S*/)?(?:sh|bash|zsh|dash|ksh|fish|python[\d.]*|node|perl|ruby|deno|bun|php)\b`;
const FETCH = String.raw`(?:\S*/)?(?:curl|wget)\b`;
const DOWNLOAD_TO_SHELL: readonly RegExp[] = [
  // curl … | sh, wget -O- … | python
  new RegExp(String.raw`(?:^|[\s;&(])${FETCH}[^|;&\n]*\|\s*${SHELLS}`),
  // bash <(curl …), source <(curl …)
  new RegExp(String.raw`(?:^|[\s;&(])(?:${SHELLS}|source|\.)\s+(?:-\S+\s+)*<\(\s*${FETCH}`),
  // eval "$(curl …)", bash -c "$(wget …)"; quoted text is one word, so a message does not match
  new RegExp(String.raw`(?:^|[\s;&(])(?:eval|${SHELLS}\s+-c)\s+(?:\$\(|\x60)[\s\u00b7]*${FETCH}`),
];
const DOWNLOAD_REASON =
  "Never run a downloaded script straight from the network (`curl … | sh`, `bash <(curl …)`, `eval \"$(curl …)\"`): download it to a file, read it, and say in the PR why it is needed.";

/** Credential locations, by the path segment that names them anywhere in a path. */
const CREDENTIAL_SEGMENT =
  /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.azure|\.kube|\.config\/gh|\.config\/gcloud|\.docker\/config\.json|\.netrc|\.git-credentials|\.config\/git\/credentials|\.pypirc|\.vault-token|\.terraform\.d\/credentials\.tfrc\.json|\.claude\/\.credentials\.json)(?:\/|$)/;
/** Credential files that only count in the home directory: a repo may keep its own. */
const HOME_CREDENTIAL = /^(?:\.npmrc|\.yarnrc\.yml|\.gitconfig)$/;
/** A .env file: `.env`, `.env.local`, `.env.production`; not `.envrc` or `env.ts`. */
const ENV_FILE = /^\.env(?:\.[^/]*)?$/;
const CREDENTIAL_REASON =
  "Klyro sessions never read or copy credentials (~/.ssh, ~/.aws, ~/.gnupg, ~/.config/gh, cloud and registry tokens) or Klyro's decisions and passkey; gh and git read their own sign-in.";
const ENV_REASON = "A session reads .env files only inside its own folder; another checkout's .env holds the owner's secrets.";

/**
 * Checks every word of one part that looks like a path. A word with quoted
 * spaces in it (a message: withoutQuoted joins it with "·") is text, not a path.
 */
function guardPaths(part: string, context: GuardContext): string | undefined {
  for (const word of part.split(/[\s=<>@]+/)) {
    if (word === "" || word.includes("\u00b7")) continue;
    const reason = pathReason(word, context);
    if (reason !== undefined) return reason;
  }
  return undefined;
}

function pathReason(raw: string, context: GuardContext): string | undefined {
  const home = context.home;
  const path = expandHome(raw.replace(/^file:\/\//, ""), home);
  if (CREDENTIAL_SEGMENT.test(path)) return CREDENTIAL_REASON;
  const atHome = home !== undefined && isAbsolute(path) ? resolve(path) : undefined;
  if (atHome !== undefined && home !== undefined && relative(home, atHome).match(HOME_CREDENTIAL) !== null) return CREDENTIAL_REASON;
  if (/(?:^|\/)klyro\/(?:decisions(?:\/|$)|passkey\.json$)/.test(path)) return CREDENTIAL_REASON;
  if (context.stateDir !== undefined && isAbsolute(path)) {
    const inState = relative(context.stateDir, resolve(path));
    if (/^(?:decisions(?:\/|$)|passkey\.json$)/.test(inState)) return CREDENTIAL_REASON;
  }
  const name = path.split("/").at(-1) ?? "";
  if (context.root !== undefined && ENV_FILE.test(name) && !/[*?$`]/.test(path)) {
    const full = resolve(context.cwd ?? context.root, path);
    const inside = relative(context.root, full);
    if (inside.startsWith("..") || isAbsolute(inside)) return ENV_REASON;
  }
  return undefined;
}

/** `~/x`, `$HOME/x` and `${HOME}/x` as an absolute path, when the home is known. */
function expandHome(path: string, home: string | undefined): string {
  const match = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/.exec(path);
  if (match === null) return path;
  return home === undefined ? path.replace(match[0], "~") : `${home}${path.slice(match[0].length)}`;
}

/**
 * Removes heredoc bodies, and unquotes quoted strings while turning their
 * spaces and separators into "·". A quoted argument stays visible to the
 * rules (a quoted merge URL or GraphQL mutation is still caught), but a
 * message that mentions a command neither splits the line nor matches a
 * rule, since every rule is anchored at the start of a part.
 */
export function withoutQuoted(command: string): string {
  const noHeredocs = command.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, "<<HEREDOC");
  return noHeredocs.replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"/g, (_m, single: string | undefined, double: string | undefined) =>
    (single ?? double ?? "").replace(/[\s;&|]/g, "\u00b7"),
  );
}

/** Leading `VAR=value` assignments, then the program. */
const START = String.raw`^(?:\S+=\S*\s+)*`;
const GIT = String.raw`${START}git(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+`;

const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [new RegExp(`${START}gh\\s+pr\\s+merge\\b`), "The clerk merges PRs; no session runs `gh pr merge`."],
  [new RegExp(`${START}gh\\s+api\\b.*\\/pulls\\/\\d+\\/merge\\b`), "The clerk merges PRs; no session calls the merge API."],
  [new RegExp(`${START}gh\\s+api\\b.*\\benablePullRequestAutoMerge\\b`), "Klyro does not use GitHub auto-merge; the clerk merges."],
  [new RegExp(`${START}gh\\s+pr\\s+review\\b.*\\s(?:--approve|-a)(?=\\s|$)`), "A Klyro session never approves a PR; approval comes from a reviewer."],
  [new RegExp(`${START}klyro\\s+ticket\\s+approve-merge\\b`), "Only the owner approves a merge."],
  [new RegExp(`${GIT}push\\b.*(?:\\s--force(?=\\s|$)|\\s-f(?=\\s|$)|\\s\\+\\S)`), "Force-push only with `--force-with-lease`."],
  [new RegExp(`${START}klyro\\s+decision\\s+answer\\b`), "Only the owner answers decisions."],
  [new RegExp(`${START}klyro\\s+passkey\\b`), "The passkey is the owner's."],
  [new RegExp(`${START}gh\\s+auth\\s+(?:token\\b|status\\b.*\\s(?:--show-token|-t)(?=\\s|$))`), "A session never prints the GitHub token; gh and git use it themselves."],
  [
    new RegExp(`${GIT}(?:push\\b.*|remote\\s+(?:add|set-url)\\b.*)\\s(?:\\w[\\w+.-]*:\\/\\/(?:[^\\/\\s@]*@)?|[\\w.-]+@)(?!github\\.com[\\/:])[\\w.-]`),
    "Push only to the repo's own GitHub remote, never to another host.",
  ],
  [
    new RegExp(`${GIT}config\\b(?=.*\\s--(?:global|system)(?=\\s|$))(?!.*\\s(?:--get\\S*|--list|-l)(?=\\s|$))`),
    "A session never changes the owner's global git config; set what the repo needs with `git config` inside the worktree.",
  ],
  [
    new RegExp(`${START}(?:npm|pnpm|yarn)\\s+(?:config\\s+(?:set|edit|delete)|set|login|adduser|logout|token)\\b`),
    "A session never changes registry sign-in or config; tokens stay as the owner set them.",
  ],
  [/(?:^|\s)>>?\s*[^\s\u00b7]*\.npmrc(?=\s|$)/, "A session never writes to a .npmrc: registry tokens stay as the owner set them."],
  [/(?:^|[\s:])_auth(?:Token)?\s*=/, "A session never writes registry tokens."],
  [
    new RegExp(`${START}(?:\\S*\\/)?claude\\b.*\\s--(?:dangerously-skip-permissions|allow-dangerously-skip-permissions|settings|setting-sources|permission-mode)(?=[\\s=]|$)`),
    "A session never starts Claude Code with its own permissions or settings: that would leave Klyro's sandbox and deny rules behind.",
  ],
  [new RegExp(`${START}(?:curl|wget|http|xh)\\b.*\\/api\\/(?:decisions\\/[^\\s/]+\\/(?:answer|challenge)|passkey)`), "Only the owner answers decisions, on the inbox page."],
  [new RegExp(`${START}gh\\s+api\\b.*\\/statuses\\/`), "Klyro's quality gate statuses are set only by `klyro check report`, from a checked findings file."],
  [
    new RegExp(`${START}(?:curl|wget|http|xh)\\b.*api\\.github\\.com.*\\/statuses\\/`),
    "Klyro's quality gate statuses are set only by `klyro check report`, from a checked findings file.",
  ],
  [new RegExp(`${START}(?:curl|wget|http|xh)\\b.*\\/api\\/settings\\b`), "Only the owner changes settings on the web page; ask the owner, or use `klyro` if your playbook allows it."],
  [
    new RegExp(`${GIT}push\\b.*\\s(?:\\S*:)?(?:refs\\/heads\\/)?(?:main|master)(?=\\s|$)`),
    "Never push to the default branch; push your own branch and open a PR.",
  ],
];

const WORKER_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [new RegExp(`${START}klyro\\s+brief\\s+write\\b`), "A worker never edits its brief; send the change to the manager with `klyro worker ask`."],
  [new RegExp(`${START}klyro\\s+ticket\\s+status\\b`), "The runner and the clerk set a worker's ticket status."],
  [new RegExp(`${START}gh\\s+issue\\s+edit\\b.*\\s(?:--body|-b|--body-file|-F)(?=[\\s=]|$)`), "A worker never edits an issue body: the brief lives there."],
  [new RegExp(`${START}gh\\s+issue\\s+edit\\b.*\\s--(?:add|remove)-label\\b`), "The runner and the clerk own a ticket's labels."],
  [new RegExp(`${START}gh\\s+api\\b.*\\/issues\\/\\d+\\/labels\\b`), "The runner and the clerk own a ticket's labels."],
  [new RegExp(`${START}klyro\\s+decision\\s+(?:post|withdraw)\\b`), "A worker asks through its manager: `klyro worker ask \"<question>\"`."],
  [new RegExp(`${START}klyro\\s+session\\s+(?:choose|send)\\b`), "A worker never answers another session's prompts; its manager does."],
];

function guardOne(part: string, role: string | undefined): string | undefined {
  for (const [pattern, reason] of RULES) if (pattern.test(part)) return reason;
  if (role === "worker") for (const [pattern, reason] of WORKER_RULES) if (pattern.test(part)) return reason;
  return undefined;
}
