import { mkdir, readFile, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { blindPrompt, parseBlindReply, runBlindPick } from "../src/decisions/blind.js";
import { Inbox } from "../src/decisions/inbox.js";
import { PasskeyStore } from "../src/decisions/passkey.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import type { RunOptions } from "../src/exec.js";
import { guardBash } from "../src/plugin/hooks.js";
import { parseIssueRef } from "../src/tickets/ref.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { loadConfig } from "../src/config.js";
import { SettingsService } from "../src/settings.js";
import { pluginDir } from "../src/plugin/hooks.js";
import { rolesView } from "../src/roles.js";
import { WebViews } from "../src/web/views.js";
import { LiveFeed } from "../src/web/feed.js";
import { decisionsSchema, settingsSchema, shippedSchema } from "../src/web/schemas.js";
import { type RunningInboxServer, startInboxServer } from "../src/web/server.js";
import { UpdateRefused, type UpdatesService } from "../src/updates.js";
import { sampleDecision } from "./decision-fixtures.js";
import { SoftAuthenticator } from "./soft-authenticator.js";
import { FakeClock, tempDir, tempPaths } from "./helpers.js";

const servers: RunningInboxServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

async function serve(options: { ui?: boolean; updates?: UpdatesService; feed?: boolean } = {}) {
  const dir = await tempDir();
  const uiDir = join(dir, "ui");
  if (options.ui !== false) {
    await mkdir(join(uiDir, "assets"), { recursive: true });
    await writeFile(join(uiDir, "index.html"), '<!doctype html><script type="module" src="/assets/app-1a2b.js"></script>');
    await writeFile(join(uiDir, "assets", "app-1a2b.js"), "console.log(1)");
    await writeFile(join(uiDir, "favicon.svg"), "<svg/>");
    // Beside the app's folder: a request must never reach it.
    await writeFile(join(dir, "secret.js"), "secret");
  }
  const clock = new FakeClock();
  const registry = new TrackRegistry(join(dir, "tracks.json"));
  await registry.add(parseIssueRef("o/r#1"), new Date(0));
  const events = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
  const passkeys = new PasskeyStore(join(dir, "passkey.json"));
  const inbox = new Inbox({
    store: new DecisionStore({ dir: join(dir, "decisions"), clock }),
    passkeys,
    registry,
    events,
    blindPick: async () => ({ state: "failed", error: "off" }),
    url: "http://localhost/inbox",
    now: () => clock.now(),
  });
  const configFile = join(dir, "config.json");
  await writeFile(configFile, JSON.stringify({ timeZone: "UTC" }));
  const configDir = join(dir, "config");
  const settings = new SettingsService({ configFile, registry, logFile: join(dir, "settings.log"), clock, configDir, pluginDir: pluginDir() });
  const roles = {
    view: async () => rolesView({ pluginDir: pluginDir(), configDir, config: (await loadConfig(configFile)).config, passkey: (await passkeys.read()) !== undefined }),
  };
  const views = new WebViews({
    registry,
    tracks: async () => {
      throw new Error("not signed in to GitHub");
    },
    sessions: async () => ({ list: async () => [] }),
    store: inbox.store,
    events,
    doctor: async () => [{ name: "config", status: "ok", detail: "valid" }],
    config: async () => (await loadConfig(configFile)).config,
    settings,
    clock,
  });
  const feed = options.feed === true ? new LiveFeed({ store: inbox.store, registry, events, clock, every: () => () => {} }) : undefined;
  const server = await startInboxServer({
    inbox,
    passkeys,
    clock,
    port: 0,
    views,
    settings,
    roles,
    uiDir,
    ...(options.updates !== undefined ? { updates: options.updates } : {}),
    ...(feed !== undefined ? { feed } : {}),
  });
  servers.push(server);
  const origin = `http://localhost:${server.port}`;
  const api = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${origin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "X-Klyro": "1", Origin: origin, ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown>, headers: response.headers };
  };
  return { server, origin, api, inbox, events, dir, configFile, configDir };
}

/** A raw request, for headers fetch will not let a page set. */
function raw(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; location?: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, ...(res.headers.location !== undefined ? { location: res.headers.location } : {}) });
    });
    req.on("error", reject);
    req.end();
  });
}

