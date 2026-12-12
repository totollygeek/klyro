import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Runner } from "../exec.js";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "../fsutil.js";

/** The deterministic scanners `klyro check scan` runs, when installed. */
export const SCANNERS = ["gitleaks", "osv-scanner", "semgrep"] as const;
export type ScannerName = (typeof SCANNERS)[number];

/**
 * Who reported a scan finding: a scanner, or Klyro itself for a diff that
 * changes what the scanners see (their config, ignore files, inline
 * suppressions).
 */
export const SCAN_TOOLS = [...SCANNERS, "klyro"] as const;
export type ScanToolName = (typeof SCAN_TOOLS)[number];

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** One scanner finding, the same shape whichever tool found it. Never holds a secret's value. */
export const scanFindingSchema = z.strictObject({
  tool: z.enum(SCAN_TOOLS),
  rule: z.string(),
  severity: z.enum(SEVERITIES),
  file: z.string(),
  line: z.number().int().min(0).optional(),
  message: z.string(),
});
export type ScanFinding = z.infer<typeof scanFindingSchema>;

const toolRunSchema = z.strictObject({
  tool: z.enum(SCAN_TOOLS),
  /** ran: it ran and its output parsed. not-installed: the tool is missing. error: it ran and failed. skipped: nothing in the diff for it. */
  status: z.enum(["ran", "not-installed", "error", "skipped"]),
  detail: z.string(),
  findings: z.array(scanFindingSchema),
});
export type ToolRun = z.infer<typeof toolRunSchema>;

const scanRecordSchema = z.strictObject({
  version: z.literal(1),
  repo: z.string(),
  head: z.string(),
  base: z.string(),
  mergeBase: z.string(),
  at: z.iso.datetime(),
  tools: z.array(toolRunSchema),
});
export type ScanRecord = z.infer<typeof scanRecordSchema>;

/** How each scanner reports its version; also tells whether it is installed. */
export const VERSION_ARGS: Readonly<Record<ScannerName, readonly string[]>> = {
  gitleaks: ["version"],
  "osv-scanner": ["--version"],
  semgrep: ["--version"],
};

/** The commands that install each scanner; any one of a tool's commands does. */
export const INSTALL_COMMANDS: Readonly<Record<ScannerName, readonly string[]>> = {
  gitleaks: ["brew install gitleaks"],
  "osv-scanner": ["brew install osv-scanner"],
  semgrep: ["pipx install semgrep", "brew install semgrep"],
};
export const INSTALL_HINTS: Readonly<Record<ScannerName, string>> = {
  gitleaks: INSTALL_COMMANDS.gitleaks.join(" or "),
  "osv-scanner": INSTALL_COMMANDS["osv-scanner"].join(" or "),
  semgrep: INSTALL_COMMANDS.semgrep.join(" or "),
};

const TIMEOUT_MS: Readonly<Record<ScannerName, number>> = {
  gitleaks: 5 * 60_000,
  "osv-scanner": 5 * 60_000,
  semgrep: 10 * 60_000,
};

/** Lockfiles osv-scanner reads; a diff that touches none of them needs no dependency scan. */
const LOCKFILES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "Cargo.lock",
  "go.mod",
  "Gemfile.lock",
  "composer.lock",
  "poetry.lock",
  "Pipfile.lock",
  "uv.lock",
  "requirements.txt",
  "pdm.lock",
  "mix.lock",
  "pubspec.lock",
  "gradle.lockfile",
  "packages.lock.json",
  "conan.lock",
  "renv.lock",
]);

/** More changed files than this and semgrep is skipped with a note, rather than run on a command line too long. */
const SEMGREP_MAX_FILES = 500;

export class ScanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScanError";
  }
}

export interface ScanOptions {
  readonly run: Runner;
  /** The worktree to scan. */
  readonly dir: string;
  /** The branch the PR goes into, such as origin/main; the remote's default branch when omitted. */
  readonly base?: string;
  /** Passed to semgrep as --config. */
  readonly semgrepConfig: string;
  readonly now: number;
}

/**
 * Scans what a PR changes: the commits since the merge-base with its base
 * branch (gitleaks), the lockfiles it touches (osv-scanner), and the lines it
 * adds or changes (semgrep). Code only; no model runs. A scanner that is not
 * installed is recorded as such, never as a pass.
 */
