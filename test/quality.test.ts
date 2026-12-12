import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import type { RunResult } from "../src/exec.js";
import {
  type FindingsFile,
  historyProblems,
  inline,
  isTestPath,
  parseFindings,
  renderBlock,
  scanCoverage,
  settle,
  upsertQualitySection,
} from "../src/quality/report.js";
import {
  changedLines,
  diffPath,
  loadScan,
  parseGitleaks,
  parseOsv,
  parseSemgrep,
  repoOfRemote,
  runScan,
  saveScan,
  type ScanRecord,
  severityOfScore,
  suppressions,
} from "../src/quality/scan.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const HEAD = "a".repeat(40);
const MB = "c".repeat(40);
const FIX = "d".repeat(40);

const GITLEAKS_JSON = JSON.stringify([
  {
    RuleID: "github-pat",
    Description: "GitHub Personal Access Token",
    File: "src/config.ts",
    StartLine: 12,
    Commit: "1234567890abcdef1234567890abcdef12345678",
    Secret: "ghp_realsecretvalue",
    Match: "token = ghp_realsecretvalue",
  },
]);

const OSV_JSON = JSON.stringify({
  results: [
    {
      source: { path: "/w/package-lock.json", type: "lockfile" },
      packages: [
        {
          package: { name: "lodash", version: "4.17.15", ecosystem: "npm" },
          vulnerabilities: [
            { id: "GHSA-p6mc-m468-83gw", summary: "Prototype pollution in lodash", database_specific: { severity: "HIGH" } },
            { id: "CVE-2020-8203" },
          ],
          groups: [{ ids: ["GHSA-p6mc-m468-83gw", "CVE-2020-8203"], max_severity: "7.4" }],
        },
        {
          package: { name: "minimist", version: "1.2.0", ecosystem: "npm" },
          vulnerabilities: [{ id: "GHSA-xvch-5gv4-984h", database_specific: { severity: "CRITICAL" } }],
          groups: [],
        },
      ],
    },
  ],
});

const SEMGREP_JSON = JSON.stringify({
  results: [
    { check_id: "javascript.lang.security.detect-child-process", path: "src/a.ts", start: { line: 5, col: 1 }, extra: { message: "Shell command from input\nmore", severity: "ERROR" } },
    { check_id: "javascript.lang.best-practice.x", path: "src/a.ts", start: { line: 40, col: 1 }, extra: { message: "Old code", severity: "WARNING" } },
  ],
  errors: [],
});

const DIFF_U0 = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -3,0 +4,3 @@ function x() {",
  "+a",
  "+b",
  "+c",
  "@@ -50 +52,0 @@",
  "-gone",
  "diff --git a/old.ts b/old.ts",
  "--- a/old.ts",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
].join("\n");

