import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChangeEntryError, isEntryFile, parseChange, prNumber, readChanges } from "../src/changelog.js";
import { runProcess } from "../src/exec.js";
import { systemdRunArgs } from "../src/platform/index.js";
import { githubUrl, readUpdateLog, readUpdateStatus, STARTING_MS, UpdateRecorder, UpdateRefused, UpdatesService } from "../src/updates.js";
import { FakeClock, tempDir } from "./helpers.js";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await runProcess("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args]);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

const entry = (type: string, text: string) => `---\ntype: ${type}\n---\n${text}\n`;

describe("changelog entries", () => {
  it("reads the type and the text", () => {
    expect(parseChange(entry("fix", "The page\nloads again."))).toEqual({ type: "fix", text: "The page loads again." });
  });

  it.each([
    ["no header", "Just text"],
    ["an unknown type", entry("chore", "x")],
    ["no text", entry("feature", "  ")],
    ["an unknown field", "---\ntype: fix\ntitle: x\n---\ntext\n"],
    ["text over the limit", entry("change", "x".repeat(601))],
  ])("refuses an entry with %s", (_name, source) => {
    expect(() => parseChange(source)).toThrow(ChangeEntryError);
  });

  it("reads the PR number from a merge or a squash commit", () => {
    expect(prNumber("Merge pull request #15 from o/branch")).toBe(15);
    expect(prNumber("fix(web): keep a draft (#18)")).toBe(18);
    expect(prNumber("fix: a direct push")).toBeUndefined();
  });

  it("counts only Markdown files directly in changes/, not its README", () => {
    expect(isEntryFile("changes/web.md")).toBe(true);
    expect(isEntryFile("changes/README.md")).toBe(false);
    expect(isEntryFile("changes/old/web.md")).toBe(false);
    expect(isEntryFile("docs/web.md")).toBe(false);
  });

  it("every entry in this repo can be read", async () => {
    const dir = new URL("../changes/", import.meta.url);
    const files = (await readdir(dir)).filter((file) => isEntryFile(`changes/${file}`));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(() => parseChange(readFileSyncText(new URL(file, dir))), file).not.toThrow();
    }
  });
});

function readFileSyncText(url: URL): string {
  return readFileSync(url, "utf8");
}

