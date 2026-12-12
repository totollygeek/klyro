import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { runDoctor } from "../src/doctor.js";
import { FrictionLog } from "../src/friction.js";
import { writeScorecard } from "../src/scorecard.js";
import { TRIAGE_SESSION } from "../src/sessions/service.js";
import { readTriageRuns, recordTriageStart, triagePause, type TriageRun } from "../src/triage-cost.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/** A transcript line as Claude Code writes it, reduced to what Klyro reads. */
function assistant(at: number, requestId: string, usage: Record<string, number>): string {
  return JSON.stringify({ type: "assistant", timestamp: new Date(at).toISOString(), requestId, message: { id: `m-${requestId}`, usage } });
}

function run(startedAt: number, acted: number): TriageRun {
  return { startedAt, pending: 1, handled: { fixed: acted, pr: 0, issue: 0, duplicate: 0, declined: 0 }, acted };
}

describe("triage runs", () => {
  it("credits each handled entry and each transcript to the run that started before it", async () => {
    const clock = new FakeClock();
    const stateDir = await tempDir();
    const projectsDir = await tempDir();
    const log = new FrictionLog({ stateDir, clock });
    const a = await log.add({ session: "w", what: "a", status: "open" });
    const b = await log.add({ session: "w", what: "b", status: "open" });
    const c = await log.add({ session: "w", what: "c", status: "open" });

    const first = clock.now();
    await recordTriageStart(stateDir, first, 3);
    clock.advance(HOUR);
    await log.handle(a, "pr", "https://github.com/o/klyro/pull/1", TRIAGE_SESSION);
    await log.handle(b, "duplicate", a, TRIAGE_SESSION);
    // The owner's own handling is not the triage's work.
    await log.handle(c, "fixed", "by hand", "owner");

    clock.advance(DAY);
    const second = clock.now();
    await recordTriageStart(stateDir, second, 1);
    clock.advance(HOUR);
    await log.handle(c, "declined", "expected", TRIAGE_SESSION);

    const project = join(projectsDir, join(stateDir, "triage").replace(/[^A-Za-z0-9]/g, "-"));
    await mkdir(project, { recursive: true });
    await writeFile(
      join(project, "one.jsonl"),
      [
        JSON.stringify({ type: "user", timestamp: new Date(first + 1000).toISOString() }),
        assistant(first + 2000, "r1", { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 50 }),
        // A second content block of the same response repeats its usage.
        assistant(first + 2000, "r1", { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 50 }),
        assistant(first + 3000, "r2", { input_tokens: 5, cache_read_input_tokens: 1000, output_tokens: 20 }),
        "not json",
      ].join("\n"),
    );

    // A subagent the triage started writes its own transcript under the session's folder.
    await mkdir(join(project, "session-1", "subagents"), { recursive: true });
    await writeFile(join(project, "session-1", "subagents", "agent-a.jsonl"), assistant(first + 4000, "r3", { input_tokens: 100, output_tokens: 30 }));

    const runs = await readTriageRuns({ stateDir, friction: await log.read(), projectsDir });
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({ startedAt: first, pending: 3, acted: 1, usage: { requests: 3, inputTokens: 2115, outputTokens: 100 } });
    const cheap = await readTriageRuns({ stateDir, friction: await log.read(), projectsDir, usage: false });
    expect(cheap[0]?.usage).toBeUndefined();
    expect(cheap[0]?.acted).toBe(1);
    expect(runs[0]?.handled).toMatchObject({ pr: 1, duplicate: 1, fixed: 0 });
    expect(runs[1]).toMatchObject({ startedAt: second, acted: 0, handled: { declined: 1 } });
    expect(runs[1]?.usage).toBeUndefined();
  });

  it("reads a transcript again only when it changed", async () => {
    const stateDir = await tempDir();
    const projectsDir = await tempDir();
    const at = Date.parse("2026-12-11T12:00:00Z");
    await recordTriageStart(stateDir, at, 1);
    const project = join(projectsDir, join(stateDir, "triage").replace(/[^A-Za-z0-9]/g, "-"));
    await mkdir(project, { recursive: true });
    const file = join(project, "one.jsonl");
    const write = async (output: number, mtime: number) => {
      await writeFile(file, assistant(at + 1000, "r1", { input_tokens: 1, output_tokens: output }));
      await utimes(file, new Date(mtime), new Date(mtime));
    };
    const output = async () => (await readTriageRuns({ stateDir, friction: [], projectsDir }))[0]?.usage?.outputTokens;
    await write(10, at);
    expect(await output()).toBe(10);
    // Same size and time: the kept sum, so the file was not read.
    await write(20, at);
    expect(await output()).toBe(10);
    await write(20, at + 1000);
    expect(await output()).toBe(20);
  });

  it("pauses after the set number of idle runs in a row, never with 0, and counts from the last resume", () => {
    const runs = [run(1, 2), run(2, 0), run(3, 0), run(4, 0)];
    expect(triagePause(runs, 3, Number.NEGATIVE_INFINITY)).toEqual({ paused: true, idleRuns: 3 });
    expect(triagePause(runs, 4, Number.NEGATIVE_INFINITY)).toEqual({ paused: false, idleRuns: 3 });
    expect(triagePause(runs, 0, Number.NEGATIVE_INFINITY).paused).toBe(false);
    expect(triagePause(runs, 3, 2)).toEqual({ paused: false, idleRuns: 2 });
    expect(triagePause([...runs, run(5, 1)], 3, Number.NEGATIVE_INFINITY)).toEqual({ paused: false, idleRuns: 0 });
    // A run still working is not idle yet.
    expect(triagePause(runs, 3, Number.NEGATIVE_INFINITY, true)).toEqual({ paused: false, idleRuns: 2 });
  });
});

