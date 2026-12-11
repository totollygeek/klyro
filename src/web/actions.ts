import { approveMerge, claimTicket, clerkLines, clerkOnce, runnerOnce } from "../pipeline/actions.js";
import { type ContextDeps, awayMode, createSessionService, createTrackService } from "../context.js";
import { loadConfig } from "../config.js";
import { formatIssueRef, parseIssueRef } from "../tickets/ref.js";
import { Refusal } from "../refusal.js";
import { GitError } from "../sessions/git.js";
import { SessionError } from "../sessions/service.js";
import { TmuxError } from "../sessions/tmux.js";
import { BriefError } from "../tickets/brief.js";
import { type ActionRequest, type ActionResult, type AwayView, actionCommand } from "./shared-actions.js";

/**
 * What the web page's action routes run. Each one calls the same service, or
 * the same function, its `klyro` command calls, and answers with that
 * command, so the page can show what it ran. Tests pass their own.
 */
export interface PortalActions {
  addTrack(issue: string): Promise<ActionResult>;
  removeTrack(issue: string): Promise<ActionResult>;
  startSession(role: "manager" | "worker", issue: string, track?: string): Promise<ActionResult>;
  /** A ready ticket: the runner's claim for that one ticket, with every check a run makes. */
  claimTicket(issue: string): Promise<ActionResult>;
  stopSession(session: string, options: { keepWorktree: boolean; force: boolean }): Promise<ActionResult>;
  sendSession(session: string, text: string): Promise<ActionResult>;
  chooseSession(session: string, option: number): Promise<ActionResult>;
  peekSession(session: string, lines: number): Promise<ActionResult>;
  setTicketStatus(issue: string, status: string): Promise<ActionResult>;
  approveMerge(issue: string): Promise<ActionResult>;
  runRunner(peek: boolean): Promise<ActionResult>;
  runClerk(dryRun: boolean): Promise<ActionResult>;
}

/** Away mode for the page's header: read it, and turn the owner's flag on or off. */
export interface AwayControl {
  view(): Promise<AwayView>;
  set(on: boolean): Promise<AwayView>;
}

/** The first start in a repo waits at Claude Code's folder-trust prompt; the page says so and links to the terminal. */
export const TRUST_NOTE = "The first session in a repo stops at Claude Code's folder-trust prompt until you answer it; the session then shows as waiting for you to trust its folder.";

