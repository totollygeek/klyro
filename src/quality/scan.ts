import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Runner } from "../exec.js";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "../fsutil.js";

/** The deterministic scanners `klyro check scan` runs, when installed. */
export const SCANNERS = ["gitleaks", "osv-scanner", "semgrep"] as const;
export type ScannerName = (typeof SCANNERS)[number];

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** One scanner finding, the same shape whichever tool found it. Never holds a secret's value. */
export const scanFindingSchema = z.strictObject({
  tool: z.enum(SCANNERS),
  rule: z.string(),
  severity: z.enum(SEVERITIES),
  file: z.string(),
  line: z.number().int().min(0).optional(),
  message: z.string(),
});
export type ScanFinding = z.infer<typeof scanFindingSchema>;

const toolRunSchema = z.strictObject({
  tool: z.enum(SCANNERS),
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

export const INSTALL_HINTS: Readonly<Record<ScannerName, string>> = {
  gitleaks: "brew install gitleaks",
  "osv-scanner": "brew install osv-scanner",
  semgrep: "pipx install semgrep (or brew install semgrep)",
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
  const git = async (args: readonly string[], timeoutMs = 60_000) => {
    const result = await options.run("git", ["-C", options.dir, ...args], { timeoutMs });
    if (result.code !== 0) throw new ScanError(`git ${args.join(" ")} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
    return result.stdout.trim();
  };
  const repo = repoOfRemote(await git(["remote", "get-url", "origin"]));
  if (repo === undefined) throw new ScanError("the origin remote is not a GitHub repository");
  // A stale origin only widens the diff; scan anyway when the fetch fails.
  await options.run("git", ["-C", options.dir, "fetch", "--quiet", "origin"], { timeoutMs: 120_000 });
  const base = options.base ?? (await defaultBranch(options.run, options.dir));
  const head = await git(["rev-parse", "HEAD"]);
  const mergeBase = await git(["merge-base", base, "HEAD"]);
  const changed = (await git(["diff", "--name-only", "--diff-filter=d", "-z", mergeBase, "HEAD"])).split("\0").filter((f) => f !== "");
  const tools: ToolRun[] = [];
  for (const tool of SCANNERS) {
    const probe = await options.run(tool, VERSION_ARGS[tool], { timeoutMs: 15_000, cwd: options.dir });
    if (probe.code === 127) {
      tools.push({ tool, status: "not-installed", detail: `not installed; ${INSTALL_HINTS[tool]}`, findings: [] });
      continue;
    }
    tools.push(await runTool(tool, { ...options, mergeBase, changed, git }));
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
  readonly git: (args: readonly string[]) => Promise<string>;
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
      const args = ["scan", "source", "--format", "json", ...lockfiles.flatMap((f) => ["--lockfile", f])];
      const result = await ctx.run("osv-scanner", args, opts);
      // 0: nothing known; 1: vulnerabilities found. Anything else did not scan.
      if (result.code !== 0 && result.code !== 1) return failed(result.code, result.stderr);
      return parsed(tool, () => parseOsv(result.stdout, ctx.dir));
    }
    case "semgrep": {
      if (ctx.changed.length === 0) return { tool, status: "skipped", detail: "the diff changes no file", findings: [] };
      if (ctx.changed.length > SEMGREP_MAX_FILES) {
        return { tool, status: "error", detail: `the diff changes ${ctx.changed.length} files, over ${SEMGREP_MAX_FILES}; scan it by hand`, findings: [] };
      }
      const args = ["scan", "--config", ctx.semgrepConfig, "--json", "--quiet", "--metrics", "off", "--", ...ctx.changed];
      const result = await ctx.run("semgrep", args, opts);
      if (result.code !== 0 && result.code !== 1) return failed(result.code, result.stderr);
      const lines = changedLines(await ctx.git(["diff", "-U0", "--no-color", ctx.mergeBase, "HEAD"]));
      return parsed(tool, () => parseSemgrep(result.stdout).filter((f) => f.line === undefined || touches(lines, f.file, f.line)));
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
  const text = stdout.trim();
  if (text === "") return [];
  return gitleaksSchema.parse(JSON.parse(text)).map((leak) => ({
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
  const text = stdout.trim();
  if (text === "") return [];
  const data = osvSchema.parse(JSON.parse(text));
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
});

/** semgrep's JSON; ERROR is high, WARNING medium, INFO low, and its newer labels map as named. */
export function parseSemgrep(stdout: string): ScanFinding[] {
  const data = semgrepSchema.parse(JSON.parse(stdout));
  return data.results.map((r) => ({
    tool: "semgrep",
    rule: r.check_id,
    severity: semgrepSeverity(r.extra.severity),
    file: r.path,
    line: r.start.line,
    message: firstLine(r.extra.message ?? r.check_id),
  }));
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
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const path = line.slice(4);
      file = path === "/dev/null" ? undefined : path.replace(/^b\//, "");
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && file !== undefined) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      if (count > 0) map.set(file, [...(map.get(file) ?? []), [start, start + count - 1] as const]);
    }
  }
  return map;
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
