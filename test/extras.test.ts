import { mkdir, readdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AwayMode, SENT_KEEP, inWindow, recordSent, wasSentByKlyro } from "../src/away.js";
import { buildProgram } from "../src/cli.js";

type BuildDeps = Parameters<typeof buildProgram>[0];
import { parseConfig } from "../src/config.js";
import { runDoctor } from "../src/doctor.js";
import type { KlyroEvent } from "../src/events/bus.js";
import { type FrictionEntry, FrictionLog } from "../src/friction.js";
import { type Runner, runProcess } from "../src/exec.js";
import { sessionStartContext } from "../src/plugin/hooks.js";
import { recurrences, stageTimes, writeScorecard } from "../src/scorecard.js";
import { localDate, snapshotDir, takeSnapshot } from "../src/snapshot.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

describe("away hours", () => {
  const at = (iso: string) => Date.parse(iso);
  it("counts a window that crosses midnight on both sides of it", () => {
    const night = { start: "23:00", end: "07:00" };
    expect(inWindow(night, at("2026-12-10T23:30:00Z"), "UTC")).toBe(true);
    expect(inWindow(night, at("2026-12-11T06:59:00Z"), "UTC")).toBe(true);
    expect(inWindow(night, at("2026-12-11T07:00:00Z"), "UTC")).toBe(false);
    expect(inWindow(night, at("2026-12-10T12:00:00Z"), "UTC")).toBe(false);
  });

  it("reads the window in the owner's time zone, and treats start = end as empty", () => {
    // 21:30 UTC is 23:30 in Sofia in December.
    expect(inWindow({ start: "23:00", end: "07:00" }, at("2026-12-10T21:30:00Z"), "Europe/Sofia")).toBe(true);
    expect(inWindow({ start: "09:00", end: "17:00" }, at("2026-12-10T12:00:00Z"), "UTC")).toBe(true);
    expect(inWindow({ start: "07:00", end: "07:00" }, at("2026-12-10T07:00:00Z"), "UTC")).toBe(false);
  });
});

async function away(config: Record<string, unknown> = {}) {
  const stateDir = await tempDir();
  const clock = new FakeClock(Date.parse("2026-12-10T23:30:00Z"));
  const mode = new AwayMode({ stateDir, clock, config: async () => parseConfig({ timeZone: "UTC", ...config }) });
  return { mode, clock, stateDir };
}

describe("AwayMode", () => {
  it("is on while the flag is set, and an owner prompt turns it off", async () => {
    const { mode } = await away();
    expect(await mode.state()).toEqual({ away: false });
    await mode.set(true);
    expect(await mode.state()).toMatchObject({ away: true, why: "flag" });
    expect(await mode.ownerPrompted()).toBe(true);
    expect(await mode.state()).toEqual({ away: false });
  });

  it("counts away hours only after 30 minutes without an owner prompt", async () => {
    const { mode, clock } = await away({ awayHours: { start: "23:00", end: "07:00" } });
    expect(await mode.state()).toMatchObject({ away: true, why: "hours" });
    await mode.ownerPrompted();
    expect(await mode.state()).toEqual({ away: false });
    clock.advance(29 * 60_000);
    expect((await mode.state()).away).toBe(false);
    clock.advance(60_000);
    expect(await mode.state()).toMatchObject({ away: true, why: "hours" });
    // A prompt inside away hours does not end anything the owner did not set.
    expect(await mode.ownerPrompted()).toBe(false);
  });

  it("tells Klyro's own messages from the owner's", async () => {
    const dir = await tempDir();
    await recordSent(dir, "klyro-worker-a", "Your PR failed CI.\n");
    expect(await wasSentByKlyro(dir, "klyro-worker-a", "Your PR failed CI.")).toBe(true);
    expect(await wasSentByKlyro(dir, "klyro-worker-a", "go ahead")).toBe(false);
    expect(await wasSentByKlyro(dir, "klyro-worker-b", "Your PR failed CI.")).toBe(false);
  });

  it("remembers every message queued while the session was busy, and uses each match up", async () => {
    const dir = await tempDir();
    await recordSent(dir, "klyro-worker-a", "CI failed");
    await recordSent(dir, "klyro-worker-a", "please rebase");
    expect(await wasSentByKlyro(dir, "klyro-worker-a", "CI failed")).toBe(true);
    expect(await wasSentByKlyro(dir, "klyro-worker-a", "please rebase")).toBe(true);
    // The owner typing the same words afterwards is the owner.
    expect(await wasSentByKlyro(dir, "klyro-worker-a", "CI failed")).toBe(false);
    for (let i = 0; i < SENT_KEEP + 3; i++) await recordSent(dir, "klyro-worker-a", `m${i}`);
    expect(await wasSentByKlyro(dir, "klyro-worker-a", "m0")).toBe(false);
    expect(await wasSentByKlyro(dir, "klyro-worker-a", `m${SENT_KEEP + 2}`)).toBe(true);
  });
});

