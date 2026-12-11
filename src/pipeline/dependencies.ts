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
  /** Its removal counts too: removing registry config changes where packages come from. */
  readonly removalCounts?: boolean;
}

/** The most lines one PR's question lists; the rest are counted. */
export const MAX_DEPENDENCY_LINES = 50;

const DETECTORS: readonly Detector[] = [
  { match: /(?:^|\/)package\.json$/, read: packageJson },
  { match: /(?:^|\/)(?:package-lock|npm-shrinkwrap)\.json$/, read: packageLock },
  {
    match: /(?:^|\/)(?:yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|Gemfile\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|go\.sum|composer\.lock)$/,
    read: touched,
  },
  { match: /(?:^|\/)(?:\.npmrc|\.yarnrc|\.yarnrc\.yml|pnpm-workspace\.yaml|\.pnpmfile\.cjs|bunfig\.toml)$/, read: touched, removalCounts: true },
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
    const detector = DETECTORS.find((d) => d.match.test(file.filename));
    if (detector === undefined) continue;
    if (file.status === "removed") {
      if (detector.removalCounts === true) out.push(`${file.filename}: removed; check it by hand`);
      continue;
    }
    if (file.patch === undefined || file.patch === "") {
      out.push(`${file.filename}: changed, but GitHub sent no diff to read (too large); check it by hand`);
      continue;
    }
    for (const change of detector.read(file.filename, file.patch)) out.push(`${file.filename}: ${change}`);
  }
  return out.length > MAX_DEPENDENCY_LINES ? [...out.slice(0, MAX_DEPENDENCY_LINES), `+${out.length - MAX_DEPENDENCY_LINES} more`] : out;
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

/** Scripts run on install and in every build; a change to one is read by hand. */
const SCRIPT_SECTIONS = new Set(["scripts"]);

function packageJson(_file: string, patch: string): string[] {
  const added: Array<[string, string]> = [];
  const removed: Array<[string, string]> = [];
  // name -> [before, after]: a script reported only when it is new or its command changed.
  const scripts = new Map<string, [string | undefined, string | undefined]>();
  const script = (kind: "+" | "-", name: string, command: string) => {
    const [before, after] = scripts.get(name) ?? [undefined, undefined];
    scripts.set(name, kind === "+" ? [before, command] : [command, after]);
  };
  // The section a line is in: known from a `"name": {` line, unknown after a hunk header.
  let section: string | undefined;
  for (const line of diffLines(patch)) {
    if (line.text === "@@") {
      section = undefined;
      continue;
    }
    if (line.kind !== " ") {
      // A section written on one line (or a whole compact file): `"dependencies": {"a": "1"}`.
      for (const inline of line.text.matchAll(/"([^"]+)"\s*:\s*\{([^{}]*)\}/g)) {
        const name = inline[1] ?? "";
        if (!NPM_SECTIONS.has(name) && !SCRIPT_SECTIONS.has(name)) continue;
        for (const pair of (inline[2] ?? "").matchAll(/"([^"]+)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) {
          if (SCRIPT_SECTIONS.has(name)) script(line.kind === "+" ? "+" : "-", pair[1] ?? "", pair[2] ?? "");
          else (line.kind === "+" ? added : removed).push([pair[1] ?? "", pair[2] ?? ""]);
        }
      }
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
    const entry = /^\s*"([^"]+)"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,?\s*$/.exec(line.text);
    if (entry === null || line.kind === " ") continue;
    const [, name = "", spec = ""] = entry;
    // Install and lifecycle scripts run code on every machine that installs; in an unknown section, their names say so.
    if (section === "scripts" || (section === undefined && /^(?:pre|post)?(?:install|prepare|prepublish|prepack|postpack)$/.test(name))) {
      script(line.kind === "+" ? "+" : "-", name, spec);
      continue;
    }
    // In a known section only dependency sections count; in an unknown one, whatever looks like a version.
    const inDeps = section === undefined ? NPM_SPEC.test(spec) && !["version", "node", "npm"].includes(name) : NPM_SECTIONS.has(section);
    if (!inDeps) continue;
    (line.kind === "+" ? added : removed).push([name, spec]);
  }
  const changedScripts = [...scripts].filter(([, [before, after]]) => after !== undefined && after !== before).map(([name]) => name);
  return [...describe(added, removed), ...changedScripts.map((name) => `script "${name}" changed; check it by hand`)];
}

