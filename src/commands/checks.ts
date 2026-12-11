import { readFile } from "node:fs/promises";
import type { Command } from "commander";
import { systemClock } from "../clock.js";
import { loadConfig } from "../config.js";
import { type ContextDeps, signIn } from "../context.js";
import { fetchViewer } from "../github/client.js";
import { fetchLinkedPulls, readPull, setCommitStatus, setPullBody } from "../github/pulls.js";
import { CHECK_CONTEXT, CHECK_KINDS, type CheckKind, historyProblems, parseFindings, renderBlock, scanCoverage, settle, upsertQualitySection } from "../quality/report.js";
import { isBlocking, loadScan, runScan, saveScan } from "../quality/scan.js";
import { formatIssueRef, parseIssueRef } from "../tickets/ref.js";
import { safeText } from "../text.js";
import type { CommandIo } from "./tracks.js";

/** `klyro check scan` and `klyro check report`: the quality gate a worker runs before its PR is ready. */
export function registerCheckCommands(program: Command, deps: ContextDeps, io: CommandIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const check = program.command("check").description("The quality gate: scan a PR's diff, and record its security and code review on the PR");

  check
    .command("scan")
    .description("Run the installed scanners (gitleaks, osv-scanner, semgrep) on what this branch changes since its base; no model runs")
    .option("--dir <path>", "the worktree to scan; the current folder when omitted")
    .option("--base <ref>", "the branch the PR goes into, such as origin/main; the remote's default branch when omitted")
    .option("--json", "print the scan as JSON")
    .action(async (options: { dir?: string; base?: string; json?: boolean }) => {
      const { config } = await loadConfig(deps.paths.configFile);
      const record = await runScan({
        run: deps.run,
        dir: options.dir ?? process.cwd(),
        ...(options.base !== undefined ? { base: options.base } : {}),
        semgrepConfig: config.qualityGate.semgrepConfig,
        now: (deps.clock ?? systemClock).now(),
      });
      const file = await saveScan(deps.paths.stateDir, record);
      if (options.json) print(JSON.stringify(record, null, 2));
      else {
        print(`Scanned ${record.repo} at ${record.head.slice(0, 7)} against ${record.base} (merge-base ${record.mergeBase.slice(0, 7)}).`);
        for (const run of record.tools) {
          print(`${run.tool}: ${run.status}, ${safeText(run.detail)}`);
          for (const f of run.findings) {
            print(`  ${f.severity.toUpperCase()} ${safeText(f.file)}${f.line !== undefined ? `:${f.line}` : ""} ${f.tool} ${safeText(f.rule)}: ${safeText(f.message)}`);
          }
        }
        print(`Saved ${file}.`);
      }
      const required = config.qualityGate.requiredScanners;
      const missing = record.tools.filter((t) => (t.status === "not-installed" || t.status === "error") && (required as readonly string[]).includes(t.tool));
      const blocking = record.tools.flatMap((t) => t.findings).filter(isBlocking);
      if (missing.length > 0) print(`BLOCKING: required scanner ${missing.map((t) => `${t.tool} ${t.status}`).join(", ")}; \`klyro doctor\` shows how to install it.`);
      if (blocking.length > 0) print(`BLOCKING: ${blocking.length} high or critical finding${blocking.length === 1 ? "" : "s"}; fix and scan again, or record each in the security report.`);
      if (missing.length > 0 || blocking.length > 0) io.fail();
    });

  check
    .command("report")
    .description("Check a findings file, write it into the PR body and set the klyro/security or klyro/review status on the PR's head")
    .requiredOption("--kind <kind>", `one of ${CHECK_KINDS.join(", ")}`)
    .requiredOption("--file <path>", "the findings file (JSON; see the klyro:worker playbook)")
    .option("--ticket <issue>", "the ticket the PR closes; KLYRO_REF when omitted")
    .option("--dir <path>", "the worktree; the current folder when omitted")
    .action(async (options: { kind: string; file: string; ticket?: string; dir?: string }) => {
      if (!(CHECK_KINDS as readonly string[]).includes(options.kind)) throw new Error(`--kind must be one of ${CHECK_KINDS.join(", ")}, not "${options.kind}"`);
      const kind = options.kind as CheckKind;
      const parsed = parseFindings(await readFile(options.file, "utf8"));
      if (parsed.file === undefined) {
        print(`${options.file} is not a valid findings file; nothing was reported:`);
        for (const problem of parsed.problems) print(safeText(problem));
        return io.fail();
      }
      const findings = parsed.file;
      const ticketText = options.ticket ?? deps.env.KLYRO_REF;
      if (ticketText === undefined || ticketText === "") throw new Error("name the ticket with --ticket owner/repo#n");
      const ticket = parseIssueRef(ticketText);
      const dir = options.dir ?? process.cwd();
      const git = (args: readonly string[]) => deps.run("git", ["-C", dir, ...args], { timeoutMs: 30_000 });

      const client = await signIn(deps);
      const viewer = (await fetchViewer(client)).login;
      const pull = (await fetchLinkedPulls(client, ticket)).find((p) => p.state === "open" && p.author.toLowerCase() === viewer.toLowerCase());
      if (pull === undefined) throw new Error(`${formatIssueRef(ticket)} has no open pull request of yours that closes it`);
      const local = await git(["rev-parse", "HEAD"]);
      const head = local.stdout.trim();
      if (local.code !== 0 || head !== pull.headSha) {
        throw new Error(`this worktree is at ${head.slice(0, 7) || "an unknown commit"} but ${formatIssueRef(pull.ref)} is at ${pull.headSha.slice(0, 7)}; push or pull first, so the report covers the PR's head`);
      }

      const { config } = await loadConfig(deps.paths.configFile);
      const scan = kind === "security" ? await loadScan(deps.paths.stateDir, `${pull.ref.owner}/${pull.ref.repo}`, head) : undefined;
      // The PR's own base, fresh: what the scan must cover and what review history is measured against.
      const base = `origin/${pull.baseRef}`;
      await deps.run("git", ["-C", dir, "fetch", "--quiet", "origin", pull.baseRef], { timeoutMs: 120_000 });
      const settlement = settle({
        kind,
        file: findings,
        ...(scan !== undefined ? { scan } : {}),
        requiredScanners: config.qualityGate.requiredScanners,
        history: [...(await scanCoverage(git, scan, base, head)), ...(await historyProblems(git, findings, head, base))],
      });

      // The record goes into the PR before the status, so a passed gate always has its findings written down.
      const fresh = await readPull(client, pull.ref);
      if (fresh.headSha !== head) throw new Error(`${formatIssueRef(pull.ref)} got a new push meanwhile (${fresh.headSha.slice(0, 7)}); scan and report that head`);
      const block = renderBlock({ kind, file: findings, settlement, head, ...(scan !== undefined ? { scan } : {}) });
      await setPullBody(client, pull.ref, upsertQualitySection(fresh.body, kind, block));
      await setCommitStatus(client, pull.ref, head, {
        context: CHECK_CONTEXT[kind],
        state: settlement.state,
        description: settlement.description,
        targetUrl: `${pull.url}#security-and-review`,
      });

      print(`${CHECK_CONTEXT[kind]} is ${settlement.state} on ${formatIssueRef(pull.ref)} at ${head.slice(0, 7)}: ${safeText(settlement.description)}`);
      for (const problem of settlement.problems) print(`  open: ${safeText(problem)}`);
      if (settlement.state !== "success") io.fail();
    });
}
