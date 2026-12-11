import type { Command } from "commander";
import { type ContextDeps, createRunner, eventBus } from "../context.js";
import type { KlyroEvent } from "../events/bus.js";
import { installJobs, uninstallJobs, type InstallDeps } from "../install.js";
import { formatIssueRef, parseIssueRef } from "../tickets/ref.js";
import { approveMerge, claimTicket, clerkLines, clerkOnce, runnerOnce } from "../pipeline/actions.js";
import { safeText } from "../text.js";
import type { CommandIo } from "./tracks.js";

export interface PipelineIo extends CommandIo {
  readonly install: InstallDeps;
}

/** `klyro runner`, `klyro clerk`, `klyro events …`, `klyro ticket approve-merge`, `klyro install`. */
export function registerPipelineCommands(program: Command, deps: ContextDeps, io: PipelineIo): void {
  const print = (text: string) => io.out(`${text}\n`);

  program
    .command("runner")
    .description("Claim the top startable ticket of each active track and start its worker")
    .option("--peek", "only show what would be claimed; change nothing")
    .option("--ticket <issue>", "claim this one ready ticket now and start its worker, with the checks a run makes")
    .option("--json", "print as JSON")
    .action(async (options: { peek?: boolean; json?: boolean; ticket?: string }) => {
      if (options.ticket !== undefined) {
        if (options.peek) throw new Error("--ticket claims a ticket; it cannot be combined with --peek");
        const ref = parseIssueRef(options.ticket);
        const claimed = await claimTicket(deps, ref);
        return print(options.json ? JSON.stringify({ claimed: formatIssueRef(ref), track: claimed.track, session: claimed.session }, null, 2) : claimed.text);
      }
      if (!options.json) {
        const result = await runnerOnce(deps, { peek: options.peek === true });
        for (const line of result.lines) print(line);
        if (result.failed) io.fail();
        return;
      }
      const runner = await createRunner(deps);
      if (options.peek) {
        const peek = await runner.peek();
        return print(JSON.stringify({ ...peek, candidates: peek.candidates.map((c) => ({ track: formatIssueRef(c.track), ticket: formatIssueRef(c.ticket.ref) })) }, null, 2));
      }
      const outcome = await runner.run();
      const claimed = outcome.kind === "ran" ? { claimed: outcome.claimed.map(formatIssueRef) } : {};
      print(JSON.stringify({ ...outcome, ...claimed }, null, 2));
    });

  program
    .command("clerk")
    .description("Follow each ticket's PR, merge what is green, approved and settled, and write events")
    .option("--dry-run", "show what it would do; change nothing")
    .option("--json", "print as JSON")
    .action(async (options: { dryRun?: boolean; json?: boolean }) => {
      const { report, janitor } = await clerkOnce(deps, { dryRun: options.dryRun === true });
      if (options.json) return print(JSON.stringify(janitor !== undefined ? { ...report, janitor } : report, null, 2));
      for (const line of clerkLines(report, janitor, options.dryRun === true)) print(line);
    });

  const events = program.command("events").description("Read a track's events; managers wait on them");

  events
    .command("show <track>")
    .description("Print a track's events")
    .option("--after <id>", "only events after this id", "0")
    .option("--json", "print as JSON lines")
    .action(async (track: string, options: { after: string; json?: boolean }) => {
      const list = await eventBus(deps).read(parseIssueRef(track), Number(options.after));
      for (const e of list) print(options.json ? JSON.stringify(e) : formatEvent(e));
    });

  events
    .command("wait <track>")
    .description("Wait for events past the acknowledged cursor and print them; exit 1 on timeout")
    .option("--timeout-minutes <n>", "give up after this many minutes", "720")
    .option("--json", "print as JSON lines")
    .action(async (track: string, options: { timeoutMinutes: string; json?: boolean }) => {
      const ref = parseIssueRef(track);
      const bus = eventBus(deps);
      const minutes = Number(options.timeoutMinutes);
      if (!Number.isFinite(minutes) || minutes <= 0) throw new Error("--timeout-minutes must be a positive number");
      const after = await bus.cursor(ref);
      const list = await bus.wait(ref, after, minutes * 60_000);
      if (list.length === 0) {
        print("TIMEOUT no new events");
        return io.fail();
      }
      const first = list[0]?.id ?? after + 1;
      if (first > after + 1) print(`TRIMMED ${first - after - 1} older events were dropped from the log before they were read`);
      for (const e of list) print(options.json ? JSON.stringify(e) : formatEvent(e));
      const last = list.at(-1)?.id ?? 0;
      print(`ACK with: klyro events ack ${formatIssueRef(ref)} ${last}`);
    });

  events
    .command("ack <track> <id>")
    .description("Mark events up to this id as handled, so wait does not print them again")
    .action(async (track: string, id: string) => {
      const value = Number(id);
      if (!Number.isInteger(value) || value < 0) throw new Error(`"${id}" is not an event id`);
      const ref = parseIssueRef(track);
      await eventBus(deps).setCursor(ref, value);
      print(`${formatIssueRef(ref)}: handled up to ${value}.`);
    });

  const ticket = program.commands.find((c) => c.name() === "ticket") ?? program.command("ticket");
  ticket
    .command("approve-merge <issue>")
    .description("Let the clerk merge this ticket's open PR at its current head, on a track that does not require signatures")
    .action(async (issue: string) => {
      print(await approveMerge(deps, parseIssueRef(issue)));
    });

  program
    .command("install")
    .description("Schedule the runner (every 15 minutes) and the clerk (every 10 minutes)")
    .action(async () => {
      for (const line of await installJobs(io.install)) print(line);
    });

  program
    .command("uninstall")
    .description("Remove the runner and clerk schedules; state and sessions are kept")
    .action(async () => {
      for (const line of await uninstallJobs(io.install)) print(line);
    });
}

function formatEvent(e: KlyroEvent): string {
  const subject = [e.ticket, e.pr, e.session].filter((x) => x !== undefined).join(" ");
  return `${e.id} ${e.at} ${e.type.toUpperCase()}${subject ? ` ${subject}` : ""} ${safeText(e.detail)}`;
}
