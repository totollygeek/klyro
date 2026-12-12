import { userInfo } from "node:os";
import { join } from "node:path";
import type { Command } from "commander";
import { systemClock } from "../clock.js";
import { type ContextDeps, createSessionService, eventBus, trackRegistry } from "../context.js";
import { activityJson, recordActivity } from "../sessions/activity.js";
import { type Role, SessionRegistry } from "../sessions/registry.js";
import type { SessionView } from "../sessions/service.js";
import { formatIssueRef, type IssueRef, parseIssueRef } from "../tickets/ref.js";
import { activityText } from "../web/shared.js";
import { GH_CREDENTIALS, guardRepo, SAFE_GIT_CONFIG, SAFE_GIT_NETWORK, safeGitEnv, trustWorktree } from "../sessions/safe-git.js";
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
    .option("--track <issue>", "for a worker: the track its ticket belongs to, so `klyro worker ask` reaches its manager")
    .action(async (role: string, issue: string, options: { prompt?: string; track?: string }) => {
      if (role !== "manager" && role !== "worker") throw new Error(`role must be manager or worker, not "${role}"; \`klyro triage\` starts the triage session`);
      const ref = parseIssueRef(issue);
      const svc = await service();
      const start = {
        ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
        ...(options.track !== undefined ? { track: parseIssueRef(options.track) } : {}),
      };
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
      // Times as ISO, as the web API sends them.
      if (options.json) return print(JSON.stringify(views.map((v) => (v.activity !== undefined ? { ...v, activity: activityJson(v.activity) } : v)), null, 2));
      if (views.length === 0) return print("No sessions. `klyro session start worker owner/repo#123` starts one.");
      const now = (deps.clock ?? systemClock).now();
      for (const v of views) print(formatView(v, now));
    });

  session
    .command("choose <session> <option>")
    .description("Pick an option of the Claude Code menu a session shows, such as a permission prompt; only while it shows one")
    .action(async (name: string, option: string) => {
      const chosen = await (await service()).choose(name, Number(option));
      print(`Chose option ${option} in ${chosen.record.name}.`);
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

function formatView(v: SessionView, now: number): string {
  const state = v.state === "exited" && v.exitCode !== undefined ? `exited ${v.exitCode}` : v.state;
  const doing = v.activity !== undefined && v.state !== "exited" && v.state !== "gone" ? `  (${activityText(activityJson(v.activity), now)})` : "";
  return `${v.record.name}  ${state}${doing}  ${v.record.role} ${v.record.ref}  since ${v.record.startedAt}\n  ${v.record.cwd}`;
}

/** `klyro worker …`: commands only a worker session runs. */
export function registerWorkerCommands(program: Command, deps: ContextDeps, io: CommandIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const worker = program.command("worker").description("Commands a Klyro worker session runs");

  worker
    .command("ask <question...>")
    .description("Ask this worker's manager; the question goes to the track's events and the answer comes back as a message")
    .action(async (words: string[]) => {
      const { KLYRO_SESSION: session, KLYRO_ROLE: role, KLYRO_REF: ticket } = deps.env;
      if (role !== "worker" || session === undefined || session === "" || ticket === undefined || ticket === "") {
        throw new Error("`klyro worker ask` runs only inside a Klyro worker session; a manager posts a decision for the owner instead");
      }
      const question = words.join(" ").trim().slice(0, 2000);
      if (question === "") throw new Error("the question is empty");
      const track = await workerTrack(deps, session, ticket);
      const [event] = await eventBus(deps).append(track, [{ type: "worker-question", ticket, session, detail: question }]);
      await recordActivity(deps.paths.stateDir, session, { event: "worker-ask", message: question }, (deps.clock ?? systemClock).now());
      print(
        `Asked the manager of ${formatIssueRef(track)} (event ${event?.id ?? "?"}). Keep working on what does not depend on the answer, or end your turn; the answer arrives as a message in this session.`,
      );
    });

  worker
    .command("push")
    .description("Push this worker's branch to its GitHub repo over HTTPS with gh's sign-in, without repo hooks (run the checks first)")
    .option("--force-with-lease", "after a rebase: replace the remote branch only if it is where you last saw it")
    .action(async (options: { forceWithLease?: boolean }) => {
      print(await workerPush(deps, { ...(options.forceWithLease === true ? { forceWithLease: true } : {}) }));
    });

  worker
    .command("fetch")
    .description("Fetch origin's branches over HTTPS with gh's sign-in; then rebase as its own command")
    .action(async () => {
      print(await workerFetch(deps));
    });
}

/**
 * Git options for the one unsandboxed git call: no repo hooks (a worker can
 * write `.husky/`), no fsmonitor program, HTTPS only, and gh's credentials.
 */
const SAFE_GIT = [
  ...SAFE_GIT_CONFIG,
  ...SAFE_GIT_NETWORK,
  ...GH_CREDENTIALS,
];

type WorkerGitDeps = Pick<ContextDeps, "env" | "run" | "paths">;

/**
 * Checks this is a worker on a ticket branch whose origin is a github.com
 * repo, and returns what an unsandboxed git call needs: the branch, the
 * repo's HTTPS URL (from origin, never from the model), and an environment
 * without GIT_* variables (GIT_SSH_COMMAND and friends run programs).
 *
 * The worktree comes from the session's record, never the working folder,
 * and its `.git` file (which the sandboxed worker can rewrite to point at a
 * repo of its own) is checked against Klyro's clone, never followed. Every
 * call names the clone's git folder and the worktree, and checks the clone
 * again just before it runs.
 */
async function workerGit(deps: WorkerGitDeps) {
  const session = deps.env.KLYRO_SESSION;
  if (deps.env.KLYRO_ROLE !== "worker" || session === undefined || session === "") {
    throw new Error("`klyro worker push` and `fetch` run only inside a Klyro worker session");
  }
  const record = await new SessionRegistry(join(deps.paths.stateDir, "sessions.json")).get(session);
  const worktree = record?.role === "worker" ? record.worktree : undefined;
  if (worktree === undefined) throw new Error(`Klyro has no worktree on record for ${session}`);
  const trusted = await trustWorktree(deps.run, worktree.repoDir, worktree.path);
  if (typeof trusted === "string") throw new Error(`Klyro runs no git in ${worktree.path}: ${trusted}`);
  // The caller's HOME and XDG_CONFIG_HOME would name the "global" git config
  // this unsandboxed git reads; take the owner's real home from the system.
  const env = safeGitEnv({ ...process.env, ...deps.env });
  env.HOME = userInfo().homedir;
  delete env.XDG_CONFIG_HOME;
  const raw = async (args: readonly string[], timeoutMs = 30_000) => {
    const guard = await guardRepo(deps.run, worktree.repoDir, trusted.admin);
    if ("problem" in guard) throw new Error(`Klyro's clone cannot be trusted: ${guard.problem}`);
    return deps.run("git", [`--git-dir=${trusted.admin}`, `--work-tree=${worktree.path}`, ...SAFE_GIT, ...guard.args, ...args], {
      cwd: worktree.path,
      env,
      timeoutMs,
    });
  };
  const git = async (args: readonly string[]) => {
    const result = await raw(args);
    if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim()}`);
    return result.stdout.trim();
  };
  const origin = await git(["remote", "get-url", "origin"]);
  const repo = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(origin);
  if (repo === null) throw new Error(`origin is ${origin}, not a github.com repo; Klyro pushes only to GitHub`);
  const url = `https://github.com/${repo[1]}/${repo[2]}.git`;
  return { raw, git, url };
}

/**
 * `klyro worker push`: the worker's current branch to its GitHub repo over
 * HTTPS with gh's credentials. It is the only way a worker pushes: it runs
 * outside the sandbox (an excluded `klyro worker` command) with no repo
 * hooks, so run the repo's pre-push checks first as their own (sandboxed)
 * command. It never force-pushes (only `--force-with-lease`), never pushes
 * the default branch or a detached head, and pushes only to origin's repo.
 */
export async function workerPush(deps: WorkerGitDeps, options: { forceWithLease?: boolean }): Promise<string> {
  const { raw, git, url } = await workerGit(deps);
  const branch = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch === "HEAD" || branch === "") throw new Error("HEAD is detached; check out your ticket's branch first");
  const head = await raw(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  const defaultBranch = head.code === 0 ? head.stdout.trim().replace(/^origin\//, "") : "";
  if (["main", "master", defaultBranch].includes(branch)) throw new Error(`${branch} is the default branch; push your ticket's own branch and open a PR`);
  const lease = options.forceWithLease === true ? [`--force-with-lease=refs/heads/${branch}:refs/remotes/origin/${branch}`] : [];
  const result = await raw(["push", "--no-verify", ...lease, url, `refs/heads/${branch}:refs/heads/${branch}`], 10 * 60_000);
  if (result.code !== 0) throw new Error(`the push of ${branch} failed: ${result.stderr.trim() || result.stdout.trim()}`);
  // The push named a URL, not origin, so move origin/<branch> by hand; a later lease compares with it.
  await raw(["update-ref", `refs/remotes/origin/${branch}`, `refs/heads/${branch}`]);
  return `Pushed ${branch} to ${url}.${result.stderr.trim() !== "" ? `\n${result.stderr.trim()}` : ""}`;
}

/**
 * `klyro worker fetch`: origin's branches into `origin/*` over HTTPS with
 * gh's credentials, which a sandboxed `git fetch` cannot read for a private
 * repo. No hooks, no submodules, no tags. Rebase afterwards as its own
 * sandboxed command.
 */
export async function workerFetch(deps: WorkerGitDeps): Promise<string> {
  const { raw, url } = await workerGit(deps);
  const result = await raw(["fetch", "--no-tags", "--no-recurse-submodules", "--prune", url, "+refs/heads/*:refs/remotes/origin/*"], 10 * 60_000);
  if (result.code !== 0) throw new Error(`the fetch from ${url} failed: ${result.stderr.trim() || result.stdout.trim()}`);
  return `Fetched ${url} into origin/*.`;
}

/**
 * The track a worker's ticket belongs to: from the environment or the session
 * record the runner wrote, else the track whose events name the ticket.
 */
async function workerTrack(deps: ContextDeps, session: string, ticket: string): Promise<IssueRef> {
  const record = await new SessionRegistry(join(deps.paths.stateDir, "sessions.json")).get(session).catch(() => undefined);
  const named = deps.env.KLYRO_TRACK ?? record?.track;
  if (named !== undefined && named !== "") return parseIssueRef(named);
  const wanted = formatIssueRef(parseIssueRef(ticket)).toLowerCase();
  const bus = eventBus(deps);
  for (const entry of await trackRegistry(deps.paths).list()) {
    const events = await bus.read(entry.ref).catch(() => []);
    if (events.some((e) => e.ticket?.toLowerCase() === wanted)) return entry.ref;
  }
  throw new Error(`no track here names ${ticket}; ask the owner to start this worker through the runner`);
}
