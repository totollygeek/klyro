import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { EventBus } from "../src/events/bus.js";
import { ACTIVITY_HOOKS, runActivityHook } from "../src/plugin/activity-hook.js";
import { guardBash } from "../src/plugin/hooks.js";
import {
  type ActivityRecord,
  activityFile,
  deriveActivity,
  menuOptions,
  QUIET_MS,
  RECORD_TOLERANCE_MS,
  readActivity,
  recordActivity,
  screenChangedAt,
  screenDigest,
  transcriptMtime,
} from "../src/sessions/activity.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { SessionService } from "../src/sessions/service.js";
import type { TmuxSession } from "../src/sessions/tmux.js";
import { parseIssueRef } from "../src/tickets/ref.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { activityText, duration } from "../src/web/shared.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const T0 = Date.parse("2026-12-10T12:00:00Z");
const MIN = 60_000;

function rec(event: ActivityRecord["event"], at: number, extra: Partial<ActivityRecord> = {}): ActivityRecord {
  return { event, at: new Date(at).toISOString(), ...extra };
}

describe("deriveActivity", () => {
  const base = { tmux: "running" as const, startedAt: T0 - 60 * MIN };

  it("is working while the transcript moves and no wait is newer", () => {
    expect(deriveActivity({ ...base, transcriptMtime: T0 - MIN, now: T0 })).toEqual({ state: "working", since: T0 - MIN });
    // An old wait the transcript has since passed no longer counts.
    const old = rec("notification", T0 - 5 * MIN, { notificationType: "permission_prompt" });
    expect(deriveActivity({ ...base, record: old, transcriptMtime: T0 - 5 * MIN + RECORD_TOLERANCE_MS + 1, now: T0 }).state).toBe("working");
  });

  it("goes quiet only past QUIET_MS without a write, a turn end or a wait", () => {
    expect(deriveActivity({ ...base, transcriptMtime: T0 - QUIET_MS, now: T0 }).state).toBe("working");
    expect(deriveActivity({ ...base, transcriptMtime: T0 - QUIET_MS - 1, now: T0 })).toEqual({ state: "quiet", since: T0 - QUIET_MS - 1 });
    // With no transcript known, the start or the last prompt is the last sign of life.
    expect(deriveActivity({ ...base, now: T0 }).state).toBe("quiet");
    expect(deriveActivity({ ...base, record: rec("prompt", T0 - MIN), now: T0 }).state).toBe("working");
  });

  it("waits for permission only while the screen shows the menu, with the notification's time and text", () => {
    const prompt = rec("notification", T0 - 12 * MIN, { notificationType: "permission_prompt", message: "Claude needs your permission to use Bash" });
    // The hook's own transcript lines land just after it: within the tolerance it still counts.
    const waiting = deriveActivity({ ...base, tmux: "needs-attention", record: prompt, transcriptMtime: T0 - 12 * MIN + RECORD_TOLERANCE_MS, now: T0 });
    expect(waiting).toEqual({ state: "waiting-permission", since: T0 - 12 * MIN, detail: "Claude needs your permission to use Bash" });
    expect(activityText({ state: waiting.state, since: new Date(waiting.since).toISOString() }, T0)).toBe("waiting for permission 12 min");
    expect(deriveActivity({ ...base, tmux: "needs-attention", transcriptMtime: T0 - 3 * MIN, now: T0 })).toEqual({ state: "waiting-permission", since: T0 - 3 * MIN });
  });

  it("takes an answered permission prompt followed by a long command for work, not a wait", () => {
    // Answered 6 minutes ago; the allowed command still runs and writes nothing.
    const prompt = rec("notification", T0 - 6 * MIN, { notificationType: "permission_prompt" });
    expect(deriveActivity({ ...base, record: prompt, transcriptMtime: T0 - 6 * MIN, now: T0 })).toEqual({ state: "working", since: T0 - 6 * MIN });
    expect(deriveActivity({ ...base, record: prompt, transcriptMtime: T0 - 6 * MIN, now: T0 + 5 * MIN }).state).toBe("quiet");
  });

  it("stays working while the screen keeps changing, though the transcript is still", () => {
    const still = { ...base, transcriptMtime: T0 - 30 * MIN, now: T0 };
    expect(deriveActivity({ ...still, screenChangedAt: T0 - MIN })).toEqual({ state: "working", since: T0 - 30 * MIN });
    expect(deriveActivity({ ...still, screenChangedAt: T0 - QUIET_MS - 1 })).toEqual({ state: "quiet", since: T0 - QUIET_MS - 1 });
    // A screen change never hides a turn end.
    expect(deriveActivity({ ...still, record: rec("stop", T0 - 30 * MIN), screenChangedAt: T0 }).state).toBe("idle");
  });

  it("waits for input on a question dialog or AskUserQuestion", () => {
    for (const type of ["elicitation_dialog", "elicitation_url_dialog", "agent_needs_input"]) {
      expect(deriveActivity({ ...base, record: rec("notification", T0 - MIN, { notificationType: type }), transcriptMtime: T0 - MIN, now: T0 }).state).toBe("waiting-input");
    }
    expect(deriveActivity({ ...base, record: rec("ask", T0 - MIN, { message: "Which cache?" }), transcriptMtime: T0 - MIN, now: T0 })).toEqual({
      state: "waiting-input",
      since: T0 - MIN,
      detail: "Which cache?",
    });
  });

  it("waits on the manager from the time it asked, even after its turn ended", () => {
    const asked = rec("worker-ask", T0 - 2 * MIN, { askedAt: new Date(T0 - 30 * MIN).toISOString(), message: "Which cache?" });
    expect(deriveActivity({ ...base, record: asked, transcriptMtime: T0 - 2 * MIN, now: T0 })).toEqual({ state: "waiting-manager", since: T0 - 30 * MIN, detail: "Which cache?" });
  });

  it("is idle after a turn ended, until the transcript moves again", () => {
    expect(deriveActivity({ ...base, record: rec("stop", T0 - 40 * MIN), transcriptMtime: T0 - 40 * MIN, now: T0 })).toEqual({ state: "idle", since: T0 - 40 * MIN });
    expect(deriveActivity({ ...base, record: rec("stop", T0 - 40 * MIN), transcriptMtime: T0 - MIN, now: T0 }).state).toBe("working");
  });

  it("passes tmux's own states through", () => {
    for (const tmux of ["needs-trust", "exited", "gone"] as const) expect(deriveActivity({ ...base, tmux, now: T0 }).state).toBe(tmux);
  });

  it("says how long in words", () => {
    expect(duration(59 * MIN)).toBe("59 min");
    expect(duration(120 * MIN)).toBe("2 h");
    expect(duration(130 * MIN)).toBe("2 h 10 min");
    expect(activityText({ state: "quiet", since: new Date(T0 - 25 * MIN).toISOString() }, T0)).toBe("quiet for 25 min");
    expect(activityText({ state: "waiting-manager", since: new Date(T0 - 5 * MIN).toISOString(), detail: "Which cache?" }, T0)).toBe("waiting on manager 5 min: Which cache?");
  });
});

