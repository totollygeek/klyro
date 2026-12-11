import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import type { Escalation } from "../src/pipeline/state.js";
import type { SessionView } from "../src/sessions/service.js";
import { SettingsService } from "../src/settings.js";
import type { Ticket, Track } from "../src/tickets/model.js";
import { parseIssueRef } from "../src/tickets/ref.js";
import type { TicketStatus } from "../src/tickets/status.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import type { TrackView } from "../src/tracks/service.js";
import { HEALTH_TTL_MS, TRACK_TTL_MS, WebViews } from "../src/web/views.js";
import { activityText, changeCommand, shellQuote } from "../src/web/shared.js";
import { sampleDecision } from "./decision-fixtures.js";
import { FakeClock, tempDir, tempPaths } from "./helpers.js";

function ticket(n: number, status: TicketStatus, extra: Partial<Ticket> = {}): Ticket {
  return {
    ref: parseIssueRef(`o/r#${n}`),
    title: `Ticket ${n}`,
    url: `https://github.com/o/r/issues/${n}`,
    closed: status === "done",
    status,
    labels: [`klyro:${status}`],
    blockedBy: [],
    blockersUnread: 0,
    askBeforeMerge: false,
    ...extra,
  };
}

function trackView(tickets: Ticket[], fresh = true): TrackView {
  const track: Track = {
    ref: parseIssueRef("o/r#1"),
    title: "Cache work",
    url: "https://github.com/o/r/issues/1",
    closed: false,
    labelled: true,
    tickets,
    ticketsTruncated: false,
    fetchedAt: new Date(0).toISOString(),
  };
  return { track, fresh };
}

function session(name: string, role: "manager" | "worker", ref: string, state: SessionView["state"]): SessionView {
  return { record: { name, role, ref, cwd: "/tmp", startedAt: new Date(0).toISOString() } as SessionView["record"], state };
}

async function world() {
  const dir = await tempDir();
  const clock = new FakeClock(Date.parse("2026-12-10T12:00:00Z"));
  const registry = new TrackRegistry(join(dir, "tracks.json"));
  await registry.add(parseIssueRef("o/r#1"), new Date(0));
  const events = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
  const store = new DecisionStore({ dir: join(dir, "decisions"), clock });
  const settings = new SettingsService({ configFile: join(dir, "config.json"), registry, logFile: join(dir, "settings.log"), clock });
  let reads = 0;
  let doctorRuns = 0;
  let escalated: Escalation[] = [];
  let next: () => TrackView = () =>
    trackView([ticket(2, "ready", { blockedBy: [{ ref: parseIssueRef("o/r#3"), closed: false }] }), ticket(4, "held"), ticket(5, "review", { statusProblem: "two status labels" }), ticket(6, "done")]);
  let sessions: SessionView[] = [session("klyro-manager-o-r-1", "manager", "o/r#1", "running"), session("klyro-worker-o-r-7", "worker", "o/r#7", "needs-trust")];
  const views = new WebViews({
    registry,
    tracks: async () => ({
      read: async () => {
        reads += 1;
        return next();
      },
    }),
    sessions: async () => ({ list: async () => sessions }),
    store,
    events,
    doctor: async () => {
      doctorRuns += 1;
      return [
        { name: "config", status: "ok", detail: "valid" },
        { name: "jobs", status: "warn", detail: "clerk not scheduled; run `klyro install`" },
      ];
    },
    config: async () => parseConfig({ timeZone: "Europe/Sofia" }),
    settings,
    clock,
    escalations: async () => escalated,
  });
  return {
    setEscalations: (e: Escalation[]) => (escalated = e),
    views,
    clock,
    events,
    store,
    registry,
    reads: () => reads,
    doctorRuns: () => doctorRuns,
    setNext: (fn: () => TrackView) => (next = fn),
    setSessions: (s: SessionView[]) => (sessions = s),
  };
}

