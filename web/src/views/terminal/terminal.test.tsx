// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/sessions"}
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FINAL_TERMINAL_CLOSE, type SessionRow, TERMINAL_CLOSE } from "../../../../src/web/shared";
import { statusText } from "./LiveTerminal";
import { backoff, chooseSession, chunks, forwardable, groupByTrack, openLink, refLinks, serverError, STORED_SESSION, terminalUrl } from "./protocol";
import { SessionsWorkspace } from "./SessionsWorkspace";

// xterm.js needs a real browser's layout; the page around it is what is tested here.
vi.mock("./LiveTerminal", async (original) => ({
  ...(await original<typeof import("./LiveTerminal")>()),
  LiveTerminal: ({ name, remote }: { name: string; remote: boolean }) => <div data-testid="terminal">{`${name} ${remote ? "read-only" : "live"}`}</div>,
}));

configure({ asyncUtilTimeout: 3_000 });

const row = (name: string, role: string, ref: string, track?: string): SessionRow => ({
  name,
  role,
  ref,
  state: "running",
  startedAt: "2026-12-10T10:00:00Z",
  attach: `klyro session attach ${name}`,
  ...(track !== undefined ? { track } : {}),
});

const SESSIONS = [
  row("klyro-worker-o-r-5-aaa", "worker", "o/r#5", "o/r#1"),
  row("klyro-triage", "triage", "friction"),
  row("klyro-manager-o-r-1-bbb", "manager", "o/r#1", "o/r#1"),
  row("klyro-worker-a-b-9-ccc", "worker", "a/b#9", "a/b#2"),
];

describe("terminal helpers", () => {
  it("backs off 1, 2, 4, 8 and then 15 seconds", () => {
    expect([0, 1, 2, 3, 4, 5, 9].map(backoff)).toEqual([1000, 2000, 4000, 8000, 15000, 15000, 15000]);
  });

  it("splits input into 64 KiB pieces", () => {
    expect(chunks(new Uint8Array(150 * 1024)).map((c) => c.length)).toEqual([65536, 65536, 22528]);
    expect(chunks(new Uint8Array(0))).toEqual([]);
  });

  it("opens the socket on the page's own origin", () => {
    expect(terminalUrl({ protocol: "http:", host: "localhost:6767" }, "klyro-triage")).toBe("ws://localhost:6767/api/v1/sessions/klyro-triage/terminal");
  });

  it("links a worker's ticket and pull request, and a manager's track", () => {
    expect(refLinks("o/r#5", "worker")).toEqual({ issue: "https://github.com/o/r/issues/5", pr: "https://github.com/o/r/pulls?q=is%3Apr%20head%3Aklyro%2F5" });
    expect(refLinks("o/r#1", "manager")).toEqual({ issue: "https://github.com/o/r/issues/1" });
    expect(refLinks("friction", "triage")).toEqual({});
  });

  it("groups sessions by track, the manager first, sessions of no track last", () => {
    expect(groupByTrack(SESSIONS).map((g) => [g.track, g.sessions.map((s) => s.name)])).toEqual([
      ["a/b#2", ["klyro-worker-a-b-9-ccc"]],
      ["o/r#1", ["klyro-manager-o-r-1-bbb", "klyro-worker-o-r-5-aaa"]],
      [undefined, ["klyro-triage"]],
    ]);
  });

  it("chooses ?session= first, then the stored session, each only while it is listed", () => {
    expect(chooseSession(SESSIONS, "?session=klyro-worker-a-b-9-ccc", "klyro-triage")).toBe("klyro-worker-a-b-9-ccc");
    expect(chooseSession(SESSIONS, "?session=x", "klyro-triage")).toBe("klyro-triage");
    expect(chooseSession(SESSIONS, "?session=x", null)).toBeUndefined();
    expect(chooseSession(SESSIONS, "", "klyro-triage")).toBe("klyro-triage");
    expect(chooseSession(SESSIONS, "", "klyro-gone")).toBeUndefined();
    expect(chooseSession(SESSIONS, "", null)).toBeUndefined();
  });

  it("opens only http and https links, in a new tab without opener or referrer", () => {
    const opened: string[][] = [];
    const open = (u: string, t: string, f: string) => opened.push([u, t, f]);
    expect(openLink("https://github.com/o/r/pull/3", open)).toBe(true);
    expect(openLink("http://localhost:3000/", open)).toBe(true);
    for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "vscode://open", "not a url"]) expect(openLink(bad, open)).toBe(false);
    expect(opened).toEqual([
      ["https://github.com/o/r/pull/3", "_blank", "noopener,noreferrer"],
      ["http://localhost:3000/", "_blank", "noopener,noreferrer"],
    ]);
  });

  it("stops trying after a refusal that will not change, and tries again after a failure", () => {
    expect(FINAL_TERMINAL_CLOSE.has(4404)).toBe(true);
    expect(FINAL_TERMINAL_CLOSE.has(1008)).toBe(true);
    expect(FINAL_TERMINAL_CLOSE.has(1011)).toBe(false);
    expect(FINAL_TERMINAL_CLOSE.has(1006)).toBe(false);
    expect(statusText("s", false, false, { kind: "stopped", why: "no Klyro session named s" })).toBe("Not connected: no Klyro session named s. Reload the page to try again.");
  });

  it("sends only the owner's typing while the terminal has focus, never xterm's own replies", () => {
    expect(forwardable("ls\r", true)).toBe(true);
    expect(forwardable("\x1b[A", true)).toBe(true); // arrow up
    expect(forwardable("\x1b[200~pasted\x1b[201~", true)).toBe(true);
    expect(forwardable("ls\r", false)).toBe(false);
    for (const report of ["\x1b[12;40R", "\x1b[0n", "\x1b[?1;2c", "\x1b[>0;276;0c", "\x1b[I", "\x1b[O", "\x1b[8;24;80t", "\x1b[?2004;1$y", "\x1b]11;rgb:1212/1515/1b1b\x1b\\", "\x1b]10;rgb:e6e6/e9e9/efef\x07", "\x1bP1$r0m\x1b\\", "\x1b[12;40R\x1b[0n"]) {
      expect(forwardable(report, true)).toBe(false);
    }
  });

  it("shares the close codes with the server", () => {
    expect(TERMINAL_CLOSE).toEqual({ gone: 4404, refused: 1008, failed: 1011 });
  });

  it("reads the server's refusal", () => {
    expect(serverError('{"error":"no Klyro session named x"}')).toBe("no Klyro session named x");
    expect(serverError("garbage")).toBeUndefined();
  });

  it("says when every key goes to the session", () => {
    expect(statusText("s", false, true, { kind: "live" })).toBe("Typing into s: every key goes to it. Cmd/Ctrl+Escape or a click outside stops.");
    expect(statusText("s", false, false, { kind: "live" })).toMatch(/^Click the terminal to type into s/);
    expect(statusText("s", false, false, { kind: "retrying", inSeconds: 4, why: "gone" })).toBe("Not connected (gone); showing the screen every second and trying again in 4 s.");
    expect(statusText("s", true, true, { kind: "read-only" })).toMatch(/^Read-only over Tailscale/);
  });
});