describe("liveness and menus", () => {
  it("counts a write to a subagent's transcript as the session's", async () => {
    const dir = await tempDir();
    const main = join(dir, "abc.jsonl");
    await writeFile(main, "{}\n");
    await utimes(main, (T0 - 30 * MIN) / 1000, (T0 - 30 * MIN) / 1000);
    expect(await transcriptMtime(main)).toBe(T0 - 30 * MIN);
    await mkdir(join(dir, "abc", "subagents"), { recursive: true });
    const sub = join(dir, "abc", "subagents", "agent-1.jsonl");
    await writeFile(sub, "{}\n");
    await utimes(sub, (T0 - MIN) / 1000, (T0 - MIN) / 1000);
    expect(await transcriptMtime(main)).toBe(T0 - MIN);
  });

  it("sees the screen change when output is printed, not when the status line ticks", async () => {
    const dir = await tempDir();
    const screen = (body: string, ticker: string) => `${body}\n✻ Running… (${ticker} · esc to interrupt)\n> \n`;
    expect(await screenChangedAt(dir, "s", screen("building", "1m 2s"), T0)).toBeUndefined();
    expect(screenDigest(screen("building", "1m 2s"))).toBe(screenDigest(screen("building", "9m 40s")));
    // Only the ticker moved: no change seen yet.
    expect(await screenChangedAt(dir, "s", screen("building", "5m 3s"), T0 + 5 * MIN)).toBeUndefined();
    expect(await screenChangedAt(dir, "s", screen("building\nPASS test/a.test.ts", "8m"), T0 + 8 * MIN)).toBe(T0 + 8 * MIN);
    expect(await screenChangedAt(dir, "s", screen("building\nPASS test/a.test.ts", "9m"), T0 + 9 * MIN)).toBe(T0 + 8 * MIN);
  });

  it("finds a menu's options by its cursor, never a numbered list in the session's own text", () => {
    const text = "Plan:\n1. read the brief\n2. write the parser\n3. run the tests\n";
    expect(menuOptions(text)).toEqual([]);
    const menu = `${text}\nBash command\n  rm -rf build\nDo you want to proceed?\n❯ 1. Yes\n  2. Yes, and don't ask again for rm\n     commands in this folder\n  3. No, and tell Claude what to do differently (esc)\n`;
    expect(menuOptions(menu)).toEqual([1, 2, 3]);
  });
});

