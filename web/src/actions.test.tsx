// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NowView, SessionRow } from "../../src/web/shared";
import { App } from "./App";

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
  readonly headers: Record<string, string>;
}

configure({ asyncUtilTimeout: 3_000 });

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
/** What GET /api/events answers; by default the server has no stream. */
let stream: (() => Response) | undefined;

beforeEach(() => {
  calls = [];
  routes = {};
  stream = undefined;
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const method = init.method ?? "GET";
    calls.push({ method, path, headers: init.headers as Record<string, string>, ...(body !== undefined ? { body } : {}) });
    if (path === "/api/events" && stream !== undefined) return stream();
    const answer = routes[`${method} ${path}`];
    if (answer === undefined) return new Response(JSON.stringify({ error: `no route ${method} ${path}` }), { status: 404 });
    return new Response(JSON.stringify(typeof answer === "function" ? (answer as (b: unknown) => unknown)(body) : answer), { status: 200 });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function at(path: string) {
  history.replaceState(null, "", path);
}

const empty = { new: [], ready: [], working: [], review: [], held: [], done: [] };
const card = (n: number) => ({ ref: `o/r#${n}`, title: `T${n}`, url: `https://github.com/o/r/issues/${n}`, askBeforeMerge: false, blocked: false });
const worker: SessionRow = { name: "klyro-worker-o-r-3", role: "worker", ref: "o/r#3", state: "running", startedAt: "2026-12-10T10:00:00Z", attach: "a" };

function nowView(extra: Partial<NowView> = {}): NowView {
  return {
    at: new Date().toISOString(),
    needsYou: [],
    tracks: [{ ref: "o/r#1", title: "Cache work", url: "https://github.com/o/r/issues/1", paused: false, requireSignature: false, fresh: true, columns: { ...empty, ready: [card(2)], held: [card(4)] } }],
    sessions: [worker],
    health: [],
    ...extra,
  };
}

function posted(path: string): unknown {
  return calls.find((c) => c.method === "POST" && c.path === path)?.body;
}

describe("owner actions on the Now page", () => {
  it("turns a Needs-you item's action into a button that shows the command, runs it and says what it ran", async () => {
    at("/now");
    routes["GET /api/now"] = nowView({
      needsYou: [{ kind: "held", text: "o/r#4 waits for your merge approval: T4", link: "/decisions", actions: [{ id: "approve-merge", label: "Approve merge", issue: "o/r#4" }] }],
    });
    routes["POST /api/tickets/approve-merge"] = { command: "klyro ticket approve-merge o/r#4", text: "Approved o/r#4 at abc1234." };
    render(<App />);
    const need = (await screen.findByText("o/r#4 waits for your merge approval: T4")).closest("li") as HTMLElement;
    fireEvent.click(within(need).getByRole("button", { name: "Approve merge" }));
    const dialog = screen.getByRole("dialog", { name: "Approve the merge of o/r#4?" });
    expect(within(dialog).getByText("klyro ticket approve-merge o/r#4")).toBeTruthy();
    expect(posted("/api/tickets/approve-merge")).toBeUndefined();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Approve merge" })));
    expect(posted("/api/tickets/approve-merge")).toEqual({ issue: "o/r#4" });
    expect(await within(dialog).findByText("Approved o/r#4 at abc1234.")).toBeTruthy();
    expect(calls.every((c) => c.headers["X-Klyro"] === "1")).toBe(true);
  });

  it("offers a worker's stop options from its role, whatever the session is named", async () => {
    at("/now");
    routes["GET /api/now"] = nowView({
      needsYou: [
        { kind: "session", text: "w-odd went quiet", actions: [{ id: "stop", label: "Stop", session: "w-odd", role: "worker" }] },
        { kind: "session", text: "klyro-worker-like went quiet", actions: [{ id: "stop", label: "Stop", session: "klyro-worker-like", role: "manager" }] },
      ],
    });
    render(<App />);
    fireEvent.click(within((await screen.findByText("w-odd went quiet")).closest("li") as HTMLElement).getByRole("button", { name: "Stop" }));
    expect(within(screen.getByRole("dialog", { name: "Stop w-odd?" })).getByLabelText("Keep the worktree and branch for a later start")).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.click(within(screen.getByText("klyro-worker-like went quiet").closest("li") as HTMLElement).getByRole("button", { name: "Stop" }));
    expect(within(screen.getByRole("dialog", { name: "Stop klyro-worker-like?" })).queryByLabelText("Keep the worktree and branch for a later start")).toBeNull();
  });

  it("links a session's terminal, never a command to type", async () => {
    at("/now");
    routes["GET /api/now"] = nowView({
      needsYou: [{ kind: "session", text: "klyro-worker-o-r-7 waits for you to trust its folder", actions: [{ id: "open-terminal", label: "Open terminal", session: "klyro-worker-o-r-7" }] }],
    });
    render(<App />);
    const need = (await screen.findByText("klyro-worker-o-r-7 waits for you to trust its folder")).closest("li") as HTMLElement;
    expect(within(need).getByRole("link", { name: "Open terminal" }).getAttribute("href")).toBe("/sessions?session=klyro-worker-o-r-7");
    expect(within(need).queryByText(/klyro session attach/)).toBeNull();
  });

  it("adds a track from the form, starts a track's manager and says how to answer the trust prompt", async () => {
    at("/now");
    routes["GET /api/now"] = nowView();
    routes["POST /api/tracks/add"] = { command: "klyro track add o/r#9", text: "Added o/r#9 as a track." };
    routes["POST /api/sessions/start"] = { command: "klyro session start manager o/r#1", text: "Started klyro-manager-o-r-1-abc.", session: "klyro-manager-o-r-1-abc" };
    render(<App />);
    fireEvent.change(await screen.findByLabelText("Add a track"), { target: { value: "o/r#9" } });
    expect(screen.getByText("klyro track add o/r#9")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add track" }));
    const add = screen.getByRole("dialog");
    await act(async () => fireEvent.click(within(add).getByRole("button", { name: "Add track" })));
    expect(posted("/api/tracks/add")).toEqual({ issue: "o/r#9" });
    expect(await within(add).findByText("Added o/r#9 as a track.")).toBeTruthy();
    fireEvent.click(within(add).getByRole("button", { name: "Close" }));

    const lane = screen.getByRole("article", { name: "Track o/r#1" });
    expect(within(lane).getByText("no manager running")).toBeTruthy();
    fireEvent.click(within(lane).getByRole("button", { name: "Start manager" }));
    const start = screen.getByRole("dialog");
    await act(async () => fireEvent.click(within(start).getByRole("button", { name: "Start manager" })));
    expect(posted("/api/sessions/start")).toEqual({ role: "manager", issue: "o/r#1" });
    expect((await within(start).findByRole("link", { name: "Open the terminal" })).getAttribute("href")).toBe("/sessions?session=klyro-manager-o-r-1-abc");
  });

  it("sets a ticket's status and starts its worker from the card's menu", async () => {
    at("/now");
    routes["GET /api/now"] = nowView();
    routes["POST /api/tickets/status"] = { command: "klyro ticket status o/r#2 held", text: "o/r#2 is now held." };
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Actions for o/r#2" }));
    const menu = screen.getByRole("group", { name: "o/r#2 actions" });
    expect(within(menu).queryByRole("button", { name: "Restart worker" })).toBeNull();
    expect(within(menu).getByRole("link", { name: "Open issue" }).getAttribute("href")).toBe("https://github.com/o/r/issues/2");
    fireEvent.click(within(menu).getByRole("button", { name: "Set status" }));
    const dialog = screen.getByRole("dialog");
    // The choice starts at the ticket's own status.
    expect((within(dialog).getByLabelText("Status") as HTMLSelectElement).value).toBe("ready");
    fireEvent.change(within(dialog).getByLabelText("Status"), { target: { value: "held" } });
    expect(within(dialog).getByText("klyro ticket status o/r#2 held")).toBeTruthy();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Set status" })));
    expect(posted("/api/tickets/status")).toEqual({ issue: "o/r#2", status: "held" });
  });

  it("claims a ready ticket through the runner, and restarts a working ticket's worker on its track", async () => {
    at("/now");
    const view = nowView();
    const gone = { ...card(6), activity: { state: "no-worker" as const } };
    routes["GET /api/now"] = { ...view, tracks: [{ ...view.tracks[0]!, columns: { ...view.tracks[0]!.columns, working: [gone] } }] };
    routes["POST /api/tickets/claim"] = { command: "klyro runner --ticket o/r#2", text: "claimed o/r#2 on o/r#1; its worker started.", session: "klyro-worker-o-r-2-abc" };
    routes["POST /api/sessions/start"] = { command: "klyro session start worker o/r#6 --track o/r#1", text: "Started.", session: "klyro-worker-o-r-6-abc" };
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Actions for o/r#2" }));
    fireEvent.click(within(screen.getByRole("group", { name: "o/r#2 actions" })).getByRole("button", { name: "Start worker" }));
    const claim = screen.getByRole("dialog");
    expect(within(claim).getByText("klyro runner --ticket o/r#2")).toBeTruthy();
    await act(async () => fireEvent.click(within(claim).getByRole("button", { name: "Claim and start" })));
    expect(posted("/api/tickets/claim")).toEqual({ issue: "o/r#2" });
    // The trust prompt is never a dead end: the page's terminal, or the command to copy.
    expect(await within(claim).findByText("klyro session attach klyro-worker-o-r-2-abc")).toBeTruthy();
    fireEvent.click(within(claim).getByRole("button", { name: "Close" }));

    fireEvent.click(screen.getByRole("button", { name: "Actions for o/r#6" }));
    const menu = screen.getByRole("group", { name: "o/r#6 actions" });
    expect(within(menu).queryByRole("button", { name: "Start worker" })).toBeNull();
    fireEvent.click(within(menu).getByRole("button", { name: "Restart worker" }));
    const restart = screen.getByRole("dialog");
    await act(async () => fireEvent.click(within(restart).getByRole("button", { name: "Start worker" })));
    expect(posted("/api/sessions/start")).toEqual({ role: "worker", issue: "o/r#6", track: "o/r#1" });
  });

  it("closes the action dialog on Escape and gives focus back", async () => {
    at("/now");
    routes["GET /api/now"] = nowView();
    render(<App />);
    const open = await screen.findByRole("button", { name: "Actions for o/r#2" });
    fireEvent.click(open);
    const set = within(screen.getByRole("group", { name: "o/r#2 actions" })).getByRole("button", { name: "Set status" });
    set.focus();
    fireEvent.click(set);
    const dialog = screen.getByRole("dialog");
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(set);
  });

  it("points a held ticket to the signed answer on a track that requires signatures", async () => {
    at("/now");
    const view = nowView();
    routes["GET /api/now"] = { ...view, tracks: [{ ...view.tracks[0], requireSignature: true }] };
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Actions for o/r#4" }));
    const menu = screen.getByRole("group", { name: "o/r#4 actions" });
    expect(within(menu).queryByRole("button", { name: "Approve merge" })).toBeNull();
    expect(within(menu).getByRole("link", { name: "Approve on Decisions (signed)" }).getAttribute("href")).toBe("/decisions");
    expect(within(menu).getByRole("link", { name: "Open PR" }).getAttribute("href")).toContain("head%3Aklyro%2F4");
  });

  it("peeks at a session at once, and stops a worker keeping its worktree", async () => {
    at("/now");
    routes["GET /api/now"] = nowView();
    routes["POST /api/sessions/peek"] = { command: "klyro session peek klyro-worker-o-r-3 --lines 40", text: "The last 40 lines.", screen: "> Do you want to proceed?\n 1. Yes\n 2. No" };
    routes["POST /api/sessions/stop"] = { command: "klyro session stop klyro-worker-o-r-3 --keep-worktree", text: "Stopped klyro-worker-o-r-3." };
    render(<App />);
    const peekButton = await screen.findByRole("button", { name: "Peek at klyro-worker-o-r-3" });
    await act(async () => fireEvent.click(peekButton));
    const peek = screen.getByRole("dialog");
    expect(await within(peek).findByText(/Do you want to proceed\?/)).toBeTruthy();
    expect(posted("/api/sessions/peek")).toEqual({ session: "klyro-worker-o-r-3", lines: 40 });
    fireEvent.click(within(peek).getByRole("button", { name: "Close" }));

    fireEvent.click(screen.getByRole("button", { name: "Stop klyro-worker-o-r-3" }));
    const stop = screen.getByRole("dialog");
    fireEvent.click(within(stop).getByLabelText("Keep the worktree and branch for a later start"));
    expect(within(stop).getByText("klyro session stop klyro-worker-o-r-3 --keep-worktree")).toBeTruthy();
    await act(async () => fireEvent.click(within(stop).getByRole("button", { name: "Stop" })));
    expect(posted("/api/sessions/stop")).toEqual({ session: "klyro-worker-o-r-3", keepWorktree: true, force: false });
  });

  it("shows what the runner would claim before it runs it", async () => {
    at("/now");
    routes["GET /api/now"] = nowView();
    routes["POST /api/jobs/runner"] = (body: unknown) =>
      (body as { peek: boolean }).peek
        ? { command: "klyro runner --peek", text: "What the runner would claim now; nothing changed.", lines: ["CLAIMABLE o/r#2 o/r#1"] }
        : { command: "klyro runner", text: "The runner ran.", lines: ["claimed o/r#2"] };
    render(<App />);
    const runButton = await screen.findByRole("button", { name: "Run runner" });
    await act(async () => fireEvent.click(runButton));
    const dialog = screen.getByRole("dialog");
    expect(await within(dialog).findByText("CLAIMABLE o/r#2 o/r#1")).toBeTruthy();
    expect(calls.filter((c) => c.path === "/api/jobs/runner").map((c) => c.body)).toEqual([{ peek: true }]);
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Run runner now" })));
    expect(await within(dialog).findByText("claimed o/r#2")).toBeTruthy();
    expect(calls.filter((c) => c.path === "/api/jobs/runner").map((c) => c.body)).toEqual([{ peek: true }, { peek: false }]);
  });
});

describe("away mode in the header", () => {
  it("shows away mode and the away hours, and turns it on", async () => {
    at("/now");
    routes["GET /api/now"] = nowView();
    let on = false;
    routes["GET /api/away"] = () => ({ away: on, ...(on ? { why: "flag", since: "2026-12-10T12:00:00Z" } : {}), hours: { start: "23:00", end: "07:00" }, timeZone: "Europe/Sofia" });
    routes["POST /api/away"] = (body: unknown) => {
      on = (body as { on: boolean }).on;
      return { command: `klyro away ${on ? "on" : "off"}`, away: { away: on, hours: null, timeZone: "UTC" } };
    };
    render(<App />);
    expect(await screen.findByText("Away off")).toBeTruthy();
    expect(screen.getByText("away hours 23:00–07:00 Europe/Sofia")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("klyro away on")).toBeTruthy();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Turn on" })));
    expect(posted("/api/away")).toEqual({ on: true });
    expect(await screen.findByText("Away on")).toBeTruthy();
  });

  it("offers to keep away mode on after the hours while the away hours hold it on", async () => {
    at("/now");
    routes["GET /api/now"] = nowView();
    routes["GET /api/away"] = { away: true, why: "hours", hours: { start: "23:00", end: "07:00" }, timeZone: "Europe/Sofia" };
    routes["POST /api/away"] = { command: "klyro away on", away: { away: true, why: "flag", hours: null, timeZone: "UTC" } };
    render(<App />);
    expect(await screen.findByText("Away (away hours)")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Turn on" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Keep on" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Keep away mode on after the away hours?")).toBeTruthy();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Keep on" })));
    expect(posted("/api/away")).toEqual({ on: true });
  });
});

