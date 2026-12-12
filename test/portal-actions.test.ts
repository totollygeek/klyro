import { request } from "node:http";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Inbox } from "../src/decisions/inbox.js";
import { PasskeyStore } from "../src/decisions/passkey.js";
import { EnrollmentStore, RemoteKeyStore } from "../src/decisions/remote-keys.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import { SessionError, SessionService, type SessionView } from "../src/sessions/service.js";
import { InvalidRequest, Refusal } from "../src/refusal.js";
import { parseBrief, withBrief } from "../src/tickets/brief.js";
import { SettingsService } from "../src/settings.js";
import { parseIssueRef } from "../src/tickets/ref.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { awayControl, type AwayControl, type PortalActions, portalActions } from "../src/web/actions.js";
import { API_ROUTES, matchRoute, type RouteContext } from "../src/web/api.js";
import { actionResultSchema, awayResultSchema, awaySchema } from "../src/web/schemas-actions.js";
import { startRemoteServer, type RunningRemoteServer } from "../src/web/remote.js";
import { actionHandlers, parse, type RunningInboxServer, startInboxServer } from "../src/web/server.js";
import { actionCommand } from "../src/web/shared-actions.js";
import type { AwayView } from "../src/web/shared-actions.js";
import { WebViews } from "../src/web/views.js";
import { loadConfig } from "../src/config.js";
import { sampleDecision } from "./decision-fixtures.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import { FakeGitHub } from "./fake-github.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const closing: Array<RunningInboxServer | RunningRemoteServer> = [];
afterEach(async () => {
  for (const s of closing.splice(0)) await s.close();
});

/** Records each call and answers with the command it stands for, as the real actions do. */
function fakeActions() {
  const seen: unknown[][] = [];
  const answer = (name: string, args: unknown[], command: string) => {
    seen.push([name, ...args]);
    return Promise.resolve({ command, text: `${name} done` });
  };
  const actions: PortalActions = {
    addTrack: (issue) => answer("addTrack", [issue], actionCommand({ kind: "track-add", issue })),
    removeTrack: (issue) => answer("removeTrack", [issue], actionCommand({ kind: "track-remove", issue })),
    startSession: (role, issue, track) =>
      answer("startSession", [role, issue, track], actionCommand({ kind: "session-start", role, issue, ...(track !== undefined ? { track } : {}) })),
    claimTicket: (issue) => answer("claimTicket", [issue], actionCommand({ kind: "ticket-claim", issue })),
    stopSession: (session, o) => answer("stopSession", [session, o], actionCommand({ kind: "session-stop", session, ...o })),
    sendSession: async (session, text) => {
      if (session === "busy") throw new Refusal("busy shows a Claude Code menu waiting for a choice");
      return answer("sendSession", [session, text], actionCommand({ kind: "session-send", session, text }));
    },
    chooseSession: (session, option) => answer("chooseSession", [session, option], actionCommand({ kind: "session-choose", session, option })),
    peekSession: async (session, lines) => ({ ...(await answer("peekSession", [session, lines], actionCommand({ kind: "session-peek", session, lines }))), screen: "> 1. Yes" }),
    setTicketStatus: (issue, status) => answer("setTicketStatus", [issue, status], actionCommand({ kind: "ticket-status", issue, status })),
    approveMerge: (issue) => answer("approveMerge", [issue], actionCommand({ kind: "approve-merge", issue })),
    runRunner: async (peek) => ({ ...(await answer("runRunner", [peek], actionCommand({ kind: "runner", peek }))), lines: ["NOTHING READY"] }),
    runClerk: async (dryRun) => ({ ...(await answer("runClerk", [dryRun], actionCommand({ kind: "clerk", dryRun }))), lines: ["0 events would be written."] }),
  };
  return { actions, seen };
}

function fakeAway() {
  const view: { on: boolean } = { on: false };
  const set: boolean[] = [];
  const read = (): AwayView => ({ away: view.on, ...(view.on ? { why: "flag" as const, since: "2026-12-10T12:00:00.000Z" } : {}), hours: null, timeZone: "UTC" });
  const away: AwayControl = {
    view: async () => read(),
    set: async (on) => {
      set.push(on);
      view.on = on;
      return read();
    },
  };
  return { away, set };
}

