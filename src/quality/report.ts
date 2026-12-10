import { z } from "zod";
import type { RunResult } from "../exec.js";
import { isBlocking, SCANNERS, type ScannerName, type ScanRecord, SEVERITIES } from "./scan.js";

export const CHECK_KINDS = ["security", "review"] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];

/** The commit status each kind sets on the PR's head; the clerk's quality gate reads them. */
export const CHECK_CONTEXT: Readonly<Record<CheckKind, string>> = { security: "klyro/security", review: "klyro/review" };

const sha = z.string().regex(/^[0-9a-f]{40}$/, "must be a full 40-character commit sha");
const reason = z.string().trim().min(10, "give the reason and its evidence").max(1000);

const dispositionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("fixed"), commit: z.string().regex(/^[0-9a-f]{7,40}$/, "must be a commit sha") }),
  z.strictObject({ kind: z.literal("declined"), reason }),
  z.strictObject({ kind: z.literal("deferred"), reason, issue: z.number().int().positive() }),
]);

const findingSchema = z
  .strictObject({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,20}$/, "must be a short id such as S1"),
    /** review: a reviewer helper found it and the verify pass kept it. scanner: from `klyro check scan`. */
    source: z.enum(["review", "scanner"]).default("review"),
    tool: z.enum(SCANNERS).optional(),
    rule: z.string().min(1).max(200).optional(),
    severity: z.enum(SEVERITIES),
    file: z.string().min(1).max(300),
    line: z.number().int().min(1).optional(),
    title: z.string().trim().min(1).max(200),
    /** The concrete way it fails: input, steps, what goes wrong. */
    scenario: z.string().trim().min(1).max(2000).optional(),
    confidence: z.enum(["high", "medium", "low"]).optional(),
    /** The verify pass's verdict; refuted findings are left out of the file. */
    verdict: z.enum(["confirmed", "plausible"]).optional(),
    disposition: dispositionSchema,
  })
  .superRefine((f, ctx) => {
    if (f.source === "scanner" && (f.tool === undefined || f.rule === undefined)) {
      ctx.addIssue({ code: "custom", message: "a scanner finding names its tool and rule, as `klyro check scan` printed them" });
    }
    if (f.source === "review") {
      for (const key of ["scenario", "confidence", "verdict"] as const) {
        if (f[key] === undefined) ctx.addIssue({ code: "custom", path: [key], message: "a review finding needs it" });
      }
    }
  });

export const findingsFileSchema = z
  .strictObject({
    version: z.literal(1),
    /** The head the reviewer helpers read. Later commits must be test-only or the fixes named below. */
    reviewedHead: sha,
    findings: z.array(findingSchema).max(200),
  })
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    for (const [i, f] of file.findings.entries()) {
      if (seen.has(f.id)) ctx.addIssue({ code: "custom", path: ["findings", i, "id"], message: `${f.id} is used twice` });
      seen.add(f.id);
    }
  });

export type FindingsFile = z.infer<typeof findingsFileSchema>;
export type Finding = FindingsFile["findings"][number];

/** Parses a findings file, listing every problem at once. */
export function parseFindings(text: string): { file?: FindingsFile; problems: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { problems: [`not valid JSON (${(error as Error).message})`] };
  }
  const result = findingsFileSchema.safeParse(raw);
  if (!result.success) return { problems: [z.prettifyError(result.error)] };
  return { file: result.data, problems: [] };
}

export interface Settlement {
  readonly state: "success" | "failure";
  /** For the commit status; GitHub keeps 140 characters. */
  readonly description: string;
  /** What keeps the gate closed; empty on success. */
  readonly problems: readonly string[];
  /** Missing scanners the config lets pass, written in the status and the PR body. */
  readonly gaps: readonly string[];
}

/**
 * Decides a kind's status from a parsed findings file and, for security,
 * the scan of the same head. Every finding in the file already has a
 * disposition (the schema makes sure); this adds what only the scan knows.
 */