describe("Sessions page", () => {
  beforeEach(() => {
    // Node's own localStorage, off without --localstorage-file, hides happy-dom's.
    const kept = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), clear: () => kept.clear() });
    history.replaceState(null, "", "/sessions");
    vi.stubGlobal("fetch", async (path: string) => {
      if (path === "/api/sessions") return new Response(JSON.stringify({ sessions: SESSIONS }), { status: 200 });
      if (path.startsWith("/api/v1/sessions/") && path.endsWith("/screen"))
        return new Response(JSON.stringify({ name: "x", screen: "$ plain screen\n", ansi: false, at: "2026-12-10T12:00:00Z" }), { status: 200 });
      return new Response(JSON.stringify({ error: "no route" }), { status: 404 });
    });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("lists sessions by track and shows the picked one's terminal, remembered in the address and for the next visit", async () => {
    render(<SessionsWorkspace remote={false} />);
    expect(await screen.findByRole("heading", { name: "o/r#1" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "No track" })).toBeTruthy();
    expect(screen.getByText("Pick a session to see its terminal.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "klyro-worker-o-r-5-aaa" }));
    expect(screen.getByTestId("terminal").textContent).toBe("klyro-worker-o-r-5-aaa live");
    expect(location.search).toBe("?session=klyro-worker-o-r-5-aaa");
    expect(localStorage.getItem(STORED_SESSION)).toBe("klyro-worker-o-r-5-aaa");
    const bar = screen.getByLabelText("Session");
    expect(within(bar).getByRole("link", { name: "o/r#5" }).getAttribute("href")).toBe("https://github.com/o/r/issues/5");
    expect(within(bar).getByRole("link", { name: "Pull request" })).toBeTruthy();
    expect(within(bar).getByRole("button", { name: "Copy attach command" }).getAttribute("title")).toBe("klyro session attach klyro-worker-o-r-5-aaa");
    cleanup();

    // Over Tailscale: the screen as plain text, read-only, never xterm.js.
    history.replaceState(null, "", "/sessions");
    render(<SessionsWorkspace remote={true} />);
    const plain = await screen.findByLabelText("Screen of klyro-worker-o-r-5-aaa");
    // The pre is drawn before its first read lands, so wait for the text rather than read it at once.
    await waitFor(() => expect(plain.textContent).toBe("$ plain screen\n"));
    expect(screen.queryByTestId("terminal")).toBeNull();
    expect(screen.getByRole("status").textContent).toMatch(/^Read-only over Tailscale/);
  });

  it("does not open a session the address names that is not listed", async () => {
    history.replaceState(null, "", "/sessions?session=klyro-gone");
    render(<SessionsWorkspace remote={false} />);
    await screen.findByRole("heading", { name: "No track" });
    expect(screen.getByText("Pick a session to see its terminal.")).toBeTruthy();
    expect(screen.queryByTestId("terminal")).toBeNull();
  });

  it("opens the session named in the address", async () => {
    history.replaceState(null, "", "/sessions?session=klyro-triage");
    render(<SessionsWorkspace remote={false} />);
    expect((await screen.findByTestId("terminal")).textContent).toBe("klyro-triage live");
    await screen.findByRole("heading", { name: "No track" });
    expect(screen.getByRole("button", { name: "klyro-triage" }).getAttribute("aria-pressed")).toBe("true");
  });
});