describe("decisions", () => {
  it("withdraws an open decision with a reason", async () => {
    at("/decisions");
    routes["GET /api/decisions"] = {
      decisions: [
        {
          decision: {
            status: "open",
            postedAt: "2026-12-10T10:00:00Z",
            digest: "d",
            posted: { id: "cache", track: "o/r#1", session: "m", question: "Question cache?", why: "w", evidence: [], options: [], recommended: "x", recommendedBecause: "b", meanwhile: "m", important: false },
          },
          needsSignature: false,
          signature: { state: "unsigned" },
          settled: false,
        },
      ],
      passkey: true,
    };
    routes["POST /api/decisions/cache/withdraw"] = { command: "klyro decision withdraw cache --reason 'not needed'", text: "Withdrew cache." };
    render(<App />);
    const decision = await screen.findByRole("article", { name: "Question cache?" });
    fireEvent.click(within(decision).getByRole("button", { name: "Withdraw" }));
    const dialog = screen.getByRole("dialog");
    expect((within(dialog).getByRole("button", { name: "Withdraw" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText("Why it is no longer needed"), { target: { value: "not needed" } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Withdraw" })));
    expect(posted("/api/decisions/cache/withdraw")).toEqual({ reason: "not needed" });
    expect(await within(dialog).findByText("Withdrew cache.")).toBeTruthy();
  });
});

describe("sessions", () => {
  it("is a view on the localhost page too, and offers no actions over Tailscale", async () => {
    at("/sessions");
    routes["GET /api/sessions"] = { sessions: [worker] };
    const { unmount } = render(<App />);
    expect(await screen.findByRole("button", { name: "Stop klyro-worker-o-r-3" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Sessions" }).getAttribute("aria-current")).toBe("page");
    unmount();
    render(<App remote />);
    expect(await screen.findByText("klyro-worker-o-r-3")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop klyro-worker-o-r-3" })).toBeNull();
  });
});

describe("live updates", () => {
  it("reloads the view when the event stream reports a change, sending the X-Klyro header", async () => {
    at("/now");
    routes["GET /api/now"] = nowView();
    stream = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            // The stream stays open, as the server's does.
            controller.enqueue(new TextEncoder().encode("retry: 5000\n\n: ping\n\nid: 3\nevent: decision\ndata: {\"type\":\"decision\"}\n\n"));
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
      );
    render(<App />);
    await screen.findByRole("article", { name: "Track o/r#1" });
    await vi.waitFor(() => expect(calls.filter((c) => c.path === "/api/now").length).toBeGreaterThanOrEqual(2));
    const events = calls.find((c) => c.path === "/api/events");
    expect(events?.headers["X-Klyro"]).toBe("1");
  });
});
