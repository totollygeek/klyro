import type { Command } from "commander";
import { type ContextDeps, createJanitor } from "../context.js";
import { formatBytes, type JanitorReport, readJanitorState, sizeText } from "../janitor/janitor.js";
import { safeText } from "../text.js";
import type { CommandIo } from "./tracks.js";

/** `klyro janitor run|status`. */
export function registerJanitorCommands(program: Command, deps: ContextDeps, io: CommandIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const janitor = program.command("janitor").description("Clean up what workers left: worktrees, finished klyro/* branches, session files, Docker resources");

  janitor
    .command("run")
    .description("Sweep now; uncommitted or unpushed work is kept and listed, never removed")
    .option("--dry-run", "list what would be removed and the space it frees; change nothing")
    .option("--json", "print as JSON")
    .action(async (options: { dryRun?: boolean; json?: boolean }) => {
      const { janitor: j, config } = await createJanitor(deps);
      if (!config.janitor.enabled && options.dryRun !== true) {
        return print("The janitor is off (janitor.enabled); `klyro janitor run --dry-run` still shows what it would remove.");
      }
      const report = await j.sweep({ force: true, ...(options.dryRun === true ? { dryRun: true } : {}) });
      if (options.json) return print(JSON.stringify(report, null, 2));
      for (const line of formatJanitorReport(report, options.dryRun === true)) print(line);
    });

  janitor
    .command("status")
    .description("Show what the last sweep found and removed")
    .option("--json", "print as JSON")
    .action(async (options: { json?: boolean }) => {
      const state = await readJanitorState(deps.paths.stateDir);
      if (options.json) return print(JSON.stringify(state, null, 2));
      if (state.lastRun === undefined) return print("The janitor has not swept yet; `klyro janitor run --dry-run` shows what it would remove.");
      print(`Last sweep ${new Date(state.lastRun).toISOString()}: ${state.worktrees.count} worktrees left; those not in use hold ${formatBytes(state.worktrees.bytes)}.`);
      print(`Removed then: ${counts(state.last)}. Since the first sweep: ${counts(state.total)}.`);
      if (state.docker !== undefined) print(`Docker skipped: ${state.docker}.`);
      for (const k of state.kept) print(`KEPT ${k.path} (${sizeText(k.bytes)}): ${safeText(k.reason)}`);
    });
}

/** The lines `klyro janitor run` and the clerk print for a sweep. */
export function formatJanitorReport(report: JanitorReport, dry: boolean): string[] {
  if (report.busy) return ["Another janitor is running; nothing to do."];
  if (report.skipped !== undefined) return [];
  const lines = report.actions.map(safeText);
  for (const k of report.kept) lines.push(`kept ${k.path} (${sizeText(k.bytes)}): ${safeText(k.reason)}`);
  for (const note of report.notes) lines.push(`  ${safeText(note)}`);
  lines.push(`Janitor: ${counts(report.counts)}${dry ? " would be removed" : " removed"}.`);
  return lines;
}

function counts(c: { worktrees: number; branches: number; sessionFiles: number; docker: number; bytes: number }): string {
  return `${c.worktrees} worktrees, ${c.branches} branches, ${c.sessionFiles} session files, ${c.docker} Docker resources, ${formatBytes(c.bytes)}`;
}
