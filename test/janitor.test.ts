import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sentFile } from "../src/away.js";
import { parseConfig } from "../src/config.js";
import type { NewEvent } from "../src/events/bus.js";
import { type Runner, runProcess } from "../src/exec.js";
import { DANGLING_AFTER_MS } from "../src/janitor/docker.js";
import { cleanEndedSession, formatBytes, Janitor, type JanitorDeps, readJanitorState } from "../src/janitor/janitor.js";
import { emptyState } from "../src/pipeline/state.js";
import { SessionRegistry, type SessionRecord } from "../src/sessions/registry.js";
import { SessionService, type SessionState, type SessionView } from "../src/sessions/service.js";
import { type IssueRef, parseIssueRef } from "../src/tickets/ref.js";
import { FakeClock, tempDir } from "./helpers.js";

const DAY = 24 * 60 * 60_000;
const name = (ref: string) => SessionService.nameFor("worker", parseIssueRef(ref));

interface Tree {
  dirty?: number;
  head: string;
  /** Commits not on any remote branch. */
  unpushed?: number;
}

/**
 * A fake machine for the janitor: git answers from `trees` and `branches`,
 * docker from `docker`, du gives each folder 1 MB. Removals are recorded and
 * a removed worktree's folder is deleted, as git would.
 */
class World {
  readonly calls: string[][] = [];
  readonly trees = new Map<string, Tree>();
  /** `klyro/<n>` branches of o/r, with their tips. */
  readonly branches = new Map<string, string>();
  /** Commit pairs `a..b` where a is an ancestor of b. */
  readonly ancestors = new Set<string>();
  docker: "absent" | "down" | { containers: unknown[]; networks: unknown[]; volumes: unknown[]; images: unknown[] } = "absent";
  readonly removed: string[] = [];
  onCall: ((args: readonly string[]) => void) | undefined;

  constructor(readonly stateDir: string) {}

  get repo(): string {
    return join(this.stateDir, "repos", "o", "r");
  }

  wt(n: number): string {
    return join(this.stateDir, "worktrees", "o", "r", String(n));
  }

  async addWorktree(n: number, tree: Tree): Promise<void> {
    await mkdir(this.wt(n), { recursive: true });
    this.trees.set(this.wt(n), tree);
    this.branches.set(`klyro/${n}`, tree.head);
  }

  readonly run: Runner = async (program, args) => {
    this.calls.push([program, ...args]);
    this.onCall?.(args);
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    if (program === "du") return ok(args.slice(1).map((p) => `1000\t${p}`).join("\n"));
    if (program === "docker") return this.dockerCall(args);
    if (program !== "git") return { code: 127, stdout: "", stderr: `${program}: not found` };
    const [, dir = "", ...rest] = args;
    const cmd = rest.join(" ");
    if (cmd === "worktree list --porcelain") {
      return ok(
        [`worktree ${this.repo}`, "branch refs/heads/main", "", ...[...this.trees.keys()].flatMap((p) => [`worktree ${p}`, `branch refs/heads/klyro/${p.split("/").at(-1)}`, ""])].join("\n"),
      );
    }
    if (cmd === "worktree prune") return ok();
    if (rest[0] === "worktree" && rest[1] === "remove") {
      const path = rest[2] ?? "";
      this.trees.delete(path);
      await rm(path, { recursive: true, force: true });
      this.removed.push(`worktree ${path}`);
      return ok();
    }
    if (rest[0] === "status") return ok(Array.from({ length: this.trees.get(dir)?.dirty ?? 0 }, (_, i) => `?? f${i}`).join("\n"));
    if (cmd === "rev-parse HEAD") return ok(`${this.trees.get(dir)?.head ?? ""}\n`);
    if (rest[0] === "log") return ok(`${Math.floor(Date.UTC(2026, 11, 1) / 1000)}\n`);
    if (rest[0] === "rev-list") {
      const sha = rest[2];
      const tree = [...this.trees.values()].find((t) => t.head === sha);
      const unpushed = tree?.unpushed ?? this.unpushedBranches.get(sha ?? "") ?? 0;
      return ok(`${unpushed}\n`);
    }
    if (rest[0] === "merge-base") return { code: this.ancestors.has(`${rest[2]}..${rest[3]}`) ? 0 : 1, stdout: "", stderr: "" };
    if (rest[0] === "for-each-ref") return ok([...this.branches].map(([b, sha]) => `${b} ${sha}`).join("\n"));
    if (rest[0] === "branch" && rest[1] === "-D") {
      this.branches.delete(rest[2] ?? "");
      this.removed.push(`branch ${rest[2]}`);
      return ok();
    }
    return { code: 1, stdout: "", stderr: `unexpected git ${cmd}` };
  };