async function base() {
  const dir = await tempDir();
  const clock = new FakeClock();
  const registry = new TrackRegistry(join(dir, "tracks.json"));
  await registry.add(parseIssueRef("o/r#1"), new Date(0));
  const events = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
  const passkeys = new PasskeyStore(join(dir, "passkey.json"));
  const remoteKeys = new RemoteKeyStore(join(dir, "remote-keys.json"), clock);
  const inbox = new Inbox({
    store: new DecisionStore({ dir: join(dir, "decisions"), clock }),
    passkeys,
    remoteKeys,
    registry,
    events,
    blindPick: async () => ({ state: "failed", error: "off" }),
    url: "http://localhost/inbox",
    now: () => clock.now(),
  });
  const configFile = join(dir, "config.json");
  await writeFile(configFile, JSON.stringify({ timeZone: "UTC" }));
  const settings = new SettingsService({ configFile, registry, logFile: join(dir, "settings.log"), clock });
  const views = new WebViews({
    registry,
    tracks: async () => {
      throw new Error("not signed in to GitHub");
    },
    sessions: async () => ({ list: async () => [] }),
    store: inbox.store,
    events,
    doctor: async () => [],
    config: async () => (await loadConfig(configFile)).config,
    settings,
    clock,
  });
  return { dir, clock, inbox, passkeys, remoteKeys, settings, views };
}

async function local(options: { actions?: boolean } = {}) {
  const b = await base();
  const { actions, seen } = fakeActions();
  const { away, set } = fakeAway();
  const server = await startInboxServer({
    inbox: b.inbox,
    passkeys: b.passkeys,
    clock: b.clock,
    port: 0,
    views: b.views,
    settings: b.settings,
    ...(options.actions !== false ? { actions, away } : {}),
  });
  closing.push(server);
  const origin = `http://localhost:${server.port}`;
  const api = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${origin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "X-Klyro": "1", Origin: origin, ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown> };
  };
  return { ...b, server, api, seen, set };
}