describe("Now view", () => {
  it("lists what needs the owner, the board in status columns, sessions and health", async () => {
    const w = await world();
    await w.store.post(sampleDecision({ id: "cache" }));
    const now = await w.views.now();
    expect(now.needsYou.map((n) => [n.kind, n.text])).toEqual([
      ["decision", "Decision: Which cache should the CLI use?"],
      ["held", "o/r#4 waits for your merge approval: Ticket 4"],
      ["ticket", "o/r#5: two status labels"],
      ["session", "klyro-worker-o-r-7 waits for you to trust its folder"],
      ["health", "jobs: clerk not scheduled; run `klyro install`"],
    ]);
    // Buttons, not commands to type: the trust prompt is answered in the page's terminal.
    expect(now.needsYou[3]?.command).toBe("klyro session attach klyro-worker-o-r-7");
    expect(now.needsYou[3]?.actions).toEqual([{ id: "open-terminal", label: "Open terminal", session: "klyro-worker-o-r-7", role: "worker" }]);
    expect(now.needsYou[2]?.actions).toEqual([{ id: "set-status", label: "Set status", issue: "o/r#5", status: "review" }]);
    // The track requires signatures (the default): the held ticket's approval is the signed answer on Decisions.
    expect(now.needsYou[1]).toMatchObject({ link: "/decisions" });
    expect(now.needsYou[1]?.actions).toBeUndefined();
    expect(now.tracks[0]?.requireSignature).toBe(true);
    const board = now.tracks[0];
    expect(board?.columns.ready).toEqual([expect.objectContaining({ ref: "o/r#2", blocked: true })]);
    expect(board?.columns.done.map((t) => t.ref)).toEqual(["o/r#6"]);
    expect(now.health.at(-1)).toEqual({ name: "manager o/r#1", status: "ok", detail: "listening; no events waiting" });
  });

  it("shows each working ticket's real activity, and a ticket whose worker is gone", async () => {
    const w = await world();
    const since = w.clock.now() - 12 * 60_000;
    w.setNext(() => trackView([ticket(7, "working"), ticket(8, "working"), ticket(9, "review")]));
    w.setSessions([
      session("klyro-manager-o-r-1", "manager", "o/r#1", "running"),
      { ...session("klyro-worker-o-r-7", "worker", "o/r#7", "needs-attention"), activity: { state: "waiting-permission", since, detail: "Claude needs your permission to use Bash" } },
      { ...session("klyro-worker-o-r-9", "worker", "o/r#9", "running"), activity: { state: "working", since } },
    ]);
    const now = await w.views.now();
    const board = now.tracks[0];
    expect(board?.columns.working.map((c) => [c.ref, c.activity?.state])).toEqual([
      ["o/r#7", "waiting-permission"],
      ["o/r#8", "no-worker"],
    ]);
    expect(activityText(board?.columns.working[0]?.activity ?? { state: "" }, w.clock.now())).toBe("waiting for permission 12 min: Claude needs your permission to use Bash");
    expect(board?.columns.review[0]?.activity?.state).toBe("working");
    expect(now.sessions.find((s) => s.name === "klyro-worker-o-r-7")?.activity).toEqual({
      state: "waiting-permission",
      since: new Date(since).toISOString(),
      detail: "Claude needs your permission to use Bash",
    });
    // A worker's prompt goes to its manager first: it is not in Needs you until the clerk raises it.
    expect(now.needsYou.filter((n) => n.kind === "session")).toEqual([]);
  });

  it("lists what the clerk raised only while the worker is still in that state", async () => {
    const w = await world();
    const since = w.clock.now() - 40 * 60_000;
    const stuck = { ...session("klyro-worker-o-r-7", "worker", "o/r#7", "running"), activity: { state: "quiet" as const, since } };
    w.setSessions([session("klyro-manager-o-r-1", "manager", "o/r#1", "running"), stuck]);
    w.setEscalations([
      { track: "o/r#1", ticket: "o/r#7", session: "klyro-worker-o-r-7", state: "quiet", since, at: w.clock.now(), text: "o/r#7: worker quiet for 40 min; the manager has not cleared it in 20 min" },
    ]);
    const raised = (await w.views.now()).needsYou.filter((n) => n.kind === "session");
    expect(raised).toEqual([
      {
        kind: "session",
        text: "o/r#7: worker quiet for 40 min; the manager has not cleared it in 20 min. Check the command it runs; stop it if it hangs.",
        actions: [
          { id: "peek", label: "Peek", session: "klyro-worker-o-r-7", role: "worker" },
          { id: "open-terminal", label: "Open terminal", session: "klyro-worker-o-r-7", role: "worker" },
          { id: "stop", label: "Stop", session: "klyro-worker-o-r-7", role: "worker" },
        ],
      },
    ]);
    // It moved on: the item drops off before the clerk's next run.
    w.setSessions([session("klyro-manager-o-r-1", "manager", "o/r#1", "running"), { ...stuck, activity: { state: "working", since: w.clock.now() } }]);
    expect((await w.views.now()).needsYou.filter((n) => n.kind === "session")).toEqual([]);
  });

  it("warns at once when the manager itself waits on a prompt or went quiet", async () => {
    const w = await world();
    w.setSessions([
      { ...session("klyro-manager-o-r-1", "manager", "o/r#1", "running"), activity: { state: "waiting-input", since: w.clock.now() - 5 * 60_000, detail: "Which cache?" } },
    ]);
    const now = await w.views.now();
    expect(now.health.at(-1)).toEqual({
      name: "manager o/r#1",
      status: "warn",
      detail: "klyro-manager-o-r-1 is waiting for an answer 5 min: Which cache?; it handles no events until this clears",
      actions: [
        { id: "open-terminal", label: "Open terminal", session: "klyro-manager-o-r-1", role: "manager" },
        { id: "peek", label: "Peek", session: "klyro-manager-o-r-1", role: "manager" },
        { id: "send", label: "Send message", session: "klyro-manager-o-r-1", role: "manager" },
      ],
    });
    // The Needs-you item carries the same buttons.
    expect(now.needsYou.find((n) => n.text.startsWith("manager o/r#1:"))?.actions?.map((a) => a.id)).toEqual(["open-terminal", "peek", "send"]);
    expect(now.needsYou.some((n) => n.text.startsWith("manager o/r#1: klyro-manager-o-r-1 is waiting for an answer"))).toBe(true);
  });

  it("offers to approve a held ticket's merge on a track that does not require signatures", async () => {
    const w = await world();
    await w.registry.setSwitch(parseIssueRef("o/r#1"), "requireSignature", "false");
    const now = await w.views.now();
    expect(now.tracks[0]?.requireSignature).toBe(false);
    expect(now.needsYou.find((n) => n.kind === "held")?.actions).toEqual([{ id: "approve-merge", label: "Approve merge", issue: "o/r#4" }]);
  });

  it("counts a manager's unhandled events, and warns when a track has no manager", async () => {
    const w = await world();
    await w.events.append(parseIssueRef("o/r#1"), [{ type: "pr-opened", detail: "x" }, { type: "ci-failed", detail: "y" }]);
    await w.events.setCursor(parseIssueRef("o/r#1"), 1);
    expect((await w.views.now()).health.at(-1)?.detail).toBe("listening; 1 event not handled yet");
    w.setSessions([]);
    const health = (await w.views.now()).health.at(-1);
    expect(health).toEqual({ name: "manager o/r#1", status: "warn", detail: "no manager is running", actions: [{ id: "start-manager", label: "Start manager", issue: "o/r#1" }] });
  });

  it("reads each track from GitHub at most once a minute, and keeps the last good copy on an error", async () => {
    const w = await world();
    await w.views.now();
    await w.views.now();
    expect(w.reads()).toBe(1);
    w.clock.advance(TRACK_TTL_MS);
    w.setNext(() => {
      throw new Error("GitHub is down");
    });
    const board = (await w.views.now()).tracks[0];
    expect(w.reads()).toBe(2);
    expect(board).toMatchObject({ error: "GitHub is down", title: "Cache work" });
    expect(board?.columns.held).toHaveLength(1);
    // Refresh reads again at once; without it, setup checks run again only after their own interval.
    await w.views.now({ refresh: true });
    expect(w.reads()).toBe(3);
    expect(w.doctorRuns()).toBe(2);
    await w.views.now();
    expect(w.doctorRuns()).toBe(2);
    w.clock.advance(HEALTH_TTL_MS);
    await w.views.now();
    expect(w.doctorRuns()).toBe(3);
  });
});

