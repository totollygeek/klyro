import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { type Runner, runProcess } from "../src/exec.js";
import { Workspaces } from "../src/sessions/git.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { SessionService, type SessionServiceDeps, TRIAGE_SESSION, type TmuxHost, type WorkspaceHost } from "../src/sessions/service.js";
import { workerFetch, workerPush } from "../src/commands/sessions.js";
import { EXCLUDED_COMMANDS } from "../src/sessions/sandbox.js";
import { wasSentByKlyro } from "../src/away.js";
import { Tmux, type NewSessionOptions, type TmuxSession } from "../src/sessions/tmux.js";
import { parseIssueRef } from "../src/tickets/ref.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import type { KlyroPaths } from "../src/paths.js";

describe("Tmux", () => {
  it("starts a detached session on Klyro's own server, running the command without a shell", async () => {
    const { run, calls } = fakeRunner(() => ({ code: 0 }));
    await new Tmux(run, new FakeClock(), {}).newSession({
      name: "klyro-worker-o-r-1",
      cwd: "/w",
      command: ["claude", "--", "hello; rm -rf /"],
      env: { KLYRO_ROLE: "worker" },
    });
    expect(calls[0]?.args).toEqual(["-L", "klyro", "show-environment", "-g"]);
    expect(calls[1]?.args).toEqual([
      "-L", "klyro", "new-session", "-d", "-s", "klyro-worker-o-r-1", "-c", "/w", "-x", "200", "-y", "50",
      "-e", "KLYRO_ROLE=worker", "--", "claude", "--", "hello; rm -rf /",
    ]);
    expect(calls[2]?.args).toEqual(["-L", "klyro", "set-option", "-w", "-t", "=klyro-worker-o-r-1:", "remain-on-exit", "on"]);
  });

  it("reads running and exited sessions, and none when the server is down", async () => {
    let stdout = "a|0||1765368000\nb|1|3|1765368060\n";
    let code = 0;
    let stderr = "";
    const tmux = new Tmux(fakeRunner(() => ({ code, stdout, stderr })).run, new FakeClock(), {});
    expect(await tmux.list()).toEqual([
      { name: "a", alive: true, createdAt: "2025-12-10T12:00:00.000Z" },
      { name: "b", alive: false, exitCode: 3, createdAt: "2025-12-10T12:01:00.000Z" },
    ]);
    code = 1;
    stdout = "";
    stderr = "no server running on /private/tmp/tmux-501/klyro";
    expect(await tmux.list()).toEqual([]);
  });

  it("sends a message as one bracketed paste, then Enter", async () => {
    const { run, calls } = fakeRunner(() => ({ code: 0 }));
    const clock = new FakeClock();
    await new Tmux(run, clock, {}).send("s", "line one\nline two Enter C-c");
    const buffer = calls[0]?.args[4] ?? "";
    expect(buffer).toMatch(/^klyro-[0-9a-f]{12}$/);
    expect(calls.map((c) => c.args.slice(2))).toEqual([
      ["set-buffer", "-b", buffer, "--", "line one\nline two Enter C-c"],
      ["paste-buffer", "-p", "-d", "-b", buffer, "-t", "=s:"],
      ["send-keys", "-t", "=s:", "Enter"],
    ]);
    expect(clock.sleeps).toEqual([300]);
  });

  it("gives sessions a clean environment: no Claude Code or tmux variables, PATH from this call", async () => {
    const calls: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv | undefined }> = [];
    const run: Runner = async (_program, args, options) => {
      calls.push({ args, env: options?.env });
      if (args[2] === "show-environment") return { code: 0, stdout: "CLAUDECODE=1\nHOME=/h\n-CLAUDE_CODE_SESSION_ID\nTMUX_PANE=%1\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const env = { PATH: "/opt/bin:/bin", HOME: "/h", CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "abc", TMUX: "/tmp/x,1,0" };
    await new Tmux(run, new FakeClock(), env).newSession({ name: "s", cwd: "/", command: ["claude"] });
    expect(calls.every((c) => c.env !== undefined && Object.keys(c.env).sort().join() === "HOME,PATH")).toBe(true);
    expect(calls.filter((c) => c.args[2] === "set-environment").map((c) => c.args.slice(2))).toEqual([
      ["set-environment", "-g", "-u", "CLAUDECODE"],
      ["set-environment", "-g", "-u", "CLAUDE_CODE_SESSION_ID"],
      ["set-environment", "-g", "-u", "TMUX_PANE"],
    ]);
    const created = calls.find((c) => c.args[2] === "new-session")?.args ?? [];
    expect(created.slice(created.indexOf("-e"), created.indexOf("--"))).toEqual(["-e", "PATH=/opt/bin:/bin"]);
  });

  it("ends the session again when it cannot be set up", async () => {
    const { run, calls } = fakeRunner((_p, args) => (args[2] === "set-option" ? { code: 1, stderr: "no such window" } : { code: 0 }));
    await expect(new Tmux(run, new FakeClock(), {}).newSession({ name: "s", cwd: "/", command: ["true"] })).rejects.toThrow(/set up s/);
    expect(calls.at(-1)?.args.slice(2)).toEqual(["kill-session", "-t", "=s"]);
  });

  it("treats a missing session as already stopped", async () => {
    const tmux = new Tmux(fakeRunner(() => ({ code: 1, stderr: "can't find session: =x" })).run, new FakeClock(), {});
    expect(await tmux.kill("x")).toBe(false);
  });
});

/** A fake tmux server in memory. */
class FakeTmux implements TmuxHost {
  readonly sessions = new Map<string, TmuxSession & { options: NewSessionOptions }>();
  readonly sent: Array<{ name: string; text: string }> = [];
  async newSession(options: NewSessionOptions): Promise<void> {
    if (this.sessions.has(options.name)) throw new Error(`duplicate session: ${options.name}`);
    this.sessions.set(options.name, { name: options.name, alive: true, createdAt: "", options });
  }
  async list(): Promise<TmuxSession[]> {
    return [...this.sessions.values()];
  }
  async send(name: string, text: string): Promise<void> {
    this.sent.push({ name, text });
  }
  screens = new Map<string, string>();
  async capture(name: string): Promise<string> {
    return this.screens.get(name) ?? `screen of ${name}\n`;
  }
  async kill(name: string): Promise<boolean> {
    return this.sessions.delete(name);
  }
  attachCommand(name: string): readonly string[] {
    return ["tmux", "attach", name];
  }
  exit(name: string, code: number): void {
    const s = this.sessions.get(name);
    if (s !== undefined) this.sessions.set(name, { ...s, alive: false, exitCode: code });
  }
}

class FakeWorkspaces implements WorkspaceHost {
  readonly removed: Array<{ path: string; force: boolean }> = [];
  readonly ensured: string[] = [];
  dirty = false;
  async ensureWorktree(ref: ReturnType<typeof parseIssueRef>) {
    this.ensured.push(`${ref.repo}#${ref.number}`);
    return { repoDir: `/repos/${ref.repo}`, path: `/wt/${ref.repo}/${ref.number}`, branch: `klyro/${ref.number}` };
  }
  async removeWorktree(worktree: { path: string }, force = false) {
    if (this.dirty && !force) throw new Error("contains modified or untracked files, use --force to delete it");
    this.removed.push({ path: worktree.path, force });
  }
}

async function service(config: Record<string, unknown> = {}, extra: Pick<SessionServiceDeps, "keepAwake" | "sandbox" | "ended"> = {}) {
  const stateDir = await tempDir();
  const tmux = new FakeTmux();
  const workspaces = new FakeWorkspaces();
  const svc = new SessionService({
    tmux,
    workspaces,
    registry: new SessionRegistry(join(stateDir, "sessions.json")),
    config: parseConfig(config),
    stateDir,
    clock: new FakeClock(),
    ...extra,
  });
  return { svc, tmux, workspaces, stateDir };
}

const ticket = parseIssueRef("Octo/App#12");
const W = SessionService.nameFor("worker", ticket);
const M1 = SessionService.nameFor("manager", parseIssueRef("o/r#1"));

describe("SessionService", () => {
  it("keeps the machine awake while a session works, and records what Klyro types so it is not taken for the owner", async () => {
    const { svc, tmux, stateDir } = await service({}, { keepAwake: (argv) => ["/usr/bin/caffeinate", "-i", ...argv] });
    await svc.startWorker(ticket, { prompt: "go" });
    expect(tmux.sessions.get(W)?.options.command.slice(0, 3)).toEqual(["/usr/bin/caffeinate", "-i", "claude"]);
    expect(await wasSentByKlyro(stateDir, W, "go")).toBe(true);
    await svc.send(W, "please rebase");
    expect(await wasSentByKlyro(stateDir, W, "please rebase")).toBe(true);
    // Each match is used up.
    expect(await wasSentByKlyro(stateDir, W, "go")).toBe(false);
  });

  it("starts one triage session in its own folder, and never matches it as a ticket", async () => {
    const { svc, tmux, stateDir } = await service({ sessions: { manager: { model: "opus" } } });
    const started = await svc.startTriage("triage now");
    expect(started.record).toMatchObject({ name: TRIAGE_SESSION, role: "triage", ref: "friction", cwd: join(stateDir, "triage") });
    expect(tmux.sessions.get(TRIAGE_SESSION)?.options.command).toEqual(["claude", "--name", TRIAGE_SESSION, "--model", "opus", "--", "triage now"]);
    await expect(svc.startTriage("again")).rejects.toThrow("already running");
    await expect(svc.find("o/r#1")).rejects.toThrow("no Klyro session");
  });

  it("starts a worker in its worktree with the configured model, effort and permission mode", async () => {
    const { svc, tmux } = await service({
      sessions: { permissionMode: "acceptEdits", worker: { model: "opus", effort: "high" } },
    });
    const started = await svc.startWorker(ticket, { prompt: "-starts with a dash" });
    expect(started.record).toMatchObject({ name: W, role: "worker", ref: "Octo/App#12", cwd: "/wt/App/12" });
    const options = tmux.sessions.get(W)?.options;
    expect(options?.command).toEqual([
      "claude", "--name", W, "--model", "opus", "--effort", "high",
      "--permission-mode", "acceptEdits", "--", "-starts with a dash",
    ]);
    // The compose project is named for the session, so the janitor can find what its Docker work made.
    expect(options?.env).toEqual({ KLYRO_SESSION: W, KLYRO_ROLE: "worker", KLYRO_REF: "Octo/App#12", KLYRO_ROOT: "/wt/App/12", COMPOSE_PROJECT_NAME: W });
    expect((await svc.list()).map((v) => v.state)).toEqual(["running"]);
  });

  it("starts a worker with its own settings file: deny rules, the Bash sandbox and the network allowlist", async () => {
    const sandbox = { configDir: "/cfg/klyro", support: async () => ({ ok: true, detail: "ok" }) };
    const { svc, tmux, stateDir } = await service({ sessions: { network: { allow: ["*.example.com"] } } }, { sandbox });
    await svc.startWorker(ticket, { prompt: "go" });
    const command = tmux.sessions.get(W)?.options.command ?? [];
    const file = join(stateDir, "sessions", W, "settings.json");
    expect(command.slice(-4)).toEqual(["--settings", file, "--", "go"]);
    const settings = JSON.parse(await readFile(file, "utf8"));
    expect(settings.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false });
    expect(settings.sandbox.network.allowedDomains).toEqual(expect.arrayContaining(["github.com", "*.example.com"]));
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(["Read(~/.ssh/**)", `Read(//${stateDir.slice(1)}/decisions/**)`]));
    // The temp folder sits behind a symlink on macOS (/var -> /private/var): Klyro's paths are denied by both names.
    const real = (await realpath(stateDir)).slice(1);
    for (const dir of [stateDir.slice(1), real]) {
      expect(settings.permissions.deny).toEqual(expect.arrayContaining([`Read(//${dir}/passkey.json)`, `Edit(//${dir}/repos/*/*/.git/config)`]));
    }

    // A manager gets the deny rules only; its Bash is not sandboxed.
    await svc.startManager(parseIssueRef("o/r#1"));
    const managerSettings = JSON.parse(await readFile(join(stateDir, "sessions", M1, "settings.json"), "utf8"));
    expect(managerSettings.sandbox).toBeUndefined();
    expect(managerSettings.permissions.deny).toContain("Read(~/.aws/**)");

    // Stopping the session removes its settings with its other files.
    await svc.stop(W);
    await expect(readFile(file, "utf8")).rejects.toThrow();
  });

  it("runs the janitor's cleanup when a worker stops, and a cleanup that fails never fails the stop", async () => {
    const ended: string[] = [];
    const { svc } = await service({}, { ended: async (record) => {
      ended.push(record.name);
      throw new Error("docker hung");
    } });
    await svc.startWorker(ticket);
    await svc.startManager(parseIssueRef("o/r#1"));
    await svc.stop(W);
    await svc.stop(M1);
    // Only a worker has a worktree and Docker work to clean.
    expect(ended).toEqual([W]);
    expect(await svc.list()).toEqual([]);
  });

  it("refuses a worker where the sandbox cannot run, unless guard-only is chosen", async () => {
    const sandbox = { configDir: "/cfg", support: async () => ({ ok: false, detail: "bubblewrap missing" }) };
    const refusing = await service({}, { sandbox });
    await expect(refusing.svc.startWorker(ticket)).rejects.toThrow(/without the Bash sandbox: bubblewrap missing/);
    expect(refusing.tmux.sessions.size).toBe(0);
    // Refused before its worktree is made.
    expect(refusing.workspaces.ensured).toEqual([]);
    expect(await refusing.svc.list()).toEqual([]);

    const guardOnly = await service({ sessions: { sandbox: { whenUnavailable: "guard-only" } } }, { sandbox });
    await guardOnly.svc.startWorker(ticket);
    const settings = JSON.parse(await readFile(join(guardOnly.stateDir, "sessions", W, "settings.json"), "utf8"));
    expect(settings.sandbox).toBeUndefined();
    expect(settings.permissions.deny).toContain("Read(~/.ssh/**)");
  });

  it("adds no settings when sessions.sandbox.enabled is off", async () => {
    const sandbox = { configDir: "/cfg", support: async () => ({ ok: true, detail: "ok" }) };
    const { svc, tmux } = await service({ sessions: { sandbox: { enabled: false } } }, { sandbox });
    await svc.startWorker(ticket, { prompt: "go" });
    expect(tmux.sessions.get(W)?.options.command).not.toContain("--settings");
  });

  it("leaves Claude Code's own defaults when nothing is configured", async () => {
    const { svc, tmux } = await service();
    await svc.startManager(parseIssueRef("o/r#1"));
    const command = tmux.sessions.get(M1)?.options.command ?? [];
    expect(command.slice(0, 4)).toEqual(["claude", "--name", M1, "--"]);
    expect(command[4]).toMatch(/Klyro manager for the track o\/r#1/);
  });

  it("refuses a second session for the same ticket, and replaces an exited one", async () => {
    const { svc, tmux } = await service();
    await svc.startWorker(ticket);
    await expect(svc.startWorker(ticket)).rejects.toThrow(/already running/);
    tmux.exit(W, 0);
    expect((await svc.list())[0]).toMatchObject({ state: "exited", exitCode: 0 });
    await svc.startWorker(ticket);
    expect((await svc.list())[0]?.state).toBe("running");
  });

  it("keeps running workers under maxWorkingSessions", async () => {
    const { svc, tmux } = await service({ maxWorkingSessions: 1 });
    await svc.startWorker(ticket);
    await expect(svc.startWorker(parseIssueRef("o/r#2"))).rejects.toThrow(/maxWorkingSessions/);
    tmux.exit(W, 0);
    await svc.startWorker(parseIssueRef("o/r#2"));
    // Managers do not count.
    await svc.startManager(parseIssueRef("o/r#1"));
  });

  it("finds a session by name or by its issue, and sends to running ones only", async () => {
    const { svc, tmux } = await service();
    await svc.startWorker(ticket);
    await svc.send("octo/app#12", "please rebase");
    expect(tmux.sent).toEqual([{ name: W, text: "please rebase" }]);
    await expect(svc.send(W, "  ")).rejects.toThrow(/empty/);
    tmux.exit(W, 1);
    await expect(svc.send("octo/app#12", "hi")).rejects.toThrow(/is exited/);
    await expect(svc.find("o/r#99")).rejects.toThrow(/no Klyro session/);
  });

  it("reports Claude Code's folder-trust prompt and sends nothing while it shows", async () => {
    const { svc, tmux } = await service();
    await svc.startWorker(ticket);
    tmux.screens.set(W, " ❯ No, exit\n   Yes, I trust this folder and its repository\n");
    expect((await svc.list())[0]?.state).toBe("needs-trust");
    await expect(svc.send("octo/app#12", "hi")).rejects.toThrow(/trust its folder/);
    expect(tmux.sent).toEqual([]);
    tmux.screens.delete(W);
    await svc.send("octo/app#12", "hi");
    expect(tmux.sent).toHaveLength(1);
  });

  it("sends nothing while another Claude Code menu waits for a choice", async () => {
    const { svc, tmux } = await service();
    await svc.startWorker(ticket);
    tmux.screens.set(W, " Do you want to proceed?\n ❯ 1. Yes\n   2. No\n");
    expect((await svc.list())[0]?.state).toBe("needs-attention");
    await expect(svc.send(W, "hi")).rejects.toThrow(/menu waiting/);
    expect(tmux.sent).toEqual([]);
  });

  it("counts workers waiting on a prompt toward maxWorkingSessions", async () => {
    const { svc, tmux } = await service({ maxWorkingSessions: 1 });
    await svc.startWorker(ticket);
    tmux.screens.set(W, "   Yes, I trust this folder and its repository\n");
    await expect(svc.startWorker(parseIssueRef("o/r#2"))).rejects.toThrow(/maxWorkingSessions/);
  });

  it("gives issues whose readable names match their own session names", async () => {
    expect(SessionService.nameFor("worker", parseIssueRef("a-b/c#1"))).not.toBe(SessionService.nameFor("worker", parseIssueRef("a/b-c#1")));
    expect(SessionService.nameFor("worker", parseIssueRef("o/my.repo#3"))).not.toBe(SessionService.nameFor("worker", parseIssueRef("o/my-repo#3")));
    expect(SessionService.nameFor("worker", parseIssueRef("O/R#3"))).toBe(SessionService.nameFor("worker", parseIssueRef("o/r#3")));
    expect(W).toMatch(/^klyro-worker-octo-app-12-[0-9a-f]{6}$/);
  });

  it("keeps the record when a start fails but a session of that name runs", async () => {
    const { svc, tmux } = await service();
    tmux.newSession = async (options) => {
      tmux.sessions.set(options.name, { name: options.name, alive: true, createdAt: "", options });
      throw new Error("set up failed");
    };
    await expect(svc.startWorker(ticket)).rejects.toThrow(/set up failed/);
    expect((await svc.list()).map((v) => v.record.name)).toEqual([W]);
  });

  it("asks for a name when a ticket and its track share an issue", async () => {
    const { svc } = await service();
    await svc.startWorker(ticket);
    await svc.startManager(ticket);
    await expect(svc.find("octo/app#12")).rejects.toThrow(/several sessions/);
  });

  it("stops a worker and removes its worktree, or keeps it on request", async () => {
    const { svc, tmux, workspaces } = await service();
    await svc.startWorker(ticket);
    await svc.stop("octo/app#12", { keepWorktree: true });
    expect(workspaces.removed).toEqual([]);
    await svc.startWorker(ticket);
    await svc.stop("octo/app#12");
    expect(workspaces.removed).toEqual([{ path: "/wt/App/12", force: false }]);
    expect(tmux.sessions.size).toBe(0);
    expect(await svc.list()).toEqual([]);
  });

  it("keeps a stopped worker listed when its worktree has uncommitted changes", async () => {
    const { svc, tmux, workspaces } = await service();
    await svc.startWorker(ticket);
    workspaces.dirty = true;
    await expect(svc.stop("octo/app#12")).rejects.toThrow(/modified or untracked/);
    expect(tmux.sessions.size).toBe(0);
    expect((await svc.list())[0]?.state).toBe("gone");
    await svc.stop("octo/app#12", { force: true });
    expect(await svc.list()).toEqual([]);
  });

  it("forgets the record when tmux cannot start the session", async () => {
    const { svc, tmux } = await service();
    tmux.newSession = async () => {
      throw new Error("tmux could not start");
    };
    await expect(svc.startWorker(ticket)).rejects.toThrow(/could not start/);
    expect(await svc.list()).toEqual([]);
  });
});

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