describe("recordActivity", () => {
  it("keeps the transcript path, keeps a worker's question through its Stop, and an idle prompt never hides a wait", async () => {
    const dir = await tempDir();
    await recordActivity(dir, "s", { event: "start", transcriptPath: "/t.jsonl" }, T0);
    await recordActivity(dir, "s", { event: "worker-ask", message: "Which cache?" }, T0 + MIN);
    await recordActivity(dir, "s", { event: "stop" }, T0 + 2 * MIN);
    expect(await readActivity(dir, "s")).toEqual({
      event: "worker-ask",
      at: new Date(T0 + 2 * MIN).toISOString(),
      askedAt: new Date(T0 + MIN).toISOString(),
      question: "Which cache?",
      message: "Which cache?",
      transcriptPath: "/t.jsonl",
    });
    await recordActivity(dir, "s", { event: "notification", notificationType: "idle_prompt" }, T0 + 3 * MIN);
    expect((await readActivity(dir, "s"))?.event).toBe("worker-ask");
    // The manager's answer arrives as a typed message: the wait is over.
    await recordActivity(dir, "s", { event: "prompt" }, T0 + 4 * MIN);
    expect(await readActivity(dir, "s")).toEqual({ event: "prompt", at: new Date(T0 + 4 * MIN).toISOString(), transcriptPath: "/t.jsonl" });
  });

  it("carries an open question through a permission prompt, so the Stop after it still waits on the manager", async () => {
    const dir = await tempDir();
    await recordActivity(dir, "s", { event: "worker-ask", message: "Which cache?" }, T0);
    await recordActivity(dir, "s", { event: "notification", notificationType: "permission_prompt", message: "Claude needs your permission to use Bash" }, T0 + MIN);
    expect(await readActivity(dir, "s")).toMatchObject({ event: "notification", askedAt: new Date(T0).toISOString(), question: "Which cache?" });
    await recordActivity(dir, "s", { event: "stop" }, T0 + 2 * MIN);
    const record = await readActivity(dir, "s");
    expect(record).toMatchObject({ event: "worker-ask", askedAt: new Date(T0).toISOString(), message: "Which cache?" });
    if (record === undefined) throw new Error("no record");
    expect(deriveActivity({ tmux: "running", record, transcriptMtime: T0 + 2 * MIN, startedAt: T0 - MIN, now: T0 + 3 * MIN })).toEqual({
      state: "waiting-manager",
      since: T0,
      detail: "Which cache?",
    });
  });

  it("never uses a name that is not a session's as a path", () => {
    expect(() => activityFile("/s", "../../etc")).toThrow(/not a Klyro session name/);
  });
});