describe("scanner output", () => {
  it("reads gitleaks' report as critical findings and never keeps the secret", () => {
    const findings = parseGitleaks(GITLEAKS_JSON);
    expect(findings).toEqual([
      { tool: "gitleaks", rule: "github-pat", severity: "critical", file: "src/config.ts", line: 12, message: "GitHub Personal Access Token in commit 1234567890ab" },
    ]);
    expect(JSON.stringify(findings)).not.toContain("realsecretvalue");
  });

  it("reads osv-scanner's groups at their highest score, with the lockfile path relative to the worktree", () => {
    expect(parseOsv(OSV_JSON, "/w")).toEqual([
      {
        tool: "osv-scanner",
        rule: "GHSA-p6mc-m468-83gw",
        severity: "high",
        file: "package-lock.json",
        message: "lodash@4.17.15: GHSA-p6mc-m468-83gw, CVE-2020-8203 (Prototype pollution in lodash)",
      },
      { tool: "osv-scanner", rule: "GHSA-xvch-5gv4-984h", severity: "critical", file: "package-lock.json", message: "minimist@1.2.0: GHSA-xvch-5gv4-984h" },
    ]);
    expect([severityOfScore("9.8", undefined), severityOfScore("4.0", undefined), severityOfScore("", "LOW"), severityOfScore(undefined, undefined)]).toEqual([
      "critical",
      "medium",
      "low",
      "medium",
    ]);
  });

  it("reads semgrep's results with its severities mapped", () => {
    expect(parseSemgrep(SEMGREP_JSON).findings.map((f) => [f.rule, f.severity, f.line, f.message])).toEqual([
      ["javascript.lang.security.detect-child-process", "high", 5, "Shell command from input"],
      ["javascript.lang.best-practice.x", "medium", 40, "Old code"],
    ]);
    expect(() => parseSemgrep("not json")).toThrow();
    const errors = JSON.stringify({ results: [], errors: [{ level: "warn", path: "src/b.ts", message: "Syntax error" }, { level: "error", message: "rules failed" }] });
    expect(parseSemgrep(errors).failedOn).toEqual(["src/b.ts", "its rules"]);
  });

  it("needs a JSON document from every scanner: empty output is not a pass", () => {
    expect(() => parseGitleaks("")).toThrow();
    expect(() => parseOsv("", "/w")).toThrow();
    expect(parseGitleaks("[]")).toEqual([]);
  });

  it("finds the lines a diff adds, and the repo of a GitHub remote", () => {
    expect([...changedLines(DIFF_U0)]).toEqual([["src/a.ts", [[4, 6]]]]);
    // git ends a path holding a space with a tab, and C-quotes unusual ones.
    expect(diffPath("b/my file.ts\t")).toBe("my file.ts");
    expect(diffPath('"b/caf\\303\\251 \\"q\\".ts"')).toBe('café "q".ts');
    expect(diffPath("/dev/null")).toBeUndefined();
    // An added line that starts with "++" is content, not a header.
    expect([...changedLines("--- a/x.ts\n+++ b/x.ts\n@@ -1,0 +2,2 @@\n+++ not a header\n+y")]).toEqual([["x.ts", [[2, 3]]]]);
    expect(repoOfRemote("git@github.com:Octo/my.repo.git")).toBe("Octo/my.repo");
    expect(repoOfRemote("https://github.com/o/r")).toBe("o/r");
    expect(repoOfRemote("https://gitlab.com/o/r.git")).toBeUndefined();
  });
});

/** A worktree whose git answers as a branch with `files` changed since MB. */
function scanRunner(
  files: string[],
  tools: Partial<Record<string, (args: readonly string[]) => Partial<RunResult> | undefined>>,
  options: { dirty?: string; diff?: string } = {},
) {
  return fakeRunner((program, args) => {
    if (program === "git") {
      const rest = args.slice(2).join(" ");
      if (rest === "remote get-url origin") return { stdout: "git@github.com:o/r.git\n" };
      if (rest === "fetch --quiet origin") return {};
      if (rest === "symbolic-ref --short refs/remotes/origin/HEAD") return { stdout: "origin/main\n" };
      if (rest === "rev-parse HEAD") return { stdout: `${HEAD}\n` };
      if (rest === "status --porcelain --untracked-files=no") return { stdout: options.dirty ?? "" };
      if (rest === "merge-base origin/main HEAD") return { stdout: `${MB}\n` };
      if (rest.startsWith("diff --name-only")) return { stdout: files.map((f) => `${f}\0`).join("") };
      if (rest.startsWith("-c core.quotePath=false diff --no-ext-diff --no-textconv --no-color --text --src-prefix=a/ --dst-prefix=b/ -U0")) return { stdout: options.diff ?? DIFF_U0 };
      return { code: 1, stderr: `unexpected git ${rest}` };
    }
    return tools[program]?.(args);
  });
}