describe("the Updates page's service", () => {
  // One remote and clone for the whole block: building a repo per test is slow (AGENTS.md "Test speed").
  let base: string;
  let remote: string;
  let root: string;
  let author: string;

  /** Merges a branch adding `files` into the remote's main, as a PR merge commit. */
  async function mergePr(pr: number, branch: string, files: Record<string, string>): Promise<void> {
    await git(author, "checkout", "-q", "-b", branch, "main");
    for (const [path, content] of Object.entries(files)) {
      await mkdir(join(author, path, ".."), { recursive: true });
      await writeFile(join(author, path), content);
    }
    await git(author, "add", "-A");
    await git(author, "commit", "-q", "-m", `work on ${branch}`);
    await git(author, "checkout", "-q", "main");
    await git(author, "merge", "-q", "--no-ff", "-m", `Merge pull request #${pr} from o/${branch}`, branch);
  }

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "klyro-updates-"));
    remote = join(base, "remote.git");
    root = join(base, "clone");
    author = join(base, "author");
    await git(base, "init", "-q", "--bare", "-b", "main", remote);
    await git(base, "clone", "-q", remote, author);
    await git(author, "checkout", "-q", "-b", "main");
    await writeFile(join(author, "README.md"), "klyro\n");
    await git(author, "add", "-A");
    await git(author, "commit", "-q", "-m", "first");
    await mergePr(1, "installed", { "changes/installed.md": entry("feature", "Already here.") });
    await git(author, "push", "-q", "origin", "main");
    await git(base, "clone", "-q", remote, root);
    await mergePr(2, "web", { "changes/web.md": entry("feature", "A new page."), "src/a.ts": "a" });
    await writeFile(join(author, "notes.txt"), "direct");
    await git(author, "add", "-A");
    await git(author, "commit", "-q", "-m", "a direct push with no entry");
    await mergePr(3, "fix-it", { "changes/fix-it.md": entry("fix", "Fixed a thing.") });
    await mergePr(4, "broken", { "changes/broken.md": "no header" });
    await git(author, "push", "-q", "origin", "main");
    await git(root, "fetch", "-q");
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  async function service(launched: string[][] = [], stateDir?: string, alive = () => false, clock = new FakeClock()) {
    return new UpdatesService({
      now: () => clock.now(),
      root,
      stateDir: stateDir ?? (await tempDir()),
      run: runProcess,
      node: "/usr/bin/node",
      launch: async (argv) => {
        launched.push([...argv]);
      },
      alive,
    });
  }

  it("lists what an update brings, newest first, credited to each PR, and what is installed", async () => {
    const view = await (await service()).view();
    expect(view.upstream).toBe("origin/main");
    expect(view.behind).toBe(4);
    expect(view.available.map((c) => [c.pr, c.type, c.text])).toEqual([
      [4, "change", "(changes/broken.md cannot be read: an entry starts with a `---` block holding `type:`, then the text)"],
      [3, "fix", "Fixed a thing."],
      [2, "feature", "A new page."],
    ]);
    expect(view.unlisted).toBe(1);
    expect(view.installed.map((c) => [c.pr, c.text])).toEqual([[1, "Already here."]]);
    expect(view.fetchedAt).toBeDefined();
    expect(view.blocked).toBeUndefined();
    expect(view.repoUrl).toBeUndefined();
  });

  it("starts the update apart from the server, shows it starting at once, and refuses a second one", async () => {
    const launched: string[][] = [];
    const stateDir = await tempDir();
    const clock = new FakeClock();
    const svc = await service(launched, stateDir, () => false, clock);
    await svc.start();
    expect(launched).toEqual([["/usr/bin/node", join(root, "dist", "bin.js"), "update", "--from-page"]]);
    // The new process has not recorded itself yet, and the page already shows it starting.
    expect((await svc.view()).update).toMatchObject({ state: "running", by: "page", message: "starting" });
    await expect(svc.start()).rejects.toThrow(new UpdateRefused("an update is already running"));
    expect(launched).toHaveLength(1);

    // Once the run records itself, its own status counts.
    clock.advance(5_000);
    await UpdateRecorder.start(stateDir, "page", clock, 4242);
    await writeFile(join(stateDir, "update.lock"), "4242\n");
    const busy = await service(launched, stateDir, () => true, clock);
    expect((await busy.view()).update).toMatchObject({ state: "running", pid: 4242 });
    await expect(busy.start()).rejects.toThrow(UpdateRefused);
  });

  it("says when an update the page asked for never started, with what its process printed", async () => {
    const stateDir = await tempDir();
    const clock = new FakeClock();
    const logs: string[] = [];
    const svc = new UpdatesService({
      now: () => clock.now(),
      root,
      stateDir,
      run: runProcess,
      node: "/usr/bin/node",
      launch: async (_argv, { log }) => {
        logs.push(log);
        await writeFile(log, "Error: Cannot find module dist/bin.js\n", { flag: "a" });
      },
      alive: () => false,
    });
    await svc.start();
    expect(logs).toEqual([join(stateDir, "update", "launch.log")]);
    clock.advance(STARTING_MS);
    const view = await svc.view();
    expect(view.update).toMatchObject({ state: "interrupted", message: "the update did not start; its output is below" });
    // The page shows the reason; the owner is not sent to a terminal.
    expect(view.log).toEqual(["Error: Cannot find module dist/bin.js"]);
  });

  it("does not fetch while an update runs, and says when a fetch fails", async () => {
    const stateDir = await tempDir();
    await mkdir(stateDir, { recursive: true });
    await writeFile(join(stateDir, "update.lock"), "4242\n");
    const fetches: string[] = [];
    const counting = new UpdatesService({
      root,
      stateDir,
      run: async (p, a, o) => {
        if (a.includes("fetch")) fetches.push(a.join(" "));
        return runProcess(p, a, o);
      },
      node: "n",
      launch: async () => {},
      alive: () => true,
    });
    await counting.check();
    expect(fetches).toEqual([]);

    const failing = new UpdatesService({
      root,
      stateDir: await tempDir(),
      run: async (p, a, o) => (a.includes("fetch") ? { code: 128, stdout: "", stderr: "offline" } : runProcess(p, a, o)),
      node: "n",
      launch: async () => {},
    });
    expect(await failing.check()).toMatchObject({ fetchFailed: true, behind: 4 });
  });

  it("refuses to update a clone with local changes", async () => {
    await writeFile(join(root, "local.txt"), "mine");
    try {
      const svc = await service();
      expect((await svc.view()).blocked).toMatch(/has local changes/);
      await expect(svc.start()).rejects.toThrow(UpdateRefused);
    } finally {
      await rm(join(root, "local.txt"));
    }
  });

  it("finds nothing to read where the clone is not a git checkout", async () => {
    const svc = new UpdatesService({ root: await tempDir(), stateDir: await tempDir(), run: runProcess, node: "n", launch: async () => {} });
    const view = await svc.view();
    expect(view.blocked).toMatch(/not a git checkout/);
    expect(view.available).toEqual([]);
  });

  it("reads changes over any range", async () => {
    const changes = await readChanges({ root, run: runProcess, range: "HEAD..origin/main", limit: 1 });
    expect(changes.map((c) => c.file)).toEqual(["changes/broken.md"]);
  });
});

