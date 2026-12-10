import { readFile } from "node:fs/promises";
import type { Command } from "commander";
import { AWAY_ASK_REASON, wasSentByKlyro } from "../away.js";
import { systemClock } from "../clock.js";
import { runActivityHook } from "../plugin/activity-hook.js";
import { type ActivityEvent, recordActivity } from "../sessions/activity.js";
import { awayMode, type ContextDeps, createTrackService } from "../context.js";
import { type GuardContext, type GuardInput, guardBash, guardFile, type SessionStartInput, sessionStartContext } from "../plugin/hooks.js";
import { formatIssueRef, parseIssueRef } from "../tickets/ref.js";
import { BriefError, briefHash, parseBrief, renderBrief, SECURITY_TEMPLATE } from "../tickets/brief.js";
import type { BriefReview } from "../tracks/service.js";
import { parseReviewRecord } from "../tickets/review.js";
import type { CommandIo } from "./tracks.js";

export interface BriefIo extends CommandIo {
  /** Reads all of standard input; hooks get their JSON there. */
  readonly stdin: () => Promise<string>;
}

const TEMPLATE = `## Goal

What changes for whom, and why.

## Acceptance

- One concrete, testable check per item.

## Scenario

(Optional; delete this section if there is none.) Steps a fresh helper runs, and what it must see.

## Security

${SECURITY_TEMPLATE}

(Or, for a change with no security surface: "None: <why>".)

## Out of scope

None.

## Accepted edge cases

None.
`;