export function settle(input: {
  kind: CheckKind;
  file: FindingsFile;
  scan?: ScanRecord;
  requiredScanners: readonly ScannerName[];
  /** Problems found in the git history (see historyProblems). */
  history: readonly string[];
}): Settlement {
  const problems = [...input.history];
  const gaps: string[] = [];
  if (input.kind === "security") {
    if (input.scan === undefined) {
      problems.push("no scan of this head; run `klyro check scan` first");
    } else {
      for (const run of input.scan.tools) {
        if (run.status !== "not-installed" && run.status !== "error") continue;
        const what = `${run.tool} ${run.status === "error" ? "failed" : "not installed"}`;
        if (input.requiredScanners.includes(run.tool)) problems.push(`${what} (${run.detail}); it is required (qualityGate.requiredScanners)`);
        else gaps.push(what);
      }
      for (const found of input.scan.tools.flatMap((run) => run.findings).filter(isBlocking)) {
        const entry = input.file.findings.find(
          (f) => f.source === "scanner" && f.tool === found.tool && f.rule === found.rule && f.file === found.file && (f.line === undefined || f.line === found.line),
        );
        const where = `${found.tool} ${found.rule} at ${found.file}${found.line !== undefined ? `:${found.line}` : ""}`;
        if (entry === undefined) problems.push(`${found.severity} ${where} is not settled; fix it and scan again, or record it as declined or deferred`);
        else if (entry.disposition.kind === "fixed") problems.push(`${entry.id}: ${where} is recorded as fixed but the scan of this head still finds it`);
      }
    }
  } else if (input.file.findings.some((f) => f.source === "scanner")) {
    problems.push("scanner findings belong in the security report, not the review report");
  }
  if (problems.length > 0) return { state: "failure", description: problems[0] ?? "", problems, gaps };
  const counts = countDispositions(input.file);
  const gapText = gaps.length > 0 ? `; allowed gap: ${gaps.join(", ")}` : "";
  return { state: "success", description: `${counts}${gapText}`, problems, gaps };
}

function countDispositions(file: FindingsFile): string {
  if (file.findings.length === 0) return "No findings";
  const by = (kind: string) => file.findings.filter((f) => f.disposition.kind === kind).length;
  const parts = [`${by("fixed")} fixed`, `${by("declined")} declined`, `${by("deferred")} deferred`].filter((p) => !p.startsWith("0 "));
  return `${file.findings.length} finding${file.findings.length === 1 ? "" : "s"} settled: ${parts.join(", ")}`;
}

/** A test file by its path: a test folder, or a test or spec suffix as JavaScript, Python, Go and Ruby name them. */
export function isTestPath(path: string): boolean {
  return (
    /(^|\/)(tests?|__tests__|spec|specs|testdata|fixtures)\//.test(path) ||
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(path) ||
    /(^|\/)test_[^/]+\.py$|_test\.(py|go)$|_spec\.rb$/.test(path)
  );
}

type Git = (args: readonly string[]) => Promise<RunResult>;

/**
 * What in the branch's history the findings file does not cover: a fix
 * commit that is not in the head, or a commit after the reviewed head that
 * changes more than tests and is not a named fix. Such a change needs the
 * reviewers again; one that only touches tests, or only applies the fixes
 * the verify pass confirmed, does not.
 */
export async function historyProblems(git: Git, file: FindingsFile, head: string): Promise<string[]> {
  const problems: string[] = [];
  const fixes = file.findings.flatMap((f) => (f.disposition.kind === "fixed" ? [{ id: f.id, commit: f.disposition.commit }] : []));
  for (const fix of fixes) {
    if ((await git(["merge-base", "--is-ancestor", fix.commit, head])).code !== 0) {
      problems.push(`${fix.id}: the fix commit ${fix.commit} is not in the head ${head.slice(0, 7)}; push it first`);
    }
  }
  if (file.reviewedHead === head) return problems;
  if ((await git(["merge-base", "--is-ancestor", file.reviewedHead, head])).code !== 0) {
    problems.push(`the reviewed head ${file.reviewedHead.slice(0, 7)} is not in this branch's history (a rebase or a reset); review the diff again`);
    return problems;
  }
  const log = await git(["log", "--format=%x01%H", "--name-only", `${file.reviewedHead}..${head}`]);
  if (log.code !== 0) {
    problems.push(`git log ${file.reviewedHead.slice(0, 7)}..${head.slice(0, 7)} failed: ${log.stderr.trim()}`);
    return problems;
  }
  const isFix = (commit: string) => fixes.some((f) => commit.startsWith(f.commit));
  for (const chunk of log.stdout.split("\x01").filter((c) => c.trim() !== "")) {
    const [commit = "", ...files] = chunk.split("\n").map((l) => l.trim()).filter((l) => l !== "");
    if (isFix(commit)) continue;
    const code = files.filter((f) => !isTestPath(f));
    if (code.length > 0) {
      problems.push(
        `commit ${commit.slice(0, 7)} changes ${code.slice(0, 3).join(", ")}${code.length > 3 ? ` and ${code.length - 3} more` : ""} after the reviewed head ${file.reviewedHead.slice(0, 7)}; review that change again`,
      );
    }
  }
  return problems;
}