describe("owner actions on the localhost page", () => {
  it("runs each action through its service and answers with the command it stands for", async () => {
    // The handlers alone: the server's header, origin and JSON rules have their own tests below.
    const { actions, seen } = fakeActions();
    const handlers = actionHandlers(actions, async () => {
      throw new Error("no handler");
    });
    const call = async (path: string, body: unknown) => {
      const match = matchRoute("POST", path.replace(/^\/api(\/v1)?/, ""));
      const route = match.route;
      if (route === undefined) throw new Error(`no route ${path}`);
      const handler = handlers[route.id];
      if (handler === undefined) throw new Error(`no handler for ${route.id}`);
      return handler({ body: parse(route.body as never, body) } as unknown as RouteContext);
    };
    const cases: Array<[string, unknown, unknown[], string]> = [
      ["/api/v1/tracks/add", { issue: "o/r#9" }, ["addTrack", "o/r#9"], "klyro track add o/r#9"],
      ["/api/tracks/remove", { issue: "o/r#9" }, ["removeTrack", "o/r#9"], "klyro track remove o/r#9"],
      ["/api/sessions/start", { role: "manager", issue: "o/r#1" }, ["startSession", "manager", "o/r#1", undefined], "klyro session start manager o/r#1"],
      ["/api/sessions/start", { role: "worker", issue: "o/r#2", track: "o/r#1" }, ["startSession", "worker", "o/r#2", "o/r#1"], "klyro session start worker o/r#2 --track o/r#1"],
      ["/api/tickets/claim", { issue: "o/r#2" }, ["claimTicket", "o/r#2"], "klyro runner --ticket o/r#2"],
      ["/api/sessions/stop", { session: "w-1", keepWorktree: true }, ["stopSession", "w-1", { keepWorktree: true, force: false }], "klyro session stop w-1 --keep-worktree"],
      ["/api/sessions/send", { session: "w-1", text: "go on" }, ["sendSession", "w-1", "go on"], "klyro session send w-1 'go on'"],
      ["/api/sessions/choose", { session: "w-1", option: 2 }, ["chooseSession", "w-1", 2], "klyro session choose w-1 2"],
      ["/api/sessions/peek", { session: "w-1" }, ["peekSession", "w-1", 40], "klyro session peek w-1 --lines 40"],
      ["/api/tickets/status", { issue: "o/r#2", status: "held" }, ["setTicketStatus", "o/r#2", "held"], "klyro ticket status o/r#2 held"],
      ["/api/tickets/approve-merge", { issue: "o/r#2" }, ["approveMerge", "o/r#2"], "klyro ticket approve-merge o/r#2"],
      ["/api/jobs/runner", { peek: true }, ["runRunner", true], "klyro runner --peek"],
      ["/api/jobs/clerk", {}, ["runClerk", false], "klyro clerk"],
    ];
    for (const [path, body, expected, command] of cases) {
      expect(actionResultSchema.parse(await call(path, body)).command, path).toBe(command);
      expect(seen.at(-1), path).toEqual(expected);
    }
  });

  it("refuses a body its schema does not allow, and says why a session refused", async () => {
    const s = await local();
    expect((await s.api("/api/sessions/choose", { session: "w-1", option: 12 })).status).toBe(400);
    expect((await s.api("/api/sessions/send", { session: "w-1", text: "   " })).status).toBe(400);
    expect((await s.api("/api/sessions/start", { role: "triage", issue: "o/r#1" })).status).toBe(400);
    // Only a worker takes a track; a manager's is refused, not dropped.
    const managed = await s.api("/api/sessions/start", { role: "manager", issue: "o/r#1", track: "o/r#1" });
    expect(managed.status).toBe(400);
    expect(JSON.stringify(managed.body)).toContain("only a worker takes a track");
    expect((await s.api("/api/jobs/runner", { peek: true, extra: 1 })).status).toBe(400);
    const busy = await s.api("/api/sessions/send", { session: "busy", text: "hi" });
    expect(busy).toEqual({ status: 409, body: { error: "busy shows a Claude Code menu waiting for a choice" } });
    expect(s.seen).toEqual([]);
  });

  it("refuses every action without its header, from another page, without an origin, or not in JSON", async () => {
    const s = await local();
    const posts = API_ROUTES.filter((r) => r.method === "POST" && ["/tracks/", "/sessions/", "/tickets/", "/jobs/", "/away"].some((p) => r.path.startsWith(p)));
    expect(posts.length).toBe(13);
    for (const route of posts) {
      const path = `/api/v1${route.path}`;
      expect((await s.api(path, {}, { "X-Klyro": "0" })).status, path).toBe(403);
      expect((await s.api(path, {}, { Origin: "http://evil.example" })).status, path).toBe(403);
      expect((await s.api(path, "{}", { "Content-Type": "text/plain" })).status, path).toBe(415);
    }
    // fetch always sends an Origin for a POST; a raw request can leave it out.
    const noOrigin = await new Promise<number>((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port: s.server.port, path: "/api/jobs/runner", method: "POST", headers: { Host: `localhost:${s.server.port}`, "X-Klyro": "1", "Content-Type": "application/json" } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end("{}");
    });
    expect(noOrigin).toBe(403);
    expect(s.seen).toEqual([]);
    expect(s.set).toEqual([]);
  });

  it("answers 404 for the actions when the server has none", async () => {
    const s = await local({ actions: false });
    expect((await s.api("/api/jobs/runner", {})).status).toBe(404);
    expect((await s.api("/api/away")).status).toBe(404);
  });

  it("withdraws an open decision and turns away mode on and off", async () => {
    const s = await local();
    await s.inbox.post(sampleDecision({ id: "cache" }));
    const withdrawn = await s.api("/api/decisions/cache/withdraw", { reason: "not needed" });
    expect(withdrawn).toEqual({ status: 200, body: { command: "klyro decision withdraw cache --reason 'not needed'", text: "Withdrew cache." } });
    expect((await s.inbox.store.get("cache")).status).toBe("withdrawn");
    expect((await s.api("/api/decisions/nope/withdraw", { reason: "x" })).status).toBe(409);

    expect(awaySchema.parse((await s.api("/api/away")).body).away).toBe(false);
    const on = await s.api("/api/away", { on: true });
    expect(awayResultSchema.parse(on.body)).toMatchObject({ command: "klyro away on", away: { away: true, why: "flag" } });
    expect(s.set).toEqual([true]);
  });
});

