import type { Runner } from "./exec.js";
import { CHANGE_TYPES, type ChangeEntry, type ChangeType } from "./web/shared.js";

export { CHANGE_TYPES, type ChangeType };

/** Where each PR leaves its changelog entry: one new file per PR, so two PRs never conflict over it. */
export const CHANGES_DIR = "changes";

/** The most an entry may say: it is a line or two for the owner, not release notes. */
export const MAX_CHANGE_TEXT = 600;

export interface ParsedChange {
  readonly type: ChangeType;
  readonly text: string;
}

export type Change = ChangeEntry;

export class ChangeEntryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChangeEntryError";
  }
}

/**
 * Reads an entry:
 *
 * ```
 * ---
 * type: fix
 * ---
 * What changed, for the owner, in a sentence or two.
 * ```
 */
export function parseChange(source: string): ParsedChange {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(source);
  if (match === null) throw new ChangeEntryError("an entry starts with a `---` block holding `type:`, then the text");
  const fields = new Map<string, string>();
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const field = /^([a-z]+):\s*(.*?)\s*$/.exec(line);
    if (field === null) throw new ChangeEntryError(`cannot read the line "${line}"; write "type: ${CHANGE_TYPES.join(" | ")}"`);
    fields.set(field[1] ?? "", field[2] ?? "");
  }
  const unknown = [...fields.keys()].filter((key) => key !== "type");
  if (unknown.length > 0) throw new ChangeEntryError(`unknown field ${unknown.join(", ")}; only "type" is read`);
  const type = fields.get("type");
  if (!CHANGE_TYPES.includes(type as ChangeType)) throw new ChangeEntryError(`type must be one of ${CHANGE_TYPES.join(", ")}`);
  const text = (match[2] ?? "").trim().replace(/\s*\n\s*/g, " ");
  if (text === "") throw new ChangeEntryError("the entry says nothing; write a sentence or two for the owner");
  if (text.length > MAX_CHANGE_TEXT) throw new ChangeEntryError(`keep the entry under ${MAX_CHANGE_TEXT} characters; it is a line or two, not release notes`);
  return { type: type as ChangeType, text };
}

/** Whether a path in the repo is a changelog entry: any Markdown file in changes/ except its README. */
export function isEntryFile(file: string): boolean {
  return file.startsWith(`${CHANGES_DIR}/`) && file.endsWith(".md") && file !== `${CHANGES_DIR}/README.md` && !file.slice(CHANGES_DIR.length + 1).includes("/");
}

/** Reads the PR number from a merge commit (`Merge pull request #12 from …`) or a squash commit (`… (#12)`). */
export function prNumber(subject: string): number | undefined {
  const match = /^Merge pull request #(\d+)\b/.exec(subject) ?? /\(#(\d+)\)\s*$/.exec(subject);
  return match === null ? undefined : Number(match[1]);
}

export interface ChangeLogOptions {
  readonly root: string;
  readonly run: Runner;
  /** A git revision range, e.g. `HEAD..@{u}` for what an update brings, or `HEAD` for what is installed. */
  readonly range: string;
  /** At most this many entries, newest first. */
  readonly limit?: number;
}

const RECORD = "\x1e";
const FIELD = "\x1f";

/**
 * The entries brought in by the commits in `range`, newest first. Only the
 * branch's own history is walked (first parent), with each merge compared to
 * the branch before it, so a PR's entry is credited to the PR's merge commit.
 * An entry that cannot be read is listed with its error as its text rather
 * than dropped, so the page never hides a change.
 */
export async function readChanges(options: ChangeLogOptions): Promise<Change[]> {
  const git = (args: readonly string[]) => options.run("git", ["-C", options.root, ...args], { timeoutMs: 30_000 });
  const log = await git([
    "log",
    "--first-parent",
    "-m",
    "--diff-filter=A",
    "--name-only",
    `--format=${RECORD}%H${FIELD}%cI${FIELD}%s`,
    options.range,
    "--",
    `${CHANGES_DIR}/`,
  ]);
  if (log.code !== 0) throw new Error(`git log ${options.range} failed: ${log.stderr.trim()}`);
  const found: Array<Omit<Change, "type" | "text">> = [];
  for (const record of log.stdout.split(RECORD)) {
    const [head = "", ...files] = record.split("\n");
    const [commit = "", date = "", subject = ""] = head.split(FIELD);
    if (commit === "") continue;
    const pr = prNumber(subject);
    for (const file of files) {
      if (!isEntryFile(file)) continue;
      found.push({ file, commit, date, ...(pr !== undefined ? { pr } : {}) });
    }
  }
  const shown = options.limit === undefined ? found : found.slice(0, options.limit);
  return Promise.all(
    shown.map(async (entry): Promise<Change> => {
      const source = await git(["show", `${entry.commit}:${entry.file}`]);
      if (source.code !== 0) return { ...entry, type: "change", text: `(could not read ${entry.file}: ${source.stderr.trim()})` };
      try {
        return { ...entry, ...parseChange(source.stdout) };
      } catch (error) {
        return { ...entry, type: "change", text: `(${entry.file} cannot be read: ${(error as Error).message})` };
      }
    }),
  );
}