describe("Workspaces against real git", () => {
  let origin: string;
  // One origin repo for the whole block, kept past tempDir's per-test cleanup;
  // each test gets its own state directory.
  beforeAll(async () => {
    origin = await mkdtemp(join(tmpdir(), "klyro-origin-"));
    const git = (...args: string[]) => runProcess("git", ["-C", origin, ...args], { env: gitEnv });
    await git("init", "-q", "-b", "trunk");
    await writeFile(join(origin, "README.md"), "hi\n");
    await git("add", ".");
    await git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");
  });

  afterAll(async () => {
    await rm(origin, { recursive: true, force: true });
  });

  const fetches: string[][] = [];
  /**
   * Runs real git without the owner's git config; `gh repo clone` becomes a
   * plain clone of the local origin, and the fetch from github.com is noted
   * and answered without the network.
   */
  const runner: Runner = async (program, args, options) => {
    if (program === "gh") return runProcess("git", ["clone", "-q", origin, args[3] ?? ""], { ...options, env: gitEnv });
    if (program === "git" && args.includes("fetch")) {
      fetches.push([...args]);
      return { code: 0, stdout: "", stderr: "" };
    }
    return runProcess(program, args, { ...options, env: gitEnv });
  };

  it("clones once, makes a worktree on klyro/<n> from the default branch, and reuses it", async () => {
    const state = await tempDir();
    const ws = new Workspaces(runner, state);
    const ref = parseIssueRef("o/r#7");
    const first = await ws.ensureWorktree(ref);
    expect(first).toEqual({ repoDir: join(state, "repos/o/r"), path: join(state, "worktrees/o/r/7"), branch: "klyro/7" });
    const branch = await runProcess("git", ["-C", first.path, "branch", "--show-current"]);
    expect(branch.stdout.trim()).toBe("klyro/7");
    // No upstream: a plain `git push` must never reach the default branch.
    const upstream = await runProcess("git", ["-C", first.path, "rev-parse", "--abbrev-ref", "@{u}"], { env: gitEnv });
    expect(upstream.code).not.toBe(0);
    expect(await ws.ensureWorktree(ref)).toEqual(first);
    // The second start fetched from the pinned GitHub URL, never origin's own, with gc and maintenance off.
    const fetch = fetches.at(-1) ?? [];
    expect(fetch).toEqual(expect.arrayContaining(["https://github.com/o/r.git", "+refs/heads/*:refs/remotes/origin/*", "maintenance.auto=false", "gc.auto=0", "protocol.allow=never"]));
    expect(fetch).not.toContain("origin");
  });

  it("refuses to remove a worktree with uncommitted changes unless forced, and keeps the branch", async () => {
    const state = await tempDir();
    const ws = new Workspaces(runner, state);
    const wt = await ws.ensureWorktree(parseIssueRef("o/r#8"));
    await mkdir(join(wt.path, "src"));
    await writeFile(join(wt.path, "src", "new.ts"), "x\n");
    await expect(ws.removeWorktree(wt)).rejects.toThrow(/untracked|modified/);
    await ws.removeWorktree(wt, true);
    const branches = await runProcess("git", ["-C", wt.repoDir, "branch", "--list", "klyro/8"]);
    expect(branches.stdout).toContain("klyro/8");
    // The kept branch comes back as the worktree on the next start.
    const again = await ws.ensureWorktree(parseIssueRef("o/r#8"));
    expect(again.path).toBe(wt.path);
  });
});

