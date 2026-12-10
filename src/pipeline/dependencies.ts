/**
 * Finds the dependencies a pull request adds or changes, from the PR files
 * API's patches. It reads conservatively: a manifest or lockfile it cannot
 * read (GitHub leaves out the patch of a large diff) counts as a change, so
 * the clerk asks rather than merges.
 */

/** One file of a PR, as GitHub's "list pull request files" returns it. */
export interface PullFile {
  readonly filename: string;
  /** added, removed, modified, renamed, copied, changed, unchanged. */
  readonly status: string;
  /** The unified diff; GitHub leaves it out for large or binary diffs. */
  readonly patch?: string;
}

type Ecosystem = (file: string, patch: string) => string[];

interface Detector {
  readonly match: RegExp;
  readonly read: Ecosystem;
}

const DETECTORS: readonly Detector[] = [
  { match: /(?:^|\/)package\.json$/, read: packageJson },
  { match: /(?:^|\/)package-lock\.json$/, read: packageLock },
  { match: /(?:^|\/)(?:npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/, read: lockfileTopLevel },
  { match: /(?:^|\/)(?:requirements[^/]*\.txt|constraints[^/]*\.txt)$/, read: requirementsTxt },
  { match: /(?:^|\/)pyproject\.toml$/, read: pyproject },
  { match: /(?:^|\/)go\.mod$/, read: goMod },
  { match: /(?:^|\/)Cargo\.toml$/, read: cargoToml },
  { match: /(?:^|\/)Gemfile$/, read: gemfile },
  { match: /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$|(?:^|\/)action\.ya?ml$/, read: workflowUses },
];

/** Each dependency the PR adds or changes, as "file: name version", in file order. */
export function dependencyChanges(files: readonly PullFile[]): string[] {
  const out: string[] = [];
  for (const file of files) {
    if (file.status === "removed") continue;
    const detector = DETECTORS.find((d) => d.match.test(file.filename));
    if (detector === undefined) continue;
    if (file.patch === undefined || file.patch === "") {
      out.push(`${file.filename}: changed, but GitHub sent no diff to read (too large); check it by hand`);
      continue;
    }
    for (const change of detector.read(file.filename, file.patch)) out.push(`${file.filename}: ${change}`);
  }
  return out;
}

interface DiffLine {
  readonly kind: "+" | "-" | " ";
  readonly text: string;
}

function diffLines(patch: string): DiffLine[] {
  const lines: DiffLine[] = [];
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      // A new hunk: the section it starts in is unknown unless the header names it.
      lines.push({ kind: " ", text: "@@" });
      continue;
    }
    const kind = line[0];
    if (kind === "+" || kind === "-" || kind === " ") lines.push({ kind, text: line.slice(1) });
  }
  return lines;
}

/**
 * Pairs added names with removed ones: "added x 1.0", or "x 1.0 -> 2.0" when
 * the same name was removed in the same file. A line moved unchanged is not
 * a change.
 */
function describe(added: ReadonlyArray<readonly [string, string]>, removed: ReadonlyArray<readonly [string, string]>): string[] {
  const before = new Map(removed.map(([name, version]) => [name.toLowerCase(), version]));
  const out: string[] = [];
  for (const [name, version] of added) {
    const old = before.get(name.toLowerCase());
    if (old === undefined) out.push(`added ${name}${version !== "" ? ` ${version}` : ""}`);
    else if (old !== version) out.push(`${name} ${old || "(any)"} -> ${version || "(any)"}`);
  }
  return out;
}

const NPM_SECTIONS = new Set([
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "bundleDependencies",
  "bundledDependencies",
  "overrides",
  "resolutions",
  "pnpm",
]);