describe("the triage stop rule", () => {
  async function setup() {
    const paths = await tempPaths();
    const clock = new FakeClock();
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC", selfImprovement: { triageStopAfter: 2 } }));
    const log = new FrictionLog({ stateDir: paths.stateDir, clock });
    await log.add({ session: "w", what: "waits", status: "open" });
    // Two earlier runs that only declined.
    for (const at of [clock.now() - 3 * DAY, clock.now() - 2 * DAY]) await recordTriageStart(paths.stateDir, at, 1);
    const tmux: string[][] = [];
    const runner = fakeRunner((program, args) => {
      if (program !== "tmux") return undefined;
      tmux.push([...args]);
      return { code: args.includes("list-panes") || args.includes("list-sessions") ? 1 : 0, stderr: "no server running" };
    });
    let out = "";
    const cli = (args: string[]) => {
      out = "";
      return buildProgram({
        env: { CLAUDE_CONFIG_DIR: paths.stateDir },
        paths,
        clock,
        run: runner.run,
        out: (t) => {
          out += t;
        },
        fail: () => {},
        interactive: async () => 0,
      })
        .parseAsync(["node", "klyro", ...args])
        .then(() => out);
    };
    return { paths, clock, cli, tmux };
  }

  it("stops starting the triage, says so in doctor and the scorecard, and resumes on --resume", async () => {
    const { paths, clock, cli, tmux } = await setup();

    expect(await cli(["triage", "--if-due"])).toBe(
      "triage: paused: the last 2 runs fixed nothing and opened no PR or issue. Resume it on the Health page, or run `klyro triage --resume`.\n",
    );
    expect(tmux.some((a) => a.includes("new-session"))).toBe(false);

    const doctor = await runDoctor({ env: { CLAUDE_CONFIG_DIR: paths.stateDir }, paths, run: fakeRunner(() => undefined).run, platform: "darwin", nodeVersion: "v26.0.0" });
    expect(doctor.find((c) => c.name === "triage")).toMatchObject({ status: "warn", detail: expect.stringContaining("paused"), fixes: [{ kind: "action", action: "triage-resume", command: "klyro triage --resume" }] });

    const scorecard = await cli(["scorecard"]);
    expect(scorecard).toContain("## Triage cost");
    expect(scorecard).toContain("- Runs: 2; entries fixed or sent as a PR or issue: 0; tokens: 0 (spend unknown for 2 runs).");
    expect(scorecard).toContain("- Paused: the last 2 runs acted on nothing.");

    const resumed = await cli(["triage", "--resume"]);
    expect(resumed).toBe("triage: resumed; the stop rule counts runs from now\ntriage: started klyro-triage for 1 entry\n");
    expect(tmux.some((a) => a.includes("new-session") && a.includes(TRIAGE_SESSION))).toBe(true);
    clock.advance(DAY);
    const after = await runDoctor({ env: { CLAUDE_CONFIG_DIR: paths.stateDir }, paths, run: fakeRunner(() => undefined).run, platform: "darwin", nodeVersion: "v26.0.0" });
    expect(after.find((c) => c.name === "triage")).toMatchObject({ status: "ok", detail: "3 runs recorded" });
  });

  it("leaves the scorecard's triage section empty when nothing ran", async () => {
    const stateDir = await tempDir();
    const empty = { list: async () => [] };
    const result = await writeScorecard({
      registry: empty,
      events: { read: async () => [] },
      decisions: empty,
      friction: { read: async () => [] },
      clock: new FakeClock(),
      stateDir,
      timeZone: "UTC",
    });
    expect(result.text).toContain("## Triage cost\n\n- No triage runs.\n");
  });
});
