// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecisionViewJson, NowView, RolesView, SettingsView, UpdatesView } from "../../src/web/shared";
import type { ConfigView, HealthView, RemoteView } from "../../src/web/shared-admin";
import { App, isRemote, viewFor } from "./App";
import { Markdown } from "./views/Improve";

interface Call {
  readonly path: string;
  readonly body?: unknown;
  readonly headers: Record<string, string>;
}

// The suite runs files in parallel; under load a first render can take over the default second.
configure({ asyncUtilTimeout: 3_000 });

let calls: Call[] = [];
let routes: Record<string, unknown> = {};

beforeEach(() => {
  calls = [];
  routes = {};
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ path, headers: init.headers as Record<string, string>, ...(body !== undefined ? { body } : {}) });
    const key = `${init.method ?? "GET"} ${path}`;
    const answer = routes[key];
    if (answer === undefined) return new Response(JSON.stringify({ error: `no route ${key}` }), { status: 404 });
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

function decision(id: string, extra: { askFirst?: string; needsSignature?: boolean } = {}): DecisionViewJson {
  return {
    decision: {
      status: "open",
      postedAt: "2026-12-10T10:00:00Z",
      digest: `digest-${id}`,
      posted: {
        id,
        track: "o/r#1",
        session: "klyro-manager-o-r-1",
        question: `Question ${id}?`,
        why: "The brief does not say.",
        evidence: [{ fact: "Reads go to GitHub", source: "src/cli.ts:40" }],
        options: [
          { id: "none", label: "No cache", effect: "Always fresh.", example: "Fails offline." },
          { id: "disk", label: "Cache on disk", effect: "Works offline.", example: "Works on a plane." },
        ],
        recommended: "disk",
        recommendedBecause: "Offline use was asked for.",
        meanwhile: "I build the parser.",
        important: false,
        ...(extra.askFirst !== undefined ? { askFirst: extra.askFirst } : {}),
      },
    },
    needsSignature: extra.needsSignature ?? false,
    signature: { state: "unsigned" },
    settled: false,
  };
}

describe("app", () => {
  it("opens the view the address names, and /inbox as Decisions", () => {
    expect(viewFor("/inbox")).toBe("/decisions");
    expect(viewFor("/nowhere")).toBe("/now");
  });

  it("moves between views without reloading, and every API call sends the X-Klyro header", async () => {
    at("/inbox");
    routes["GET /api/decisions"] = { decisions: [], passkey: true };
    routes["GET /api/shipped"] = { days: [], timeZone: "UTC", total: 0 };
    render(<App />);
    expect(await screen.findByText("Nothing waits for you.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Decisions" }).getAttribute("aria-current")).toBe("page");

    fireEvent.click(screen.getByRole("link", { name: "Shipped" }));
    expect(await screen.findByText("Nothing merged in the last 7 days.")).toBeTruthy();
    expect(location.pathname).toBe("/shipped");
    expect(document.title).toBe("Shipped · Klyro");
    expect(calls.every((c) => c.headers["X-Klyro"] === "1")).toBe(true);
  });
});

describe("over Tailscale", () => {
  it("offers only Decisions and Sessions, and sends a passkey answer to the localhost page", async () => {
    expect(isRemote("localhost")).toBe(false);
    expect(isRemote("mac.tail1234.ts.net")).toBe(true);
    expect(viewFor("/settings", true)).toBe("/decisions");
    routes["GET /api/decisions"] = {
      decisions: [decision("plain"), decision("deploy", { askFirst: "production", needsSignature: true })],
      passkey: false,
      remote: true,
    };
    routes["GET /api/sessions"] = { sessions: [{ name: "klyro-worker-x", role: "worker", ref: "o/r#2", state: "running", startedAt: "2026-12-10T10:00:00Z", attach: "a" }] };
    at("/decisions");
    render(<App remote />);
    const nav = screen.getByRole("navigation", { name: "Views" });
    expect(within(nav).getAllByRole("link").map((a) => a.textContent)).toEqual(["Decisions", "Sessions"]);
    const deploy = await screen.findByRole("article", { name: "Question deploy?" });
    expect(within(deploy).getByText("This answer needs your passkey. Register one for this page (above), or give it on the localhost page of the machine Klyro runs on.")).toBeTruthy();
    // Over Tailscale neither the signed answer nor withdrawing it is offered: both are refused there.
    expect(within(deploy).queryAllByRole("button").map((b) => b.textContent)).toEqual([]);
    expect(within(deploy).getByText("A decision that needs your passkey is withdrawn only on the localhost page of the machine Klyro runs on.")).toBeTruthy();
    expect(within(screen.getByRole("article", { name: "Question plain?" })).getAllByRole("button").length).toBe(3);
    expect(screen.queryByText(/No passkey yet/)).toBeNull();
    fireEvent.click(within(nav).getByRole("link", { name: "Sessions" }));
    expect(await screen.findByText("klyro-worker-x")).toBeTruthy();
  });
});