/** A value that reads as a version or a package source, not a script or a description. */
const NPM_SPEC = /^(?:[\^~<>=]*\s*v?\d|\*$|x$|latest$|next$|npm:|workspace:|file:|link:|portal:|catalog:|git(?:\+|hub:|lab:|:)|https?:|[\w.-]+\/[\w.-]+(?:#.*)?$)/;

function packageJson(_file: string, patch: string): string[] {
  const added: Array<[string, string]> = [];
  const removed: Array<[string, string]> = [];
  // The section a line is in: known from a `"name": {` line, unknown after a hunk header.
  let section: string | undefined;
  for (const line of diffLines(patch)) {
    if (line.text === "@@") {
      section = undefined;
      continue;
    }
    const open = /^\s*"([^"]+)"\s*:\s*\{\s*$/.exec(line.text);
    if (open !== null) {
      section = open[1];
      continue;
    }
    if (/^\s*\}/.test(line.text)) {
      section = "";
      continue;
    }
    const entry = /^\s*"([^"]+)"\s*:\s*"([^"]*)"\s*,?\s*$/.exec(line.text);
    if (entry === null || line.kind === " ") continue;
    const [, name = "", spec = ""] = entry;
    // In a known section only dependency sections count; in an unknown one, whatever looks like a version.
    const inDeps = section === undefined ? NPM_SPEC.test(spec) && !["version", "node", "npm"].includes(name) : NPM_SECTIONS.has(section);
    if (!inDeps) continue;
    (line.kind === "+" ? added : removed).push([name, spec]);
  }
  return describe(added, removed);
}

/** package-lock.json: a new top-level `node_modules/<name>` entry; nested ones come with it. */
function packageLock(_file: string, patch: string): string[] {
  const added: Array<[string, string]> = [];
  const removed: Array<[string, string]> = [];
  const lines = diffLines(patch);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined || line.kind === " ") continue;
    const entry = /^\s*"node_modules\/((?:@[^/"]+\/)?[^/"]+)"\s*:\s*\{/.exec(line.text);
    if (entry === null) continue;
    // Its version is the next "version" line of the same kind.
    let version = "";
    for (let j = i + 1; j < Math.min(lines.length, i + 6); j += 1) {
      const next = lines[j];
      const v = next !== undefined && next.kind === line.kind ? /^\s*"version"\s*:\s*"([^"]+)"/.exec(next.text) : null;
      if (v !== null) {
        version = v[1] ?? "";
        break;
      }
    }
    (line.kind === "+" ? added : removed).push([entry[1] ?? "", version]);
  }
  return describe(added, removed);
}

/** Other lockfiles cannot say which entries are top-level; any added entry is reported, once per file. */
function lockfileTopLevel(_file: string, patch: string): string[] {
  const entries = diffLines(patch).filter((l) => l.kind === "+" && /^(?:"?@?[\w./-]+@|\s{2}\/?@?[\w./-]+[@/]\S*:\s*$)/.test(l.text));
  return entries.length === 0 ? [] : [`${entries.length} lockfile ${entries.length === 1 ? "entry" : "entries"} added`];
}

function requirementsTxt(_file: string, patch: string): string[] {
  const added: Array<[string, string]> = [];
  const removed: Array<[string, string]> = [];
  for (const line of diffLines(patch)) {
    if (line.kind === " ") continue;
    const text = line.text.replace(/#.*/, "").trim();
    if (text === "") continue;
    if (/^-[rc]\s|^--(?:requirement|constraint|index-url|extra-index-url|find-links)\b|^-[eif]\s/.test(text)) {
      (line.kind === "+" ? added : removed).push([text, ""]);
      continue;
    }
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]*(?:\[[^\]]*\])?)\s*(.*)$/.exec(text);
    if (match !== null) (line.kind === "+" ? added : removed).push([match[1] ?? "", (match[2] ?? "").trim()]);
  }
  return describe(added, removed);
}