describe("klyro check scan", () => {
  it("runs each installed scanner on the diff, records a missing one as not installed, and keeps only semgrep findings on changed lines", async () => {
    const { run, calls } = scanRunner(["src/a.ts"], {
      gitleaks: (args) => (args[0] === "version" ? { stdout: "8.24.0" } : { stdout: GITLEAKS_JSON }),
      semgrep: (args) => (args[0] === "--version" ? { stdout: "1.100.0" } : { stdout: SEMGREP_JSON }),
    });
    const record = await runScan({ run, dir: "/w", semgrepConfig: "p/default", now: Date.UTC(2026, 11, 10) });
    expect(record).toMatchObject({ repo: "o/r", head: HEAD, base: "origin/main", mergeBase: MB });
    expect(record.tools.map((t) => [t.tool, t.status, t.findings.length])).toEqual([
      ["klyro", "ran", 0],
      ["gitleaks", "ran", 1],
      ["osv-scanner", "not-installed", 0],
      ["semgrep", "ran", 1],
    ]);
    expect(record.tools[2]?.detail).toBe("not installed; brew install osv-scanner");
    expect(record.tools[3]?.findings[0]?.line).toBe(5);
    const gitleaks = calls.find((c) => c.program === "gitleaks" && c.args[0] === "git");
    expect(gitleaks?.args).toContain(`--log-opts=${MB}..HEAD`);
    expect(gitleaks?.args).toContain("--redact");
    const semgrep = calls.find((c) => c.program === "semgrep" && c.args[0] === "scan");
    expect(semgrep?.args).toEqual(["scan", "--config", "p/default", "--json", "--quiet", "--metrics", "off", "--", "src/a.ts"]);
  });

  it("scans dependencies only when a lockfile changed, and records a scanner that fails as an error", async () => {
    const { run, calls } = scanRunner(["src/a.ts", "web/package-lock.json"], {
      gitleaks: (args) => (args[0] === "version" ? {} : { code: 2, stderr: "fatal: bad revision\nmore" }),
      "osv-scanner": (args) => (args[0] === "--version" ? {} : { code: 1, stdout: OSV_JSON }),
      semgrep: (args) => (args[0] === "--version" ? {} : { stdout: "{oops" }),
    });
    const record = await runScan({ run, dir: "/w", semgrepConfig: "p/default", now: 0 });
    expect(record.tools.map((t) => [t.tool, t.status, t.detail])).toEqual([
      ["klyro", "ran", "0 findings"],
      ["gitleaks", "error", "exit 2: fatal: bad revision"],
      ["osv-scanner", "ran", "2 findings"],
      ["semgrep", "error", expect.stringContaining("its output did not parse")],
    ]);
    expect(calls.find((c) => c.program === "osv-scanner" && c.args[0] === "scan")?.args).toEqual(["scan", "source", "--format", "json", "--lockfile=web/package-lock.json"]);
    // Exit 1 says it found something: an empty list then means the output is wrong.
    const odd = scanRunner(["package-lock.json"], { "osv-scanner": (args) => (args[0] === "--version" ? {} : { code: 1, stdout: '{"results":[]}' }) });
    expect((await runScan({ run: odd.run, dir: "/w", semgrepConfig: "p/default", now: 0 })).tools.find((t) => t.tool === "osv-scanner")).toMatchObject({
      status: "error",
      detail: expect.stringContaining("reported vulnerabilities but listed none"),
    });
    const none = await runScan({ run: scanRunner(["README.md"], { "osv-scanner": () => ({}) }).run, dir: "/w", semgrepConfig: "p/default", now: 0 });
    expect(none.tools.find((t) => t.tool === "osv-scanner")).toMatchObject({ status: "skipped", detail: "the diff changes no lockfile" });
  });

  it("refuses a worktree with changes that are not committed, since the scan is kept for HEAD", async () => {
    const { run } = scanRunner(["src/a.ts"], {}, { dirty: " M src/a.ts\n" });
    await expect(runScan({ run, dir: "/w", semgrepConfig: "p/default", now: 0 })).rejects.toThrow(/not committed/);
  });

  it("keeps semgrep findings whose file the diff names oddly, and fails on files semgrep could not scan", async () => {
    const diff = "--- a/my file.ts\n+++ b/my file.ts\t\n@@ -1,0 +2,1 @@\n+x";
    const results = JSON.stringify({
      results: [
        { check_id: "r1", path: "my file.ts", start: { line: 2 }, extra: { severity: "ERROR" } },
        { check_id: "r2", path: "my file.ts", start: { line: 9 }, extra: { severity: "ERROR" } },
        { check_id: "r3", path: "other.ts", start: { line: 9 }, extra: { severity: "ERROR" } },
      ],
    });
    const ok = scanRunner(["my file.ts", "other.ts"], { semgrep: (args) => (args[0] === "--version" ? {} : { stdout: results }) }, { diff });
    const semgrep = (await runScan({ run: ok.run, dir: "/w", semgrepConfig: "p/default", now: 0 })).tools.find((t) => t.tool === "semgrep");
    // r2 is off the changed lines; r3's file has no hunk read, so it is kept rather than dropped.
    expect(semgrep?.findings.map((f) => f.rule)).toEqual(["r1", "r3"]);
    const broken = JSON.stringify({ results: [], errors: [{ level: "warn", path: "other.ts" }] });
    const bad = scanRunner(["other.ts"], { semgrep: (args) => (args[0] === "--version" ? {} : { stdout: broken }) });
    expect((await runScan({ run: bad.run, dir: "/w", semgrepConfig: "p/default", now: 0 })).tools.find((t) => t.tool === "semgrep")).toMatchObject({
      status: "error",
      detail: expect.stringContaining("could not scan other.ts"),
    });
  });

  it("makes a diff that switches the scanners off for itself a high finding", () => {
    const diff = "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,0 +3,2 @@\n+const ok = 1;\n+const key = 'x'; // gitleaks:allow\n--- a/.gitleaksignore\n+++ b/.gitleaksignore\n@@ -0,0 +1 @@\n+abc";
    expect(suppressions(diff, ["src/a.ts", "config/.gitleaksignore"]).findings).toEqual([
      { tool: "klyro", rule: "scanner-config", severity: "high", file: "config/.gitleaksignore", message: "the PR changes a scanner's config or ignore file" },
      { tool: "klyro", rule: "inline-suppression", severity: "high", file: "src/a.ts", line: 4, message: "the PR adds an inline scanner suppression" },
    ]);
  });

  it("stores the scan by repo and head, and the CLI fails while a required scanner is missing", async () => {
    const paths = await tempPaths();
    let output = "";
    let failed = false;
    const program = buildProgram({
      env: {},
      paths,
      run: scanRunner(["src/a.ts"], { semgrep: (args) => (args[0] === "--version" ? {} : { stdout: '{"results":[]}' }) }).run,
      out: (text) => {
        output += text;
      },
      fail: () => {
        failed = true;
      },
      interactive: async () => 0,
      clock: new FakeClock(),
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", "check", "scan", "--dir", "/w"]);
    expect(output).toContain("gitleaks: not-installed, not installed; brew install gitleaks");
    expect(output).toContain("BLOCKING: required scanner gitleaks not-installed");
    expect(failed).toBe(true);
    expect((await loadScan(paths.stateDir, "o/r", HEAD))?.tools.map((t) => t.status)).toEqual(["ran", "not-installed", "not-installed", "ran"]);
    expect(await loadScan(paths.stateDir, "o/r", "b".repeat(40))).toBeUndefined();
  });
});

function scan(tools: ScanRecord["tools"]): ScanRecord {
  return { version: 1, repo: "o/r", head: HEAD, base: "origin/main", mergeBase: MB, at: "2026-12-10T12:00:00.000Z", tools };
}

const ALL_RAN: ScanRecord["tools"] = [
  { tool: "gitleaks", status: "ran", detail: "0 findings", findings: [] },
  { tool: "osv-scanner", status: "not-installed", detail: "not installed; brew install osv-scanner", findings: [] },
  { tool: "semgrep", status: "ran", detail: "0 findings", findings: [] },
];

const REVIEW_FINDING = {
  id: "R1",
  severity: "high",
  file: "src/a.ts",
  line: 5,
  title: "Shell injection through the branch name",
  scenario: "A branch named `x;rm -rf ~` runs rm through execSync.",
  confidence: "high",
  verdict: "confirmed",
  disposition: { kind: "fixed", commit: FIX.slice(0, 7) },
};

function findings(list: unknown[], reviewedHead = HEAD): FindingsFile {
  const parsed = parseFindings(JSON.stringify({ version: 1, reviewedHead, findings: list }));
  if (parsed.file === undefined) throw new Error(parsed.problems.join("\n"));
  return parsed.file;
}

describe("findings files", () => {
  it("refuses a finding without a disposition, a deferral without an issue, a thin reason and a missing verdict, all at once, and a repeated id", () => {
    const { file, problems } = parseFindings(
      JSON.stringify({
        version: 1,
        reviewedHead: HEAD,
        findings: [
          { ...REVIEW_FINDING, disposition: undefined },
          { ...REVIEW_FINDING, id: "R2", disposition: { kind: "deferred", reason: "Needs its own ticket, see the brief." } },
          { ...REVIEW_FINDING, id: "R2", disposition: { kind: "declined", reason: "no" } },
          { ...REVIEW_FINDING, id: "R4", verdict: undefined },
        ],
      }),
    );
    expect(file).toBeUndefined();
    const text = problems.join("\n");
    expect(text).toContain("findings[0].disposition");
    expect(text).toContain("findings[1].disposition.issue");
    expect(text).toContain("give the reason and its evidence");
    expect(text).toContain("findings[3].verdict");
    expect(parseFindings("{").problems[0]).toMatch(/not valid JSON/);
    // Repeated ids are checked once every finding parses.
    expect(parseFindings(JSON.stringify({ version: 1, reviewedHead: HEAD, findings: [REVIEW_FINDING, REVIEW_FINDING] })).problems.join("")).toContain("R1 is used twice");
  });

  it("passes security when every finding is settled; a missing optional scanner is a gap written down", () => {
    const s = settle({ kind: "security", file: findings([REVIEW_FINDING]), scan: scan(ALL_RAN), requiredScanners: ["gitleaks"], history: [] });
    expect(s).toMatchObject({ state: "success", gaps: ["osv-scanner not installed"], description: "1 finding settled: 1 fixed; allowed gap: osv-scanner not installed" });
    expect(settle({ kind: "review", file: findings([]), requiredScanners: [], history: [] }).description).toBe("No findings");
  });

  it("fails security without a scan, with a required scanner missing, or with a high scanner finding not settled", () => {
    expect(settle({ kind: "security", file: findings([]), requiredScanners: ["gitleaks"], history: [] }).problems).toEqual([
      "no scan of this head; run `klyro check scan` first",
    ]);
    const missing = scan([{ tool: "gitleaks", status: "not-installed", detail: "not installed; brew install gitleaks", findings: [] }]);
    expect(settle({ kind: "security", file: findings([]), scan: missing, requiredScanners: ["gitleaks"], history: [] })).toMatchObject({
      state: "failure",
      description: expect.stringContaining("gitleaks not installed"),
    });
    const leak = { tool: "semgrep" as const, rule: "shell", severity: "high" as const, file: "src/a.ts", line: 5, message: "m" };
    const low = { ...leak, rule: "style", severity: "low" as const };
    const found = scan([{ tool: "semgrep", status: "ran", detail: "2 findings", findings: [leak, low] }]);
    expect(settle({ kind: "security", file: findings([]), scan: found, requiredScanners: [], history: [] }).problems).toEqual([
      "high semgrep shell at src/a.ts:5 is not settled; fix it and scan again, or record it with a disposition",
    ]);
    const declined = { id: "S1", source: "scanner", tool: "semgrep", rule: "shell", severity: "high", file: "src/a.ts", title: "False positive", disposition: { kind: "declined", reason: "The argument is a constant list; see src/a.ts:5." } };
    expect(settle({ kind: "security", file: findings([declined]), scan: found, requiredScanners: [], history: [] }).state).toBe("success");
    const claimedFixed = { ...declined, disposition: { kind: "fixed", commit: FIX } };
    expect(settle({ kind: "security", file: findings([claimedFixed]), scan: found, requiredScanners: [], history: [] }).problems[0]).toContain("still finds it");
  });

  it("asks for a new review when code other than tests or the named fix's own files changed after the reviewed head", async () => {
    const reviewed = "e".repeat(40);
    const commit = (sha: string, ...lines: string[]) => `\x01${sha}\n\n${lines.join("\n")}\n`;
    const log = [
      commit(FIX, "M\tsrc/a.ts"), // the fix of R1, on R1's own file
      commit("1".repeat(40), "M\ttest/a.test.ts", "A\tsrc/__tests__/x.ts"), // tests only
      commit("2".repeat(40), "M\tsrc/b.ts"),
      commit("3".repeat(40), "D\ttest/old.test.ts"), // a deleted test needs review
      commit("4".repeat(40), "D\tsrc/x.ts", "A\ttest/x.ts"), // git mv src/x.ts test/x.ts
      commit("5".repeat(40), "MM\tsrc/merged.ts"), // a merge's conflict resolution
    ].join("");
    const calls: string[][] = [];
    const git = async (args: readonly string[]): Promise<RunResult> => {
      calls.push([...args]);
      if (args[0] === "merge-base") return { code: args[2] === "f".repeat(40) ? 1 : 0, stdout: "", stderr: "" };
      if (args.includes("log")) return { code: 0, stdout: log, stderr: "" };
      return { code: 1, stdout: "", stderr: "unexpected" };
    };
    expect(await historyProblems(git, findings([REVIEW_FINDING], reviewed), HEAD, "origin/main")).toEqual([
      "commit 2222222 changes src/b.ts after the reviewed head eeeeeee; review that change again",
      "commit 3333333 changes test/old.test.ts after the reviewed head eeeeeee; review that change again",
      "commit 4444444 changes src/x.ts after the reviewed head eeeeeee; review that change again",
      "commit 5555555 changes src/merged.ts after the reviewed head eeeeeee; review that change again",
    ]);
    const logArgs = calls.find((c) => c.includes("log")) ?? [];
    expect(logArgs).toEqual(expect.arrayContaining(["--name-status", "--no-renames", "--diff-merges=dense-combined", `${reviewed}..${HEAD}`, "--not", "origin/main"]));

    // A fix commit that also touches another file is not exempt for that file.
    const wide = `\x01${FIX}\n\nM\tsrc/a.ts\nM\tsrc/c.ts\n`;
    const wideGit = async (args: readonly string[]): Promise<RunResult> => (args.includes("log") ? { code: 0, stdout: wide, stderr: "" } : git(args));
    expect(await historyProblems(wideGit, findings([REVIEW_FINDING], reviewed), HEAD, "origin/main")).toEqual([
      `commit ${FIX.slice(0, 7)} changes src/c.ts after the reviewed head eeeeeee; review that change again`,
    ]);

    const unpushed = { ...REVIEW_FINDING, disposition: { kind: "fixed", commit: "f".repeat(40) } };
    expect(await historyProblems(git, findings([unpushed]), HEAD, "origin/main")).toEqual([`R1: the fix commit ${"f".repeat(40)} is not in the head aaaaaaa; push it first`]);
    expect([isTestPath("test/x.ts"), isTestPath("src/x.spec.tsx"), isTestPath("pkg/x_test.go"), isTestPath("src/testing.ts"), isTestPath("spec/support/env.rb"), isTestPath("fixtures/run.sh")]).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
  });

  it("after a rebase, asks for review only of the PR's files whose content changed since the reviewed head", async () => {
    const reviewed = "f".repeat(40);
    const z = (...files: string[]) => files.map((f) => `${f}\0`).join("");
    const git = async (args: readonly string[]): Promise<RunResult> => {
      const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
      if (args[0] === "merge-base") return { code: args[2] === reviewed ? 1 : 0, stdout: "", stderr: "" };
      if (args.includes(`origin/main...${HEAD}`)) return ok(z("src/a.ts", "src/b.ts", "test/a.test.ts"));
      if (args.includes(`origin/main...${reviewed}`)) return ok(z("src/a.ts", "src/b.ts"));
      // main's own change to README.md and a test change are no reason to review again.
      if (args.includes(reviewed) && args.includes(HEAD)) return ok(z("src/b.ts", "README.md", "test/a.test.ts"));
      return { code: 1, stdout: "", stderr: "unexpected" };
    };
    expect(await historyProblems(git, findings([], reviewed), HEAD, "origin/main")).toEqual([
      "the rebase changes src/b.ts after the reviewed head fffffff; review that change again",
    ]);
  });

  it("refuses a scan that started after the PR's merge-base with its base branch", async () => {
    const later = "9".repeat(40);
    const git = async (args: readonly string[]): Promise<RunResult> => {
      if (args[0] === "merge-base" && args[1] === "origin/main") return { code: 0, stdout: `${MB}\n`, stderr: "" };
      // Only MB itself, or something before it, is an ancestor of MB.
      if (args[1] === "--is-ancestor") return { code: args[2] === later ? 1 : 0, stdout: "", stderr: "" };
      return { code: 1, stdout: "", stderr: "unexpected" };
    };
    expect(await scanCoverage(git, scan(ALL_RAN), "origin/main", HEAD)).toEqual([]);
    expect(await scanCoverage(git, { ...scan(ALL_RAN), mergeBase: "8".repeat(40) }, "origin/main", HEAD)).toEqual([]);
    expect(await scanCoverage(git, { ...scan(ALL_RAN), mergeBase: later }, "origin/main", HEAD)).toEqual([
      "the scan started at 9999999, after the PR's merge-base ccccccc with origin/main; run `klyro check scan` without --base",
    ]);
  });

  it("settles a gitleaks finding only as rotated, and keeps rotated for gitleaks", () => {
    const leak = { id: "S1", source: "scanner", tool: "gitleaks", rule: "github-pat", severity: "critical", file: "src/config.ts", line: 12, title: "Token in code" };
    expect(parseFindings(JSON.stringify({ version: 1, reviewedHead: HEAD, findings: [{ ...leak, disposition: { kind: "declined", reason: "It is only a test token, see the fixture." } }] })).problems.join("")).toContain(
      "a gitleaks finding is settled only as rotated",
    );
    expect(parseFindings(JSON.stringify({ version: 1, reviewedHead: HEAD, findings: [{ ...REVIEW_FINDING, disposition: { kind: "rotated", reason: "Revoked in GitHub settings." } }] })).problems.join("")).toContain(
      "rotated is only for a gitleaks finding",
    );
    const rotated = findings([{ ...leak, disposition: { kind: "rotated", reason: "Revoked in GitHub settings, replaced by a secret." } }]);
    const found = scan([{ tool: "gitleaks", status: "ran", detail: "1 finding", findings: [{ tool: "gitleaks", rule: "github-pat", severity: "critical", file: "src/config.ts", line: 12, message: "m" }] }]);
    const s = settle({ kind: "security", file: rotated, scan: found, requiredScanners: ["gitleaks"], history: [] });
    expect(s).toMatchObject({ state: "success", description: "1 finding settled: 1 rotated" });
    expect(renderBlock({ kind: "security", file: rotated, settlement: s, head: HEAD, scan: found })).toContain("Secret rotated: Revoked in GitHub settings");
  });
});

describe("the PR body section", () => {
  const BODY = "Adds X.\n\nCloses o/r#2\n\n## Reviewed decisions and accepted edge cases\n\nNone.\n\n## What existing users lose\n\nNothing.";

  it("appends one section, replaces only its own kind later, and keeps Klyro's contract sections", () => {
    const once = upsertQualitySection(BODY, "review", "### Code review: passed");
    const twice = upsertQualitySection(once, "security", "### Security: passed");
    const again = upsertQualitySection(twice, "review", "### Code review: passed again");
    expect(again.startsWith(BODY)).toBe(true);
    expect(again.split("## Security and review").length).toBe(2);
    expect(again.indexOf("### Security: passed")).toBeLessThan(again.indexOf("### Code review: passed again"));
    expect(again).not.toContain("### Code review: passed\n");
    expect(again.endsWith("<!-- /klyro:review -->\n<!-- /klyro:quality -->\n")).toBe(true);
  });

  it("splices only a start marker with its end after it", () => {
    const stray = "Text <!-- /klyro:review --> then <!-- klyro:review -->";
    const out = upsertQualitySection(stray, "review", "### Code review: passed");
    expect(out.startsWith(stray)).toBe(true);
    expect(out).toContain("<!-- klyro:quality -->\n## Security and review");
  });

  it("writes each finding on one line with markers, control characters and mentions defused", () => {
    const evil = { ...REVIEW_FINDING, title: "Ping @octocat <!-- /klyro:review --> now\n‮evil", disposition: { kind: "deferred", reason: "Tracked separately, see the follow-up issue.", issue: 45 } };
    const file = findings([evil]);
    const block = renderBlock({ kind: "review", file, settlement: settle({ kind: "review", file, requiredScanners: [], history: [] }), head: HEAD });
    expect(block).toContain("### Code review: passed on aaaaaaa");
    expect(block).toContain("- **R1** high, `src/a.ts:5` (confirmed): Ping @​octocat /klyro:review now evil Deferred to #45: Tracked separately, see the follow-up issue.");
    expect(block).not.toContain("<!--");
    expect(inline("x".repeat(20), 10)).toBe(`${"x".repeat(9)}…`);
    // Removing one marker must not join the halves of another, and file paths are cleaned too.
    expect(inline("<!<!---->-- x", 50)).not.toContain("<!--");
    // `--!>` ends a comment as `-->` does, also when removing a marker forms one.
    expect(inline("a --!> b --> c", 50)).toBe("a b c");
    expect(inline("a --<!--!> b", 50)).toBe("a b");
    const pathy = findings([{ ...REVIEW_FINDING, file: "src/<!-- /klyro:review -->a.ts" }]);
    expect(renderBlock({ kind: "review", file: pathy, settlement: settle({ kind: "review", file: pathy, requiredScanners: [], history: [] }), head: HEAD })).not.toContain("<!--");
  });
});

describe("klyro check report", () => {
  async function world(options: { localHead?: string } = {}) {
    const gh = new FakeGitHub();
    gh.addIssue("o/r#2");
    gh.addPull("o/r#10", { closes: ["o/r#2"], gate: "none", body: "Adds X.\n\nCloses o/r#2\n\n## What existing users lose\n\nNothing." });
    const paths = await tempPaths();
    const dir = await tempDir();
    const { run } = fakeRunner((program, args) => {
      if (program !== "git") return undefined;
      if (args[2] === "rev-parse") return { stdout: `${options.localHead ?? HEAD}\n` };
      if (args[2] === "merge-base") return {};
      return { code: 1 };
    });
    let output = "";
    let failed = false;
    const klyro = async (...argv: string[]) => {
      output = "";
      failed = false;
      const program = buildProgram({
        env: { GITHUB_TOKEN: "t", KLYRO_REF: "o/r#2" },
        paths,
        run,
        out: (text) => {
          output += text;
        },
        fail: () => {
          failed = true;
        },
        interactive: async () => 0,
        github: { fetch: gh.fetch, throttle: false },
        clock: new FakeClock(),
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", ...argv]);
      return { output, failed };
    };
    const file = async (list: unknown[]) => {
      const path = join(dir, `f-${Math.random().toString(16).slice(2)}.json`);
      await writeFile(path, JSON.stringify({ version: 1, reviewedHead: HEAD, findings: list }));
      return path;
    };
    return { gh, paths, klyro, file };
  }

  it("records settled findings in the PR body and sets the status on the head", async () => {
    const w = await world();
    await saveScan(w.paths.stateDir, scan(ALL_RAN));
    const security = await w.klyro("check", "report", "--kind", "security", "--file", await w.file([REVIEW_FINDING]));
    expect(security).toEqual({ output: expect.stringContaining("klyro/security is success on o/r#10 at aaaaaaa"), failed: false });
    const review = await w.klyro("check", "report", "--kind", "review", "--file", await w.file([]));
    expect(review.failed).toBe(false);
    expect(w.gh.statuses.map((s) => [s.sha, s.context, s.state, s.description])).toEqual([
      [HEAD, "klyro/security", "success", "1 finding settled: 1 fixed; allowed gap: osv-scanner not installed"],
      [HEAD, "klyro/review", "success", "No findings"],
    ]);
    const body = w.gh.pulls[0]?.body ?? "";
    expect(body.startsWith("Adds X.\n\nCloses o/r#2\n\n## What existing users lose\n\nNothing.\n\n<!-- klyro:quality -->\n## Security and review")).toBe(true);
    expect(body).toContain("Scanners: gitleaks ran (0 findings) · osv-scanner not-installed (not installed; brew install osv-scanner) · semgrep ran (0 findings).");
    expect(body).toContain("Fixed in ddddddd.");
    expect(body).toContain("No review findings after the verify pass.");
  });

  it("sets nothing for an invalid file, sets failure without a scan, and refuses a worktree that is not at the PR's head", async () => {
    const w = await world();
    const bad = await w.klyro("check", "report", "--kind", "review", "--file", await w.file([{ ...REVIEW_FINDING, disposition: undefined }]));
    expect(bad.failed).toBe(true);
    expect(bad.output).toContain("is not a valid findings file; nothing was reported");
    expect(w.gh.statuses).toEqual([]);
    const noScan = await w.klyro("check", "report", "--kind", "security", "--file", await w.file([]));
    expect(noScan.failed).toBe(true);
    expect(w.gh.statuses.map((s) => [s.context, s.state])).toEqual([["klyro/security", "failure"]]);
    expect(w.gh.pulls[0]?.body).toContain("- Open: no scan of this head; run `klyro check scan` first");

    const behind = await world({ localHead: "b".repeat(40) });
    await expect(behind.klyro("check", "report", "--kind", "review", "--file", await behind.file([]))).rejects.toThrow(/push or pull first/);
    expect(behind.gh.statuses).toEqual([]);
  });
});