const QUALITY_START = "<!-- klyro:quality -->";
const QUALITY_END = "<!-- /klyro:quality -->";
const kindStart = (kind: CheckKind) => `<!-- klyro:${kind} -->`;
const kindEnd = (kind: CheckKind) => `<!-- /klyro:${kind} -->`;

/**
 * Puts one kind's block into the PR body's `## Security and review` section,
 * between Klyro's markers. Text outside the markers, Klyro's other contract
 * sections among it, stays as it is.
 */
export function upsertQualitySection(body: string, kind: CheckKind, block: string): string {
  const wrapped = `${kindStart(kind)}\n${block.trim()}\n${kindEnd(kind)}`;
  const start = body.indexOf(kindStart(kind));
  const end = body.indexOf(kindEnd(kind));
  if (start !== -1 && end > start) return `${body.slice(0, start)}${wrapped}${body.slice(end + kindEnd(kind).length)}`;
  const qStart = body.indexOf(QUALITY_START);
  const qEnd = body.indexOf(QUALITY_END);
  if (qStart !== -1 && qEnd > qStart) {
    // Security first, then review, whichever is reported first.
    const reviewAt = body.indexOf(kindStart("review"), qStart);
    const at = kind === "security" && reviewAt !== -1 && reviewAt < qEnd ? reviewAt : qEnd;
    return `${body.slice(0, at)}${wrapped}\n${body.slice(at)}`;
  }
  const before = body.trimEnd();
  return `${before}${before === "" ? "" : "\n\n"}${QUALITY_START}\n## Security and review\n\n${wrapped}\n${QUALITY_END}\n`;
}

/** The block a report writes for its kind: the outcome, the scanners, and each finding with its disposition. */
export function renderBlock(input: { kind: CheckKind; file: FindingsFile; settlement: Settlement; head: string; scan?: ScanRecord }): string {
  const { kind, file, settlement, head } = input;
  const title = kind === "security" ? "Security" : "Code review";
  const lines = [`### ${title}: ${settlement.state === "success" ? "passed" : "not passed"} on ${head.slice(0, 7)}`, ""];
  if (kind === "security" && input.scan !== undefined) {
    const tools = input.scan.tools.map((t) => `${t.tool} ${t.status === "ran" ? `ran (${t.detail})` : `${t.status} (${inline(t.detail, 120)})`}`);
    lines.push(`Scanners: ${tools.join(" · ")}.`, "");
  }
  for (const problem of settlement.problems) lines.push(`- Open: ${inline(problem, 300)}`);
  if (file.findings.length === 0) lines.push(kind === "security" ? "No security findings after the verify pass." : "No review findings after the verify pass.");
  for (const f of file.findings) {
    const where = `${f.file}${f.line !== undefined ? `:${f.line}` : ""}`.replaceAll("`", "");
    const source = f.source === "scanner" ? ` (${f.tool} ${inline(f.rule ?? "", 80)})` : f.verdict !== undefined ? ` (${f.verdict})` : "";
    lines.push(`- **${f.id}** ${f.severity}, \`${where}\`${source}: ${inline(f.title, 200)} ${dispositionText(f)}`);
  }
  return lines.join("\n");
}

function dispositionText(f: Finding): string {
  const d = f.disposition;
  switch (d.kind) {
    case "fixed":
      return `Fixed in ${d.commit.slice(0, 12)}.`;
    case "declined":
      return `Declined: ${inline(d.reason, 400)}`;
    case "deferred":
      return `Deferred to #${d.issue}: ${inline(d.reason, 400)}`;
  }
}

/**
 * One line of text from a finding for the PR body. Findings quote repo and
 * model text, so control characters and markers are taken out, and an @name is broken with a
 * zero-width space so editing the body notifies no one.
 */
export function inline(text: string, max: number): string {
  const flat = text
    // Control and bidi characters could hide or reorder what a reader sees.
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, " ")
    .replace(/<!--|-->/g, "")
    .replace(/@(?=[A-Za-z0-9])/g, "@​")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
