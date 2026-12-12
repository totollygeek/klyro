import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, parseConfig } from "../src/config.js";
import { Inbox } from "../src/decisions/inbox.js";
import { PasskeyStore } from "../src/decisions/passkey.js";
import { EnrollmentStore, RemoteKeyStore } from "../src/decisions/remote-keys.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import { FrictionLog } from "../src/friction.js";
import { ServeRecordStore } from "../src/remote/serve.js";
import { SettingsService } from "../src/settings.js";
import { parseIssueRef } from "../src/tickets/ref.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { AdminService, configFields, type InProcessAction } from "../src/web/admin.js";
import { ADMIN_ROUTE_IDS, API_ROUTES } from "../src/web/api.js";
import { configViewSchema, healthSchema, improveSchema, remoteViewSchema } from "../src/web/schemas-admin.js";
import { type RunningInboxServer, startInboxServer } from "../src/web/server.js";
import { configChangeSigned, type HealthAction, switchChangeSigned } from "../src/web/shared-admin.js";
import { WebViews } from "../src/web/views.js";
import { pluginDir } from "../src/plugin/hooks.js";
import { FakeClock, tempDir } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const HOST = "mac.tail1234.ts.net";
const servers: RunningInboxServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

async function serve() {
  const dir = await tempDir();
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
  const stateDir = join(dir, "state");
  await mkdir(stateDir, { recursive: true });
  const settings = new SettingsService({ configFile, registry, logFile: join(stateDir, "settings.log"), clock, configDir: dir, pluginDir: pluginDir() });
  const views = new WebViews({
    registry,
    tracks: async () => {
      throw new Error("not signed in to GitHub");
    },
    sessions: async () => ({ list: async () => [] }),
    store: inbox.store,
    events,
    doctor: async () => [
      { name: "config", status: "ok", detail: "valid" },
      { name: "jobs", status: "warn", detail: "runner not scheduled", fixes: [{ kind: "action", action: "install", label: "Install the scheduled jobs", command: "klyro install" }] },
    ],
    config: async () => (await loadConfig(configFile)).config,
    settings,
    clock,
  });
  const ran: string[] = [];
  const launched: Array<{ args: readonly string[]; log: string }> = [];
  const launch = { error: undefined as string | undefined };
  const serveCalls: string[] = [];
  const records = new ServeRecordStore(join(stateDir, "remote-serve.json"));
  const remoteKeys = new RemoteKeyStore(join(stateDir, "remote-keys.json"), clock);
  const enrollment = new EnrollmentStore(join(stateDir, "remote-enroll.json"), clock);
  const action = (name: InProcessAction) => async () => {
    ran.push(name);
    if (name === "snapshot") throw new Error("snapshots.dir is inside Klyro's state");
    return [`${name} done`];
  };
  const admin = new AdminService({
    clock,
    configFile,
    stateDir,
    health: (refresh) => views.checks(refresh),
    actions: {
      "janitor-run": action("janitor-run"),
      "janitor-dry-run": action("janitor-dry-run"),
      "janitor-status": action("janitor-status"),
      snapshot: action("snapshot"),
      triage: action("triage"),
      "triage-resume": action("triage-resume"),
      scorecard: action("scorecard"),
    },
    launch: async (args, log) => {
      if (launch.error !== undefined) throw new Error(launch.error);
      launched.push({ args, log });
      await writeFile(log, "installed runner: every 15 minutes (launchd)\n", { flag: "a" });
    },
    friction: () => new FrictionLog({ stateDir, clock }).read(),
    triage: async () => ({ runs: [{ startedAt: clock.now() - 60_000, pending: 2, handled: { fixed: 1, pr: 0, issue: 0, duplicate: 0, declined: 1 }, acted: 1 }], paused: false, idleRuns: 0 }),
    remote: {
      tailscale: {
        self: async () => ({ ipv4: "100.101.1.2", dnsName: HOST, login: "owner@example.com" }),
        serveStatus: async () => (serveCalls.includes("add 8443") ? { TCP: { "8443": { HTTPS: true } }, Web: { [`${HOST}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:6780" } } } } } : {}),
        serveAdd: async (port) => {
          serveCalls.push(`add ${port}`);
        },
        serveRemove: async (port) => {
          serveCalls.push(`remove ${port}`);
        },
      },
      records,
      settings,
      config: async () => (await loadConfig(configFile)).config,
      clock,
    },
    remoteKeys,
    enrollment,
    passkeys,
  });
  const server = await startInboxServer({ inbox, passkeys, clock, port: 0, views, settings, admin, uiDir: join(dir, "ui") });
  servers.push(server);
  const origin = `http://localhost:${server.port}`;
  const api = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${origin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "X-Klyro": "1", Origin: origin, ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown> };
  };
  /** Registers a passkey on the page, as the owner does once. */
  const register = async () => {
    const key = new SoftAuthenticator(origin);
    const options = await api("/api/passkey/options", {});
    expect((await api("/api/passkey/register", { response: key.register(options.body as { challenge: string }) })).status).toBe(200);
    return key;
  };
  /** Signs one change with `key`, as the page does before it sends it. */
  const sign = async (key: SoftAuthenticator, action: unknown) => {
    const options = await api("/api/admin/sign", { action });
    expect(options.status).toBe(200);
    return key.sign(options.body as { challenge: string });
  };
  return { api, register, sign, dir, stateDir, configFile, passkeys, records, remoteKeys, ran, launched, launch, clock, serveCalls };
}

describe("admin routes", () => {
  it("are all local-only: none is served over Tailscale", () => {
    const admin = ["getHealth", "postHealthAction", "getHealthJobs", "getImprove", "getConfig", "postConfig", "getRemote", "postAdminChallenge", "postAdminAction", "postPasskeyReplace", "postRemoteEnroll"];
    expect([...ADMIN_ROUTE_IDS].sort()).toEqual([...admin].sort());
    for (const id of admin) expect(API_ROUTES.find((r) => r.id === id)?.remote).toBe("local-only");
  });

  it("refuse a request from another page or without the X-Klyro header", async () => {
    const s = await serve();
    expect((await s.api("/api/health/run", { action: "triage" }, { Origin: "http://evil.example" })).status).toBe(403);
    expect((await s.api("/api/admin/config", { key: "maxWorkingSessions", value: "4" }, { "X-Klyro": "0" })).status).toBe(403);
    expect(s.ran).toEqual([]);
  });
});

describe("Health", () => {
  it("lists every check with its fixes, and runs an action with the command it stands for", async () => {
    const s = await serve();
    const health = await s.api("/api/health");
    expect(healthSchema.parse(health.body).checks.find((c) => c.name === "jobs")?.fixes?.[0]).toMatchObject({ kind: "action", action: "install" });
    const ran = await s.api("/api/health/run", { action: "triage" });
    expect(ran.body).toEqual({ command: "klyro triage", ok: true, lines: ["triage done"] });
    // A failure is reported with what to fix, not as a server error.
    const failed = await s.api("/api/health/run", { action: "snapshot" });
    expect(failed.body).toEqual({ command: "klyro snapshot", ok: false, lines: ["snapshots.dir is inside Klyro's state"] });
    expect((await s.api("/api/health/run", { action: "rm -rf" })).status).toBe(400);
  });

  it("starts install apart from the server and shows its output", async () => {
    const s = await serve();
    const started = await s.api("/api/health/run", { action: "install" satisfies HealthAction });
    expect(started.body).toMatchObject({ command: "klyro install", ok: true, started: true });
    expect(s.launched.map((l) => l.args)).toEqual([["install"]]);
    expect(s.launched[0]?.log).toBe(join(s.stateDir, "admin", "jobs.log"));
    expect((await s.api("/api/health/jobs")).body).toMatchObject({ run: { command: "klyro install", lines: ["installed runner: every 15 minutes (launchd)"] } });
    expect((started.body.lines as string[]).join(" ")).toContain(`${join(s.stateDir, "admin", "jobs.log")}. If this page does not come back, run \`klyro install\``);
  });

  it("refuses a second install or uninstall within 2 minutes of the last one", async () => {
    const s = await serve();
    expect((await s.api("/api/health/run", { action: "install" })).body).toMatchObject({ ok: true });
    s.clock.advance(60_000);
    const again = await s.api("/api/health/run", { action: "uninstall" });
    expect(again.body).toMatchObject({ ok: false, lines: [expect.stringContaining("started less than 2 minutes ago")] });
    expect(s.launched).toHaveLength(1);
    s.clock.advance(61_000);
    expect((await s.api("/api/health/run", { action: "uninstall" })).body).toMatchObject({ ok: true, started: true });
    expect(s.launched.map((l) => l.args)).toEqual([["install"], ["uninstall"]]);
  });

  it("starts only one of two installs sent at once", async () => {
    const s = await serve();
    const both = await Promise.all([s.api("/api/health/run", { action: "install" }), s.api("/api/health/run", { action: "uninstall" })]);
    expect(both.map((r) => (r.body as { ok: boolean }).ok).sort()).toEqual([false, true]);
    expect(s.launched).toHaveLength(1);
  });

  it("reports a launch that fails, and leaves no started record", async () => {
    const s = await serve();
    s.launch.error = "systemd-run: not found";
    const failed = await s.api("/api/health/run", { action: "install" });
    expect(failed.body).toMatchObject({ ok: false, lines: ["`klyro install` did not start: systemd-run: not found"] });
    expect(failed.body).not.toHaveProperty("started");
    expect((await s.api("/api/health/jobs")).body).toEqual({});
    // Nothing started, so a retry is not held back.
    s.launch.error = undefined;
    expect((await s.api("/api/health/run", { action: "install" })).body).toMatchObject({ ok: true, started: true });
  });
});

describe("Improve", () => {
  it("shows the friction log with outcomes, the triage runs and the newest scorecard", async () => {
    const s = await serve();
    const log = new FrictionLog({ stateDir: s.stateDir, clock: new FakeClock() });
    const open = await log.add({ session: "klyro-worker-o-r-2", what: "npm ci was slow", status: "open" });
    const fixed = await log.add({ session: "klyro-worker-o-r-3", what: "gh pr view failed", status: "worked-around" });
    await log.handle(fixed, "pr", "https://github.com/o/klyro/pull/9", "klyro-triage");
    await mkdir(join(s.stateDir, "reports"), { recursive: true });
    await writeFile(join(s.stateDir, "reports", "scorecard-2026-12-01.md"), "# old\n");
    await writeFile(join(s.stateDir, "reports", "scorecard-2026-12-08.md"), "# Scorecard\n- 3 merged\n");
    const view = improveSchema.parse((await s.api("/api/improve")).body);
    expect(view.pending).toBe(1);
    expect(view.friction.map((f) => [f.id, f.handled?.outcome])).toEqual([
      [fixed, "pr"],
      [open, undefined],
    ]);
    expect(view.runs[0]).toMatchObject({ pending: 2, acted: 1 });
    expect(view.scorecard?.text).toBe("# Scorecard\n- 3 merged\n");
  });
});

describe("All settings", () => {
  it("covers every key in the config schema, with its type", () => {
    const fields = configFields(parseConfig({ timeZone: "UTC" }), { timeZone: "UTC" });
    const keys = fields.map((f) => f.key);
    const leaves = (value: unknown, path: string[]): string[] =>
      typeof value === "object" && value !== null && !Array.isArray(value) && path.join(".") !== "sessions.agents" && path.join(".") !== "awayHours"
        ? Object.entries(value).flatMap(([k, v]) => leaves(v, [...path, k]))
        : [path.join(".")];
    expect(keys.sort()).toEqual(leaves(parseConfig({}), []).filter((k) => k !== "version").sort());
    const byKey = new Map(fields.map((f) => [f.key, f]));
    expect(byKey.get("maxWorkingSessions")).toMatchObject({ type: "integer", min: 1, max: 20, group: "general", set: false, value: "3" });
    expect(byKey.get("timeZone")).toMatchObject({ type: "string", set: true, value: '"UTC"' });
    expect(byKey.get("sessions.permissionMode")).toMatchObject({ type: "enum", nullable: true, signed: true });
    expect(byKey.get("qualityGate.requiredScanners")).toMatchObject({ type: "list", choices: ["gitleaks", "osv-scanner", "semgrep"], signed: true });
    expect(byKey.get("awayHours")).toMatchObject({ type: "object", nullable: true, signed: false });
    expect(byKey.get("sessions.agents")?.readOnly).toBeDefined();
    expect(byKey.get("janitor.warnGb")).toMatchObject({ type: "number", group: "janitor" });
  });

  it("marks the keys that weaken a safety check", () => {
    for (const key of [
      "remote.enabled",
      "remote.login",
      "sessions.sandbox.enabled",
      "sessions.sandbox.writable",
      "sessions.network.allow",
      "qualityGate.semgrepConfig",
      "sessions.permissionMode",
      "sessions.plugin",
      "sessions.claude",
      "janitor.disposableIgnored",
      "selfImprovement.repo",
      // A parent holds signed keys: setting it whole would replace them.
      "sessions",
      "sessions.sandbox",
      "sessions.network",
      "remote",
      "qualityGate",
      "janitor",
      "selfImprovement",
    ]) {
      expect(configChangeSigned(key), key).toBe(true);
    }
    for (const key of ["maxWorkingSessions", "janitor.enabled", "sessions.manager.model", "sessions.pluginX", "sessions.sandboxX", "remoteX"]) expect(configChangeSigned(key), key).toBe(false);
    // Every signed key is a key the page lists.
    const keys = new Set(configFields(parseConfig({}), {}).map((f) => f.key));
    for (const key of ["janitor.disposableIgnored", "selfImprovement.repo", "sessions.permissionMode", "sessions.plugin", "sessions.claude"]) expect(keys.has(key), key).toBe(true);
  });

  it("changes any key through the settings service, and shows where config and state live", async () => {
    const s = await serve();
    const view = configViewSchema.parse((await s.api("/api/admin/config")).body);
    expect(view).toMatchObject({ configFile: s.configFile, passkey: false });
    const changed = await s.api("/api/admin/config", { key: "janitor.intervalMinutes", value: "120" });
    expect(changed.body).toMatchObject({ command: "klyro config set janitor.intervalMinutes 120" });
    expect(JSON.parse(await readFile(s.configFile, "utf8")).janitor).toEqual({ intervalMinutes: 120 });
    expect(await readFile(join(s.stateDir, "settings.log"), "utf8")).toContain('"by":"page","command":"klyro config set janitor.intervalMinutes 120"');
    expect((await s.api("/api/admin/config", { key: "janitor.intervalMinutes", value: "1" })).status).toBe(400);
    expect((await s.api("/api/admin/config", { key: "nope", value: "1" })).status).toBe(400);
    // Roles edits the agents; this page does not.
    expect((await s.api("/api/admin/config", { key: "sessions.agents", value: "{}" })).status).toBe(400);
  });

  it("refuses a parent key, signed or not, so a whole object cannot replace a signed key under it", async () => {
    const s = await serve();
    const key = await s.register();
    const values: Record<string, string> = {
      sessions: '{"sandbox":{"enabled":false}}',
      "sessions.sandbox": '{"enabled":false}',
      "sessions.network": '{"allow":["*"]}',
      remote: '{"enabled":true}',
      qualityGate: '{"requiredScanners":[]}',
    };
    for (const [name, value] of Object.entries(values)) {
      expect((await s.api("/api/admin/config", { key: name, value })).status, name).toBe(400);
      const assertion = await s.sign(key, { kind: "config", key: name, value });
      expect((await s.api("/api/admin/config", { key: name, value, assertion })).status, name).toBe(400);
    }
    expect(JSON.parse(await readFile(s.configFile, "utf8"))).not.toHaveProperty("sessions");
  });

  it("signs the newly signed keys once a passkey exists", async () => {
    const s = await serve();
    await s.register();
    expect((await s.api("/api/admin/config", { key: "janitor.disposableIgnored", value: '["*"]' })).status).toBe(403);
    expect((await s.api("/api/admin/config", { key: "selfImprovement.repo", value: '"o/other"' })).status).toBe(403);
  });

  it("signs every config write and uninstalling the jobs once a passkey exists", async () => {
    const s = await serve();
    expect(healthSchema.parse((await s.api("/api/health")).body).passkey).toBe(false);
    const key = await s.register();
    expect(healthSchema.parse((await s.api("/api/health")).body).passkey).toBe(true);
    expect((await s.api("/api/admin/config", { key: "maxWorkingSessions", value: "5" })).status).toBe(403);
    const assertion = await s.sign(key, { kind: "config", key: "maxWorkingSessions", value: "5" });
    expect((await s.api("/api/admin/config", { key: "maxWorkingSessions", value: "5", assertion })).status).toBe(200);
    const unsigned = await s.api("/api/health/run", { action: "uninstall" });
    expect(unsigned.status).toBe(403);
    expect(unsigned.body.error).toContain("needs your passkey");
    // Each has its own route, so this one's schema does not list it.
    for (const id of ["uninstall", "passkey-replace", "remote-enroll"]) expect((await s.api("/api/admin/action", { action: { id } })).status, id).toBe(400);
    const signed = await s.sign(key, { kind: "admin", action: { id: "uninstall" } });
    expect((await s.api("/api/health/run", { action: "uninstall", assertion: signed })).body).toMatchObject({ ok: true, started: true });
  });

  it("refuses a key that weakens a safety check unsigned once a passkey exists, and takes it signed for that exact value", async () => {
    const s = await serve();
    // Before a passkey exists a signed key is refused: nothing on this machine changes it with nothing asked.
    const early = await s.api("/api/admin/config", { key: "sessions.network.allow", value: '["a.example"]' });
    expect(early.status).toBe(409);
    expect(JSON.stringify(early.body)).toContain("register one under Passkey in Settings first");
    expect((await s.api("/api/admin/action", { action: { id: "remote-setup", httpsPort: 8443 } })).status).toBe(409);
    expect(s.serveCalls).toEqual([]);
    // A key that weakens nothing needs no passkey.
    expect((await s.api("/api/admin/config", { key: "maxWorkingSessions", value: "5" })).status).toBe(200);
    const key = await s.register();
    const unsigned = await s.api("/api/admin/config", { key: "sessions.sandbox.enabled", value: "false" });
    expect(unsigned.status).toBe(403);
    expect(unsigned.body.error).toContain("needs your passkey");
    const other = await s.sign(key, { kind: "config", key: "sessions.sandbox.enabled", value: "true" });
    expect((await s.api("/api/admin/config", { key: "sessions.sandbox.enabled", value: "false", assertion: other })).status).toBe(403);
    const assertion = await s.sign(key, { kind: "config", key: "sessions.sandbox.enabled", value: "false" });
    expect((await s.api("/api/admin/config", { key: "sessions.sandbox.enabled", value: "false", assertion })).status).toBe(200);
    expect(JSON.parse(await readFile(s.configFile, "utf8")).sessions.sandbox).toEqual({ enabled: false });
    // A challenge is good once.
    expect((await s.api("/api/admin/config", { key: "sessions.sandbox.enabled", value: "false", assertion })).status).toBe(403);
    // Once a passkey exists, a key that weakens nothing is signed too.
    expect((await s.api("/api/admin/config", { key: "maxWorkingSessions", value: "5" })).status).toBe(403);
  });

  it("never sets a signed or parent config key through the older settings route", async () => {
    const s = await serve();
    await s.register();
    for (const key of ["sessions.sandbox.enabled", "sessions", "remote.enabled"]) {
      expect((await s.api("/api/settings", { kind: "config", key, value: "false" })).status, key).toBe(400);
    }
    expect(JSON.parse(await readFile(s.configFile, "utf8").catch(() => "{}")).sessions?.sandbox).toBeUndefined();
  });

  it("signs a track switch that loosens a safety check once a passkey exists", async () => {
    const s = await serve();
    const key = await s.register();
    const off = { kind: "switch", track: "o/r#1", name: "requireSignature", value: "false" };
    expect((await s.api("/api/settings", off)).status).toBe(403);
    for (const name of ["qualityGate", "requireBriefReview", "holdNewDependencies"]) {
      expect((await s.api("/api/settings", { ...off, name })).status, name).toBe(403);
      expect((await s.api("/api/settings", { ...off, name, value: "true" })).status, name).toBe(200);
    }
    // Merging without asking loosens a check when it is turned on.
    expect((await s.api("/api/settings", { ...off, name: "autoMerge", value: "true" })).status).toBe(403);
    expect((await s.api("/api/settings", { ...off, name: "autoMerge" })).status).toBe(200);
    expect((await s.api("/api/settings", { ...off, assertion: await s.sign(key, off) })).status).toBe(200);
    // Text that parses to false, as the registry parses it, is the same change.
    for (const value of [" false", "false\n", "\tfalse "]) {
      expect((await s.api("/api/settings", { ...off, value })).status, JSON.stringify(value)).toBe(403);
      expect((await s.api("/api/settings", { ...off, name: "qualityGate", value })).status, JSON.stringify(value)).toBe(403);
    }
    expect(switchChangeSigned("requireSignature", " false")).toBe(true);
    expect(switchChangeSigned("requireSignature", '"false"')).toBe(false);
    expect(switchChangeSigned("paused", "false")).toBe(false);
    // Turning it back on, or another switch, needs nothing.
    expect((await s.api("/api/settings", { ...off, value: "true" })).status).toBe(200);
    expect((await s.api("/api/settings", { ...off, name: "paused", value: "true" })).status).toBe(200);
  });
});

describe("passkey", () => {
  it("is not removed from the page: `klyro passkey remove` in a terminal is the way back", async () => {
    const s = await serve();
    const key = await s.register();
    const forOff = await s.sign(key, { kind: "admin", action: { id: "remote-off" } });
    expect((await s.api("/api/admin/action", { action: { id: "passkey-remove" }, assertion: forOff })).status).toBe(400);
    expect(await s.passkeys.read()).toBeDefined();
  });

  it("is replaced by signing with the current one, then registering the new one", async () => {
    const s = await serve();
    const old = await s.register();
    // Registering a second one without the signed replacement is refused.
    expect((await s.api("/api/passkey/options", {})).status).toBe(403);
    expect((await s.api("/api/admin/passkey/replace", {})).status).toBe(403);
    const assertion = await s.sign(old, { kind: "admin", action: { id: "passkey-replace" } });
    const replace = await s.api("/api/admin/passkey/replace", { assertion });
    expect(replace.status).toBe(200);
    const next = new SoftAuthenticator(old.origin);
    const registered = await s.api("/api/passkey/register", { response: next.register((replace.body.options as { challenge: string })) });
    expect(registered.status).toBe(200);
    expect((await s.passkeys.read())?.id).toBe(next.id);
    // The old key no longer signs.
    const options = await s.api("/api/admin/sign", { action: { kind: "admin", action: { id: "remote-off" } } });
    expect((await s.api("/api/admin/action", { action: { id: "remote-off" }, assertion: old.sign(options.body as { challenge: string }) })).status).toBe(403);
  });
});

describe("remote access", () => {
  it("sets up and turns off through the same code as `klyro remote`, signed once a passkey exists", async () => {
    const s = await serve();
    const key = await s.register();
    expect((await s.api("/api/admin/action", { action: { id: "remote-setup", httpsPort: 8443 } })).status).toBe(403);
    expect(s.serveCalls).toEqual([]);
    const setup = { id: "remote-setup", httpsPort: 8443 };
    const on = await s.api("/api/admin/action", { action: setup, assertion: await s.sign(key, { kind: "admin", action: setup }) });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ command: "klyro remote setup --https-port 8443" });
    const view = remoteViewSchema.parse(on.body.remote);
    expect(view).toMatchObject({ enabled: true, login: "owner@example.com", remoteUrl: `https://${HOST}:8443/decisions`, route: { ok: true } });
    expect(view.localUrl).toMatch(/^http:\/\/localhost:\d+\/now$/);
    expect(await readFile(join(s.stateDir, "settings.log"), "utf8")).toContain('"by":"page","command":"klyro config set remote.enabled true"');
    expect((await s.api("/api/admin/action", { action: { id: "remote-off" } })).status).toBe(403);
    const off = await s.api("/api/admin/action", { action: { id: "remote-off" }, assertion: await s.sign(key, { kind: "admin", action: { id: "remote-off" } }) });
    expect(off.body).toMatchObject({ command: "klyro remote off", remote: { enabled: false } });
    expect(s.serveCalls).toEqual(["add 8443", "remove 8443"]);
  });

  it("gives an enrollment code only signed with the local passkey, and removes a device key only signed", async () => {
    const s = await serve();
    await s.records.save({ host: HOST, port: 8443, backend: "http://127.0.0.1:6780", adopted: false, addedAt: new Date(0).toISOString() });
    await writeFile(s.configFile, JSON.stringify({ timeZone: "UTC", remote: { enabled: true, login: "owner@example.com" } }));
    // With no passkey, a session that reaches the page still cannot make a code.
    // 409 like the other signed admin routes: register a passkey first.
    const none = await s.api("/api/admin/remote/enroll", {});
    expect(none.status).toBe(409);
    expect(none.body.error).toContain("passkey");
    const key = await s.register();
    expect((await s.api("/api/admin/remote/enroll", {})).status).toBe(403);
    const code = await s.api("/api/admin/remote/enroll", { assertion: await s.sign(key, { kind: "admin", action: { id: "remote-enroll" } }) });
    expect(code.status).toBe(200);
    expect(code.body).toMatchObject({ command: "klyro remote enroll", url: `https://${HOST}:8443/decisions` });
    expect(code.body.code).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    // Only its hash is kept.
    expect(await readFile(join(s.stateDir, "remote-enroll.json"), "utf8")).not.toContain(String(code.body.code).replace("-", ""));

    await writeFile(join(s.stateDir, "remote-keys.json"), JSON.stringify({ keys: [{ kind: "webauthn", id: "phonekey123456", publicKey: "x", counter: 0, rpId: HOST, origin: `https://${HOST}:8443`, label: "phone", registeredAt: new Date(0).toISOString() }] }));
    const remove = { id: "remote-key-remove", key: "phonekey123456" };
    expect((await s.api("/api/admin/action", { action: remove })).status).toBe(403);
    const removed = await s.api("/api/admin/action", { action: remove, assertion: await s.sign(key, { kind: "admin", action: remove }) });
    expect(removed.body).toMatchObject({ command: "klyro remote keys remove phonekey123456", lines: ["Removed phone (phonekey1234)."] });
    expect(await s.remoteKeys.list()).toEqual([]);
  });
});