/** pyproject.toml: PEP 508 strings in a dependency array, or `name = "..."` in a Poetry dependency table. */
function pyproject(_file: string, patch: string): string[] {
  const added: Array<[string, string]> = [];
  const removed: Array<[string, string]> = [];
  let table: string | undefined;
  let inArray = false;
  for (const line of diffLines(patch)) {
    if (line.text === "@@") {
      table = undefined;
      inArray = false;
      continue;
    }
    const header = /^\s*\[\[?([^\]]+)\]\]?\s*$/.exec(line.text);
    if (header !== null) {
      table = header[1]?.trim();
      inArray = false;
      continue;
    }
    if (/^\s*(?:dependencies|requires|[\w-]+)\s*=\s*\[/.test(line.text) && /depend|requires|optional|dev|test|group/i.test(line.text)) inArray = true;
    const quoted = /^\s*(?:[\w-]+\s*=\s*\[\s*)?"([A-Za-z0-9][A-Za-z0-9._-]*(?:\[[^\]]*\])?)\s*([^";]*)[^"]*"\s*,?\s*\]?\s*$/.exec(line.text);
    const keyed = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*=\s*("[^"]*"|\{.*\})\s*$/.exec(line.text);
    if (line.kind !== " ") {
      const depTable = table === undefined || /depend|requires|group\.[^.]+\.dependencies|optional-dependencies/i.test(table);
      if (quoted !== null && (inArray || depTable)) {
        (line.kind === "+" ? added : removed).push([quoted[1] ?? "", (quoted[2] ?? "").trim()]);
      } else if (keyed !== null && table !== undefined && /dependencies/i.test(table) && keyed[1] !== "python") {
        (line.kind === "+" ? added : removed).push([keyed[1] ?? "", (keyed[2] ?? "").replace(/^"|"$/g, "")]);
      }
    }
    if (/\]\s*,?\s*$/.test(line.text) && !/=\s*\[.*\]/.test(line.text)) inArray = false;
  }
  return describe(added, removed);
}

function goMod(_file: string, patch: string): string[] {
  const added: Array<[string, string]> = [];
  const removed: Array<[string, string]> = [];
  for (const line of diffLines(patch)) {
    if (line.kind === " ") continue;
    const match = /^\s*(?:require\s+|replace\s+\S+(?:\s+\S+)?\s+=>\s+)?([\w.-]+\.[\w.-]+\/[\w./~-]*|[\w.-]+\.[\w.-]+)\s+(v[\w.+-]+)(?:\s*\/\/.*)?\s*$/.exec(line.text);
    if (match !== null) (line.kind === "+" ? added : removed).push([match[1] ?? "", match[2] ?? ""]);
  }
  return describe(added, removed);
}

function cargoToml(_file: string, patch: string): string[] {
  const added: Array<[string, string]> = [];
  const removed: Array<[string, string]> = [];
  let table: string | undefined;
  for (const line of diffLines(patch)) {
    if (line.text === "@@") {
      table = undefined;
      continue;
    }
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(line.text);
    if (header !== null) {
      table = header[1]?.trim();
      // `[dependencies.serde]` names the crate in the header.
      const named = /(?:^|\.)(?:dev-|build-)?dependencies\.([\w-]+)$/.exec(table ?? "");
      if (named !== null && line.kind !== " ") (line.kind === "+" ? added : removed).push([named[1] ?? "", ""]);
      continue;
    }
    if (line.kind === " ") continue;
    const entry = /^\s*([A-Za-z0-9_-]+)\s*=\s*("[^"]*"|\{.*\})\s*$/.exec(line.text);
    if (entry === null) continue;
    const depTable = table === undefined ? /^"[\^~=<>*\d]|version\s*=/.test(entry[2] ?? "") : /(?:^|\.)(?:dev-|build-)?dependencies$/.test(table);
    if (depTable) (line.kind === "+" ? added : removed).push([entry[1] ?? "", (entry[2] ?? "").replace(/^"|"$/g, "")]);
  }
  return describe(added, removed);
}

function gemfile(_file: string, patch: string): string[] {
  const added: Array<[string, string]> = [];
  const removed: Array<[string, string]> = [];
  for (const line of diffLines(patch)) {
    if (line.kind === " ") continue;
    const match = /^\s*gem\s+['"]([^'"]+)['"]\s*(?:,\s*(.*?))?\s*$/.exec(line.text);
    if (match !== null) (line.kind === "+" ? added : removed).push([match[1] ?? "", (match[2] ?? "").trim()]);
  }
  return describe(added, removed);
}

/** GitHub Actions: each `uses:` reference added or moved to another version. */
function workflowUses(_file: string, patch: string): string[] {
  const added: Array<[string, string]> = [];
  const removed: Array<[string, string]> = [];
  for (const line of diffLines(patch)) {
    if (line.kind === " ") continue;
    const match = /^\s*(?:-\s*)?uses:\s*['"]?([^@'"\s#]+)(?:@([^'"\s#]+))?/.exec(line.text);
    if (match !== null) (line.kind === "+" ? added : removed).push([match[1] ?? "", match[2] ?? ""]);
  }
  return describe(added, removed);
}
