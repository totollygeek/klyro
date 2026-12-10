import { readFile } from "node:fs/promises";
import type { Command } from "commander";
import { AWAY_ASK_REASON, wasSentByKlyro } from "../away.js";
import { awayMode, type ContextDeps, createTrackService } from "../context.js";
import { type GuardInput, guardBash, type SessionStartInput, sessionStartContext } from "../plugin/hooks.js";
import { formatIssueRef, parseIssueRef } from "../tickets/ref.js";
import { renderBrief } from "../tickets/brief.js";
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
      if (options.json) return print(JSON.stringify(result, null, 2));
      if (result.text === undefined) {
        print(`${formatIssueRef(ref)} has no brief yet.`);
        return io.fail();
      }
      print(result.brief !== undefined ? renderBrief(result.brief) : result.text);
      if (result.problem !== undefined) {
        print(`\n! ${result.problem}`);
        io.fail();
      }
    });

  brief
    .command("check <ticket>")
    .description("Check that a ticket's brief is complete; exits 1 when it is not")
    .action(async (ticket: string) => {
      const ref = parseIssueRef(ticket);
      const result = await (await createTrackService(deps)).readBrief(ref);
      if (result.brief !== undefined) return print(`${formatIssueRef(ref)}: the brief is complete.`);
      print(result.text === undefined ? `${formatIssueRef(ref)} has no brief.` : `${formatIssueRef(ref)}: ${result.problem}`);
      io.fail();
    });

  brief
    .command("write <ticket>")
    .description("Put a brief into the ticket's issue body, replacing the old one")
    .requiredOption("--file <path>", "the brief in markdown; - reads standard input")
    .option("--note <text>", "what changed and why; required when revising a brief")
    .option("--ready", "then move the ticket from new to ready")
    .action(async (ticket: string, options: { file: string; note?: string; ready?: boolean }) => {
      const ref = parseIssueRef(ticket);
      const text = options.file === "-" ? await io.stdin() : await readFile(options.file, "utf8");
      const result = await (await createTrackService(deps)).writeBrief(ref, text, {
        ...(options.note !== undefined ? { note: options.note } : {}),
        ...(options.ready ? { ready: true } : {}),
      });
      print(`${result.revised ? "Revised" : "Wrote"} the brief of ${formatIssueRef(ref)}${result.readied ? "; it is ready" : ""}.`);
    });

  const hook = program.command("hook").description("Claude Code hooks for Klyro sessions; the plugin runs these");

  hook
    .command("session-start")
    .description("Print the rules and this session's role as SessionStart context")
    .action(async () => {
      const input = parseJson<SessionStartInput>(await io.stdin());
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
      const input = parseJson<{ prompt?: unknown }>(await io.stdin());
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
    .description("PreToolUse for AskUserQuestion: refuse questions in chat while the owner is away")
    .action(async () => {
      await io.stdin();
      const state = await awayMode(deps).state();
      if (!state.away) return;
      print(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Klyro: ${AWAY_ASK_REASON}` } }));
    });

  hook
    .command("guard-bash")
    .description("Refuse Bash commands a Klyro session must not run")
    .action(async () => {
      const input = parseJson<GuardInput>(await io.stdin());
      const command = typeof input.tool_input?.command === "string" ? input.tool_input.command : "";
      const reason = guardBash(command, deps.env.KLYRO_ROLE);
      if (reason === undefined) return;
      print(
        JSON.stringify({
          hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Klyro: ${reason}` },
        }),
      );
    });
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