describe("update status", () => {
  it("records a run's status and output, and reads a dead run as interrupted", async () => {
    const stateDir = await tempDir();
    const clock = new FakeClock();
    const recorder = await UpdateRecorder.start(stateDir, "cli", clock, 99);
    void recorder.line("fetching origin/main");
    void recorder.line("building");
    await writeFile(join(stateDir, "update.lock"), "99\n");
    expect(await readUpdateStatus(stateDir, { alive: () => true })).toMatchObject({ state: "running", by: "cli", pid: 99 });
    expect(await readUpdateStatus(stateDir, { alive: () => false })).toMatchObject({ state: "interrupted" });
    // A live process that does not hold the lock is a reused pid, not the update.
    await writeFile(join(stateDir, "update.lock"), "7\n");
    expect(await readUpdateStatus(stateDir, { alive: () => true })).toMatchObject({ state: "interrupted" });

    clock.advance(60_000);
    await recorder.finish("succeeded", { from: "a", to: "b", message: "updated a to b" });
    expect(await readUpdateStatus(stateDir, { alive: () => false })).toMatchObject({ state: "succeeded", from: "a", to: "b", finishedAt: new Date(clock.now()).toISOString() });
    expect(await readUpdateLog(stateDir)).toEqual(["fetching origin/main", "building"]);

    await UpdateRecorder.start(stateDir, "page", clock, 100);
    expect(await readUpdateLog(stateDir)).toEqual([]);
    expect(JSON.parse(await readFile(join(stateDir, "update", "status.json"), "utf8"))).toMatchObject({ state: "running", by: "page" });
  });

  it("has no status before the first run", async () => {
    expect(await readUpdateStatus(await tempDir())).toBeUndefined();
  });
});

describe("helpers", () => {
  it("links GitHub remotes and nothing else", () => {
    expect(githubUrl("git@github.com:o/r.git")).toBe("https://github.com/o/r");
    expect(githubUrl("https://github.com/o/r")).toBe("https://github.com/o/r");
    expect(githubUrl("ssh://git@github.com/o/r.git")).toBe("https://github.com/o/r");
    expect(githubUrl("https://gitlab.com/o/r.git")).toBeUndefined();
  });

  it("runs a detached command on Linux as its own unit, with only the environment it needs", () => {
    const args = systemdRunArgs(["/n", "bin.js", "update"], { PATH: "/usr/bin", HOME: "/h", KLYRO_STATE_DIR: "/s", KLYRO_API_TOKEN: "t", SECRET: "x" }, 5);
    expect(args).toEqual([
      "--user",
      "--collect",
      "--quiet",
      "--unit=klyro-detached-5",
      "--setenv=PATH=/usr/bin",
      "--setenv=HOME=/h",
      "--setenv=KLYRO_STATE_DIR=/s",
      "--",
      "/n",
      "bin.js",
      "update",
    ]);
    // A `%` in the path stays literal: systemd would read it as a specifier.
    expect(systemdRunArgs(["/n"], {}, 5, "/s/100%/launch.log")).toContain("--property=StandardOutput=append:/s/100%%/launch.log");
    // With a log, systemd appends the run's output there, so the page can show why it failed.
    expect(systemdRunArgs(["/n"], {}, 5, "/s/update/launch.log")).toEqual([
      "--user",
      "--collect",
      "--quiet",
      "--unit=klyro-detached-5",
      "--property=StandardOutput=append:/s/update/launch.log",
      "--property=StandardError=append:/s/update/launch.log",
      "--",
      "/n",
    ]);
  });
});