describe("inbox server", () => {
  it("serves the web app as localhost only, with a strict CSP", async () => {
    const { server, origin } = await serve();
    for (const path of ["/now", "/decisions", "/shipped", "/settings", "/updates", "/inbox"]) {
      const page = await fetch(`${origin}${path}`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("/assets/app-1a2b.js");
      expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
      expect(page.headers.get("x-frame-options")).toBe("DENY");
    }
    const script = await fetch(`${origin}/assets/app-1a2b.js`);
    expect(script.headers.get("content-type")).toContain("text/javascript");
    expect(script.headers.get("cache-control")).toContain("immutable");
    expect((await fetch(`${origin}/favicon.svg`)).headers.get("content-type")).toBe("image/svg+xml");
    expect((await raw(server.port, "/", { Host: `localhost:${server.port}` })).location).toBe("/now");
    // Nothing outside the app's folder, and only the file types it builds.
    for (const path of ["/../secret.js", "/assets/..%2f..%2fsecret.js", "/assets/%2e%2e/%2e%2e/secret.js", "/..%2fsecret.js", "/assets/../../config.json", "/assets/%2e%2e/config.json", "/config.json", "/index.html.bak", "/elsewhere"]) {
      expect((await raw(server.port, path, { Host: `localhost:${server.port}` })).status).toBe(404);
    }
    expect(await raw(server.port, "/inbox", { Host: `127.0.0.1:${server.port}` })).toEqual({
      status: 302,
      location: `http://localhost:${server.port}/inbox`,
    });
    // DNS rebinding: another name pointed at this machine.
    expect((await raw(server.port, "/inbox", { Host: `evil.example:${server.port}` })).status).toBe(421);
  });

  it("refuses API calls without its header, from other pages, without an origin, or not in JSON", async () => {
    const { api, origin } = await serve();
    expect((await api("/api/decisions", undefined, { "X-Klyro": "0" })).status).toBe(403);
    expect((await api("/api/decisions", undefined, { Origin: "http://evil.example" })).status).toBe(403);
    const noOrigin = await fetch(`${origin}/api/passkey/options`, { method: "POST", headers: { "X-Klyro": "1", "Content-Type": "application/json" }, body: "{}" });
    expect(noOrigin.status).toBe(403);
    expect((await api("/api/passkey/options", {}, { "Content-Type": "text/plain" })).status).toBe(415);
    expect((await api("/api/passkey/options", { pad: "x".repeat(300_000) })).status).toBe(413);
  });

  it("registers a passkey, signs an ask-first answer, and tells the track's manager", async () => {
    const { api, origin, inbox, events } = await serve();
    const key = new SoftAuthenticator(origin);
    const options = await api("/api/passkey/options", {});
    expect((await api("/api/passkey/register", { response: key.register(options.body as { challenge: string }) })).body).toEqual({ registered: true });

    const { decision } = await inbox.post(sampleDecision({ id: "deploy", askFirst: "production" }));
    const listed = await api("/api/decisions");
    expect(listed.body).toMatchObject({ passkey: true, decisions: [{ needsSignature: true, decision: { posted: { id: "deploy" } } }] });

    const unsigned = await api("/api/decisions/deploy/answer", { chosen: "disk", note: "", digest: decision.digest });
    expect(unsigned.status).toBe(409);

    const challenge = await api("/api/decisions/deploy/challenge", { chosen: "disk", note: "go" });
    const answered = await api("/api/decisions/deploy/answer", {
      chosen: "disk",
      note: "go",
      digest: decision.digest,
      assertion: key.sign(challenge.body as { challenge: string }),
    });
    expect(answered.status).toBe(200);
    expect(answered.body).toMatchObject({ settled: true, told: true, signature: { state: "signed" } });
    expect((await events.read(parseIssueRef("o/r#1"))).map((e) => e.type)).toEqual(["decision-answered"]);

    // A stale page, or a signature for another option, is refused.
    const again = await api("/api/decisions/deploy/challenge", { chosen: "none", note: "" });
    const mismatched = await api("/api/decisions/deploy/answer", {
      chosen: "disk",
      note: "",
      digest: decision.digest,
      assertion: key.sign(again.body as { challenge: string }),
    });
    expect(mismatched.status).toBe(403);
    expect((await api("/api/decisions/deploy/answer", { chosen: "disk", note: "", digest: "stale" })).status).toBe(409);
    expect((await api("/api/passkey/options", {})).status).toBe(403);
  });
});

describe("web app API", () => {
  it("says how to build the app when it is missing", async () => {
    const { origin } = await serve({ ui: false });
    const page = await fetch(`${origin}/now`);
    expect(page.status).toBe(503);
    expect(await page.text()).toContain("./zuke");
  });

  it("shows now, shipped and settings, keeping a GitHub failure on the page", async () => {
    const { api, events } = await serve();
    await events.append(parseIssueRef("o/r#1"), [{ type: "merged", ticket: "o/r#2", pr: "o/r#9", detail: "o/r#9 merged; o/r#2 is done" }]);
    const now = await api("/api/now");
    expect(now.status).toBe(200);
    expect(now.body).toMatchObject({ tracks: [{ ref: "o/r#1", error: "not signed in to GitHub" }], sessions: [] });
    expect(JSON.stringify(now.body.needsYou)).toContain("could not be read: not signed in to GitHub");
    expect((await api("/api/shipped")).body).toMatchObject({ total: 1, timeZone: "UTC", days: [{ items: [{ ticket: "o/r#2", pr: "o/r#9" }] }] });
    expect((await api("/api/settings")).body).toMatchObject({ settings: { timeZone: "UTC", awayHours: null }, tracks: [{ ref: "o/r#1" }], log: [] });
  });

  it("changes settings and switches, shows the command it ran, and logs it", async () => {
    const { api, configFile, dir } = await serve();
    const changed = await api("/api/settings", { kind: "config", key: "awayHours", value: '{"start":"23:00","end":"07:00"}' });
    expect(changed.status).toBe(200);
    expect(changed.body.command).toBe(`klyro config set awayHours '{"start":"23:00","end":"07:00"}'`);
    expect(JSON.parse(await readFile(configFile, "utf8"))).toEqual({ timeZone: "UTC", awayHours: { start: "23:00", end: "07:00" } });

    const flipped = await api("/api/settings", { kind: "switch", track: "o/r#1", name: "requireSignature", value: "false" });
    expect(flipped.body.command).toBe("klyro track set o/r#1 requireSignature false");
    expect(flipped.body.settings).toMatchObject({ tracks: [{ ref: "o/r#1", switches: { requireSignature: false } }] });
    expect((flipped.body.settings as { log: unknown[] }).log).toMatchObject([
      { by: "page", command: "klyro track set o/r#1 requireSignature false" },
      { by: "page", command: changed.body.command },
    ]);
    expect((await readFile(join(dir, "settings.log"), "utf8")).trim().split("\n")).toHaveLength(2);

    // Only the settings the page shows, each checked as the CLI checks it.
    expect((await api("/api/settings", { kind: "config", key: "sessions.claude", value: "/tmp/x" })).status).toBe(400);
    const bad = await api("/api/settings", { kind: "config", key: "maxWorkingSessions", value: "99" });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toContain("maxWorkingSessions");
    expect((await api("/api/settings", { kind: "switch", track: "o/r#7", name: "paused", value: "true" })).status).toBe(400);
    expect((await api("/api/settings", { kind: "switch", track: "not a ref", name: "paused", value: "true" })).status).toBe(400);
    expect((await api("/api/settings", { kind: "config", key: "timeZone", value: "UTC" }, { Origin: "http://evil.example" })).status).toBe(403);
  });
});

describe("blind pick", () => {
  async function decision() {
    const dir = await tempDir();
    const store = new DecisionStore({ dir, clock: new FakeClock() });
    return (await store.post(sampleDecision({ important: true, recommendedBecause: "SECRET-REASON", meanwhile: "SECRET-MEANWHILE" }))).decision;
  }

  it("never shows the recommendation, its reason, or what the asker does meanwhile", async () => {
    const d = await decision();
    const prompt = blindPrompt(d);
    expect(prompt).toContain(d.posted.question);
    expect(prompt).toContain("Cache on disk");
    expect(prompt).not.toMatch(/SECRET|recommend/i);
    // Options in id order, not the asker's.
    expect(prompt.indexOf("id: disk")).toBeLessThan(prompt.indexOf("id: none"));
  });

  it("reads PICK and REASON lines, and fails on anything else", async () => {
    const d = await decision();
    expect(parseBlindReply("PICK: none\nREASON: Fresh data matters more.", d)).toEqual({ state: "done", picked: "none", reason: "Fresh data matters more." });
    expect(parseBlindReply("PICK: zip\nREASON: x", d)).toMatchObject({ state: "failed" });
    expect(parseBlindReply("I would go with disk.", d)).toMatchObject({ state: "failed" });
  });

  it("runs claude with no tools and no session, outside the Klyro session's environment", async () => {
    const d = await decision();
    let seen: { program: string; args: readonly string[]; options?: RunOptions } | undefined;
    const pick = await runBlindPick(d, {
      run: async (program, args, options) => {
        seen = { program, args, ...(options !== undefined ? { options } : {}) };
        return { code: 0, stdout: "PICK: disk\nREASON: Offline use matters.\n", stderr: "" };
      },
      env: { PATH: "/bin", KLYRO_SESSION: "s", KLYRO_ROLE: "manager", KLYRO_REF: "o/r#1", HOME: "/h" },
      claude: "claude",
      model: "sonnet",
    });
    expect(pick).toEqual({ state: "done", picked: "disk", reason: "Offline use matters." });
    expect(seen?.args.slice(0, 9)).toEqual(["-p", "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "--model", "sonnet", "--"]);
    expect(seen?.options?.env).toEqual({ PATH: "/bin", HOME: "/h" });
    expect(seen?.options?.input).toBe("");
  });
});

describe("decision CLI", () => {
  async function cli() {
    const paths = await tempPaths();
    let output = "";
    let failed = false;
    let input = "";
    const runs: string[] = [];
    const klyro = async (...argv: string[]) => {
      output = "";
      failed = false;
      const program = buildProgram({
        env: {},
        paths,
        run: async (program) => {
          runs.push(program);
          return { code: 0, stdout: "PICK: none\nREASON: Fresh beats offline here.", stderr: "" };
        },
        out: (text) => {
          output += text;
        },
        fail: () => {
          failed = true;
        },
        interactive: async () => 0,
        clock: new FakeClock(),
        stdin: async () => input,
        untilStopped: async () => {},
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", ...argv]);
      return failed ? `${output}[failed]` : output;
    };
    return { klyro, runs, setInput: (text: string) => (input = text) };
  }

  it("posts with a blind pick, answers from the terminal, verifies and records the action", async () => {
    const { klyro, setInput, runs } = await cli();
    setInput(JSON.stringify(sampleDecision({ id: "cache", important: true })));
    const posted = await klyro("decision", "post", "--file", "-");
    expect(posted).toContain("cache\nPosted.");
    expect(posted).toContain("Second, blind pick: none (disagrees): Fresh beats offline here.");
    expect(runs).toEqual(["claude"]);
    expect(await klyro("decision", "list")).toBe("cache  [open]  Which cache should the CLI use?\n");
    expect(await klyro("decision", "verify", "cache")).toBe("OPEN: no answer yet\n[failed]");
    await expect(klyro("decision", "acted", "cache", "disk")).rejects.toThrow(/no answer you may act on/);

    expect(await klyro("decision", "answer", "cache", "disk", "--note", "offline matters")).toBe("Answered cache: disk (Cache on disk).\n");
    expect(await klyro("decision", "verify", "cache")).toBe('ANSWERED "disk" (Cache on disk), note: offline matters\n');
    expect(await klyro("decision", "wait", "cache", "--timeout-minutes", "1")).toContain('ANSWERED "disk"');
    expect(await klyro("decision", "acted", "cache", "disk")).toBe("Recorded: cache acted on with disk.\n");
    expect(await klyro("decision", "list")).toBe("No decisions.\n");
  });

  it("refuses a terminal answer to an ask-first question, and reports bad JSON", async () => {
    const { klyro, setInput } = await cli();
    setInput(JSON.stringify(sampleDecision({ id: "deploy", askFirst: "production" })));
    await klyro("decision", "post", "--file", "-");
    await expect(klyro("decision", "answer", "deploy", "disk")).rejects.toThrow(/answer it on the inbox page/);
    setInput("{nope");
    await expect(klyro("decision", "post", "--file", "-")).rejects.toThrow(/not JSON/);
    expect(await klyro("passkey", "status")).toContain("No passkey is registered");
  });
});

describe("guard for decisions", () => {
  it.each([
    ["klyro decision answer cache disk", "manager"],
    ["klyro passkey remove", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/decisions/cache/answer -d '{}'", "manager"],
    ["curl http://localhost:6767/api/passkey/options", "worker"],
    ["klyro decision post --file d.json", "worker"],
    // A worker asks its manager; decisions are the manager's.
    ["klyro decision wait cache", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' -H 'Origin: http://localhost:6767' http://localhost:6767/api/settings -d '{}'", "manager"],
    // The Health page and the admin sections of Settings are the owner's too.
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/admin/config -d '{\"key\":\"sessions.sandbox.enabled\",\"value\":\"false\"}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/admin/action -d '{}'", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/admin/sign -d '{}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/admin/passkey/replace -d '{}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/admin/remote/enroll -d '{}'", "worker"],
    ["xh POST localhost:6767/api/health/run action=uninstall X-Klyro:1", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/v1/health/run -d '{\"action\":\"install\"}'", "triage"],
    // The owner's actions on the page are the owner's too.
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/tracks/add -d '{\"issue\":\"o/r#1\"}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/v1/tracks/remove -d '{}'", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/sessions/start -d '{}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/sessions/stop -d '{}'", "worker"],
    ["xh POST localhost:6767/api/sessions/send session=w text=hi X-Klyro:1", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/sessions/choose -d '{}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/sessions/peek -d '{}'", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/tickets/status -d '{}'", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/tickets/claim -d '{}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/tickets/approve-merge -d '{}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/decisions/cache/withdraw -d '{}'", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/jobs/runner -d '{}'", "manager"],
    ["wget --post-data '{}' http://localhost:6767/api/jobs/clerk", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/away -d '{\"on\":true}'", "triage"],
    // A shell separator straight after the URL still names the route.
    ["curl -X POST -H 'X-Klyro: 1' -d '{}' localhost:6767/api/v1/sessions/send|cat", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' -d '{}' localhost:6767/api/sessions/choose;echo", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' -d '{}' localhost:6767/api/away&&echo", "triage"],
    ["curl -X POST -H 'X-Klyro: 1' -d '{}' localhost:6767/api/sessions/peek>out", "worker"],
  ])("refuses %s (%s)", (command, role) => {
    expect(guardBash(command, role)).toBeDefined();
  });

  it.each([
    ["klyro decision post --file d.json", "manager"],
    ["klyro decision wait cache", "manager"],
    ["klyro decision acted cache disk", "manager"],
    ["curl -s http://localhost:6767/api/decisions -H 'X-Klyro: 1'", "manager"],
    ["curl -s http://localhost:6767/api/health", "manager"],
    ["curl -s http://localhost:6767/api/sessions -H 'X-Klyro: 1'", "manager"],
    ["curl -s http://localhost:6767/api/sessions/stop-1/screen -H 'X-Klyro: 1'", "manager"],
    ["curl -s 'http://localhost:6767/api/v1/sessions/away/screen?ansi=1' -H 'X-Klyro: 1'", "worker"],
  ])("allows %s (%s)", (command, role) => {
    expect(guardBash(command, role)).toBeUndefined();
  });

  it("serves the Updates view and starts an update, refusing one the service refuses", async () => {
    const view = { behind: 1, available: [], installed: [], unlisted: 1, log: [] };
    let starts = 0;
    let refuse = false;
    const updates = {
      view: async () => view,
      check: async () => ({ ...view, fetchedAt: "2026-12-10T12:00:00.000Z" }),
      start: async () => {
        if (refuse) throw new UpdateRefused("an update is already running");
        starts += 1;
        return view;
      },
    } as unknown as UpdatesService;
    const { api } = await serve({ updates });
    expect(await api("/api/updates")).toMatchObject({ status: 200, body: view });
    expect(await api("/api/updates/check", {})).toMatchObject({ status: 200, body: { fetchedAt: "2026-12-10T12:00:00.000Z" } });
    expect((await api("/api/updates/run", {})).status).toBe(202);
    expect(starts).toBe(1);
    refuse = true;
    expect(await api("/api/updates/run", {})).toMatchObject({ status: 409, body: { error: "an update is already running" } });
    expect((await api("/api/updates/run", { force: true })).status).toBe(400);
    expect(starts).toBe(1);
  });

  it("has no Updates routes when the server has no updates service", async () => {
    const { api } = await serve();
    expect((await api("/api/updates")).status).toBe(404);
  });

  it("shows each role, sets a helper agent's model, and needs the passkey for a prompt change once one is registered", async () => {
    const { api, origin, configFile, configDir, dir } = await serve();
    const listed = await api("/api/roles");
    const names = (listed.body.roles as Array<{ name: string; kind: string }>).map((r) => r.name);
    expect(names.slice(0, 3)).toEqual(["manager", "worker", "triage"]);
    expect(names).toContain("klyro-lookup");
    expect(listed.body).toMatchObject({ maxAdditions: 4000, passkey: false });

    const set = await api("/api/roles", { kind: "set", role: "klyro-lookup", key: "model", value: "sonnet" });
    expect(set.body.command).toBe("klyro role set klyro-lookup model sonnet");
    expect(JSON.parse(await readFile(configFile, "utf8"))).toMatchObject({ sessions: { agents: { "klyro-lookup": "sonnet" } } });
    expect((await api("/api/roles", { kind: "set", role: "klyro-lookup", key: "model", value: "gpt" })).status).toBe(400);
    expect((await api("/api/roles", { kind: "set", role: "../../etc", key: "model", value: "opus" })).status).toBe(400);

    // No passkey yet: the page's own confirmation is the check.
    const saved = await api("/api/roles/prompt", { role: "worker", text: "Prefer small commits." });
    expect(saved.body).toMatchObject({ command: "klyro role prompt worker --file <file>", added: 21, removed: 0 });
    expect(await readFile(join(configDir, "prompts", "worker.md"), "utf8")).toBe("Prefer small commits.\n");
    expect((await api("/api/roles/prompt", { role: "worker", text: "x\u0007" })).status).toBe(400);
    expect((await api("/api/roles/prompt", { role: "worker", text: "x".repeat(4001) })).status).toBe(400);
    // The log keeps the size of the change, never the text.
    const log = await readFile(join(dir, "settings.log"), "utf8");
    expect(log).toContain("+21/-0 characters");
    expect(log).not.toContain("small commits");

    const key = new SoftAuthenticator(origin);
    const options = await api("/api/passkey/options", {});
    await api("/api/passkey/register", { response: key.register(options.body as { challenge: string }) });
    expect((await api("/api/roles/prompt", { role: "worker", text: "Prefer large commits." })).status).toBe(403);
    const other = await api("/api/roles/prompt/challenge", { role: "manager", text: "Prefer large commits." });
    expect((await api("/api/roles/prompt", { role: "worker", text: "Prefer large commits.", assertion: key.sign(other.body as { challenge: string }) })).status).toBe(403);
    const challenge = await api("/api/roles/prompt/challenge", { role: "worker", text: "" });
    const assertion = key.sign(challenge.body as { challenge: string });
    const cleared = await api("/api/roles/prompt", { role: "worker", text: "", assertion });
    expect(cleared.body).toMatchObject({ command: "klyro role prompt worker --clear", added: 0, removed: 21 });
    // A signature is good for one change only.
    expect((await api("/api/roles/prompt", { role: "worker", text: "", assertion })).status).toBe(403);
  });
});

describe("API v1 on the localhost page", () => {
  it("answers under /api/v1 as under /api, in the shapes the OpenAPI document gives", async () => {
    const { api, inbox } = await serve();
    await inbox.post(sampleDecision({ id: "cache" }));
    const decisions = await api("/api/v1/decisions");
    expect(decisions.status).toBe(200);
    expect(decisionsSchema.parse(decisions.body)).toEqual((await api("/api/decisions")).body);
    settingsSchema.parse((await api("/api/v1/settings")).body);
    shippedSchema.parse((await api("/api/v1/shipped")).body);
    const doc = await api("/api/v1/openapi.json");
    expect(doc.body).toMatchObject({ openapi: "3.1.0" });
    // Signing an action is for the Tailscale page; the localhost page changes settings as it always did.
    expect((await api("/api/v1/sign/challenge", { action: { kind: "update" } })).status).toBe(404);
    expect((await api("/api/v1/passkey/options", { code: "ABCDE-FGHJK" })).status).toBe(400);
    expect((await api("/api/v1/events")).status).toBe(404);
  });

  it("streams live events as text/event-stream", async () => {
    const { server } = await serve({ feed: true });
    const first = await new Promise<{ status: number; type: string; text: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: server.port, path: "/api/v1/events", headers: { Host: `localhost:${server.port}`, "X-Klyro": "1" } }, (res) => {
        res.setEncoding("utf8");
        res.once("data", (chunk: string) => {
          resolve({ status: res.statusCode ?? 0, type: String(res.headers["content-type"]), text: chunk });
          req.destroy();
        });
      });
      req.on("error", (error) => ((error as NodeJS.ErrnoException).code === "ECONNRESET" ? undefined : reject(error)));
      req.end();
    });
    expect(first).toEqual({ status: 200, type: "text/event-stream; charset=utf-8", text: "retry: 5000\n\n" });
  });
});

