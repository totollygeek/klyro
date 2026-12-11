import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { runProcess, type RunResult } from "../src/exec.js";
import { PREVIOUS_DIR, readBuildStamp, runUpdate, STAGING_DIR, UpdateError, type UpdateDeps } from "../src/update.js";
import { buildProgram } from "../src/cli.js";
import { readUpdateStatus } from "../src/updates.js";
import { tempDir, tempPaths } from "./helpers.js";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await runProcess("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args]);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

/** Stands in for `./zuke smoke`: what the build writes, marked with the commit it built. */
async function fakeBuild(dir: string): Promise<void> {
  const commit = await git(dir, "rev-parse", "HEAD");
  await mkdir(join(dir, "dist"), { recursive: true });
  await mkdir(join(dir, "node_modules"), { recursive: true });
  await writeFile(join(dir, "dist", "build.json"), JSON.stringify({ commit, dirty: false }));
  await writeFile(join(dir, "node_modules", "marker"), commit);
}

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });

describe("klyro update", () => {
  let remote: string;
  let root: string;
  let other: string;
  let lines: string[];
  let klyroCalls: string[][];
  let builds: number;
  let quietRuns: number;

  beforeEach(async () => {
    const base = await tempDir();
    remote = join(base, "remote.git");
    root = join(base, "clone");
    other = join(base, "other");
    await runProcess("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
    await runProcess("git", ["clone", "--quiet", remote, root]);
    await writeFile(join(root, ".gitignore"), `dist/\nnode_modules/\n${STAGING_DIR}/\n${PREVIOUS_DIR}/\n`);
    await writeFile(join(root, "file.txt"), "one\n");
    await git(root, "add", ".");
    await git(root, "commit", "--quiet", "-m", "one");
    await git(root, "push", "--quiet", "-u", "origin", "main");
    await fakeBuild(root);
    await runProcess("git", ["clone", "--quiet", remote, other]);
    lines = [];
    klyroCalls = [];
    builds = 0;
    quietRuns = 0;
  });

  async function pushNewCommit(text = "two"): Promise<string> {
    await writeFile(join(other, "file.txt"), `${text}\n`);
    await git(other, "commit", "--quiet", "-am", text);
    await git(other, "push", "--quiet");
    return git(other, "rev-parse", "HEAD");
  }

  function deps(overrides: Partial<UpdateDeps> = {}): UpdateDeps {
    return {
      root,
      run: runProcess,
      out: (line) => lines.push(line),
      build: async (dir) => {
        builds += 1;
        await fakeBuild(dir);
        return ok();
      },
      klyro: async (args) => {
        klyroCalls.push([...args]);
        return ok(args[0] === "doctor" ? "ok  klyro  current" : "");
      },
      jobsInstalled: async () => true,
      quiet: async (fn) => {
        quietRuns += 1;
        return fn();
      },
      ...overrides,
    };
  }

  it("builds the new commit aside, swaps it in, re-installs the jobs and runs doctor", async () => {
    const before = await git(root, "rev-parse", "HEAD");
    const target = await pushNewCommit();

    const result = await runUpdate(deps());

    expect(result).toMatchObject({ updated: true, doctorFailed: false, from: before, to: target });
    expect(await git(root, "rev-parse", "HEAD")).toBe(target);
    expect(await readFile(join(root, "file.txt"), "utf8")).toBe("two\n");
    expect((await readBuildStamp(root))?.commit).toBe(target);
    expect(await readFile(join(root, "node_modules", "marker"), "utf8")).toBe(target);
    expect(klyroCalls).toEqual([["--version"], ["install"], ["doctor"]]);
    expect(quietRuns).toBe(1);
    expect(existsSync(join(root, STAGING_DIR))).toBe(false);
    expect(existsSync(join(root, PREVIOUS_DIR))).toBe(false);
    expect(await git(root, "worktree", "list", "--porcelain")).not.toContain(STAGING_DIR);
    expect(lines).toContain(`updated ${before.slice(0, 7)} to ${target.slice(0, 7)}`);
  });

  it("does nothing when the clone and its build are current", async () => {
    const result = await runUpdate(deps());
    expect(result.updated).toBe(false);
    expect(builds).toBe(0);
    expect(klyroCalls).toEqual([]);
    expect(lines.at(-1)).toMatch(/^already up to date at /);
  });

  it("rebuilds a current clone whose dist/ came from another commit, and with --force", async () => {
    await writeFile(join(root, "dist", "build.json"), JSON.stringify({ commit: "0".repeat(40), dirty: false }));
    expect((await runUpdate(deps())).updated).toBe(true);
    expect(builds).toBe(1);
    expect((await runUpdate(deps({ force: true }))).updated).toBe(true);
    expect(builds).toBe(2);
  });

  it("refuses a clone with local changes or commits the remote does not have", async () => {
    await pushNewCommit();
    await writeFile(join(root, "file.txt"), "edited\n");
    await expect(runUpdate(deps())).rejects.toThrow(/has local changes/);

    await git(root, "commit", "--quiet", "-am", "local");
    await expect(runUpdate(deps())).rejects.toThrow(/has commits origin\/main does not/);
    expect(builds).toBe(0);
  });

  it("changes nothing when the build fails", async () => {
    const before = await git(root, "rev-parse", "HEAD");
    await pushNewCommit();

    const failing = deps({ build: async () => ({ code: 1, stdout: "", stderr: "tsc: error TS2322" }) });
    await expect(runUpdate(failing)).rejects.toThrow(/build of .* failed, so nothing changed:\ntsc: error TS2322/);

    expect(await git(root, "rev-parse", "HEAD")).toBe(before);
    expect((await readBuildStamp(root))?.commit).toBe(before);
    expect(existsSync(join(root, STAGING_DIR))).toBe(false);
    expect(klyroCalls).toEqual([]);
  });

  it("puts the previous version back when the new one does not start", async () => {
    const before = await git(root, "rev-parse", "HEAD");
    await pushNewCommit();

    const broken = deps({ klyro: async () => ({ code: 1, stdout: "", stderr: "SyntaxError: bad" }) });
    const error = await runUpdate(broken).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UpdateError);
    expect((error as Error).message).toBe("the new version does not start: SyntaxError: bad; the previous version is back in place");
    expect(await git(root, "rev-parse", "HEAD")).toBe(before);
    expect(await readFile(join(root, "file.txt"), "utf8")).toBe("one\n");
    expect((await readBuildStamp(root))?.commit).toBe(before);
    expect(await readFile(join(root, "node_modules", "marker"), "utf8")).toBe(before);
    expect(existsSync(join(root, PREVIOUS_DIR))).toBe(false);
    expect(existsSync(join(root, STAGING_DIR))).toBe(false);
  });

  it("leaves the jobs alone when none are scheduled, and clears a crashed update's worktree", async () => {
    await pushNewCommit();
    await git(root, "worktree", "add", "--detach", "--quiet", join(root, STAGING_DIR), "HEAD");

    await runUpdate(deps({ jobsInstalled: async () => false }));

    expect(klyroCalls).toEqual([["--version"], ["doctor"]]);
    expect(lines).toContain("no jobs are scheduled; run `klyro install` to schedule them");
  });

  it("reports a failing doctor and a failing install", async () => {
    await pushNewCommit();
    const result = await runUpdate(deps({ klyro: async (args) => (args[0] === "doctor" ? { code: 1, stdout: "FAIL  gh", stderr: "" } : ok()) }));
    expect(result.doctorFailed).toBe(true);

    await pushNewCommit("three");
    await expect(
      runUpdate(deps({ klyro: async (args) => (args[0] === "install" ? { code: 1, stdout: "", stderr: "launchctl: denied" } : ok()) })),
    ).rejects.toThrow("the update is in place, but `klyro install` failed: launchctl: denied");
  });

  it("rebuilds a current clone built with local changes", async () => {
    const head = await git(root, "rev-parse", "HEAD");
    await writeFile(join(root, "dist", "build.json"), JSON.stringify({ commit: head, dirty: true }));
    expect((await runUpdate(deps())).updated).toBe(true);
  });

  it("has the new dist/ and node_modules/ in place when it checks the new version starts", async () => {
    await pushNewCommit();
    const seen: string[] = [];
    await runUpdate(
      deps({
        klyro: async (args) => {
          if (args[0] === "--version") seen.push(String(existsSync(join(root, "dist"))), String(existsSync(join(root, "node_modules"))));
          return ok();
        },
      }),
    );
    expect(seen).toEqual(["true", "true"]);
  });

  it("restores only what it moved when a rename fails, keeping the live modules", async () => {
    const before = await git(root, "rev-parse", "HEAD");
    await pushNewCommit();
    // A build that leaves no node_modules/ makes the rename of the new one fail after dist/ and node_modules/ moved out.
    const partial = deps({
      build: async (dir) => {
        await fakeBuild(dir);
        await rm(join(dir, "node_modules"), { recursive: true });
        return ok();
      },
    });
    await expect(runUpdate(partial)).rejects.toThrow(/; the previous version is back in place$/);
    expect(await readFile(join(root, "node_modules", "marker"), "utf8")).toBe(before);
    expect((await readBuildStamp(root))?.commit).toBe(before);
    expect(await git(root, "rev-parse", "HEAD")).toBe(before);
    expect(existsSync(join(root, PREVIOUS_DIR))).toBe(false);
  });

  it("refuses to start over an interrupted swap and says how to recover", async () => {
    await pushNewCommit();
    await mkdir(join(root, PREVIOUS_DIR, "dist"), { recursive: true });
    await expect(runUpdate(deps())).rejects.toThrow(/holds dist from an update that did not finish\. Move dist back into/);
    expect(builds).toBe(0);
    expect(existsSync(join(root, PREVIOUS_DIR, "dist"))).toBe(true);
  });

  it("refuses a folder that is not a git checkout", async () => {
    const plain = await tempDir();
    await expect(runUpdate(deps({ root: plain }))).rejects.toThrow(/is not a git checkout/);
  });
});