describe("Shipped view", () => {
  it("groups merges of the last seven days by day in the owner's time zone, newest first", async () => {
    const w = await world();
    const track = parseIssueRef("o/r#1");
    const at = (iso: string) => (w.clock.time = Date.parse(iso));
    at("2026-12-01T10:00:00Z");
    await w.events.append(track, [{ type: "merged", ticket: "o/r#9", pr: "o/r#19", detail: "too old" }]);
    at("2026-12-09T21:30:00Z"); // 23:30 in Sofia, 9 December
    await w.events.append(track, [{ type: "merged", ticket: "o/r#6", pr: "o/r#16", detail: "o/r#16 merged; o/r#6 is done" }]);
    at("2026-12-09T22:30:00Z"); // 00:30 in Sofia, 10 December
    await w.events.append(track, [{ type: "merged", ticket: "o/r#7", pr: "o/r#17", detail: "o/r#17 merged; o/r#7 is done" }, { type: "pr-opened", detail: "not a merge" }]);
    at("2026-12-10T12:00:00Z");
    await w.views.now(); // reads the board, so titles are known

    const shipped = await w.views.shipped();
    expect(shipped.total).toBe(2);
    expect(shipped.days.map((d) => [d.date, d.items.map((i) => i.ticket)])).toEqual([
      ["2026-12-10", ["o/r#7"]],
      ["2026-12-09", ["o/r#6"]],
    ]);
    expect(shipped.days[1]?.items[0]?.title).toBe("Ticket 6");
  });
});

