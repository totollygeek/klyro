import type { Command } from "commander";
import { type ContextDeps, createSessionService } from "../context.js";
import type { Role } from "../sessions/registry.js";
import type { SessionView } from "../sessions/service.js";
import { parseIssueRef } from "../tickets/ref.js";
import type { CommandIo } from "./tracks.js";

export interface SessionCommandIo extends CommandIo {
  /** Runs a program attached to this terminal and resolves with its exit code. */
  readonly interactive: (argv: readonly string[]) => Promise<number>;
}

/** `klyro session …`. */
export function registerSessionCommands(program: Command, deps: ContextDeps, io: SessionCommandIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const service = () => createSessionService(deps);

  const session = program.command("session").description("Start, list, message and stop Claude Code sessions under tmux");

  session
    .command("start <role> <issue>")
    .description("Start a worker for a ticket (in its own git worktree) or a manager for a track")
    .option("--prompt <text>", "the first message, in place of the default")
    .action(async (role: string, issue: string, options: { prompt?: string }) => {
      if (role !== "manager" && role !== "worker") throw new Error(`role must be manager or worker, not "${role}"; \`klyro triage\` starts the triage session`);
      const ref = parseIssueRef(issue);
      const svc = await service();
      const start = { ...(options.prompt !== undefined ? { prompt: options.prompt } : {}) };
      const started = (role as Role) === "worker" ? await svc.startWorker(ref, start) : await svc.startManager(ref, start);
      print(`Started ${started.record.name} in ${started.record.cwd}.`);
      print(`Watch it with \`klyro session attach ${started.record.name}\`; detach with Ctrl-b d.`);
      print("The first session in a repo stops at Claude Code's folder-trust prompt until you answer it there; `klyro session list` shows needs-trust.");
    });

  session
    .command("list")
    .description("List Klyro's sessions and whether each is running")
    .option("--json", "print as JSON")
    .action(async (options: { json?: boolean }) => {
      const views = await (await service()).list();
      if (options.json) return print(JSON.stringify(views, null, 2));
      if (views.length === 0) return print("No sessions. `klyro session start worker owner/repo#123` starts one.");
      for (const v of views) print(formatView(v));
    });

  session
    .command("send <session> <message...>")
    .description("Type a message into a session and submit it; the session is a name or its issue")
    .action(async (name: string, words: string[]) => {
      const sent = await (await service()).send(name, words.join(" "));
      print(`Sent to ${sent.record.name}.`);
    });

  session
    .command("peek <session>")
    .description("Print the last lines of a session's screen")
    .option("--lines <n>", "how many lines", "40")
    .action(async (name: string, options: { lines: string }) => {
      const lines = Number(options.lines);
      if (!Number.isInteger(lines) || lines < 1) throw new Error("--lines must be a whole number above 0");
      // The screen is the session's own output, shown as it is, like attach does.
      io.out(await (await service()).capture(name, lines));
    });

  session
    .command("attach <session>")
    .description("Open a session in this terminal; detach with Ctrl-b d")
    .action(async (name: string) => {
      const svc = await service();
      const found = await svc.find(name);
      const code = await io.interactive(svc.attachCommand(found.record.name));
      if (code !== 0) io.fail();
    });

  session
    .command("stop <session>")
    .description("End a session; a worker's worktree is removed unless it has uncommitted changes or --keep-worktree")
    .option("--keep-worktree", "keep the worker's worktree and branch for a later start")
    .option("--force", "remove the worktree even with uncommitted changes, which are lost")
    .action(async (name: string, options: { keepWorktree?: boolean; force?: boolean }) => {
      const stopped = await (await service()).stop(name, {
        keepWorktree: options.keepWorktree === true,
        force: options.force === true,
      });
      const kept = stopped.record.worktree !== undefined && options.keepWorktree === true;
      print(`Stopped ${stopped.record.name}.${kept ? ` Its worktree stays at ${stopped.record.worktree?.path}.` : ""}`);
    });
}

function formatView(v: SessionView): string {
  const state = v.state === "exited" && v.exitCode !== undefined ? `exited ${v.exitCode}` : v.state;
  return `${v.record.name}  ${state}  ${v.record.role} ${v.record.ref}  since ${v.record.startedAt}\n  ${v.record.cwd}`;
}