/** `klyro brief …` and `klyro hook …`. */
export function registerBriefCommands(program: Command, deps: ContextDeps, io: BriefIo): void {
  const print = (text: string) => io.out(`${text}\n`);

  const brief = program.command("brief").description("Read and write the brief in a ticket's issue body");

  brief
    .command("template")
    .description("Print an empty brief to fill in")
    .action(() => io.out(TEMPLATE));

  brief
    .command("show <ticket>")
    .description("Print a ticket's brief")
    .option("--json", "print the parsed brief as JSON")
    .action(async (ticket: string, options: { json?: boolean }) => {
      const ref = parseIssueRef(ticket);
      const result = await (await createTrackService(deps)).readBrief(ref);
      // A worker builds only the brief its manager reviewed: one changed since, or by someone else, is not handed over.
      if (deps.env.KLYRO_ROLE === "worker" && (result.review === "stale" || result.review === "untrusted")) {
        print(`${formatIssueRef(ref)}: brief changed after review; ask your manager with \`klyro worker ask\` before going on.`);
        return io.fail();
      }
      if (options.json) return print(JSON.stringify(result, null, 2));
      if (result.text === undefined) {
        print(`${formatIssueRef(ref)} has no brief yet.`);
        return io.fail();
      }
      print(result.brief !== undefined ? renderBrief(result.brief) : result.text);
      if (result.review !== undefined && result.review !== "current") print(`\n! brief not reviewed${REVIEW_DETAIL[result.review]}`);
      if (result.problem !== undefined) {
        print(`\n! ${result.problem}`);
        io.fail();
      }
    });

  brief
    .command("check <ticket>")
    .description("Check that a ticket's brief is complete, as `klyro brief write` checks it, and say whether it was reviewed; exits 1 when it is not complete")
    .action(async (ticket: string) => {
      const ref = parseIssueRef(ticket);
      const result = await (await createTrackService(deps)).readBrief(ref);
      if (result.brief === undefined) {
        print(result.text === undefined ? `${formatIssueRef(ref)} has no brief.` : `${formatIssueRef(ref)}: ${result.problem}`);
        return io.fail();
      }
      const review = result.review === "current" ? "reviewed" : `not reviewed${REVIEW_DETAIL[result.review ?? "missing"]}`;
      try {
        parseBrief(result.text ?? "", "write");
      } catch (error) {
        if (!(error instanceof BriefError)) throw error;
        // Still readable, so a worker can deliver it; its next write must fix this.
        print(`${formatIssueRef(ref)}: ${error.message}\n(${review}; a worker can still read it, and the next \`klyro brief write\` must fix it)`);
        return io.fail();
      }
      print(`${formatIssueRef(ref)}: the brief is complete; ${review}.`);
    });

  brief
    .command("hash <ticket>")
    .description("Print the sha256 of a brief file as Klyro would write it into the ticket; the review record names it")
    .requiredOption("--file <path>", "the brief in markdown; - reads standard input")
    .action(async (ticket: string, options: { file: string }) => {
      const text = options.file === "-" ? await io.stdin() : await readFile(options.file, "utf8");
      print(briefHash(parseBrief(text, "write"), parseIssueRef(ticket)));
    });

  brief
    .command("write <ticket>")
    .description("Put a brief into the ticket's issue body, replacing the old one")
    .requiredOption("--file <path>", "the brief in markdown; - reads standard input")
    .option("--note <text>", "what changed and why; required when revising a brief")
    .option("--ready", "then move the ticket from new to ready; needs --reviewed")
    .option("--reviewed <path>", "the JSON record of this brief's premise check and review (the klyro:brief skill)")
    .action(async (ticket: string, options: { file: string; note?: string; ready?: boolean; reviewed?: string }) => {
      const ref = parseIssueRef(ticket);
      const text = options.file === "-" ? await io.stdin() : await readFile(options.file, "utf8");
      const review = options.reviewed !== undefined ? parseReviewRecord(await readFile(options.reviewed, "utf8")) : undefined;
      const result = await (await createTrackService(deps)).writeBrief(ref, text, {
        ...(options.note !== undefined ? { note: options.note } : {}),
        ...(options.ready ? { ready: true } : {}),
        ...(review !== undefined ? { review } : {}),
      });
      print(`${result.revised ? "Revised" : "Wrote"} the brief of ${formatIssueRef(ref)}${result.readied ? "; it is ready" : ""}.`);
    });

  const hook = program.command("hook").description("Claude Code hooks for Klyro sessions; the plugin runs these");

  /** Records what the session did for its activity state. Never fails: a hook must not break the session. */
  const note = async (input: HookInput, event: ActivityEvent, extra: { message?: string; notificationType?: string } = {}) => {
    const session = deps.env.KLYRO_SESSION;
    if (session === undefined || session === "") return;
    try {
      await recordActivity(
        deps.paths.stateDir,
        session,
        { event, ...(typeof input.transcript_path === "string" ? { transcriptPath: input.transcript_path } : {}), ...extra },
        (deps.clock ?? systemClock).now(),
      );
    } catch {
      // The portal then shows the transcript's age alone.
    }
  };

  hook
    .command("session-start")
    .description("Print the rules and this session's role as SessionStart context")
    .action(async () => {
      const input = parseJson<SessionStartInput & HookInput>(await io.stdin());
      await note(input, "start");
      const away = await awayMode(deps)
        .state()
        .catch(() => ({ away: false }));
      const context = await sessionStartContext(deps.env, input, undefined, away.away);
      print(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } }));
    });

  hook
    .command("prompt")
    .description("UserPromptSubmit: note that the owner is here, and end away mode when they type")
    .action(async () => {
      const input = parseJson<{ prompt?: unknown } & HookInput>(await io.stdin());
      // Any typed message starts a turn, the owner's or one Klyro sent (a manager's answer).
      await note(input, "prompt");
      const prompt = typeof input.prompt === "string" ? input.prompt : "";
      const session = deps.env.KLYRO_SESSION ?? "";
      // A message Klyro typed into the session is not the owner.
      if (prompt.trim() === "" || (await wasSentByKlyro(deps.paths.stateDir, session, prompt))) return;
      const ended = await awayMode(deps).ownerPrompted();
      if (!ended) return;
      print(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "UserPromptSubmit",
            additionalContext: "Klyro: the owner is back, and away mode is off. Before anything else, tell them in a few lines what was decided and what waits for them in the decision inbox.",
          },
        }),
      );
    });

  hook
    .command("ask")
    .description("PreToolUse for AskUserQuestion: a worker asks its manager instead; others are refused while the owner is away")
    .action(async () => {
      const input = parseJson<{ tool_input?: { questions?: unknown } } & HookInput>(await io.stdin());
      const deny = (reason: string) =>
        print(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Klyro: ${reason}` } }));
      // The owner never answers a worker in its own chat: the manager does.
      if (deps.env.KLYRO_ROLE === "worker") return deny(WORKER_ASK_REASON);
      const state = await awayMode(deps).state();
      if (state.away) return deny(AWAY_ASK_REASON);
      // The question now waits on screen; the portal shows it until the transcript moves on.
      await note(input, "ask", { message: firstQuestion(input.tool_input?.questions) });
    });

  // bin.ts runs these three without loading the CLI; registered here too so `klyro hook --help` lists them.
  const activityHooks: ReadonlyArray<readonly [string, string]> = [
    ["notification", "Notification: record that the session shows a prompt or waits for input"],
    ["stop", "Stop: record that the session ended its turn"],
    ["session-end", "SessionEnd: record that Claude Code ended the session"],
  ];
  for (const [name, description] of activityHooks) {
    hook
      .command(name)
      .description(description)
      .action(async () => {
        await runActivityHook(name, deps.env, await io.stdin(), deps.paths.stateDir, (deps.clock ?? systemClock).now());
      });
  }

  hook
    .command("guard-bash")
    .description("Refuse Bash commands a Klyro session must not run")
    .action(async () => {
      const input = parseJson<GuardInput>(await io.stdin());
      const command = typeof input.tool_input?.command === "string" ? input.tool_input.command : "";
      // The sandbox ignores this retry already (allowUnsandboxedCommands: false); refused here too, with the reason.
      const reason =
        input.tool_input?.dangerouslyDisableSandbox === true
          ? "Klyro sessions never run a command outside the sandbox; run it inside, or ask your manager if it cannot work there."
          : guardBash(command, deps.env.KLYRO_ROLE, guardContext(input));
      if (reason === undefined) return;
      print(
        JSON.stringify({
          hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Klyro: ${reason}` },
        }),
      );
    });

  hook
    .command("guard-file")
    .description("Refuse file tool calls on credentials, Klyro's secrets, or a .env file outside the session's folder")
    .action(async () => {
      const input = parseJson<GuardInput>(await io.stdin());
      const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
      const reason = typeof target === "string" ? guardFile(target, guardContext(input)) : undefined;
      if (reason === undefined) return;
      print(
        JSON.stringify({
          hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Klyro: ${reason}` },
        }),
      );
    });

  /** Paths the guard resolves against: the session's folder (KLYRO_ROOT), its current folder, home and state. */
  function guardContext(input: Partial<GuardInput>): GuardContext {
    const root = deps.env.KLYRO_ROOT;
    return {
      ...(deps.env.HOME !== undefined ? { home: deps.env.HOME } : {}),
      stateDir: deps.paths.stateDir,
      ...(root !== undefined && root !== "" ? { root } : {}),
      ...(typeof input.cwd === "string" ? { cwd: input.cwd } : {}),
    };
  }
}

/** How `brief show` and `brief check` say why a brief is not reviewed. */
const REVIEW_DETAIL: Record<BriefReview, string> = {
  current: "",
  missing: "",
  stale: ": it changed after its review",
  untrusted: ": the issue was last edited by someone other than the owner",
};

/** What every Claude Code hook gets on stdin that Klyro reads. */
interface HookInput {
  readonly transcript_path?: unknown;
}

/** Why a worker's AskUserQuestion is refused: the manager answers workers. */
export const WORKER_ASK_REASON =
  "A worker never asks in chat: nobody watches it. Ask your manager with `klyro worker ask \"<question, what you checked, your recommendation>\"`, " +
  "then keep working on what does not depend on the answer, or end your turn. The answer arrives as a message in this session.";

/** The first question's text of an AskUserQuestion call. */
function firstQuestion(questions: unknown): string {
  if (!Array.isArray(questions)) return "";
  const first: unknown = questions[0];
  if (typeof first !== "object" || first === null) return "";
  const text = (first as { question?: unknown }).question;
  return typeof text === "string" ? text : "";
}

/** A hook's input; anything unreadable counts as empty, so a hook never breaks a session. */
function parseJson<T>(text: string): Partial<T> {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Partial<T>) : {};
  } catch {
    return {};
  }
}