describe("settings", () => {
  it("quotes commands only where the shell needs it", () => {
    expect(shellQuote("o/r#1")).toBe("o/r#1");
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    expect(changeCommand({ kind: "config", key: "sessions.worker.model", value: "claude-opus-5-5" })).toBe("klyro config set sessions.worker.model claude-opus-5-5");
  });

  it("logs changes from the terminal too, and keeps both of two changes made at once", async () => {
    const paths = await tempPaths();
    let output = "";
    const klyro = async (...argv: string[]) => {
      const program = buildProgram({
        env: {},
        paths,
        run: async () => ({ code: 0, stdout: "", stderr: "" }),
        out: (text) => {
          output += text;
        },
        fail: () => {},
        interactive: async () => 0,
        clock: new FakeClock(),
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", ...argv]);
    };
    await klyro("config", "set", "maxWorkingSessions", "4");
    expect(output).toBe("maxWorkingSessions = 4\n");
    const registry = new TrackRegistry(join(paths.configDir, "tracks.json"));
    await registry.add(parseIssueRef("o/r#1"), new Date(0));
    await Promise.all([registry.setSwitch(parseIssueRef("o/r#1"), "paused", "true"), registry.setSwitch(parseIssueRef("o/r#1"), "readyFloor", "4")]);
    expect((await registry.get(parseIssueRef("o/r#1")))?.switches).toMatchObject({ paused: true, readyFloor: 4 });
    await klyro("track", "set", "o/r#1", "autoMerge", "true");
    const log = (await readFile(join(paths.stateDir, "settings.log"), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { by: string; command: string });
    expect(log.map((l) => [l.by, l.command])).toEqual([
      ["cli", "klyro config set maxWorkingSessions 4"],
      ["cli", "klyro track set o/r#1 autoMerge true"],
    ]);
  });
});