async function cli(env: Record<string, string> = {}) {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC" }));
  const clock = new FakeClock(Date.parse("2026-12-10T12:00:00Z"));
  let out = "";
  let failed = false;
  const run = async (args: string[], stdin = "") => {
    out = "";
    const program = buildProgram({
      env: { KLYRO_SESSION: "klyro-worker-a", KLYRO_ROLE: "worker", ...env },
      paths,
      clock,
      run: fakeRunner(() => undefined).run,
      out: (t) => {
        out += t;
      },
      fail: () => {
        failed = true;
      },
      interactive: async () => 0,
      stdin: async () => stdin,
    } satisfies BuildDeps);
    await program.parseAsync(["node", "klyro", ...args]);
    return out;
  };
  return { run, paths, clock, failed: () => failed };
}

describe("away hooks", () => {
  it("refuses a manager's AskUserQuestion only while the owner is away", async () => {
    const k = await cli({ KLYRO_SESSION: "klyro-manager-a", KLYRO_ROLE: "manager" });
    expect(await k.run(["hook", "ask"], "{}")).toBe("");
    await k.run(["away", "on"]);
    const denied = JSON.parse(await k.run(["hook", "ask"], "{}"));
    expect(denied.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
    expect(denied.hookSpecificOutput.permissionDecisionReason).toContain("decision inbox");
  });

  it("ends away mode on a prompt the owner typed, never on one Klyro sent", async () => {
    const k = await cli();
    await k.run(["away", "on"]);
    await recordSent(k.paths.stateDir, "klyro-worker-a", "CI failed on your PR");
    expect(await k.run(["hook", "prompt"], JSON.stringify({ prompt: "CI failed on your PR" }))).toBe("");
    expect(await k.run(["away", "status"])).toContain("on");
    const back = JSON.parse(await k.run(["hook", "prompt"], JSON.stringify({ prompt: "morning" })));
    expect(back.hookSpecificOutput.additionalContext).toContain("the owner is back");
    expect(await k.run(["away", "status"])).toBe("Away mode is off.\n");
  });

  it("says at session start when the owner is away", async () => {
    const rules = join(await tempDir(), "rules.md");
    await writeFile(rules, "# rules\n");
    const env = { KLYRO_ROLE: "triage", KLYRO_SESSION: "klyro-triage" };
    expect(await sessionStartContext(env, { source: "startup" }, rules, true)).toContain("The owner is away now");
    const text = await sessionStartContext(env, { source: "startup" }, rules, false);
    expect(text).toContain("load the `klyro:triage` skill");
    expect(text).not.toContain("away now");
  });
});

describe("friction log", () => {
  it("appends one line per entry, keeps fields on one line, and tracks what waits for triage", async () => {
    const stateDir = await tempDir();
    const log = new FrictionLog({ stateDir, clock: new FakeClock() });
    const a = await log.add({ session: "w", what: "gh pr checks | hung\nfor 5 min", status: "open", cause: "no timeout" });
    const b = await log.add({ session: "w", what: "a red test", status: "expected" });
    const text = await readFile(join(stateDir, "friction.log"), "utf8");
    expect(text.split("\n").filter(Boolean)).toHaveLength(2);
    expect(text).toContain(`${a} | 2026-12-10 12:00:00 | w | gh pr checks ¦ hung for 5 min | - | no timeout | open: -`);
    expect((await log.pending()).map((e) => e.id)).toEqual([a]);
    await log.handle(a, "pr", "https://github.com/o/klyro/pull/9", "klyro-triage");
    expect(await log.pending()).toEqual([]);
    await expect(log.handle("F-000000", "fixed", "x", "t")).rejects.toThrow("not an entry");
    await expect(log.handle(b, "fixed", " ", "t")).rejects.toThrow("say how");
  });

  it("adds and lists entries from the CLI, with the session's name", async () => {
    const k = await cli();
    const id = (await k.run(["friction", "add", "--what", "slow: clone took 4 min", "--workaround", "waited"])).trim();
    expect(id).toMatch(/^F-[0-9a-f]{6}$/);
    expect(await k.run(["friction", "list", "--pending"])).toContain(`${id}  2026-12-10 12:00:00  klyro-worker-a  slow: clone took 4 min  [open]`);
    await k.run(["friction", "handle", id, "--outcome", "issue", "--detail", "o/klyro#3"]);
    expect(await k.run(["friction", "list", "--pending"])).toBe("Nothing waits for triage.\n");
  });
});

function entry(fields: Partial<FrictionEntry> & Pick<FrictionEntry, "id" | "at" | "what">): FrictionEntry {
  return { session: "s", workaround: "-", cause: "-", status: "open", detail: "-", ...fields };
}

describe("scorecard", () => {
  it("finds fixes that did not hold, and leaves unrelated entries alone", () => {
    const entries = [
      entry({ id: "F-aaaaaa", at: "2026-12-01 10:00", what: "gh pr checks hung waiting for the merge queue" }),
      entry({ id: "F-bbbbbb", at: "2026-12-02 10:00", what: "handles F-aaaaaa", status: "pr", handles: "F-aaaaaa" }),
      entry({ id: "F-cccccc", at: "2026-12-05 10:00", what: "gh pr checks hung waiting on merge queue again" }),
      entry({ id: "F-dddddd", at: "2026-12-06 10:00", what: "worktree clone failed", cause: "same as F-aaaaaa" }),
      entry({ id: "F-eeeeee", at: "2026-12-06 11:00", what: "the decision page was slow" }),
      entry({ id: "F-ffffff", at: "2026-12-01 09:00", what: "gh pr checks hung waiting for the merge queue" }),
      // The triage's own reopen is bookkeeping, not a new sighting.
      entry({ id: "F-gggggg", at: "2026-12-07 10:00", what: "reopens F-aaaaaa: gh pr checks hung waiting for the merge queue" }),
    ];
    expect(recurrences(entries).map((r) => [r.later.id, r.verdict])).toEqual([
      ["F-cccccc", "possibly recurred"],
      ["F-dddddd", "recurred"],
    ]);
  });

  it("measures time per stage for tickets merged in the period", () => {
    const t0 = Date.parse("2026-12-08T00:00:00Z");
    let n = 0;
    const ev = (type: KlyroEvent["type"], ticket: string, at: number): KlyroEvent => ({ id: (n += 1), type, track: "o/r#1", ticket, detail: "", at: new Date(at).toISOString() });
    const events = [
      ev("claimed", "o/r#2", t0),
      ev("pr-opened", "o/r#2", t0 + 2 * HOUR),
      ev("merge-needs-approval", "o/r#2", t0 + 3 * HOUR),
      ev("merged", "o/r#2", t0 + 5 * HOUR),
      ev("claimed", "o/r#3", t0),
      ev("merged", "o/r#3", t0 - DAY),
    ];
    expect(stageTimes(events, t0, t0 + DAY)).toEqual({ merged: 1, building: 2 * HOUR, review: HOUR, owner: 2 * HOUR });
  });

  it("writes a report once a week", async () => {
    const stateDir = await tempDir();
    const clock = new FakeClock();
    const friction = new FrictionLog({ stateDir, clock });
    await friction.add({ session: "w", what: "x", status: "open" });
    const deps = {
      registry: { list: async () => [] },
      events: { read: async () => [] },
      decisions: { list: async () => [] },
      friction,
      clock,
      stateDir,
      timeZone: "UTC",
    };
    const first = await writeScorecard(deps, { ifDue: true });
    expect(first.file).toBe(join(stateDir, "reports", "scorecard-2026-12-10.md"));
    expect(first.text).toContain("New entries: 1 (before: 0); waiting for triage now: 1.");
    clock.advance(5 * DAY);
    expect((await writeScorecard(deps, { ifDue: true })).skipped).toContain("last 7 days");
    clock.advance(2 * DAY);
    expect((await writeScorecard(deps, { ifDue: true })).file).toContain("scorecard-2026-12-17.md");
  });
});

describe("snapshots", () => {
  async function setup() {
    const paths = await tempPaths();
    const home = await tempDir();
    await mkdir(join(paths.stateDir, "decisions"), { recursive: true });
    await mkdir(join(paths.stateDir, "repos", "o-r"), { recursive: true });
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(join(paths.stateDir, "decisions", "a.json"), "{}");
    await writeFile(join(paths.stateDir, "decisions", ".lock"), "123\n");
    await writeFile(join(paths.stateDir, "decisions", "o-r-1.lock"), "123\n");
    await writeFile(join(paths.stateDir, "repos", "o-r", "big"), "clone");
    await writeFile(join(paths.configDir, "config.json"), "{}");
    const clock = new FakeClock();
    const deps = { paths, config: parseConfig({ timeZone: "UTC" }), run: runProcess, clock, home };
    return { deps, dir: join(home, "klyro-snapshots"), clock };
  }

  it("archives the state and settings but not clones, once a day, keeping 14 days", async () => {
    const { deps, dir, clock } = await setup();
    const first = await takeSnapshot(deps, { ifDue: true });
    expect(first.file).toBe(join(dir, "klyro-snapshot-2026-12-10.tar.gz"));
    const listing = await runProcess("tar", ["-tzf", first.file ?? ""]);
    expect(listing.stdout.split("\n").filter(Boolean).sort()).toEqual(["config/config.json", "state/decisions/", "state/decisions/a.json"]);
    expect((await takeSnapshot(deps, { ifDue: true })).skipped).toContain("exists");

    await writeFile(join(dir, "klyro-snapshot-2026-11-25.tar.gz"), "");
    await writeFile(join(dir, "klyro-snapshot-2026-11-27.tar.gz"), "");
    await writeFile(join(dir, "notes.txt"), "");
    // Left by a run that died: removed once an hour old.
    await mkdir(join(dir, ".staging-99999"));
    await writeFile(join(dir, "klyro-snapshot-2026-12-09.tar.gz.tmp"), "");
    const old = new Date("2026-12-01T00:00:00Z");
    await utimes(join(dir, ".staging-99999"), old, old);
    await utimes(join(dir, "klyro-snapshot-2026-12-09.tar.gz.tmp"), old, old);
    clock.advance(DAY);
    expect([...(await takeSnapshot(deps, { ifDue: true })).removed].sort()).toEqual([
      ".staging-99999",
      "klyro-snapshot-2026-11-25.tar.gz",
      "klyro-snapshot-2026-11-27.tar.gz",
      "klyro-snapshot-2026-12-09.tar.gz.tmp",
    ]);
    expect((await readdir(dir)).sort()).toEqual(["klyro-snapshot-2026-12-10.tar.gz", "klyro-snapshot-2026-12-11.tar.gz", "notes.txt"]);
  });

  it("refuses a folder inside Klyro's own, and names days in the owner's time zone", async () => {
    const { deps } = await setup();
    const at = (dir: string) => snapshotDir({ ...deps, config: parseConfig({ snapshots: { dir } }) });
    await expect(at(join(deps.paths.stateDir, "snaps"))).rejects.toThrow("inside");
    // A link into the state folder is caught too, and so is a child named "..x".
    const link = join(deps.home, "snaps-link");
    await symlink(deps.paths.stateDir, link);
    await expect(at(join(link, "snaps"))).rejects.toThrow("inside");
    await expect(at(join(deps.paths.stateDir, "..x"))).rejects.toThrow("inside");
    await expect(at(join(deps.home, "snaps"))).resolves.toBe(join(deps.home, "snaps"));
    expect(localDate(Date.parse("2026-12-10T23:30:00Z"), "Europe/Sofia")).toBe("2026-12-11");
  });

  it("warns in doctor when the newest snapshot is over 2 days old", async () => {
    const { deps, dir, clock } = await setup();
    await takeSnapshot(deps);
    const doctor = (now: number) =>
      runDoctor({ env: {}, paths: deps.paths, run: fakeRunner(() => undefined).run, platform: "darwin", nodeVersion: "v26.0.0", home: deps.home, now }).then(
        (r) => r.find((c) => c.name === "snapshots"),
      );
    const file = join(dir, "klyro-snapshot-2026-12-10.tar.gz");
    await utimes(file, new Date(clock.now()), new Date(clock.now()));
    expect(await doctor(clock.now() + DAY)).toMatchObject({ status: "ok" });
    expect(await doctor(clock.now() + 3 * DAY)).toMatchObject({ status: "warn", detail: expect.stringContaining("3 days old") });
  });
});

describe("klyro daily", () => {
  it("takes the snapshot, starts the triage once a day when entries wait, and writes the weekly scorecard", async () => {
    const paths = await tempPaths();
    const snapshots = await tempDir();
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC", snapshots: { dir: snapshots } }));
    const tmux: string[][] = [];
    const runner = fakeRunner((program, args) => {
      if (program === "tmux") {
        tmux.push([...args]);
        return { code: args.includes("list-panes") || args.includes("list-sessions") ? 1 : 0, stderr: "no server running" };
      }
      return undefined;
    });
    let out = "";
    let failed = false;
    const program = () =>
      buildProgram({
        env: {},
        paths,
        clock: new FakeClock(),
        run: (async (p, a, o) => (p === "tar" ? runProcess(p, a, o) : runner.run(p, a, o))) satisfies Runner,
        out: (t) => {
          out += t;
        },
        fail: () => {
          failed = true;
        },
        interactive: async () => 0,
      } satisfies BuildDeps);
    await mkdir(paths.stateDir, { recursive: true });
    await new FrictionLog({ stateDir: paths.stateDir, clock: new FakeClock() }).add({ session: "w", what: "x", status: "open" });

    await program().parseAsync(["node", "klyro", "daily"]);
    const lines = out.trim().split("\n");
    expect(lines[0]).toBe(`snapshot: wrote ${join(snapshots, "klyro-snapshot-2026-12-10.tar.gz")}`);
    expect(lines[1]).toBe("triage: started klyro-triage for 1 entry");
    expect(lines[2]).toMatch(/^scorecard: wrote .*scorecard-2026-12-10\.md$/);
    expect(lines[3]).toMatch(/^updates: /);
    expect(failed).toBe(false);
    expect(tmux.some((a) => a.includes("new-session") && a.includes("klyro-triage"))).toBe(true);

    out = "";
    await program().parseAsync(["node", "klyro", "daily"]);
    expect(out).toContain("snapshot: today's snapshot exists");
    expect(out).toContain("triage: already ran today");
    expect(out).toContain("scorecard: a scorecard from the last 7 days exists");
  });
});