async function cli(env: Record<string, string>, runner = fakeRunner(() => undefined).run) {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC" }));
  const clock = new FakeClock(T0);
  let out = "";
  const run = async (args: string[], stdin = "") => {
    out = "";
    const program = buildProgram({
      env,
      paths,
      clock,
      run: runner,
      out: (t) => {
        out += t;
      },
      fail: () => {},
      interactive: async () => 0,
      stdin: async () => stdin,
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", ...args]);
    return out;
  };
  return { run, paths, clock };
}

describe("activity hooks", () => {
  const worker = { KLYRO_SESSION: "klyro-worker-a", KLYRO_ROLE: "worker", KLYRO_REF: "o/r#2" };

  it("records notifications, turn ends and session ends, and prints nothing", async () => {
    const k = await cli(worker);
    const input = (extra: object) => JSON.stringify({ session_id: "u", transcript_path: "/p/u.jsonl", ...extra });
    expect(await k.run(["hook", "notification"], input({ notification_type: "permission_prompt", message: "Claude needs your permission to use Bash" }))).toBe("");
    expect(await readActivity(k.paths.stateDir, "klyro-worker-a")).toEqual({
      event: "notification",
      at: new Date(T0).toISOString(),
      transcriptPath: "/p/u.jsonl",
      message: "Claude needs your permission to use Bash",
      notificationType: "permission_prompt",
    });
    expect(await k.run(["hook", "stop"], input({ stop_hook_active: false }))).toBe("");
    expect((await readActivity(k.paths.stateDir, "klyro-worker-a"))?.event).toBe("stop");
    expect(await k.run(["hook", "session-end"], input({ reason: "prompt_input_exit" }))).toBe("");
    expect(await readActivity(k.paths.stateDir, "klyro-worker-a")).toMatchObject({ event: "session-end", message: "prompt_input_exit" });
    await k.run(["hook", "prompt"], input({ prompt: "go on" }));
    expect((await readActivity(k.paths.stateDir, "klyro-worker-a"))?.event).toBe("prompt");
    // Unreadable input still records, and never fails the session.
    expect(await k.run(["hook", "stop"], "not json")).toBe("");
    expect(await readActivity(k.paths.stateDir, "klyro-worker-a")).toMatchObject({ event: "stop", transcriptPath: "/p/u.jsonl" });
  });

  it("records nothing outside a Klyro session, and only for the activity hooks", async () => {
    const dir = await tempDir();
    await runActivityHook("stop", {}, "{}", dir, T0);
    await runActivityHook("guard-bash", { KLYRO_SESSION: "s" }, "{}", dir, T0);
    expect(await readActivity(dir, "s")).toBeUndefined();
    expect([...ACTIVITY_HOOKS].sort()).toEqual(["notification", "session-end", "stop"]);
  });

  it("refuses a worker's AskUserQuestion always, pointing it at `klyro worker ask`", async () => {
    const k = await cli(worker);
    const denied = JSON.parse(await k.run(["hook", "ask"], JSON.stringify({ tool_input: { questions: [{ question: "Which cache?" }] } })));
    expect(denied.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
    expect(denied.hookSpecificOutput.permissionDecisionReason).toContain("klyro worker ask");
  });

  it("lets a manager ask while the owner is here, and records the question as a wait", async () => {
    const k = await cli({ KLYRO_SESSION: "klyro-manager-a", KLYRO_ROLE: "manager", KLYRO_REF: "o/r#1" });
    expect(await k.run(["hook", "ask"], JSON.stringify({ transcript_path: "/p/m.jsonl", tool_input: { questions: [{ question: "Which cache?" }] } }))).toBe("");
    expect(await readActivity(k.paths.stateDir, "klyro-manager-a")).toMatchObject({ event: "ask", message: "Which cache?", transcriptPath: "/p/m.jsonl" });
  });
});

describe("klyro worker ask", () => {
  const worker = { KLYRO_SESSION: "klyro-worker-a", KLYRO_ROLE: "worker", KLYRO_REF: "o/r#2" };

  it("appends a worker-question to the track's events and records the worker as waiting on its manager", async () => {
    const k = await cli({ ...worker, KLYRO_TRACK: "o/r#1" });
    const out = await k.run(["worker", "ask", "Which cache? Checked the brief; I recommend disk."]);
    expect(out).toContain("Asked the manager of o/r#1 (event 1)");
    const events = await new EventBus({ dir: join(k.paths.stateDir, "events"), clock: k.clock }).read(parseIssueRef("o/r#1"));
    expect(events.map((e) => [e.type, e.ticket, e.session, e.detail])).toEqual([
      ["worker-question", "o/r#2", "klyro-worker-a", "Which cache? Checked the brief; I recommend disk."],
    ]);
    expect(await readActivity(k.paths.stateDir, "klyro-worker-a")).toMatchObject({ event: "worker-ask", askedAt: new Date(T0).toISOString() });
  });

  it("finds the track from its events when the worker was started by hand", async () => {
    const k = await cli(worker);
    const registry = new TrackRegistry(join(k.paths.configDir, "tracks.json"));
    await registry.add(parseIssueRef("o/r#9"), new Date(T0));
    await registry.add(parseIssueRef("o/r#1"), new Date(T0));
    const bus = new EventBus({ dir: join(k.paths.stateDir, "events"), clock: k.clock });
    await bus.append(parseIssueRef("o/r#1"), [{ type: "claimed", ticket: "o/r#2", detail: "claimed" }]);
    await k.run(["worker", "ask", "Which cache?"]);
    expect((await bus.read(parseIssueRef("o/r#1"))).map((e) => e.type)).toEqual(["claimed", "worker-question"]);
  });

  it("runs only inside a worker session, and the guard lets a worker run it", async () => {
    const k = await cli({ KLYRO_SESSION: "klyro-manager-a", KLYRO_ROLE: "manager", KLYRO_REF: "o/r#1" });
    await expect(k.run(["worker", "ask", "x"])).rejects.toThrow(/only inside a Klyro worker session/);
    expect(guardBash('klyro worker ask "Which cache?"', "worker")).toBeUndefined();
    expect(guardBash("klyro session choose klyro-worker-b 1", "worker")).toMatch(/manager does/);
    expect(guardBash("klyro session choose klyro-worker-b 1", "manager")).toBeUndefined();
  });
});

describe("klyro session list --json", () => {
  it("gives the activity's time as ISO, as the web API does", async () => {
    const tmux = fakeRunner((program, args) => {
      if (program !== "tmux") return undefined;
      if (args.includes("list-panes")) return { stdout: `w|0||${(T0 - 60 * MIN) / 1000}\n` };
      return { stdout: "" };
    });
    const k = await cli({}, tmux.run);
    await new SessionRegistry(join(k.paths.stateDir, "sessions.json")).put({ name: "w", role: "worker", ref: "o/r#2", cwd: "/w", startedAt: new Date(T0 - 60 * MIN).toISOString() });
    await recordActivity(k.paths.stateDir, "w", { event: "stop" }, T0 - 5 * MIN);
    const [listed] = JSON.parse(await k.run(["session", "list", "--json"])) as Array<{ activity: unknown }>;
    expect(listed?.activity).toEqual({ state: "idle", since: new Date(T0 - 5 * MIN).toISOString() });
  });
});

describe("session service", () => {
  async function setup(screen: string | (() => string) = "") {
    const read = typeof screen === "string" ? () => screen : screen;
    const stateDir = await tempDir();
    const clock = new FakeClock(T0);
    const keys: Array<[string, string]> = [];
    const live: TmuxSession[] = [{ name: "w", alive: true, createdAt: "" }];
    const registry = new SessionRegistry(join(stateDir, "sessions.json"));
    await registry.put({ name: "w", role: "worker", ref: "o/r#2", cwd: "/w", startedAt: new Date(T0 - 60 * MIN).toISOString() });
    const svc = new SessionService({
      tmux: {
        newSession: async () => {},
        list: async () => live,
        send: async () => {},
        sendKey: async (name, key) => {
          keys.push([name, key]);
        },
        capture: async () => read(),
        kill: async () => true,
        attachCommand: () => [],
      },
      workspaces: { ensureWorktree: async () => ({ repoDir: "/r", path: "/w", branch: "b" }), removeWorktree: async () => {} },
      registry,
      config: parseConfig({}),
      stateDir,
      clock,
    });
    return { svc, stateDir, keys };
  }

  it("lists each session with its activity, from the hook record and the transcript's age", async () => {
    const { svc, stateDir } = await setup();
    const transcript = join(stateDir, "t.jsonl");
    await writeFile(transcript, "{}\n");
    await utimes(transcript, (T0 - 25 * MIN) / 1000, (T0 - 25 * MIN) / 1000);
    await recordActivity(stateDir, "w", { event: "start", transcriptPath: transcript }, T0 - 30 * MIN);
    expect((await svc.list())[0]?.activity).toEqual({ state: "quiet", since: T0 - 25 * MIN });
    await recordActivity(stateDir, "w", { event: "stop" }, T0 - 25 * MIN);
    expect((await svc.list())[0]?.activity).toEqual({ state: "idle", since: T0 - 25 * MIN });
  });

  it("picks a menu option only while the screen shows a menu that lists it", async () => {
    const menu = "Bash command\n  rm -rf build\nDo you want to proceed?\n❯ 1. Yes\n  2. Yes, and don't ask again\n  3. No, and tell Claude what to do differently\n";
    const { svc, keys } = await setup(menu);
    await expect(svc.choose("w", 4)).rejects.toThrow(/has no option 4/);
    await svc.choose("w", 3);
    expect(keys).toEqual([["w", "3"]]);
    await expect((await setup("all good\n")).svc.choose("w", 1)).rejects.toThrow(/shows no menu/);
    await expect((await setup("Do you trust the files in this folder?\n❯ 1. Yes, I trust this folder\n")).svc.choose("w", 1)).rejects.toThrow(/only the owner/);
    await expect(svc.choose("w", 0)).rejects.toThrow(/from 1 to 9/);
    // A numbered list in the session's own text above a menu is not the menu.
    const listed = await setup(`Steps:\n4. deploy\n${menu}`);
    await expect(listed.svc.choose("w", 4)).rejects.toThrow(/has no option 4/);
  });

  it("decides on the screen read right before the key, not the one it found the session by", async () => {
    const menu = "Do you want to proceed?\n❯ 1. Yes\n  2. No\n";
    let reads = 0;
    // The menu was answered between finding the session and choosing.
    const { svc, keys } = await setup(() => (reads++ === 0 ? menu : "Running the command…\n"));
    await expect(svc.choose("w", 1)).rejects.toThrow(/shows no menu/);
    expect(reads).toBe(2);
    expect(keys).toEqual([]);
  });

  it("keeps a worker's track on its record and in its environment", async () => {
    const stateDir = await tempDir();
    const started: Array<Record<string, string>> = [];
    const svc = new SessionService({
      tmux: {
        newSession: async (o) => {
          started.push({ ...o.env });
        },
        list: async () => [],
        send: async () => {},
        capture: async () => "",
        kill: async () => true,
        attachCommand: () => [],
      },
      workspaces: { ensureWorktree: async () => ({ repoDir: "/r", path: "/w", branch: "b" }), removeWorktree: async () => {} },
      registry: new SessionRegistry(join(stateDir, "sessions.json")),
      config: parseConfig({}),
      stateDir,
      clock: new FakeClock(T0),
    });
    const view = await svc.startWorker(parseIssueRef("o/r#2"), { track: parseIssueRef("o/r#1") });
    expect(view.record.track).toBe("o/r#1");
    expect(started[0]?.KLYRO_TRACK).toBe("o/r#1");
    expect(JSON.parse(await readFile(join(stateDir, "sessions.json"), "utf8")).sessions[0].track).toBe("o/r#1");
  });
});
