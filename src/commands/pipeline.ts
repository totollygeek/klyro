import type { Command } from "commander";
import { type ContextDeps, createClerk, createJanitor, createRunner, createTrackService, eventBus } from "../context.js";
import type { JanitorReport } from "../janitor/janitor.js";
import { formatJanitorReport } from "./janitor.js";
import type { KlyroEvent } from "../events/bus.js";
import { installJobs, uninstallJobs, type InstallDeps } from "../install.js";
import { formatIssueRef, parseIssueRef, sameIssue } from "../tickets/ref.js";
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
    .option("--json", "print as JSON")
    .action(async (options: { peek?: boolean; json?: boolean }) => {
      const runner = await createRunner(deps);
      if (options.peek) {
        const peek = await runner.peek();
        if (options.json) {
          return print(JSON.stringify({ ...peek, candidates: peek.candidates.map((c) => ({ track: formatIssueRef(c.track), ticket: formatIssueRef(c.ticket.ref) })) }, null, 2));
        }
        for (const c of peek.candidates) print(`CLAIMABLE ${formatIssueRef(c.ticket.ref)} ${formatIssueRef(c.track)}`);
        if (peek.candidates.length === 0) print("NOTHING READY");
        for (const note of peek.notes) print(`  ${safeText(note)}`);
        return;
      }
      const outcome = await runner.run();
      if (options.json) {
        const claimed = outcome.kind === "ran" ? { claimed: outcome.claimed.map(formatIssueRef) } : {};
        return print(JSON.stringify({ ...outcome, ...claimed }, null, 2));
      }
      switch (outcome.kind) {
        case "busy":
          return print("Another runner is running; nothing to do.");
        case "full":
          return print(`${outcome.working} workers running, the limit (${outcome.limit}); nothing claimed.`);
        case "nothing":
          print("NOTHING READY");
          for (const note of outcome.notes) print(`  ${safeText(note)}`);
          return;
        case "ran":
          for (const ref of outcome.claimed) print(`claimed ${formatIssueRef(ref)}`);
          for (const line of outcome.failed) print(`not claimed ${safeText(line)}`);
          for (const note of outcome.notes) print(`  ${safeText(note)}`);
          if (outcome.failed.length > 0) io.fail();
      }
    });

  program
    .command("clerk")
    .description("Follow each ticket's PR, merge what is green, approved and settled, and write events")
    .option("--dry-run", "show what it would do; change nothing")
    .option("--json", "print as JSON")
    .action(async (options: { dryRun?: boolean; json?: boolean }) => {
      const clerk = await createClerk(deps, { dryRun: options.dryRun === true });
      const report = await clerk.run();
      // The janitor sweeps after the clerk, on the ticket states it just read, at most every janitor.intervalMinutes.
      let janitor: JanitorReport | undefined;
      if (!report.busy && options.dryRun !== true) {
        try {
          const { janitor: j, config } = await createJanitor(deps);
          if (config.janitor.enabled) janitor = await j.sweep();
        } catch (error) {
          report.notes.push(`the janitor failed: ${(error as Error).message}`);
        }
      }
      if (options.json) return print(JSON.stringify(janitor !== undefined ? { ...report, janitor } : report, null, 2));
      if (report.busy) return print("Another clerk is running; nothing to do.");
      for (const line of report.actions) print(safeText(line));
      for (const note of report.notes) print(`  ${safeText(note)}`);
      print(`${report.events} event${report.events === 1 ? "" : "s"}${options.dryRun ? " would be" : ""} written.`);
      if (janitor !== undefined) for (const line of formatJanitorReport(janitor, false)) print(line);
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
      const ref = parseIssueRef(issue);
      // A track that requires signatures takes merge approvals only as signed answers in the inbox.
      const tracks = await (await createTrackService(deps)).readAll();
      const owning = tracks.find((t) => t.view?.track.tickets.some((k) => sameIssue(k.ref, ref)));
      if (owning === undefined) throw new Error(`${formatIssueRef(ref)} is not a ticket of any track here`);
      if (owning.entry.switches.requireSignature !== false) {
        throw new Error(
          `${formatIssueRef(owning.entry.ref)} requires signed merge approvals: answer the merge question on the inbox page (\`klyro inbox url\`)`,
        );
      }
      const pull = await (await createClerk(deps)).approveMerge(ref);
      print(`Approved ${formatIssueRef(pull.ref)} at ${pull.headSha.slice(0, 7)}; the clerk merges it on its next run when it is green.`);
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