/** The page's actions on this machine, built from the same context the CLI uses. */
export function portalActions(deps: ContextDeps): PortalActions {
  const tracks = () => createTrackService(deps);
  const sessions = () => createSessionService(deps);
  const result = (request: ActionRequest, text: string, extra: Omit<ActionResult, "command" | "text"> = {}): ActionResult => ({
    command: actionCommand(request),
    text,
    ...extra,
  });
  return refusing({
    addTrack: async (issue) => {
      const ref = parseIssueRef(issue);
      const { added } = await (await tracks()).add(ref);
      const name = formatIssueRef(ref);
      return result({ kind: "track-add", issue: name }, added ? `Added ${name} as a track.` : `${name} was already a track.`);
    },
    removeTrack: async (issue) => {
      const ref = parseIssueRef(issue);
      const removed = await (await tracks()).remove(ref);
      const name = formatIssueRef(ref);
      return result({ kind: "track-remove", issue: name }, removed ? `Removed ${name}.` : `${name} is not a track here.`);
    },
    startSession: async (role, issue, track) => {
      const ref = parseIssueRef(issue);
      const svc = await sessions();
      const trackRef = role === "worker" && track !== undefined ? parseIssueRef(track) : undefined;
      const started = role === "worker" ? await svc.startWorker(ref, trackRef !== undefined ? { track: trackRef } : {}) : await svc.startManager(ref);
      const request = { kind: "session-start", role, issue: formatIssueRef(ref), ...(trackRef !== undefined ? { track: formatIssueRef(trackRef) } : {}) } as const;
      return result(request, `Started ${started.record.name}. ${TRUST_NOTE}`, { session: started.record.name });
    },
    claimTicket: async (issue) => {
      const ref = parseIssueRef(issue);
      // The session the runner started, by the name it got, not one rebuilt here.
      const claimed = await claimTicket(deps, ref);
      return result({ kind: "ticket-claim", issue: formatIssueRef(ref) }, `${claimed.text}. ${TRUST_NOTE}`, { session: claimed.session });
    },
    stopSession: async (session, options) => {
      const stopped = await (await sessions()).stop(session, options);
      const kept = stopped.record.worktree !== undefined && options.keepWorktree;
      return result(
        { kind: "session-stop", session, ...options },
        `Stopped ${stopped.record.name}.${kept ? ` Its worktree stays at ${stopped.record.worktree?.path}.` : ""}`,
      );
    },
    sendSession: async (session, text) => {
      const sent = await (await sessions()).send(session, text);
      return result({ kind: "session-send", session, text }, `Sent to ${sent.record.name}.`);
    },
    chooseSession: async (session, option) => {
      const chosen = await (await sessions()).choose(session, option);
      return result({ kind: "session-choose", session, option }, `Chose option ${option} in ${chosen.record.name}.`);
    },
    peekSession: async (session, lines) => {
      const screen = await (await sessions()).capture(session, lines);
      return result({ kind: "session-peek", session, lines }, `The last ${lines} lines of ${session}.`, { screen });
    },
    setTicketStatus: async (issue, status) => {
      const ref = parseIssueRef(issue);
      await (await tracks()).setStatusChecked(ref, status);
      const name = formatIssueRef(ref);
      return result({ kind: "ticket-status", issue: name, status }, `${name} is now ${status}.`);
    },
    approveMerge: async (issue) => {
      const ref = parseIssueRef(issue);
      return result({ kind: "approve-merge", issue: formatIssueRef(ref) }, await approveMerge(deps, ref));
    },
    runRunner: async (peek) => {
      const run = await runnerOnce(deps, { peek });
      return result({ kind: "runner", peek }, peek ? "What the runner would claim now; nothing changed." : run.failed ? "The runner ran; some tickets were not claimed." : "The runner ran.", {
        lines: run.lines,
      });
    },
    runClerk: async (dryRun) => {
      const { report, janitor } = await clerkOnce(deps, { dryRun });
      return result({ kind: "clerk", dryRun }, dryRun ? "What the clerk would do now; nothing changed." : "The clerk ran.", { lines: clerkLines(report, janitor, dryRun) });
    },
  });
}

/**
 * A session, tmux, git or brief error from an owner action is the state
 * refusing it (the session is gone, the worktree is dirty), so the page
 * answers 409 with its text. Only the action routes map them; elsewhere
 * they stay server errors.
 */
function refusing(actions: PortalActions): PortalActions {
  const guard = <R>(run: Promise<R>): Promise<R> =>
    run.catch((error: unknown) => {
      if (error instanceof SessionError || error instanceof TmuxError || error instanceof GitError || error instanceof BriefError) throw new Refusal(error.message);
      throw error;
    });
  return {
    addTrack: (issue) => guard(actions.addTrack(issue)),
    removeTrack: (issue) => guard(actions.removeTrack(issue)),
    startSession: (role, issue, track) => guard(actions.startSession(role, issue, track)),
    claimTicket: (issue) => guard(actions.claimTicket(issue)),
    stopSession: (session, options) => guard(actions.stopSession(session, options)),
    sendSession: (session, text) => guard(actions.sendSession(session, text)),
    chooseSession: (session, option) => guard(actions.chooseSession(session, option)),
    peekSession: (session, lines) => guard(actions.peekSession(session, lines)),
    setTicketStatus: (issue, status) => guard(actions.setTicketStatus(issue, status)),
    approveMerge: (issue) => guard(actions.approveMerge(issue)),
    runRunner: (peek) => guard(actions.runRunner(peek)),
    runClerk: (dryRun) => guard(actions.runClerk(dryRun)),
  };
}

/** Away mode from the state directory and the config, as `klyro away` reads and sets it. */
export function awayControl(deps: Pick<ContextDeps, "paths" | "clock">): AwayControl {
  const away = awayMode(deps);
  const view = async (): Promise<AwayView> => {
    const [state, { config }] = await Promise.all([away.state(), loadConfig(deps.paths.configFile)]);
    return {
      away: state.away,
      ...(state.why !== undefined ? { why: state.why } : {}),
      ...(state.since !== undefined ? { since: state.since } : {}),
      hours: config.awayHours,
      timeZone: config.timeZone,
    };
  };
  return {
    view,
    set: async (on) => {
      await away.set(on);
      return view();
    },
  };
}