export async function runScan(options: ScanOptions): Promise<ScanRecord> {
  /** stdout as git wrote it: `-z` lists and diffs keep every byte. */
  const gitRaw = async (args: readonly string[], timeoutMs = 60_000) => {
    const result = await options.run("git", ["-C", options.dir, ...args], { timeoutMs });
    if (result.code !== 0) throw new ScanError(`git ${args.join(" ")} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
    return result.stdout;
  };
  const git = async (args: readonly string[]) => (await gitRaw(args)).trim();
  const repo = repoOfRemote(await git(["remote", "get-url", "origin"]));
  if (repo === undefined) throw new ScanError("the origin remote is not a GitHub repository");
  // A stale origin only widens the diff; scan anyway when the fetch fails.
  await options.run("git", ["-C", options.dir, "fetch", "--quiet", "origin"], { timeoutMs: 120_000 });
  const base = options.base ?? (await defaultBranch(options.run, options.dir));
  const head = await git(["rev-parse", "HEAD"]);
  // semgrep and osv-scanner read the files on disk, and the scan is kept for HEAD: they must be the same.
  const dirty = await git(["status", "--porcelain", "--untracked-files=no"]);
  if (dirty !== "") throw new ScanError("the worktree has changes that are not committed; commit or stash them, so the scan covers exactly HEAD");
  const mergeBase = await git(["merge-base", base, "HEAD"]);
  const changed = (await gitRaw(["diff", "--name-only", "--diff-filter=d", "-z", mergeBase, "HEAD"])).split("\0").filter((f) => f !== "");
  const diff = await gitRaw(["-c", "core.quotePath=false", "diff", ...PLAIN_DIFF, "-U0", mergeBase, "HEAD"]);
  const tools: ToolRun[] = [suppressions(diff, changed)];
  for (const tool of SCANNERS) {
    const probe = await options.run(tool, VERSION_ARGS[tool], { timeoutMs: 15_000, cwd: options.dir });
    if (probe.code === 127) {
      tools.push({ tool, status: "not-installed", detail: `not installed; ${INSTALL_HINTS[tool]}`, findings: [] });
      continue;
    }
    tools.push(await runTool(tool, { ...options, mergeBase, changed, diff }));
  }
  return { version: 1, repo, head, base, mergeBase, at: new Date(options.now).toISOString(), tools };
}

/** origin's default branch, such as origin/main; asks the remote once when the clone never recorded it. */
async function defaultBranch(run: Runner, dir: string): Promise<string> {
  const read = () => run("git", ["-C", dir, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { timeoutMs: 30_000 });
  let head = await read();
  if (head.code !== 0) {
    await run("git", ["-C", dir, "remote", "set-head", "origin", "--auto"], { timeoutMs: 60_000 });
    head = await read();
  }
  if (head.code !== 0) throw new ScanError(`could not find origin's default branch (${head.stderr.trim()}); pass --base origin/<branch>`);
  return head.stdout.trim();
}

interface ToolContext extends ScanOptions {
  readonly mergeBase: string;
  readonly changed: readonly string[];
  /** `git diff -U0` of the PR, in a fixed format whatever the user's git config. */
  readonly diff: string;
}

/** A diff that user config, attributes and external tools cannot reshape. */
const PLAIN_DIFF = ["--no-ext-diff", "--no-textconv", "--no-color", "--text", "--src-prefix=a/", "--dst-prefix=b/"];

/** Files that change what the scanners report; a PR touching them needs the owner's eye. */
const SCANNER_CONFIG = new Set([".gitleaks.toml", ".gitleaksignore", ".semgrepignore", ".semgrep.yml", ".semgrep.yaml", "osv-scanner.toml"]);
const SUPPRESSION = /gitleaks:allow|nosemgrep/;

/**
 * Findings for a diff that switches the scanners off for itself: it adds or
 * changes a scanner's config or ignore file, or adds an inline suppression.
 * Each is high, so it needs a recorded disposition before the gate passes.
 */
export function suppressions(diff: string, changed: readonly string[]): ToolRun {
  const findings: ScanFinding[] = [];
  for (const file of changed) {
    if (SCANNER_CONFIG.has(file.split("/").at(-1) ?? "")) {
      findings.push({ tool: "klyro", rule: "scanner-config", severity: "high", file, message: "the PR changes a scanner's config or ignore file" });
    }
  }
  let file: string | undefined;
  let line = 0;
  let previous = "";
  for (const text of diff.split("\n")) {
    const header = previous.startsWith("--- ") && text.startsWith("+++ ");
    previous = text;
    if (header) {
      file = diffPath(text.slice(4));
      continue;
    }
    const hunk = HUNK.exec(text);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (text.startsWith("+") && file !== undefined) {
      if (SUPPRESSION.test(text)) findings.push({ tool: "klyro", rule: "inline-suppression", severity: "high", file, line, message: "the PR adds an inline scanner suppression" });
      line += 1;
    }
  }
  return { tool: "klyro", status: "ran", detail: `${findings.length} finding${findings.length === 1 ? "" : "s"}`, findings };
}

async function runTool(tool: ScannerName, ctx: ToolContext): Promise<ToolRun> {
  const opts = { timeoutMs: TIMEOUT_MS[tool], cwd: ctx.dir };
  const failed = (code: number, stderr: string): ToolRun => ({
    tool,
    status: "error",
    detail: code === 124 ? `timed out after ${TIMEOUT_MS[tool] / 60_000} minutes` : `exit ${code}: ${firstLine(stderr)}`,
    findings: [],
  });
  switch (tool) {
    case "gitleaks": {
      // --redact keeps secret values out of its output; the parser drops them too.
      const args = ["git", "--no-banner", "--redact", "--exit-code", "0", "--report-format", "json", "--report-path", "-", `--log-opts=${ctx.mergeBase}..HEAD`, "."];
      const result = await ctx.run("gitleaks", args, opts);
      if (result.code !== 0) return failed(result.code, result.stderr);
      return parsed(tool, () => parseGitleaks(result.stdout));
    }
    case "osv-scanner": {
      const lockfiles = ctx.changed.filter((f) => LOCKFILES.has(f.split("/").at(-1) ?? ""));
      if (lockfiles.length === 0) return { tool, status: "skipped", detail: "the diff changes no lockfile", findings: [] };
      const args = ["scan", "source", "--format", "json", ...lockfiles.map((f) => `--lockfile=${f}`)];
      const result = await ctx.run("osv-scanner", args, opts);
      // 0: nothing known; 1: vulnerabilities found. Anything else did not scan.
      if (result.code !== 0 && result.code !== 1) return failed(result.code, result.stderr);
      return parsed(tool, () => {
        const findings = parseOsv(result.stdout, ctx.dir);
        if (result.code === 1 && findings.length === 0) throw new Error("it reported vulnerabilities but listed none");
        return findings;
      });
    }
    case "semgrep": {
      if (ctx.changed.length === 0) return { tool, status: "skipped", detail: "the diff changes no file", findings: [] };
      if (ctx.changed.length > SEMGREP_MAX_FILES) {
        return { tool, status: "error", detail: `the diff changes ${ctx.changed.length} files, over ${SEMGREP_MAX_FILES}; scan it by hand`, findings: [] };
      }
      const args = ["scan", "--config", ctx.semgrepConfig, "--json", "--quiet", "--metrics", "off", "--", ...ctx.changed];
      const result = await ctx.run("semgrep", args, opts);
      if (result.code !== 0 && result.code !== 1) return failed(result.code, result.stderr);
      const lines = changedLines(ctx.diff);
      const known = new Set(ctx.changed);
      return parsed(tool, () => {
        const { findings, failedOn } = parseSemgrep(result.stdout);
        if (failedOn.length > 0) throw new Error(`it could not scan ${failedOn.slice(0, 3).join(", ")}${failedOn.length > 3 ? ` and ${failedOn.length - 3} more` : ""}`);
        // A finding is dropped only when its file's changed lines are known and it is on none of them.
        return findings.filter((f) => f.line === undefined || !known.has(f.file) || !lines.has(f.file) || touches(lines, f.file, f.line));
      });
    }
  }
}

function parsed(tool: ScannerName, parse: () => ScanFinding[]): ToolRun {
  try {
    const findings = parse();
    return { tool, status: "ran", detail: `${findings.length} finding${findings.length === 1 ? "" : "s"}`, findings };
  } catch (error) {
    return { tool, status: "error", detail: `its output did not parse: ${(error as Error).message}`, findings: [] };
  }
}

const gitleaksSchema = z.array(
  z.looseObject({ RuleID: z.string(), Description: z.string().optional(), File: z.string(), StartLine: z.number().optional(), Commit: z.string().optional() }),
);

/**
 * gitleaks' JSON report. Every leak is critical: a secret pushed to GitHub is
 * exposed whatever its kind. Only the rule, file, line and commit are kept;
 * `Secret` and `Match` are dropped, so no secret reaches the state or a PR.
 */
export function parseGitleaks(stdout: string): ScanFinding[] {
  return gitleaksSchema.parse(JSON.parse(stdout)).map((leak) => ({
    tool: "gitleaks",
    rule: leak.RuleID,
    severity: "critical",
    file: leak.File,
    ...(leak.StartLine !== undefined ? { line: leak.StartLine } : {}),
    message: `${leak.Description ?? leak.RuleID}${leak.Commit ? ` in commit ${leak.Commit.slice(0, 12)}` : ""}`,
  }));
}

const osvSchema = z.looseObject({
  results: z
    .array(
      z.looseObject({
        source: z.looseObject({ path: z.string() }),
        packages: z
          .array(
            z.looseObject({
              package: z.looseObject({ name: z.string(), version: z.string().optional(), ecosystem: z.string().optional() }),
              vulnerabilities: z
                .array(
                  z.looseObject({
                    id: z.string(),
                    summary: z.string().optional(),
                    database_specific: z.looseObject({ severity: z.string().optional() }).optional(),
                  }),
                )
                .default([]),
              groups: z.array(z.looseObject({ ids: z.array(z.string()), max_severity: z.string().optional() })).default([]),
            }),
          )
          .default([]),
      }),
    )
    .default([]),
});

/** osv-scanner's JSON: one finding per group of aliased advisories, at the group's highest CVSS score. */
export function parseOsv(stdout: string, dir: string): ScanFinding[] {
  const data = osvSchema.parse(JSON.parse(stdout));
  const findings: ScanFinding[] = [];
  const prefix = dir.endsWith("/") ? dir : `${dir}/`;
  for (const result of data.results) {
    const file = result.source.path.startsWith(prefix) ? result.source.path.slice(prefix.length) : result.source.path;
    for (const pkg of result.packages) {
      const groups = pkg.groups.length > 0 ? pkg.groups : pkg.vulnerabilities.map((v) => ({ ids: [v.id], max_severity: undefined }));
      for (const group of groups) {
        const vulns = pkg.vulnerabilities.filter((v) => group.ids.includes(v.id));
        const named = vulns.map((v) => v.database_specific?.severity).find((s) => s !== undefined);
        const id = group.ids[0] ?? "unknown";
        findings.push({
          tool: "osv-scanner",
          rule: id,
          severity: severityOfScore(group.max_severity, named),
          file,
          message: `${pkg.package.name}${pkg.package.version ? `@${pkg.package.version}` : ""}: ${group.ids.join(", ")}${vulns[0]?.summary ? ` (${vulns[0].summary})` : ""}`,
        });
      }
    }
  }
  return findings;
}

/** A CVSS score as a severity; GitHub's advisory label when no score is given; medium when neither is. */
export function severityOfScore(score: string | undefined, label: string | undefined): Severity {
  const value = score !== undefined && score !== "" ? Number(score) : Number.NaN;
  if (Number.isFinite(value)) return value >= 9 ? "critical" : value >= 7 ? "high" : value >= 4 ? "medium" : "low";
  switch (label?.toUpperCase()) {
    case "CRITICAL":
      return "critical";
    case "HIGH":
      return "high";
    case "LOW":
      return "low";
    default:
      return "medium";
  }
}

const semgrepSchema = z.looseObject({
  results: z
    .array(
      z.looseObject({
        check_id: z.string(),
        path: z.string(),
        start: z.looseObject({ line: z.number() }),
        extra: z.looseObject({ message: z.string().optional(), severity: z.string().optional() }),
      }),
    )
    .default([]),
  errors: z.array(z.looseObject({ path: z.string().optional(), level: z.string().optional() })).default([]),
});

/**
 * semgrep's JSON; ERROR is high, WARNING medium, INFO low, and its newer
 * labels map as named. `failedOn` lists what it could not scan: a file it
 * names in an error, or "its rules" for an error that stops the whole run.
 */
export function parseSemgrep(stdout: string): { findings: ScanFinding[]; failedOn: string[] } {
  const data = semgrepSchema.parse(JSON.parse(stdout));
  const failedOn = [
    ...new Set(data.errors.flatMap((e) => (e.path !== undefined ? [e.path] : e.level?.toLowerCase() === "error" ? ["its rules"] : []))),
  ];
  const findings = data.results.map((r) => ({
    tool: "semgrep",
    rule: r.check_id,
    severity: semgrepSeverity(r.extra.severity),
    file: r.path,
    line: r.start.line,
    message: firstLine(r.extra.message ?? r.check_id),
  })) satisfies ScanFinding[];
  return { findings, failedOn };
}

function semgrepSeverity(label: string | undefined): Severity {
  switch (label?.toUpperCase()) {
    case "CRITICAL":
      return "critical";
    case "ERROR":
    case "HIGH":
      return "high";
    case "WARNING":
    case "MEDIUM":
      return "medium";
    default:
      return "low";
  }
}

/** The new-side lines each file's hunks add or change, from `git diff -U0`. */
export function changedLines(diff: string): Map<string, Array<readonly [number, number]>> {
  const map = new Map<string, Array<readonly [number, number]>>();
  let file: string | undefined;
  let previous = "";
  for (const line of diff.split("\n")) {
    const header = previous.startsWith("--- ") && line.startsWith("+++ ");
    previous = line;
    if (header) {
      file = diffPath(line.slice(4));
      continue;
    }
    const hunk = HUNK.exec(line);
    if (hunk && file !== undefined) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      if (count > 0) map.set(file, [...(map.get(file) ?? []), [start, start + count - 1] as const]);
    }
  }
  return map;
}

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

/**
 * The path in a `+++ b/<path>` line: git ends a path holding a space with a
 * tab, and C-quotes one with a quote, backslash or control character (UTF-8
 * as octal escapes when core.quotePath is on).
 */
export function diffPath(text: string): string | undefined {
  const raw = text.replace(/\t$/, "");
  if (raw === "/dev/null") return undefined;
  const path = raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2 ? unquoteC(raw.slice(1, -1)) : raw;
  return path.startsWith("b/") ? path.slice(2) : path;
}

function unquoteC(text: string): string {
  const bytes: number[] = [];
  const simple: Record<string, number> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, "\\": 92, '"': 34 };
  for (let i = 0; i < text.length; i++) {
    const c = text[i] ?? "";
    if (c !== "\\") {
      bytes.push(...Buffer.from(c, "utf8"));
      continue;
    }
    const next = text[i + 1] ?? "";
    const octal = /^[0-7]{3}/.exec(text.slice(i + 1));
    if (octal) {
      bytes.push(parseInt(octal[0], 8));
      i += 3;
    } else {
      bytes.push(simple[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function touches(lines: Map<string, Array<readonly [number, number]>>, file: string, line: number): boolean {
  return (lines.get(file) ?? []).some(([from, to]) => line >= from && line <= to);
}

/** owner/repo from a GitHub remote URL (https or ssh); undefined for any other host. */
export function repoOfRemote(url: string): string | undefined {
  const m = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : undefined;
}

/** Where a scan of one repo at one head is kept: `<state>/checks/<owner>__<repo>/<head>.json`. */
export function scanFile(stateDir: string, repo: string, head: string): string {
  if (!/^[0-9a-f]{40}$/.test(head)) throw new ScanError(`"${head}" is not a commit sha`);
  const key = repo.toLowerCase().replace("/", "__").replace(/[^a-z0-9_.-]/g, "-");
  return join(stateDir, "checks", key, `${head}.json`);
}

export async function saveScan(stateDir: string, record: ScanRecord): Promise<string> {
  const file = scanFile(stateDir, record.repo, record.head);
  await ensurePrivateDir(dirname(file));
  await writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`);
  return file;
}

/** The scan of this repo at this head, or undefined when none was run. */
export async function loadScan(stateDir: string, repo: string, head: string): Promise<ScanRecord | undefined> {
  let text: string;
  try {
    text = await readFile(scanFile(stateDir, repo, head), "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  const parsed = scanRecordSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new ScanError(`the stored scan of ${repo} at ${head.slice(0, 7)} does not parse; run \`klyro check scan\` again`);
  return parsed.data;
}

/** Scanner findings that block the security gate until settled. */
export function isBlocking(finding: ScanFinding): boolean {
  return finding.severity === "critical" || finding.severity === "high";
}

function firstLine(text: string): string {
  return (text.trim().split("\n")[0] ?? "").slice(0, 300);
}