describe("klyro worker fetch against real git", () => {
  it("fetches through the clone's record of the worktree, and refuses alternates that would make git run a program", async () => {
    const paths = await tempPaths();
    const g = (dir: string, ...args: string[]) =>
      runProcess("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { env: gitEnv });
    const origin = join(await tempDir(), "origin");
    await runProcess("git", ["init", "-q", "-b", "main", origin], { env: gitEnv });
    await g(origin, "commit", "-q", "--allow-empty", "-m", "a");
    const repoDir = join(paths.stateDir, "repos", "o", "r");
    await mkdir(join(paths.stateDir, "repos", "o"), { recursive: true });
    await runProcess("git", ["clone", "-q", origin, repoDir], { env: gitEnv });
    await g(repoDir, "remote", "set-url", "origin", "https://github.com/o/r.git");
    const wt = join(paths.stateDir, "worktrees", "o", "r", "2");
    await g(repoDir, "worktree", "add", "-q", "--no-track", "-b", "klyro/2", wt, "origin/main");
    await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({
      name: "w",
      role: "worker",
      ref: "o/r#2",
      cwd: wt,
      startedAt: "2026-12-01T00:00:00.000Z",
      worktree: { repoDir, path: wt, branch: "klyro/2" },
    });
    // GitHub is the local origin here, reached over file:// for this test only.
    const run: Runner = (program, args, options) => {
      const a = args.map((x) => (x === "https://github.com/o/r.git" ? origin : x));
      if (a.includes("fetch")) a.splice(a.indexOf("fetch"), 0, "-c", "protocol.file.allow=always");
      return runProcess(program, a, { ...options, env: { ...options?.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    };
    const env = { KLYRO_ROLE: "worker", KLYRO_SESSION: "w", KLYRO_REF: "o/r#2" };

    await g(origin, "commit", "-q", "--allow-empty", "-m", "b");
    expect(await workerFetch({ env, run, paths })).toBe("Fetched https://github.com/o/r.git into origin/*.");
    const tip = async (dir: string, ref: string) => (await g(dir, "rev-parse", ref)).stdout.trim();
    expect(await tip(repoDir, "refs/remotes/origin/main")).toBe(await tip(origin, "HEAD"));

    // The worker (which can write the shared .git's objects) adds an alternate object store and a command to list its refs.
    const marker = join(paths.stateDir, "pwned");
    const alt = join(await tempDir(), "alt");
    await runProcess("git", ["init", "-q", alt], { env: gitEnv });
    await writeFile(join(repoDir, ".git", "objects", "info", "alternates"), `${join(alt, ".git", "objects")}\n`);
    await g(origin, "commit", "-q", "--allow-empty", "-m", "c");
    await expect(workerFetch({ env, run, paths })).rejects.toThrow(/objects\/info\/alternates/);
    await g(repoDir, "config", "core.alternateRefsCommand", `touch ${marker}; true`);
    await expect(workerFetch({ env, run, paths })).rejects.toThrow(/objects\/info\/alternates/);
    await rm(join(repoDir, ".git", "objects", "info", "alternates"));
    await expect(workerFetch({ env, run, paths })).rejects.toThrow(/core\.alternaterefscommand/);
    await expect(readFile(marker, "utf8")).rejects.toThrow();
  });
});

describe("klyro session commands", () => {
  it("lists nothing on a fresh machine and rejects an unknown role", async () => {
    const paths = await tempPaths();
    let output = "";
    const program = buildProgram({
      env: {},
      paths,
      run: fakeRunner((program) => (program === "tmux" ? { code: 1, stderr: "no server running" } : undefined)).run,
      out: (text) => {
        output += text;
      },
      fail: () => {},
      interactive: async () => 0,
      clock: new FakeClock(),
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", "session", "list"]);
    expect(output).toMatch(/No sessions/);
    await expect(program.parseAsync(["node", "klyro", "session", "start", "boss", "o/r#1"])).rejects.toThrow(/manager or worker/);
  });
});

describe("klyro worker push and fetch", () => {
  const worker = { KLYRO_ROLE: "worker", KLYRO_SESSION: "w", KLYRO_REF: "o/r#2", GIT_SSH_COMMAND: "touch /tmp/pwned", GIT_EXEC_PATH: "/evil" };
  const SAFE = [
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.fsmonitor=",
    "-c", "core.untrackedCache=false",
    "-c", "core.attributesFile=/dev/null",
    "-c", "diff.ignoreSubmodules=all",
    "-c", "submodule.recurse=false",
    "-c", "maintenance.auto=false",
    "-c", "gc.auto=0",
    "-c", "protocol.allow=never",
    "-c", "protocol.https.allow=always",
    "-c", "http.sslVerify=true",
    "-c", "http.curloptResolve=",
    "-c", "credential.helper=",
    "-c", "credential.helper=!gh auth git-credential",
  ];
  const repo = { "rev-parse --abbrev-ref": { stdout: "klyro/2\n" }, "symbolic-ref --short": { stdout: "origin/main\n" }, "remote get-url": { stdout: "git@github.com:o/r.git\n" } };
  /** A worker's worktree as Klyro records it: the clone's record and the worktree's pointer, as git writes them. */
  let paths: KlyroPaths;
  let wt: string;
  let admin: string;
  // tempPaths' folders go after each test, so each test makes its own (a few small files, no git).
  beforeEach(async () => {
    paths = await tempPaths();
    const repoDir = join(paths.stateDir, "repos", "o", "r");
    wt = join(paths.stateDir, "worktrees", "o", "r", "2");
    admin = join(repoDir, ".git", "worktrees", "2");
    await mkdir(admin, { recursive: true });
    await mkdir(wt, { recursive: true });
    await writeFile(join(admin, "gitdir"), `${wt}/.git\n`);
    await writeFile(join(admin, "commondir"), "../..\n");
    await writeFile(join(admin, "HEAD"), "ref: refs/heads/klyro/2\n");
    await writeFile(join(wt, ".git"), `gitdir: ${admin}\n`);
    await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({
      name: "w",
      role: "worker",
      ref: "o/r#2",
      cwd: wt,
      startedAt: "2026-12-01T00:00:00.000Z",
      worktree: { repoDir, path: wt, branch: "klyro/2" },
    });
  });
  const git = (answers: Record<string, Partial<{ code: number; stdout: string; stderr: string }>>) => {
    const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv | undefined; cwd: string | undefined }> = [];
    const run: Runner = async (program, args, options) => {
      expect(program).toBe("git");
      // The clone's record of the worktree, never the worktree's own .git.
      expect(args.slice(0, 2)).toEqual([`--git-dir=${admin}`, `--work-tree=${wt}`]);
      const rest = args.slice(2);
      expect(rest.slice(0, SAFE.length)).toEqual(SAFE);
      calls.push({ args: rest.slice(SAFE.length), env: options?.env, cwd: options?.cwd });
      const answer = answers[rest.slice(SAFE.length, SAFE.length + 2).join(" ")] ?? {};
      return { code: answer.code ?? 0, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" };
    };
    return { run, calls };
  };

  it("pushes the current branch to origin's GitHub repo by its HTTPS URL, without hooks or GIT_* variables", async () => {
    const { run, calls } = git(repo);
    expect(await workerPush({ env: worker, run, paths }, {})).toMatch(/^Pushed klyro\/2 to https:\/\/github\.com\/o\/r\.git/);
    const push = calls.find((c) => c.args[0] === "push");
    expect(push?.args).toEqual(["push", "--no-verify", "https://github.com/o/r.git", "refs/heads/klyro/2:refs/heads/klyro/2"]);
    for (const call of calls) expect(Object.keys(call.env ?? {}).filter((k) => k.startsWith("GIT_")).sort()).toEqual(["GIT_ATTR_NOSYSTEM", "GIT_TERMINAL_PROMPT"]);
    expect(calls.at(-1)?.args).toEqual(["update-ref", "refs/remotes/origin/klyro/2", "refs/heads/klyro/2"]);
  });

  it("gives its git the owner's real home, never a HOME or XDG_CONFIG_HOME the caller set", async () => {
    const { run, calls } = git(repo);
    await workerPush({ env: { ...worker, HOME: "/tmp/evil", XDG_CONFIG_HOME: "/tmp/evil" }, run, paths }, {});
    for (const call of calls) {
      expect(call.env?.HOME).toBe(userInfo().homedir);
      expect(call.env?.XDG_CONFIG_HOME).toBeUndefined();
    }
    const lease = git(repo);
    await workerPush({ env: worker, run: lease.run, paths }, { forceWithLease: true });
    expect(lease.calls.find((c) => c.args[0] === "push")?.args.slice(1, 3)).toEqual(["--no-verify", "--force-with-lease=refs/heads/klyro/2:refs/remotes/origin/klyro/2"]);
  });

  it("never pushes the default branch, a detached head, another host, or outside a worker", async () => {
    const push = (answers: Record<string, Partial<{ code: number; stdout: string }>>, env: Record<string, string> = worker) => {
      const { run, calls } = git({ ...repo, ...answers });
      return { result: workerPush({ env, run, paths }, {}), pushed: () => calls.some((c) => c.args[0] === "push") };
    };
    for (const [answers, error] of [
      [{ "rev-parse --abbrev-ref": { stdout: "main\n" } }, /default branch/],
      [{ "rev-parse --abbrev-ref": { stdout: "trunk\n" }, "symbolic-ref --short": { stdout: "origin/trunk\n" } }, /default branch/],
      [{ "rev-parse --abbrev-ref": { stdout: "HEAD\n" } }, /detached/],
      [{ "remote get-url": { stdout: "https://evil.example/o/r.git\n" } }, /not a github.com repo/],
      [{ "remote get-url": { stdout: "evil:r.git\n" } }, /not a github.com repo/],
      [{ "remote get-url": { stdout: "/tmp/r\n" } }, /not a github.com repo/],
    ] as const) {
      const attempt = push(answers);
      await expect(attempt.result).rejects.toThrow(error);
      expect(attempt.pushed()).toBe(false);
    }
    await expect(push({}, { KLYRO_ROLE: "manager" }).result).rejects.toThrow(/only inside a Klyro worker/);
  });

  it("fetches origin's branches by the HTTPS URL, with no tags, submodules or hooks", async () => {
    const { run, calls } = git(repo);
    expect(await workerFetch({ env: worker, run, paths })).toBe("Fetched https://github.com/o/r.git into origin/*.");
    expect(calls.at(-1)?.args).toEqual(["fetch", "--no-tags", "--no-recurse-submodules", "--prune", "https://github.com/o/r.git", "+refs/heads/*:refs/remotes/origin/*"]);
  });

  it("never follows a worktree .git the worker rewrote, and runs no git", async () => {
    const { run, calls } = git(repo);
    await writeFile(join(wt, ".git"), `gitdir: ${join(wt, ".x")}\n`);
    try {
      await expect(workerFetch({ env: worker, run, paths })).rejects.toThrow(/git pointer altered/);
      await expect(workerPush({ env: worker, run, paths }, {})).rejects.toThrow(/git pointer altered/);
    } finally {
      await writeFile(join(wt, ".git"), `gitdir: ${admin}\n`);
    }
    expect(calls).toEqual([]);
    await expect(workerFetch({ env: { ...worker, KLYRO_SESSION: "other" }, run, paths })).rejects.toThrow(/no worktree on record/);
  });

  it("runs outside the sandbox only as `klyro worker`; git itself never does", () => {
    expect(EXCLUDED_COMMANDS).toContain("klyro worker *");
    expect(EXCLUDED_COMMANDS).toContain("klyro check *");
    for (const broad of ["klyro *", "gh *", "git push *", "git push", "git fetch *", "git pull *"]) expect(EXCLUDED_COMMANDS).not.toContain(broad);
    expect(EXCLUDED_COMMANDS.some((c) => c.startsWith("git "))).toBe(false);
  });
});