  /** Tips of branches with no worktree, and how many of their commits are not on a remote. */
  readonly unpushedBranches = new Map<string, number>();

  private dockerCall(args: readonly string[]) {
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    if (this.docker === "absent") return { code: 127, stdout: "", stderr: "docker: not found" };
    if (this.docker === "down") return { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" };
    const d = this.docker;
    const ids = (list: unknown[], key: string) => ok(list.map((x) => String((x as Record<string, unknown>)[key])).join("\n"));
    const cmd = args.join(" ");
    if (args[0] === "version") return ok("27.0.1\n");
    if (cmd === "ps -aq --no-trunc") return ids(d.containers, "Id");
    if (cmd === "network ls -q --no-trunc") return ids(d.networks, "Id");
    if (cmd === "volume ls -q") return ids(d.volumes, "Name");
    if (cmd === "image ls -aq --no-trunc") return ids(d.images, "Id");
    if (args[1] === "inspect") {
      const list = { container: d.containers, network: d.networks, volume: d.volumes, image: d.images }[args[0] as "container"] ?? [];
      const wanted = new Set(args.slice(2));
      return ok(JSON.stringify(list.filter((x) => wanted.has(String((x as Record<string, unknown>).Id ?? (x as Record<string, unknown>).Name)))));
    }
    if (args[0] === "rm") {
      this.removed.push(`container ${args.at(-1)}`);
      return ok();
    }
    if (args[1] === "rm") {
      this.removed.push(`${args[0]} ${args[2]}`);
      return ok();
    }
    return { code: 1, stdout: "", stderr: `unexpected docker ${cmd}` };
  }
}

type Tickets = Record<string, { status: string; closed?: boolean }>;

async function setup(options: { tickets?: Tickets; heads?: Record<string, string[]>; live?: string[]; config?: Record<string, unknown> } = {}) {
  const stateDir = await tempDir();
  await mkdir(join(stateDir, "repos", "o", "r", ".git"), { recursive: true });
  const world = new World(stateDir);
  const clock = new FakeClock();
  const registry = new SessionRegistry(join(stateDir, "sessions.json"));
  const events: Array<{ track: IssueRef; events: NewEvent[] }> = [];
  let live = new Set(options.live ?? []);
  const sessions = {
    list: async (): Promise<SessionView[]> => {
      const records = await registry.list();
      const views = records.map((record) => ({ record, state: (live.has(record.name) ? "running" : "gone") as SessionState }));
      for (const n of live) if (!records.some((r) => r.name === n)) views.push({ record: worker(n), state: "running" });
      return views;
    },
  };
  const clerk = emptyState();
  for (const [ticket, info] of Object.entries(options.tickets ?? {})) {
    clerk.tickets[ticket] = { track: "o/r#100", status: info.status, closed: info.closed ?? false, ciPending: false };
  }
  for (const [ticket, heads] of Object.entries(options.heads ?? {})) clerk.pullHeads[ticket] = { at: clock.now(), heads };
  const deps: JanitorDeps = {
    run: world.run,
    stateDir,
    clock,
    config: parseConfig({ janitor: options.config ?? {} }).janitor,
    sessions,
    registry,
    clerkState: async () => clerk,
    events: { append: async (track, list) => {
      events.push({ track, events: [...list] });
      return [];
    } },
  };
  return { stateDir, world, clock, registry, events, janitor: new Janitor(deps), deps, setLive: (names: string[]) => (live = new Set(names)) };
}

function worker(n: string): SessionRecord {
  return { name: n, role: "worker", ref: "o/r#1", cwd: "/", startedAt: "2026-12-01T00:00:00.000Z" };
}

const exists = (path: string) => stat(path).then(() => true, () => false);

describe("Janitor: worktrees", () => {
  it("lists in a dry run what it would remove and the space it frees, and changes nothing", async () => {
    const { world, janitor, stateDir } = await setup({ tickets: { "o/r#1": { status: "done", closed: true } } });
    await world.addWorktree(1, { head: "a1" });
    const report = await janitor.sweep({ dryRun: true });
    expect(report.actions).toEqual([`would remove worktree ${world.wt(1)} (1.0 MB)`, "would delete branch klyro/1 in " + world.repo]);
    expect(report.counts).toMatchObject({ worktrees: 1, branches: 1, bytes: 1_024_000 });
    expect(world.removed).toEqual([]);
    expect(await exists(world.wt(1))).toBe(true);
    // No state written and no prune: a dry run changes nothing.
    expect((await readJanitorState(stateDir)).lastRun).toBeUndefined();
    expect(world.calls.some((c) => c.includes("prune"))).toBe(false);
  });

  it("removes a finished ticket's pushed worktree and branch, keeps uncommitted or unpushed work, and leaves work in progress", async () => {
    const { world, janitor, stateDir } = await setup({
      tickets: {
        "o/r#1": { status: "done", closed: true },
        "o/r#2": { status: "done", closed: true },
        "o/r#3": { status: "review" },
        "o/r#4": { status: "working" },
        "o/r#6": { status: "done", closed: true },
      },
      // GitHub deleted #6's branch after the merge; its PR head is known.
      heads: { "o/r#6": ["f6"] },
    });
    await world.addWorktree(1, { head: "a1" });
    await world.addWorktree(2, { head: "b2", dirty: 2 });
    await world.addWorktree(3, { head: "c3", unpushed: 1 });
    await world.addWorktree(4, { head: "d4", dirty: 1 });
    await world.addWorktree(5, { head: "e5" });
    await world.addWorktree(6, { head: "f5", unpushed: 3 });
    world.ancestors.add("f5..f6");
    const report = await janitor.sweep();
    expect(world.removed.filter((r) => r.startsWith("worktree"))).toEqual([`worktree ${world.wt(1)}`, `worktree ${world.wt(6)}`]);
    expect(report.kept.map((k) => [k.ticket, k.reason])).toEqual([
      ["o/r#2", "2 uncommitted changes"],
      ["o/r#3", "1 commit not on GitHub"],
      ["o/r#5", "its ticket is not on a track Klyro reads, so the janitor cannot tell whether it is still needed"],
    ]);
    // #4 is being worked on: not even looked at.
    expect(world.calls.some((c) => c[0] === "git" && c.includes(world.wt(4)))).toBe(false);
    // Branches of the finished tickets whose worktrees went; #2's is still checked out.
    expect(world.removed.filter((r) => r.startsWith("branch"))).toEqual(["branch klyro/1", "branch klyro/6"]);
    const state = await readJanitorState(stateDir);
    expect(state.last).toMatchObject({ worktrees: 2, branches: 2 });
    expect(state.kept).toHaveLength(3);
    expect(state.worktrees.count).toBe(4);
    expect(await readFile(join(stateDir, "janitor.log"), "utf8")).toContain(`removed worktree ${world.wt(1)}`);
  });

  it("never touches a live session's worktree, nor one whose session starts while the janitor looks", async () => {
    const live = name("o/r#1");
    const { world, janitor, setLive } = await setup({ tickets: { "o/r#1": { status: "review" }, "o/r#2": { status: "review" } }, live: [live] });
    await world.addWorktree(1, { head: "a1" });
    await world.addWorktree(2, { head: "b2" });
    // #2's worker starts after the scan, before the removal: the check under the sessions lock sees it.
    world.onCall = (args) => {
      if (args.includes("status") && args.includes(world.wt(2))) setLive([live, name("o/r#2")]);
    };
    await janitor.sweep();
    expect(world.removed).toEqual([]);
  });

  it("leaves the rest for the next sweep when a session start holds the sessions lock", async () => {
    const { world, janitor, stateDir } = await setup({ tickets: { "o/r#1": { status: "done", closed: true } } });
    await world.addWorktree(1, { head: "a1" });
    // A live process (this one) holds the lock; the fake clock runs the wait out at once.
    await writeFile(join(stateDir, "sessions.lock"), `${process.pid}\n`);
    const report = await janitor.sweep();
    expect(world.removed).toEqual([]);
    expect(report.notes).toContain("a session start or stop held the sessions lock; the rest is left for the next sweep");
  });

  it("runs one sweep at a time, and the clerk's runs at most every intervalMinutes", async () => {
    const { janitor, stateDir, clock } = await setup();
    await writeFile(join(stateDir, "janitor.lock"), `${process.pid}\n`);
    expect((await janitor.sweep()).busy).toBe(true);
    await rm(join(stateDir, "janitor.lock"));
    expect((await janitor.sweep()).skipped).toBeUndefined();
    expect((await janitor.sweep()).skipped).toMatch(/intervalMinutes/);
    expect((await janitor.sweep({ force: true })).skipped).toBeUndefined();
    clock.advance(61 * 60_000);
    expect((await janitor.sweep()).skipped).toBeUndefined();
  });

  it("tells the track's manager once about a kept worktree nothing touched for a week", async () => {
    const { world, janitor, events, clock } = await setup({ tickets: { "o/r#2": { status: "done", closed: true } } });
    await world.addWorktree(2, { head: "b2", dirty: 1 });
    clock.time = Date.now() + 8 * DAY;
    await janitor.sweep();
    expect(events).toHaveLength(1);
    expect(events[0]?.events[0]).toMatchObject({ type: "worktree-kept", ticket: "o/r#2" });
    expect(events[0]?.events[0]?.detail).toContain("1 uncommitted change");
    await janitor.sweep({ force: true });
    expect(events).toHaveLength(1);
  });
});

describe("Janitor: branches", () => {
  it("deletes only finished tickets' klyro/<n> branches whose commits are on GitHub", async () => {
    const { world, janitor } = await setup({
      tickets: { "o/r#7": { status: "done", closed: true }, "o/r#8": { status: "done", closed: true }, "o/r#9": { status: "ready" } },
    });
    world.branches.set("klyro/7", "s7");
    world.branches.set("klyro/8", "s8");
    world.unpushedBranches.set("s8", 2);
    world.branches.set("klyro/9", "s9");
    world.branches.set("klyro/notes", "sx");
    const report = await janitor.sweep();
    expect(world.removed).toEqual(["branch klyro/7"]);
    expect(report.notes).toContain(`kept klyro/8 in ${world.repo}: o/r#8 is finished but 2 commits are not on GitHub`);
    // Only refs/heads/klyro/ is ever listed: the default branch and the owner's own never come up.
    const listed = world.calls.find((c) => c.includes("for-each-ref"));
    expect(listed?.at(-1)).toBe("refs/heads/klyro/");
  });
});

describe("Janitor: session files", () => {
  it("removes folders and sent files of sessions no longer listed, and keeps the listed ones'", async () => {
    const { janitor, stateDir, registry } = await setup();
    const kept = worker(name("o/r#1"));
    await registry.put(kept);
    for (const n of [kept.name, "klyro-worker-o-r-2-abcdef"]) {
      await mkdir(join(stateDir, "sessions", n), { recursive: true });
      await mkdir(join(stateDir, "sent"), { recursive: true });
      await writeFile(sentFile(stateDir, n), "x\n");
    }
    const report = await janitor.sweep();
    expect(report.counts.sessionFiles).toBe(2);
    expect(await exists(join(stateDir, "sessions", kept.name))).toBe(true);
    expect(await exists(sentFile(stateDir, kept.name))).toBe(true);
    expect(await exists(join(stateDir, "sessions", "klyro-worker-o-r-2-abcdef"))).toBe(false);
    expect(await exists(sentFile(stateDir, "klyro-worker-o-r-2-abcdef"))).toBe(false);
  });
});

describe("Janitor: Docker", () => {
  const gone = name("o/r#1");
  const active = name("o/r#2");

  async function dockerWorld(live: string[] = []) {
    const s = await setup({ live });
    const wt = (n: number) => join(s.stateDir, "worktrees", "o", "r", String(n));
    const old = new Date(Date.UTC(2026, 10, 1)).toISOString();
    s.world.docker = {
      containers: [
        { Id: "c-project", Name: "/web", Config: { Labels: { "com.docker.compose.project": gone } }, State: { Running: true } },
        { Id: "c-dir", Name: "/db", Config: { Labels: { "com.docker.compose.project": "custom", "com.docker.compose.project.working_dir": join(wt(1), "docker") } } },
        { Id: "c-mount", Name: "/tests", Config: { Labels: {} }, Mounts: [{ Type: "bind", Source: join(wt(1), "src") }, { Type: "bind", Source: "/var/run/docker.sock" }] },
        { Id: "c-label", Name: "/run1", Config: { Labels: { "klyro.session": gone } } },
        { Id: "c-owner", Name: "/owners-db", Config: { Labels: { "com.docker.compose.project": "myapp", "com.docker.compose.project.working_dir": "/Users/me/myapp" } }, Mounts: [{ Type: "bind", Source: "/Users/me/myapp" }] },
        { Id: "c-mixed", Name: "/mixed", Config: { Labels: { "com.docker.compose.project": gone, "com.docker.compose.project.working_dir": "/Users/me/elsewhere" } } },
        { Id: "c-active", Name: "/live-web", Config: { Labels: { "com.docker.compose.project": active } }, State: { Running: true } },
      ],
      networks: [
        { Id: "n-gone", Name: `${gone}_default`, Labels: { "com.docker.compose.project": gone } },
        { Id: "n-bridge", Name: "bridge", Labels: {} },
      ],
      volumes: [
        { Name: `${gone}_data`, Labels: { "com.docker.compose.project": gone } },
        { Name: "owners-volume", Labels: null },
      ],
      images: [
        { Id: "i-tag", RepoTags: [`${gone}-web:latest`], Size: 2_000_000, Created: old, Config: { Labels: {} } },
        { Id: "i-active-dangling", RepoTags: [], Size: 5_000_000, Created: old, Config: { Labels: { "com.docker.compose.project": active } } },
        { Id: "i-active-fresh", RepoTags: [], Size: 5_000_000, Created: new Date(Date.UTC(2026, 11, 10, 6)).toISOString(), Config: { Labels: { "com.docker.compose.project": active } } },
        { Id: "i-active", RepoTags: [`${active}-web:latest`], Size: 3_000_000, Created: old, Config: { Labels: {} } },
        { Id: "i-node", RepoTags: ["node:26"], Size: 9_000_000, Created: old, Config: { Labels: {} } },
        { Id: "i-dangling-other", RepoTags: [], Size: 1_000_000, Created: old, Config: { Labels: {} } },
      ],
    };
    // Known names come from worktree folders and records.
    await s.world.addWorktree(2, { head: "x", dirty: 1 });
    await s.registry.put(worker(gone));
    return s;
  }

  it("removes what a gone session made, by compose project, compose folder, bind mount, label or image tag, and nothing else", async () => {
    const { world, janitor } = await dockerWorld([active]);
    const report = await janitor.sweep();
    expect(world.removed.filter((r) => !r.startsWith("branch") && !r.startsWith("worktree"))).toEqual([
      "container c-project",
      "container c-dir",
      "container c-mount",
      "container c-label",
      "network n-gone",
      `volume ${gone}_data`,
      "image i-tag",
      // An attributable dangling image over a day old goes even while its session lives.
      "image i-active-dangling",
    ]);
    expect(report.notes.some((n) => n.includes("container mixed") && n.includes("outside Klyro's worktrees"))).toBe(true);
    expect(report.counts.docker).toBe(8);
    expect(report.counts.bytes).toBe(7_000_000);
    // Never an unfiltered prune.
    expect(world.calls.some((c) => c[0] === "docker" && c.includes("prune"))).toBe(false);
  });

  it("lists in a dry run what it would remove", async () => {
    const { world, janitor } = await dockerWorld([active]);
    const report = await janitor.sweep({ dryRun: true });
    expect(report.actions).toContain(`would remove docker image ${gone}-web:latest (${formatBytes(2_000_000)})`);
    expect(world.removed).toEqual([]);
  });

  it("skips Docker quietly when it is absent or its daemon is down", async () => {
    const absent = await setup();
    expect((await absent.janitor.sweep()).notes).toContain("docker skipped: docker is not installed");
    expect((await readJanitorState(absent.stateDir)).docker).toBe("docker is not installed");
    const down = await setup();
    down.world.docker = "down";
    expect((await down.janitor.sweep()).notes).toContain("docker skipped: the Docker daemon is not running");
  });

  it("does not call docker when janitor.docker is off", async () => {
    const { world, janitor } = await setup({ config: { docker: false } });
    await janitor.sweep();
    expect(world.calls.some((c) => c[0] === "docker")).toBe(false);
  });

  it("cleans a stopped worker's Docker resources and sent file, and never fails without docker", async () => {
    const { world, deps, stateDir } = await dockerWorld();
    await mkdir(join(stateDir, "sent"), { recursive: true });
    await writeFile(sentFile(stateDir, gone), "x\n");
    await cleanEndedSession(deps, worker(gone));
    expect(world.removed).toEqual(["container c-project", "container c-dir", "container c-mount", "container c-label", "network n-gone", `volume ${gone}_data`, "image i-tag"]);
    expect(await exists(sentFile(stateDir, gone))).toBe(false);
    world.docker = "absent";
    await expect(cleanEndedSession(deps, worker(gone))).resolves.toBeUndefined();
  });
});

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

describe("Janitor against real git", () => {
  let origin: string;
  beforeAll(async () => {
    origin = await mkdtemp(join(tmpdir(), "klyro-janitor-origin-"));
    const git = (...args: string[]) => runProcess("git", ["-C", origin, ...args], { env: gitEnv });
    await git("init", "-q", "-b", "trunk");
    await writeFile(join(origin, ".gitignore"), "node_modules/\n");
    await git("add", ".");
    await git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");
  });

  afterAll(async () => {
    await rm(origin, { recursive: true, force: true });
  });

  it("removes a pushed worktree with its ignored files and branch, and keeps unpushed and untracked work", async () => {
    const stateDir = await tempDir();
    const run: Runner = (program, args, options) => runProcess(program, args, { ...options, env: gitEnv });
    const repo = join(stateDir, "repos", "o", "r");
    const g = (dir: string, ...args: string[]) =>
      runProcess("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { env: gitEnv });
    await mkdir(join(stateDir, "repos", "o"), { recursive: true });
    await runProcess("git", ["clone", "-q", origin, repo], { env: gitEnv });
    await g(repo, "branch", "owners-own");
    const wt = (n: number) => join(stateDir, "worktrees", "o", "r", String(n));
    for (const n of [1, 2, 3]) {
      await g(repo, "worktree", "add", "-q", "--no-track", "-b", `klyro/${n}`, wt(n), "origin/trunk");
      await writeFile(join(wt(n), `f${n}.txt`), "x\n");
      await g(wt(n), "add", ".");
      await g(wt(n), "commit", "-q", "-m", `work ${n}`);
    }
    await g(wt(1), "push", "-q", "origin", "klyro/1");
    await mkdir(join(wt(1), "node_modules", "big"), { recursive: true });
    await writeFile(join(wt(1), "node_modules", "big", "index.js"), "x\n");
    await g(wt(3), "push", "-q", "origin", "klyro/3");
    await writeFile(join(wt(3), "scratch.txt"), "notes\n");

    const clerk = emptyState();
    for (const n of [1, 2, 3]) clerk.tickets[`o/r#${n}`] = { track: "o/r#100", status: "done", closed: true, ciPending: false };
    const registry = new SessionRegistry(join(stateDir, "sessions.json"));
    const janitor = new Janitor({
      run,
      stateDir,
      clock: new FakeClock(),
      config: parseConfig({ janitor: { docker: false } }).janitor,
      sessions: { list: async () => [] },
      registry,
      clerkState: async () => clerk,
    });
    const report = await janitor.sweep();
    expect(report.actions[0]).toMatch(new RegExp(`^removed worktree ${wt(1)} \\(`));
    expect(await exists(wt(1))).toBe(false);
    expect(report.kept.map((k) => [k.ticket, k.reason])).toEqual([
      ["o/r#2", "1 commit not on GitHub"],
      ["o/r#3", "1 uncommitted change"],
    ]);
    const branches = (await g(repo, "branch", "--format=%(refname:short)")).stdout.split("\n").filter((b) => b !== "");
    expect(branches.sort()).toEqual(["klyro/2", "klyro/3", "owners-own", "trunk"]);
  });
});
