// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingsView } from "../../src/web/shared";
import { App } from "./App";
import { topicOf } from "./live";
import { released } from "./usePoll";

/** The paths the page fetched, in order. */
let calls: string[] = [];
let routes: Record<string, unknown> = {};
/** Whether GET /api/events opens a stream; the test writes to it through `stream`. */
let open = true;
let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
let hidden = false;
let nextId = 1;

const settingsView: SettingsView = {
  settings: { maxWorkingSessions: 3, timeZone: "UTC", awayHours: null, manager: { model: null, effort: null }, worker: { model: null, effort: null }, triage: { model: null, effort: null } },
  tracks: [],
  log: [],
};

beforeEach(() => {
  calls = [];
  routes = { "GET /api/settings": settingsView };
  open = true;
  stream = undefined;
  hidden = false;
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    calls.push(path);
    if (path === "/api/events") {
      if (!open) return new Response("{}", { status: 404 });
      return new Response(new ReadableStream<Uint8Array>({ start: (c) => void (stream = c) }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }
    const answer = routes[`${init.method ?? "GET"} ${path}`];
    if (answer === undefined) return new Response(JSON.stringify({ error: "no route" }), { status: 404 });
    return new Response(JSON.stringify(answer), { status: 200 });
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (document as { visibilityState?: unknown }).visibilityState;
  for (const d of document.querySelectorAll("dialog")) d.remove();
});

/** Lets pending fetches, stream reads and React updates settle. */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await act(async () => {});
}

async function tick(ms: number): Promise<void> {
  await act(async () => vi.advanceTimersByTime(ms));
  await flush();
}

/** The server sends one event; the page reloads after it settles (300 ms). */
async function send(data: Record<string, unknown>): Promise<void> {
  const type = String(data.type);
  stream?.enqueue(new TextEncoder().encode(`id: ${nextId++}\nevent: ${type}\ndata: ${JSON.stringify({ at: "2026-12-11T10:00:00Z", ...data })}\n\n`));
  await flush();
  await tick(300);
}

const loads = (path: string) => calls.filter((c) => c === path).length;

async function show(view: string, remote = false): Promise<void> {
  history.replaceState(null, "", view);
  render(<App remote={remote} />);
  await flush();
  expect(stream).toBeDefined();
}

const changed = (what: string) => ({ type: "changed", what });

describe("every view is live without a click", () => {
  const cases: ReadonlyArray<{ view: string; path: string; event: Record<string, unknown>; other: Record<string, unknown> }> = [
    { view: "/decisions", path: "/api/decisions", event: { type: "decision" }, other: { type: "merged" } },
    { view: "/shipped", path: "/api/shipped", event: { type: "merged" }, other: { type: "decision" } },
    { view: "/settings", path: "/api/settings", event: changed("config"), other: { type: "merged" } },
    { view: "/settings", path: "/api/settings", event: changed("switches"), other: changed("tracks") },
    { view: "/settings", path: "/api/roles", event: changed("config"), other: changed("tracks") },
    { view: "/settings", path: "/api/admin/config", event: changed("config"), other: { type: "session" } },
    { view: "/settings", path: "/api/admin/remote", event: changed("config"), other: { type: "session" } },
    { view: "/updates", path: "/api/updates", event: changed("updates"), other: { type: "decision" } },
    { view: "/improve", path: "/api/improve", event: changed("improve"), other: changed("sessions") },
    { view: "/now", path: "/api/away", event: changed("away"), other: { type: "merged" } },
  ];

  for (const c of cases) {
    it(`${c.view} reloads ${c.path} on a ${String(c.event.what ?? c.event.type)} event, and not on another`, async () => {
      await show(c.view);
      const before = loads(c.path);
      expect(before).toBe(1);
      await send(c.other);
      expect(loads(c.path)).toBe(before);
      await send(c.event);
      expect(loads(c.path)).toBe(before + 1);
    });
  }

  it("Now reloads on any event", async () => {
    await show("/now");
    for (const event of [{ type: "decision" }, { type: "session" }, { type: "merged" }, changed("tracks"), changed("sessions")]) {
      const before = loads("/api/now");
      await send(event);
      expect(loads("/api/now")).toBe(before + 1);
    }
  });

  it("Sessions reloads on a worker's event and on sessions.json", async () => {
    await show("/sessions", true);
    await send({ type: "session" });
    expect(loads("/api/sessions")).toBe(2);
    await send(changed("sessions"));
    expect(loads("/api/sessions")).toBe(3);
    await send({ type: "decision" });
    expect(loads("/api/sessions")).toBe(3);
  });

  const polled: ReadonlyArray<{ view: string; path: string; every: number; remote?: boolean }> = [
    { view: "/now", path: "/api/now", every: 30_000 },
    { view: "/health", path: "/api/health", every: 60_000 },
    { view: "/sessions", path: "/api/sessions", every: 15_000, remote: true },
    { view: "/decisions", path: "/api/away", every: 60_000 },
  ];
  for (const p of polled) {
    it(`${p.view} reads ${p.path} every ${p.every / 1000} s while the stream is open, pauses while the tab is hidden, and catches up as it shows`, async () => {
      await show(p.view, p.remote);
      await tick(p.every);
      expect(loads(p.path)).toBe(2);
      hidden = true;
      await tick(p.every * 3);
      expect(loads(p.path)).toBe(2);
      hidden = false;
      await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
      await flush();
      expect(loads(p.path)).toBe(3);
    });
  }

  it("does not poll a view the stream keeps current while the stream is open", async () => {
    await show("/improve");
    await tick(600_000);
    expect(loads("/api/improve")).toBe(1);
    // Nothing was missed, so showing the tab again reads nothing.
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    await flush();
    expect(loads("/api/improve")).toBe(1);
  });

  it("puts off an event's reload while the tab is hidden, and runs it as the tab shows", async () => {
    await show("/decisions");
    hidden = true;
    await send({ type: "decision" });
    expect(loads("/api/decisions")).toBe(1);
    hidden = false;
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    await flush();
    expect(loads("/api/decisions")).toBe(2);
  });
});

describe("what the owner is doing is never clobbered", () => {
  it("waits while a focused field holds text, and reloads once it loses focus", async () => {
    await show("/settings");
    const zone = screen.getByLabelText("Time zone") as HTMLInputElement;
    expect(zone.value).toBe("UTC");
    zone.focus();
    await send(changed("config"));
    expect(loads("/api/settings")).toBe(1);
    await act(async () => zone.blur());
    await flush();
    expect(loads("/api/settings")).toBe(2);
  });

  it("reloads with a focused field that is empty", async () => {
    await show("/settings");
    const model = screen.getByLabelText("Worker model") as HTMLInputElement;
    expect(model.value).toBe("");
    model.focus();
    await send(changed("config"));
    expect(loads("/api/settings")).toBe(2);
  });

  it("waits while a dialog is open, and reloads once it closes", async () => {
    await show("/decisions");
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.append(dialog);
    await send({ type: "decision" });
    expect(loads("/api/decisions")).toBe(1);
    dialog.remove();
    await act(async () => released());
    await flush();
    expect(loads("/api/decisions")).toBe(2);
  });

  it("reloads once any dialog closes, not only the action dialog", async () => {
    await show("/decisions");
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.append(dialog);
    await send({ type: "decision" });
    expect(loads("/api/decisions")).toBe(1);
    dialog.removeAttribute("open");
    await act(async () => {
      dialog.dispatchEvent(new Event("close"));
    });
    await flush();
    expect(loads("/api/decisions")).toBe(2);
    dialog.remove();
  });
});

describe("the live indicator", () => {
  it("says Live while the stream is open, with no Refresh button anywhere", async () => {
    await show("/now");
    expect(screen.getByText("Live")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
  });

  it("says Reconnecting while the stream is down", async () => {
    open = false;
    history.replaceState(null, "", "/shipped");
    render(<App />);
    await flush();
    expect(screen.getByText("Reconnecting…")).toBeTruthy();
    // The views poll meanwhile.
    await tick(60_000);
    expect(loads("/api/shipped")).toBe(2);
  });
});

describe("stream topics", () => {
  it("names only a topic the page knows", () => {
    expect(topicOf('{"type":"decision"}')).toBe("decision");
    expect(topicOf('{"type":"changed","what":"switches"}')).toBe("switches");
    expect(topicOf('{"type":"changed","what":"renamed"}')).toBeUndefined();
    expect(topicOf('{"type":"other"}')).toBeUndefined();
    expect(topicOf("not json")).toBeUndefined();
  });
});