describe("klyro update command", () => {
  async function runCli(root: string, setup?: (stateDir: string) => Promise<void>) {
    const paths = await tempPaths();
    await setup?.(paths.stateDir);
    let out = "";
    let failed = false;
    await buildProgram({
      env: {},
      paths,
      root,
      run: runProcess,
      out: (t) => {
        out += t;
      },
      fail: () => {
        failed = true;
      },
      interactive: async () => 0,
      install: {
        scheduler: () => {
          throw new Error("not reached");
        },
        env: {},
        paths,
        node: process.execPath,
        bin: join(root, "dist", "bin.js"),
      },
    }).parseAsync(["node", "klyro", "update"]);
    return { out, failed };
  }

  it("reports an update error and fails the run", async () => {
    const result = await runCli(await tempDir());
    expect(result.failed).toBe(true);
    expect(result.out).toMatch(/^klyro update: .* is not a git checkout; update it by hand\n$/);
  });

  it("records the run's status and output for the Updates page", async () => {
    let stateDir = "";
    await runCli(await tempDir(), async (dir) => {
      stateDir = dir;
    });
    expect(await readUpdateStatus(stateDir)).toMatchObject({ state: "failed", by: "cli", message: expect.stringMatching(/is not a git checkout/) });
  });

  it("leaves a running update's status alone when the lock refuses a second one", async () => {
    let stateDir = "";
    await runCli(await tempDir(), async (dir) => {
      stateDir = dir;
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "update.lock"), `${process.pid}\n`);
    });
    expect(await readUpdateStatus(stateDir)).toBeUndefined();
  });

  it("refuses while another update holds the lock", async () => {
    const result = await runCli(await tempDir(), async (stateDir) => {
      await mkdir(stateDir, { recursive: true });
      await writeFile(join(stateDir, "update.lock"), `${process.pid}\n`);
    });
    expect(result.failed).toBe(true);
    expect(result.out).toMatch(/^klyro update: another klyro \(pid \d+\) still holds .*update\.lock/);
  });
});