describe("away mode", () => {
  it("reads and sets the flag `klyro away` uses, with the away hours", async () => {
    const paths = await tempPaths();
    const clock = new FakeClock(Date.parse("2026-12-10T12:00:00Z"));
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({ timeZone: "Europe/Sofia", awayHours: { start: "23:00", end: "07:00" } }));
    const control = awayControl({ paths, clock });
    expect(await control.view()).toEqual({ away: false, hours: { start: "23:00", end: "07:00" }, timeZone: "Europe/Sofia" });
    expect(await control.set(true)).toMatchObject({ away: true, why: "flag", since: "2026-12-10T12:00:00.000Z" });
    expect((await control.set(false)).away).toBe(false);
  });
});

const HOST = "mac.tail1234.ts.net";
const ORIGIN = `https://${HOST}:8443`;

async function remote() {
  const b = await base();
  const { away, set } = fakeAway();
  const enrollment = new EnrollmentStore(join(b.dir, "remote-enroll.json"), b.clock);
  const server = await startRemoteServer({
    inbox: b.inbox,
    views: b.views,
    settings: b.settings,
    remoteKeys: b.remoteKeys,
    enrollment,
    away,
    clock: b.clock,
    port: 0,
    host: HOST,
    httpsPort: 8443,
    login: "owner@example.com",
    whois: async () => ({ login: "owner@example.com", tagged: false }),
    isTailnet: () => true,
  });
  closing.push(server);
  const call = (path: string, body?: unknown) =>
    new Promise<{ status: number; json: () => any }>((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = request(
        {
          host: "127.0.0.1",
          port: server.port,
          path,
          method: data === undefined ? "GET" : "POST",
          headers: {
            Host: `${HOST}:8443`,
            "X-Forwarded-For": "100.64.0.9",
            "Tailscale-User-Login": "owner@example.com",
            "X-Klyro": "1",
            ...(data === undefined ? {} : { "Content-Type": "application/json", Origin: ORIGIN }),
          },
        },
        (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, json: () => JSON.parse(text) }));
        },
      );
      req.on("error", reject);
      req.end(data);
    });
  const phone = new SoftAuthenticator(ORIGIN, HOST);
  const enroll = async () => {
    const { code } = await enrollment.issue();
    const options = await call("/api/v1/passkey/options", { code });
    expect((await call("/api/v1/passkey/register", { response: phone.register(options.json()), label: "phone" })).status).toBe(200);
  };
  return { ...b, call, set, phone, enroll };
}

describe("owner actions over Tailscale", () => {
  it("refuses every local-only action, and lets a decision be withdrawn", async () => {
    const r = await remote();
    for (const route of API_ROUTES.filter((x) => x.remote === "local-only" && x.method === "POST" && ["/tracks/", "/sessions/", "/tickets/", "/jobs/"].some((p) => x.path.startsWith(p)))) {
      expect((await r.call(`/api/v1${route.path}`, {})).status, route.path).toBe(403);
    }
    await r.inbox.post(sampleDecision({ id: "cache" }));
    expect((await r.call("/api/v1/decisions/cache/withdraw", { reason: "asked twice" })).status).toBe(200);
    expect((await r.inbox.store.get("cache")).withdrawn?.reason).toBe("asked twice");
  });

  it("reads away mode, and changes it only signed by a remote passkey for exactly that change", async () => {
    const r = await remote();
    expect((await r.call("/api/v1/away")).status).toBe(200);
    const unsigned = await r.call("/api/v1/away", { on: true });
    expect(unsigned.status).toBe(403);
    expect(r.set).toEqual([]);
    await r.enroll();
    const off = (await r.call("/api/v1/sign/challenge", { action: { kind: "away", on: false } })).json();
    // Signed for off, sent as on: refused.
    expect((await r.call("/api/v1/away", { on: true, assertion: r.phone.sign(off) })).status).toBe(403);
    const onOptions = (await r.call("/api/v1/sign/challenge", { action: { kind: "away", on: true } })).json();
    const signed = await r.call("/api/v1/away", { on: true, assertion: r.phone.sign(onOptions) });
    expect(signed.status).toBe(200);
    expect(signed.json()).toMatchObject({ command: "klyro away on", away: { away: true } });
    expect(r.set).toEqual([true]);
  });
});

