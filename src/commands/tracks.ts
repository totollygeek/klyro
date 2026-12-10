import type { Command } from "commander";
import { createTrackService, settingsService, trackRegistry, type ContextDeps } from "../context.js";
import { parseBrief } from "../tickets/brief.js";
import { whyNotStartable } from "../tickets/model.js";
import { formatIssueRef, parseIssueRef } from "../tickets/ref.js";
import { isTicketStatus, STATUSES } from "../tickets/status.js";
import { safeText } from "../text.js";
import { formatSwitches, formatTrack } from "../tracks/format.js";

export interface CommandIo {
  readonly out: (text: string) => void;
  /** Marks the run as failed without stopping it. */
  readonly fail: () => void;
}

/** `klyro track …` and `klyro ticket …`. */
export function registerTrackCommands(program: Command, deps: ContextDeps, io: CommandIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const service = () => createTrackService(deps);

  const track = program.command("track").description("Run parent issues as tracks; their sub-issues are the tickets");

  track
    .command("add <issue>")
    .description("Run a parent issue as a track here: labels it klyro:track and registers it")
    .action(async (issue: string) => {
      const ref = parseIssueRef(issue);
      const { view, added } = await (await service()).add(ref);
      print(added ? `Added ${formatIssueRef(ref)} as a track.` : `${formatIssueRef(ref)} was already a track.`);
      print(formatTrack(view));
    });

  track
    .command("remove <issue>")
    .description("Stop running a track here and remove its klyro:track label; tickets keep their labels")
    .action(async (issue: string) => {
      const ref = parseIssueRef(issue);
      const removed = await (await service()).remove(ref);
      print(removed ? `Removed ${formatIssueRef(ref)}.` : `${formatIssueRef(ref)} is not a track here.`);
    });

  track
    .command("list")
    .description("List the tracks on this machine and their switches, without calling GitHub")
    .option("--json", "print as JSON")
    .action(async (options: { json?: boolean }) => {
      const entries = await trackRegistry(deps.paths).list();
      if (options.json) return print(JSON.stringify(entries.map((e) => ({ ...e, ref: formatIssueRef(e.ref) })), null, 2));
      if (entries.length === 0) return print("No tracks yet. `klyro track add owner/repo#123` adds one.");
      for (const entry of entries) print(`${formatIssueRef(entry.ref)}  ${formatSwitches(entry.switches)}`);
    });

  track
    .command("show [issue]")
    .description("Read tracks from GitHub and show each ticket's status; every track here when no issue is named")
    .option("--json", "print as JSON")
    .action(async (issue: string | undefined, options: { json?: boolean }) => {
      const svc = await service();
      if (issue !== undefined) {
        const view = await svc.read(parseIssueRef(issue));
        return print(options.json ? JSON.stringify(view, null, 2) : formatTrack(view));
      }
      const all = await svc.readAll();
      if (options.json) {
        return print(JSON.stringify(all.map((r) => ({ ...r, error: r.error?.message })), null, 2));
      }
      if (all.length === 0) return print("No tracks yet. `klyro track add owner/repo#123` adds one.");
      const blocks = all.map((r) =>
        r.view ? formatTrack(r.view) : `${formatIssueRef(r.entry.ref)}  could not be read: ${safeText(r.error?.message ?? "")}`,
      );
      print(blocks.join("\n\n"));
      if (all.some((r) => r.error)) io.fail();
    });

  track
    .command("set <issue> <switch> <value>")
    .description("Set a track switch: autoMerge, requireSignature, scenarioBeforeMerge, requireBriefReview, paused, readyFloor, qualityGate, holdNewDependencies")
    .action(async (issue: string, name: string, value: string) => {
      const ref = parseIssueRef(issue);
      const { switches } = await settingsService(deps).setSwitch(formatIssueRef(ref), name, value, "cli");
      print(`${formatIssueRef(ref)}  ${formatSwitches(switches)}`);
    });

  const ticket = program.command("ticket").description("Read and move tickets");

  ticket
    .command("show <issue>")
    .description("Show one ticket: status, blockers and its track")
    .option("--json", "print as JSON")
    .action(async (issue: string, options: { json?: boolean }) => {
      const result = await (await service()).readTicket(parseIssueRef(issue));
      if (options.json) return print(JSON.stringify(result, null, 2));
      const t = result.ticket;
      print(`${formatIssueRef(t.ref)}  ${safeText(t.title)}`);
      print(`  ${safeText(t.url)}`);
      print(`  status: ${t.status}${t.statusProblem ? ` (! ${safeText(t.statusProblem)})` : ""}`);
      print(`  track: ${result.parent ? formatIssueRef(result.parent) : "none (not a sub-issue)"}`);
      if (t.blockedBy.length > 0) {
        print(`  blocked by: ${t.blockedBy.map((b) => `${formatIssueRef(b.ref)}${b.closed ? " (closed)" : ""}`).join(", ")}`);
      }
      print(`  startable: ${whyNotStartable(t) ?? "yes"}`);
    });

  ticket
    .command("status <issue> <status>")
    .description(`Set a ticket's status label: ${STATUSES.join(", ")}`)
    .action(async (issue: string, status: string) => {
      if (!isTicketStatus(status)) throw new Error(`"${status}" is not a status; use one of ${STATUSES.join(", ")}`);
      const ref = parseIssueRef(issue);
      const svc = await service();
      if (status === "ready") {
        // A worker can only deliver a ticket whose brief says what to do.
        const brief = await svc.readBrief(ref);
        if (brief.brief === undefined) {
          throw new Error(
            brief.text === undefined
              ? `${formatIssueRef(ref)} has no brief; write one with \`klyro brief write ${formatIssueRef(ref)} --file <file> --reviewed <record> --ready\``
              : `${formatIssueRef(ref)}: ${brief.problem}`,
          );
        }
        // Readying a new ticket needs what `klyro brief write --ready` needs. A ticket
        // sent back to ready from later on keeps the brief it was worked on.
        if (brief.status === "new") {
          parseBrief(brief.text ?? "", "write");
          if (brief.review !== "current") {
            throw new Error(
              `${formatIssueRef(ref)}'s brief is not reviewed${
                brief.review === "stale" ? " (it changed after its review)" : brief.review === "untrusted" ? " (someone other than the owner last edited the issue)" : ""
              }; ` +
                `check and review it (the klyro:brief skill), then \`klyro brief write ${formatIssueRef(ref)} --file <file> --reviewed <record> --ready\``,
            );
          }
        }
      }
      await svc.setStatus(ref, status);
      print(`${formatIssueRef(ref)} is now ${status}.`);
    });
}