/** Where npm and Yarn packages come from; a `resolved` URL elsewhere is named. */
const KNOWN_REGISTRIES = new Set(["registry.npmjs.org", "registry.yarnpkg.com"]);

/**
 * package-lock.json (and npm-shrinkwrap.json): every `node_modules/...` entry,
 * nested ones too, that is added or removed, or whose version, `resolved` or
 * `integrity` changes. The entry a changed line belongs to comes from the
 * nearest key line above it, changed or not.
 */
function packageLock(_file: string, patch: string): string[] {
  interface Entry {
    keyAdded: boolean;
    keyRemoved: boolean;
    before: string;
    after: string;
    touched: boolean;
    /** Its version on an unchanged line, to name it when only `resolved` or `integrity` changed. */
    context: string;
    hosts: Set<string>;
  }
  const entries = new Map<string, Entry>();
  let key: string | undefined;
  const entry = (name: string): Entry => {
    let found = entries.get(name);
    if (found === undefined) {
      found = { keyAdded: false, keyRemoved: false, before: "", after: "", touched: false, context: "", hosts: new Set() };
      entries.set(name, found);
    }
    return found;
  };
  for (const line of diffLines(patch)) {
    if (line.text === "@@") {
      key = undefined;
      continue;
    }
    const open = /^\s*"((?:[^"/]*\/)*node_modules\/[^"]+)"\s*:\s*\{/.exec(line.text);
    if (open !== null) {
      key = (open[1] ?? "").replace(/^node_modules\//, "").split("/node_modules/").join(" > ");
      if (line.kind === "+") entry(key).keyAdded = true;
      if (line.kind === "-") entry(key).keyRemoved = true;
      continue;
    }
    if (key === undefined) continue;
    const field = /^\s*"(version|resolved|integrity)"\s*:\s*"([^"]*)"/.exec(line.text);
    if (field === null) continue;
    if (line.kind === " ") {
      if (field[1] === "version") entry(key).context = field[2] ?? "";
      continue;
    }
    const current = entry(key);
    current.touched = true;
    if (field[1] === "version") {
      if (line.kind === "+") current.after = field[2] ?? "";
      else current.before = field[2] ?? "";
    }
    if (field[1] === "resolved" && line.kind === "+") {
      const host = /^[a-z+]+:\/\/(?:[^@/]*@)?([^/:]+)/i.exec(field[2] ?? "")?.[1]?.toLowerCase();
      if (host === undefined || !KNOWN_REGISTRIES.has(host)) current.hosts.add(host ?? (field[2] ?? ""));
    }
  }
  const out: string[] = [];
  for (const [name, e] of entries) {
    const from = [...e.hosts].map((h) => `, resolved from ${h}`).join("");
    if (e.keyAdded && !e.keyRemoved) out.push(`added ${name}${e.after !== "" ? ` ${e.after}` : ""}${from}`);
    else if (e.keyRemoved && !e.keyAdded) continue;
    else if (e.before !== e.after && (e.before !== "" || e.after !== "")) out.push(`${name} ${e.before || "(unknown)"} -> ${e.after || "(unknown)"}${from}`);
    else if (e.touched) {
      const version = e.after || e.before || e.context;
      out.push(`${name}${version !== "" ? ` ${version}` : ""}: resolved or integrity changed${from}`);
    }
  }
  return out;
}

/** A lockfile or registry config Klyro does not parse: any changed line counts, once per file. */
function touched(_file: string, patch: string): string[] {
  const lines = diffLines(patch);
  const plus = lines.filter((l) => l.kind === "+").length;
  const minus = lines.filter((l) => l.kind === "-").length;
  return plus + minus === 0 ? [] : [`changed (${plus} lines added, ${minus} removed); check it by hand`];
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