describe("the real owner actions, on a fake GitHub", () => {
  /** A track o/r#1 with ticket o/r#2, a new ticket whose brief is complete but not reviewed. */
  async function real() {
    const gh = new FakeGitHub();
    gh.addIssue("o/r#1", { title: "Track", subIssues: ["o/r#2"] });
    const brief = parseBrief(
      "## Goal\n\nG\n\n## Acceptance\n\n- `klyro x` prints y\n\n## Security\n\nNone: the change only rewords a help line.\n\n## Out of scope\n\nNone.\n\n## Accepted edge cases\n\nNone.",
      "write",
    );
    gh.addIssue("o/r#2", { title: "Ticket", labels: ["klyro:new"], body: withBrief("", brief) });
    const paths = await tempPaths();
    // No tmux server runs: no session is live.
    const runner = fakeRunner((program) => (program === "tmux" ? { code: 1, stderr: "no server running on /tmp/tmux-501/default" } : undefined));
    const actions = portalActions({ env: { GITHUB_TOKEN: "t" }, paths, run: runner.run, clock: new FakeClock(), github: { fetch: gh.fetch, throttle: false } });
    await actions.addTrack("o/r#1");
    return { gh, actions, runner };
  }

  it("refuses to approve a merge on a track that requires signed approvals", async () => {
    const { actions, gh } = await real();
    await expect(actions.approveMerge("o/r#2")).rejects.toThrow(Refusal);
    await expect(actions.approveMerge("o/r#2")).rejects.toThrow(/requires signed merge approvals/);
    expect(gh.merges).toEqual([]);
  });

  it("refuses to set an unreviewed ticket ready, and a status that does not exist", async () => {
    const { actions, gh } = await real();
    await expect(actions.setTicketStatus("o/r#2", "ready")).rejects.toThrow(Refusal);
    await expect(actions.setTicketStatus("o/r#2", "ready")).rejects.toThrow(/brief is not reviewed/);
    await expect(actions.setTicketStatus("o/r#2", "sideways")).rejects.toThrow(InvalidRequest);
    expect(gh.issue("o/r#2").labels).toEqual(["klyro:new"]);
  });

  it("refuses to claim a ticket that is not ready, before it starts anything", async () => {
    const { actions, runner } = await real();
    await expect(actions.claimTicket("o/r#2")).rejects.toThrow(Refusal);
    await expect(actions.claimTicket("o/r#2")).rejects.toThrow(/cannot start/);
    expect(runner.calls.filter((c) => c.program === "tmux" && c.args.includes("new-session"))).toEqual([]);
  });

  it("turns a session's own refusal into a Refusal, so only the action routes answer it with 409", async () => {
    const { actions } = await real();
    const send = vi.spyOn(SessionService.prototype, "send").mockRejectedValue(new SessionError("w-1 shows a Claude Code menu waiting for a choice"));
    try {
      await expect(actions.sendSession("w-1", "hi")).rejects.toThrow(Refusal);
      await expect(actions.sendSession("w-1", "hi")).rejects.toThrow(/menu waiting/);
    } finally {
      send.mockRestore();
    }
  });

  it("passes keep worktree and force through to the session service", async () => {
    const { actions } = await real();
    const stop = vi.spyOn(SessionService.prototype, "stop").mockResolvedValue({ record: { name: "w-1" } } as SessionView);
    try {
      await actions.stopSession("w-1", { keepWorktree: true, force: false });
      await actions.stopSession("w-1", { keepWorktree: false, force: true });
      expect(stop.mock.calls).toEqual([
        ["w-1", { keepWorktree: true, force: false }],
        ["w-1", { keepWorktree: false, force: true }],
      ]);
    } finally {
      stop.mockRestore();
    }
  });
});
