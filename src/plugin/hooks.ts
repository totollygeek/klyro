import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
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
  readonly tool_input?: { readonly command?: unknown };
}

/**
 * Why a Bash command is refused for this role, or undefined when it may run.
 * A seatbelt for cooperative sessions, not a security boundary: it catches
 * the plain forms of commands the rules forbid.
 */
export function guardBash(command: string, role: string | undefined): string | undefined {
  // Each part of a chain or pipe is checked on its own, after heredoc bodies
  // are removed and quoted text is made one word (see withoutQuoted).
  for (const part of withoutQuoted(command).split(/&&|\|\||;|\||\n/)) {
    const reason = guardOne(part.trim(), role);
    if (reason !== undefined) return reason;
  }
  return undefined;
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