describe("over Tailscale with a passkey for the Tailscale page", () => {
  it("offers to sign there, and asks for the enrollment code before registering", async () => {
    routes["GET /api/decisions"] = { decisions: [decision("deploy", { askFirst: "production", needsSignature: true })], passkey: true, remote: true };
    at("/decisions");
    const { unmount } = render(<App remote />);
    const deploy = await screen.findByRole("article", { name: "Question deploy?" });
    expect(within(deploy).getAllByRole("button").map((b) => b.textContent?.startsWith("Sign: "))).toContain(true);
    unmount();

    routes["GET /api/decisions"] = { decisions: [], passkey: false, remote: true };
    render(<App remote />);
    const register = await screen.findByRole("button", { name: "Register a passkey" });
    expect((register as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "Enrollment code" }), { target: { value: "ABCDE-FGHJK" } });
    expect((register as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("Decisions", () => {
  it("shows the recommendation first and sends a plain answer with its note and digest", async () => {
    at("/decisions");
    routes["GET /api/decisions"] = { decisions: [decision("cache")], passkey: true };
    routes["POST /api/decisions/cache/answer"] = { told: true };
    render(<App />);
    const card = await screen.findByRole("article", { name: "Question cache?" });
    const buttons = within(card).getAllByRole("button").map((b) => b.textContent);
    expect(buttons).toEqual(["Choose: Cache on disk", "Choose: No cache", "Withdraw"]);

    fireEvent.change(within(card).getByRole("textbox", { name: "Note for the session" }), { target: { value: "offline matters" } });
    await act(async () => fireEvent.click(within(card).getByRole("button", { name: "Choose: Cache on disk" })));
    expect(calls.find((c) => c.path === "/api/decisions/cache/answer")?.body).toEqual({ chosen: "disk", note: "offline matters", digest: "digest-cache" });
    expect(await screen.findByText("Answered cache.")).toBeTruthy();
  });

  it("asks for a passkey on an ask-first question, and says so when the browser has none", async () => {
    at("/decisions");
    routes["GET /api/decisions"] = { decisions: [decision("deploy", { askFirst: "production", needsSignature: true })], passkey: false };
    routes["POST /api/decisions/deploy/challenge"] = { challenge: "abc" };
    render(<App />);
    expect(await screen.findByRole("button", { name: "Register a passkey" })).toBeTruthy();
    expect(screen.getByText("asks first: production (passkey)")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Sign: Cache on disk" })));
    expect(await screen.findByText(/Not answered: this browser cannot use passkeys/)).toBeTruthy();
    expect(calls.some((c) => c.path.endsWith("/answer"))).toBe(false);
  });
});

const settingsView: SettingsView = {
  settings: { maxWorkingSessions: 3, timeZone: "UTC", awayHours: null, manager: { model: null, effort: null }, worker: { model: null, effort: "high" }, triage: { model: null, effort: null } },
  tracks: [{ ref: "o/r#1", switches: { autoMerge: false, requireSignature: true, scenarioBeforeMerge: false, requireBriefReview: true, paused: false, readyFloor: 2, qualityGate: true, holdNewDependencies: true } }],
  log: [],
};

describe("Settings", () => {
  it("shows the command a change runs before it is saved, then the command it ran", async () => {
    at("/settings");
    routes["GET /api/settings"] = settingsView;
    routes["POST /api/settings"] = () => ({ command: "klyro config set timeZone Europe/London", settings: { ...settingsView, settings: { ...settingsView.settings, timeZone: "Europe/London" } } });
    render(<App />);
    const zone = await screen.findByLabelText("Time zone");
    fireEvent.change(zone, { target: { value: "Europe/London" } });
    expect(screen.getByText("klyro config set timeZone Europe/London")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));
    expect(calls.find((c) => c.path === "/api/settings" && c.body !== undefined)?.body).toEqual({ kind: "config", key: "timeZone", value: "Europe/London" });
    expect(await screen.findByText("Ran: klyro config set timeZone Europe/London")).toBeTruthy();
  });

  it("keeps an unsaved draft when another field is saved or the page polls", async () => {
    at("/settings");
    routes["GET /api/settings"] = settingsView;
    routes["POST /api/settings"] = () => ({ command: "klyro config set timeZone Europe/London", settings: structuredClone(settingsView) });
    render(<App />);
    fireEvent.change(await screen.findByLabelText("Worker model"), { target: { value: "claude-opus-5-5" } });
    fireEvent.change(screen.getByLabelText("Away hours on"), { target: { checked: true } });
    fireEvent.click(screen.getByLabelText("Away hours on"));
    fireEvent.change(screen.getByLabelText("Time zone"), { target: { value: "Europe/London" } });
    const saves = screen.getAllByRole("button", { name: "Save" });
    await act(async () => fireEvent.click(saves.at(-1) as HTMLElement));
    expect(await screen.findByText(/^Ran:/)).toBeTruthy();
    expect((screen.getByLabelText("Worker model") as HTMLInputElement).value).toBe("claude-opus-5-5");
    expect(screen.getByText("klyro config set sessions.worker.model claude-opus-5-5")).toBeTruthy();
  });

  it("shows the new saved value in a field once the server changes it", async () => {
    at("/settings");
    routes["GET /api/settings"] = settingsView;
    const saved: SettingsView = { ...settingsView, settings: { ...settingsView.settings, worker: { model: "claude-sonnet-5-5", effort: "low" } } };
    routes["POST /api/settings"] = () => ({ command: "klyro config set sessions.worker.model claude-sonnet-5-5", settings: saved });
    render(<App />);
    const model = (await screen.findByLabelText("Worker model")) as HTMLInputElement;
    fireEvent.change(model, { target: { value: "claude-sonnet-5-5" } });
    const save = screen.getAllByRole("button", { name: "Save" }).find((b) => !(b as HTMLButtonElement).disabled);
    await act(async () => fireEvent.click(save as HTMLElement));
    expect(await screen.findByText(/^Ran:/)).toBeTruthy();
    expect(model.value).toBe("claude-sonnet-5-5");
    expect((screen.getByLabelText("Worker effort") as HTMLSelectElement).value).toBe("low");
  });

  it("asks before letting a track merge without asking, and runs it once the owner agrees", async () => {
    at("/settings");
    routes["GET /api/settings"] = settingsView;
    routes["POST /api/settings"] = () => ({ command: "klyro track set o/r#1 autoMerge true", settings: settingsView });
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    render(<App />);
    // Found before act(): act holds back renders until it ends, so a find inside it never sees the page.
    const box = await screen.findByLabelText("o/r#1 merge without asking");
    await act(async () => fireEvent.click(box));
    expect(confirm).toHaveBeenCalledOnce();
    expect(calls.find((c) => c.body !== undefined)?.body).toEqual({ kind: "switch", track: "o/r#1", name: "autoMerge", value: "true" });
  });

  it("asks before turning off the passkey for a track, and changes nothing when the owner declines", async () => {
    at("/settings");
    routes["GET /api/settings"] = settingsView;
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    render(<App />);
    const box = await screen.findByLabelText("o/r#1 passkey for ask-first");
    expect(box.getAttribute("title")).toBe("klyro track set o/r#1 requireSignature false");
    fireEvent.click(box);
    expect(confirm).toHaveBeenCalledOnce();
    expect(calls.filter((c) => c.body !== undefined)).toEqual([]);
  });
});

const rolesView: RolesView = {
  roles: [
    { name: "manager", kind: "session", model: null, effort: null, shipped: "# Klyro rules\n\nManager skill.", additions: "" },
    { name: "worker", kind: "session", model: null, effort: "high", shipped: "# Klyro rules\n\nWorker skill.", additions: "Prefer small commits." },
    { name: "triage", kind: "session", model: null, effort: null, shipped: "# Klyro rules\n\nTriage skill.", additions: "" },
    { name: "klyro-lookup", kind: "agent", model: null, shippedModel: "haiku", tools: "Read, Grep, Glob, Bash", shipped: "You run one lookup.", additions: "" },
  ],
  maxAdditions: 4000,
  passkey: false,
};

describe("Settings roles", () => {
  it("shows each role's effective prompt and saves the owner's additions after asking once more", async () => {
    at("/settings");
    routes["GET /api/settings"] = settingsView;
    routes["GET /api/roles"] = rolesView;
    routes["POST /api/roles/prompt"] = (body: unknown) => ({ command: "klyro role prompt worker --file <file>", added: 9, removed: 0, roles: { ...rolesView, roles: rolesView.roles.map((r) => (r.name === "worker" ? { ...r, additions: (body as { text: string }).text } : r)) } });
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    render(<App />);
    const additions = (await screen.findByLabelText("worker additions")) as HTMLTextAreaElement;
    expect(additions.value).toBe("Prefer small commits.");
    expect(screen.getByText(/Worker skill\.\s+## Owner's additions for worker/)).toBeTruthy();
    expect(screen.getByText("Read, Grep, Glob, Bash")).toBeTruthy();
    expect(screen.getByLabelText("Triage model")).toBeTruthy();
    fireEvent.change(additions, { target: { value: "Prefer small commits. Rebase often." } });
    expect(screen.getByText("klyro role prompt worker --file <file>")).toBeTruthy();
    const card = additions.closest(".card") as HTMLElement;
    await act(async () => fireEvent.click(within(card).getByRole("button", { name: "Save additions" })));
    expect(confirm).toHaveBeenCalledOnce();
    expect(calls.find((c) => c.path === "/api/roles/prompt")?.body).toEqual({ role: "worker", text: "Prefer small commits. Rebase often." });
    expect(await screen.findByText("Ran: klyro role prompt worker --file <file> (+9/-0 characters)")).toBeTruthy();
  });

  it("changes a helper agent's model, and needs the passkey for a prompt once one is registered", async () => {
    at("/settings");
    routes["GET /api/settings"] = settingsView;
    routes["GET /api/roles"] = { ...rolesView, passkey: true };
    routes["POST /api/roles"] = () => ({ command: "klyro role set klyro-lookup model sonnet", roles: { ...rolesView, passkey: true } });
    routes["POST /api/roles/prompt/challenge"] = { challenge: "abc" };
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<App />);
    const model = await screen.findByLabelText("klyro-lookup model");
    fireEvent.change(model, { target: { value: "sonnet" } });
    expect(screen.getByText("klyro role set klyro-lookup model sonnet")).toBeTruthy();
    const card = model.closest(".card") as HTMLElement;
    await act(async () => fireEvent.click(within(card).getByRole("button", { name: "Save" })));
    expect(calls.find((c) => c.path === "/api/roles" && c.body !== undefined)?.body).toEqual({ kind: "set", role: "klyro-lookup", key: "model", value: "sonnet" });
    expect(await screen.findByText("Ran: klyro role set klyro-lookup model sonnet")).toBeTruthy();

    // This browser has no passkeys: nothing is sent.
    fireEvent.change(screen.getByLabelText("manager additions"), { target: { value: "Be brief." } });
    const manager = (screen.getByLabelText("manager additions") as HTMLElement).closest(".card") as HTMLElement;
    await act(async () => fireEvent.click(within(manager).getByRole("button", { name: "Save additions" })));
    expect(await screen.findByText(/^Not changed: .*passkeys/)).toBeTruthy();
    expect(calls.some((c) => c.path === "/api/roles/prompt")).toBe(false);
  });
});

describe("Now", () => {
  it("shows what needs the owner and each track's tickets by status", async () => {
    at("/now");
    const empty = { new: [], ready: [], working: [], review: [], held: [], done: [] };
    const now: NowView = {
      at: new Date().toISOString(),
      needsYou: [{ kind: "session", text: "klyro-worker-o-r-7 waits for you to trust its folder", command: "klyro session attach klyro-worker-o-r-7" }],
      tracks: [
        {
          ref: "o/r#1",
          title: "Cache work",
          url: "https://github.com/o/r/issues/1",
          paused: false,
          requireSignature: true,
          fresh: true,
          columns: { ...empty, working: [{ ref: "o/r#2", title: "Parser", url: "https://github.com/o/r/issues/2", askBeforeMerge: false, blocked: false }] },
        },
      ],
      sessions: [],
      health: [{ name: "config", status: "ok", detail: "valid" }],
    };
    routes["GET /api/now"] = now;
    render(<App />);
    expect(await screen.findByText("klyro session attach klyro-worker-o-r-7")).toBeTruthy();
    const working = screen.getByRole("region", { name: "working, 1" });
    expect(within(working).getByRole("link").textContent).toContain("Parser");
    expect(screen.getByText("No sessions are running.")).toBeTruthy();
  });

  it("shows the first 5 review cards per track, the ones that need a look first", async () => {
    at("/now");
    const card = (n: number, extra: Partial<NowView["tracks"][number]["columns"]["review"][number]> = {}) => ({
      ref: `o/r#${n}`,
      title: `T${n}`,
      url: `https://github.com/o/r/issues/${n}`,
      askBeforeMerge: false,
      blocked: false,
      ...extra,
    });
    const review = [card(10), card(11), card(12), card(13), card(14, { askBeforeMerge: true }), card(15, { blocked: true }), card(16, { problem: "checks failed" })];
    const empty = { new: [], ready: [], working: [], review: [], held: [], done: [] };
    routes["GET /api/now"] = {
      at: new Date().toISOString(),
      needsYou: [],
      tracks: [{ ref: "o/r#1", title: "Cache work", url: "https://github.com/o/r/issues/1", paused: false, requireSignature: true, fresh: true, columns: { ...empty, review } }],
      sessions: [],
      health: [],
    } satisfies NowView;
    render(<App />);
    const column = await screen.findByRole("region", { name: "review, 7" });
    const titles = within(column)
      .getAllByRole("link")
      .map((a) => a.textContent ?? "");
    expect(titles.slice(0, 5).map((t) => /T\d+/.exec(t)?.[0])).toEqual(["T16", "T15", "T14", "T10", "T11"]);
    expect(titles[5]).toBe("and 2 more");
  });

  it("shows what each worker really does, stuck ones first, and counts what needs the owner in the title", async () => {
    at("/now");
    const at0 = Date.parse("2026-12-10T12:00:00Z");
    const ago = (min: number) => new Date(at0 - min * 60_000).toISOString();
    const card = (n: number, activity: NowView["tracks"][number]["columns"]["working"][number]["activity"]) => ({
      ref: `o/r#${n}`,
      title: `T${n}`,
      url: `https://github.com/o/r/issues/${n}`,
      askBeforeMerge: false,
      blocked: false,
      ...(activity !== undefined ? { activity } : {}),
    });
    const working = [card(2, { state: "working", since: ago(1) }), card(3, { state: "waiting-permission", since: ago(12) }), card(4, { state: "waiting-manager", since: ago(5), detail: "Which cache?" })];
    const empty = { new: [], ready: [], working: [], review: [], held: [], done: [] };
    routes["GET /api/now"] = {
      at: new Date(at0).toISOString(),
      needsYou: [{ kind: "session", text: "o/r#3: worker waiting for permission 32 min; the manager has not cleared it in 20 min. Attach and pick an option.", command: "klyro session attach w-3" }],
      tracks: [{ ref: "o/r#1", title: "Cache work", url: "https://github.com/o/r/issues/1", paused: false, requireSignature: true, fresh: true, columns: { ...empty, working } }],
      sessions: [{ name: "w-3", role: "worker", ref: "o/r#3", state: "needs-attention", startedAt: ago(60), attach: "klyro session attach w-3", activity: { state: "waiting-permission", since: ago(12) } }],
      health: [],
    } satisfies NowView;
    render(<App />);
    const column = await screen.findByRole("region", { name: "working, 3" });
    const cards = within(column).getAllByRole("link").map((a) => a.textContent ?? "");
    expect(cards).toEqual(["#3 T3waiting for permission 12 min", "#4 T4waiting on manager 5 min: Which cache?", "#2 T2working"]);
    expect(screen.getByRole("cell", { name: "waiting for permission 12 min" })).toBeTruthy();
    expect(document.title).toBe("(1) Now · Klyro");
  });
});

describe("Updates", () => {
  const updatesView: UpdatesView = {
    commit: "aaaaaaa1111111",
    built: "aaaaaaa1111111",
    upstream: "origin/main",
    behind: 2,
    fetchedAt: "2026-12-10T11:00:00Z",
    available: [
      { type: "fix", text: "Drafts survive a slow load.", file: "changes/flake.md", commit: "c2", date: "2026-12-10T10:00:00Z", pr: 18 },
      { type: "feature", text: "A new Updates page.", file: "changes/updates.md", commit: "c1", date: "2026-12-09T10:00:00Z", pr: 17 },
    ],
    installed: [{ type: "change", text: "Older work.", file: "changes/old.md", commit: "c0", date: "2026-12-01T10:00:00Z" }],
    unlisted: 0,
    repoUrl: "https://github.com/o/r",
    log: [],
  };

  it("lists what an update brings with links to each PR, and updates once the owner agrees", async () => {
    at("/updates");
    const running: UpdatesView = { ...updatesView, update: { state: "running", startedAt: "2026-12-10T12:00:00Z", by: "page", pid: 1 }, log: ["fetching origin/main"] };
    let started = false;
    routes["GET /api/updates"] = () => (started ? running : updatesView);
    routes["POST /api/updates/run"] = () => {
      started = true;
      return running;
    };
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    render(<App />);
    expect(await screen.findByText("Drafts survive a slow load.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "PR 18" }).getAttribute("href")).toBe("https://github.com/o/r/pull/18");
    expect(screen.getByText("Older work.")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Update (2 changes)" })));
    expect(confirm).toHaveBeenCalledOnce();
    expect(calls.some((c) => c.path === "/api/updates/run" && c.body !== undefined)).toBe(true);
    expect(await screen.findByText("Updating… this takes a few minutes.")).toBeTruthy();
    expect(screen.getByText("fetching origin/main")).toBeTruthy();
  });

  it("says why it cannot update, and offers no button", async () => {
    at("/updates");
    routes["GET /api/updates"] = { ...updatesView, blocked: "/k has local changes; commit or discard them first" };
    render(<App />);
    expect(await screen.findByText("Cannot update from here: /k has local changes; commit or discard them first.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Update/ })).toBeNull();
  });
});

describe("Updates when offline", () => {
  it("says the list may be old when the check could not fetch", async () => {
    at("/updates");
    routes["GET /api/updates"] = { behind: 0, available: [], installed: [], unlisted: 0, log: [], upstream: "origin/main", commit: "a", built: "a" };
    routes["POST /api/updates/check"] = { behind: 0, available: [], installed: [], unlisted: 0, log: [], upstream: "origin/main", commit: "a", built: "a", fetchFailed: true };
    render(<App />);
    const check = await screen.findByRole("button", { name: "Check now" });
    await act(async () => fireEvent.click(check));
    expect(await screen.findByText("Could not reach origin/main; this list is from the last check that worked.")).toBeTruthy();
  });
});

describe("Health", () => {
  const health: HealthView = {
    at: new Date().toISOString(),
    passkey: false,
    checks: [
      { name: "config", status: "ok", detail: "valid" },
      { name: "jobs", status: "warn", detail: "runner not scheduled", fixes: [{ kind: "action", action: "install", label: "Install the scheduled jobs", command: "klyro install" }] },
      { name: "github", status: "fail", detail: "no token", fixes: [{ kind: "command", command: "gh auth login", why: "signs you in to GitHub in a browser; only you can do that" }] },
    ],
  };

  it("shows every check, runs a fix with a button and shows the command it ran", async () => {
    at("/health");
    routes["GET /api/health"] = health;
    routes["GET /api/health?refresh=1"] = health;
    routes["GET /api/health/jobs"] = {};
    routes["POST /api/health/run"] = { command: "klyro triage", ok: true, lines: ["triage: started klyro-triage for 2 entries"] };
    render(<App />);
    expect(await screen.findByText("runner not scheduled")).toBeTruthy();
    // Read once, with the first answer about the checks.
    expect(calls.filter((c) => c.path === "/api/health/jobs")).toHaveLength(1);
    // What only the owner can do is a command to copy, with why.
    expect(screen.getByText("gh auth login")).toBeTruthy();
    expect(screen.getByText(/only you can do that/)).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Start the triage now" })));
    expect(calls.find((c) => c.path === "/api/health/run")?.body).toEqual({ action: "triage" });
    expect(await screen.findByText("triage: started klyro-triage for 2 entries")).toBeTruthy();
  });

  it("asks before uninstalling the jobs, and sends nothing when the owner declines", async () => {
    at("/health");
    routes["GET /api/health"] = health;
    routes["GET /api/health/jobs"] = {};
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    render(<App />);
    const button = await screen.findByRole("button", { name: "Uninstall the scheduled jobs" });
    fireEvent.click(button);
    expect(confirm).toHaveBeenCalledOnce();
    expect(calls.some((c) => c.path === "/api/health/run")).toBe(false);
  });

  it("signs uninstalling the jobs once a passkey is registered, and sends nothing unsigned", async () => {
    at("/health");
    routes["GET /api/health"] = { ...health, passkey: true };
    routes["GET /api/health/jobs"] = {};
    routes["POST /api/admin/sign"] = { challenge: "abc" };
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<App />);
    expect(await screen.findByText("runner not scheduled")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Uninstall the scheduled jobs" })));
    expect(calls.find((c) => c.path === "/api/admin/sign")?.body).toEqual({ action: { kind: "admin", action: { id: "uninstall" } } });
    // This browser has no passkeys: the uninstall is never sent unsigned.
    expect(calls.some((c) => c.path === "/api/health/run")).toBe(false);
  });
});

describe("Settings admin", () => {
  const remote: RemoteView = {
    enabled: true,
    login: "owner@example.com",
    localUrl: "http://localhost:6767/now",
    remoteUrl: "https://mac.tail1234.ts.net:8443/decisions",
    route: { ok: true, detail: "The route is in place." },
    httpsPort: 8443,
    keys: [{ id: "phonekey123456", label: "phone", origin: "https://mac.tail1234.ts.net:8443", registeredAt: new Date().toISOString() }],
    passkey: { registered: false },
  };
  const config: ConfigView = {
    configFile: "/h/.config/klyro/config.json",
    stateDir: "/h/.local/state/klyro",
    passkey: false,
    fields: [{ key: "janitor.intervalMinutes", group: "janitor", type: "integer", nullable: false, min: 10, max: 1440, value: "60", default: "60", set: false, signed: false }],
  };

  it("shows both addresses, the config paths, and changes any key with the command it runs", async () => {
    at("/settings");
    routes["GET /api/settings"] = settingsView;
    routes["GET /api/admin/remote"] = remote;
    routes["GET /api/admin/config"] = config;
    routes["POST /api/admin/config"] = { command: "klyro config set janitor.intervalMinutes 120", config };
    render(<App />);
    expect(await screen.findByText("https://mac.tail1234.ts.net:8443/decisions")).toBeTruthy();
    expect(screen.getByText("http://localhost:6767/now")).toBeTruthy();
    expect(await screen.findByText("/h/.config/klyro/config.json")).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/janitor\.intervalMinutes/), { target: { value: "120" } });
    expect(screen.getByText("klyro config set janitor.intervalMinutes 120")).toBeTruthy();
    const row = (screen.getByLabelText(/janitor\.intervalMinutes/) as HTMLElement).closest(".row") as HTMLElement;
    await act(async () => fireEvent.click(within(row).getByRole("button", { name: "Save" })));
    expect(calls.find((c) => c.path === "/api/admin/config" && c.body !== undefined)?.body).toEqual({ key: "janitor.intervalMinutes", value: "120" });
    expect(await screen.findByText("Ran: klyro config set janitor.intervalMinutes 120")).toBeTruthy();
  });

  it("needs the passkey to remove a device key once one is registered, and sends nothing without it", async () => {
    at("/settings");
    routes["GET /api/settings"] = settingsView;
    routes["GET /api/admin/remote"] = { ...remote, passkey: { registered: true, registeredAt: new Date().toISOString() } };
    routes["GET /api/admin/config"] = config;
    routes["POST /api/admin/sign"] = { challenge: "abc" };
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<App />);
    const button = await screen.findByTitle("klyro remote keys remove phonekey1234");
    await act(async () => fireEvent.click(button));
    // This browser has no passkeys: the action is never sent unsigned.
    expect(calls.some((c) => c.path === "/api/admin/action")).toBe(false);
  });
});

describe("scorecard text", () => {
  it("shows tables and bold as elements, and markup in the text as text", () => {
    const { container } = render(<Markdown text={"# Week **12**\n| Metric | Value |\n|---|---:|\n| merged | **3** |\n- <b>raw</b> item"} />);
    expect(container.querySelector("h3 strong")?.textContent).toBe("12");
    expect([...container.querySelectorAll("th")].map((c) => c.textContent)).toEqual(["Metric", "Value"]);
    expect([...container.querySelectorAll("td")].map((c) => c.textContent)).toEqual(["merged", "3"]);
    expect(container.querySelector("td strong")?.textContent).toBe("3");
    expect(container.querySelector("li")?.textContent).toBe("<b>raw</b> item");
    expect(container.querySelector("b")).toBeNull();
  });
});
