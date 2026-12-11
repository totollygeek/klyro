import { type ContextDeps, createClerk, createJanitor, createRunner, createTrackService } from "../context.js";
import { formatJanitorReport, type JanitorReport } from "../janitor/janitor.js";
import { formatIssueRef, type IssueRef, sameIssue } from "../tickets/ref.js";
import type { ClerkReport } from "./clerk.js";
import { Refusal } from "../refusal.js";
import { safeText } from "../text.js";

// The runner and clerk runs, and the merge approval, that `klyro runner`,
// `klyro clerk`, `klyro ticket approve-merge` and the web page's buttons share.

/**
 * One runner run, or with `peek` what it would claim, as the lines
 * `klyro runner` prints; the web page's "Run runner now" shows the same.
 */
export async function runnerOnce(deps: ContextDeps, options: { peek: boolean }): Promise<{ lines: string[]; failed: boolean }> {
  const runner = await createRunner(deps);
  const lines: string[] = [];
  if (options.peek) {
    const peek = await runner.peek();
    for (const c of peek.candidates) lines.push(`CLAIMABLE ${formatIssueRef(c.ticket.ref)} ${formatIssueRef(c.track)}`);
    if (peek.candidates.length === 0) lines.push("NOTHING READY");
    for (const note of peek.notes) lines.push(`  ${safeText(note)}`);
    return { lines, failed: false };
  }
  const outcome = await runner.run();
  switch (outcome.kind) {
    case "busy":
      return { lines: ["Another runner is running; nothing to do."], failed: false };
    case "full":
      return { lines: [`${outcome.working} workers running, the limit (${outcome.limit}); nothing claimed.`], failed: false };
    case "nothing":
      return { lines: ["NOTHING READY", ...outcome.notes.map((note) => `  ${safeText(note)}`)], failed: false };
    case "ran":
      for (const ref of outcome.claimed) lines.push(`claimed ${formatIssueRef(ref)}`);
      for (const line of outcome.failed) lines.push(`not claimed ${safeText(line)}`);
      for (const note of outcome.notes) lines.push(`  ${safeText(note)}`);
      return { lines, failed: outcome.failed.length > 0 };
  }
}

/** Claims one ready ticket through the runner's own checks and starts its worker (`klyro runner --ticket`). */
export async function claimTicket(deps: ContextDeps, ref: IssueRef): Promise<{ text: string; track: string; session: string }> {
  const claimed = await (await createRunner(deps)).claimTicket(ref);
  const track = formatIssueRef(claimed.track);
  return { text: `claimed ${formatIssueRef(claimed.ticket)} on ${track}; its worker ${claimed.session} started`, track, session: claimed.session };
}

/** One clerk run, then the janitor's sweep when it is due, as `klyro clerk` does. */
export async function clerkOnce(deps: ContextDeps, options: { dryRun: boolean }): Promise<{ report: ClerkReport; janitor?: JanitorReport }> {
  const clerk = await createClerk(deps, { dryRun: options.dryRun });
  const report = await clerk.run();
  // The janitor sweeps after the clerk, on the ticket states it just read, at most every janitor.intervalMinutes.
  if (report.busy || options.dryRun) return { report };
  try {
    const { janitor, config } = await createJanitor(deps);
    if (config.janitor.enabled) return { report, janitor: await janitor.sweep() };
  } catch (error) {
    report.notes.push(`the janitor failed: ${(error as Error).message}`);
  }
  return { report };
}

/** What `klyro clerk` prints for a run. */
export function clerkLines(report: ClerkReport, janitor: JanitorReport | undefined, dryRun: boolean): string[] {
  if (report.busy) return ["Another clerk is running; nothing to do."];
  const lines = [...report.actions.map((line) => safeText(line)), ...report.notes.map((note) => `  ${safeText(note)}`)];
  lines.push(`${report.events} event${report.events === 1 ? "" : "s"}${dryRun ? " would be" : ""} written.`);
  if (janitor !== undefined) lines.push(...formatJanitorReport(janitor, false));
  return lines;
}

/**
 * Lets the clerk merge a ticket's open PR at its current head, on a track
 * that does not require signatures (`klyro ticket approve-merge` and the web
 * page). A track that requires signatures takes merge approvals only as
 * signed answers in the inbox.
 */
export async function approveMerge(deps: ContextDeps, ref: IssueRef): Promise<string> {
  const tracks = await (await createTrackService(deps)).readAll();
  const owning = tracks.find((t) => t.view?.track.tickets.some((k) => sameIssue(k.ref, ref)));
  if (owning === undefined) throw new Refusal(`${formatIssueRef(ref)} is not a ticket of any track here`);
  if (owning.entry.switches.requireSignature !== false) {
    throw new Refusal(`${formatIssueRef(owning.entry.ref)} requires signed merge approvals: answer the merge question on the inbox page (\`klyro inbox url\`)`);
  }
  const pull = await (await createClerk(deps)).approveMerge(ref);
  return `Approved ${formatIssueRef(pull.ref)} at ${pull.headSha.slice(0, 7)}; the clerk merges it on its next run when it is green.`;
}
