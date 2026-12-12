import { mkdir, readFile, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { Inbox } from "../src/decisions/inbox.js";
import { checkSignedAnswer, PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { EnrollmentStore, RemoteKeyStore } from "../src/decisions/remote-keys.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import { RemoteAccess, type RemoteSettings } from "../src/remote/access.js";
import type { ServeRecord } from "../src/remote/serve.js";
import { isTailnetAddress, type Peer, Tailscale } from "../src/remote/tailscale.js";
import { SettingsService } from "../src/settings.js";
import { parseIssueRef } from "../src/tickets/ref.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { type RunningRemoteServer, startRemoteServer } from "../src/web/remote.js";
import { sampleDecision } from "./decision-fixtures.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const HOST = "mac.tail1234.ts.net";
const ORIGIN = `https://${HOST}:8443`;
const DEVICE = "100.64.0.9";

const servers: RunningRemoteServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

async function remote(peer: Peer | (() => Promise<Peer>) = { login: "Owner@Example.com", tagged: false }) {
  const dir = await tempDir();
  const uiDir = join(dir, "ui");
  await mkdir(join(uiDir, "assets"), { recursive: true });
  await writeFile(join(uiDir, "index.html"), "<!doctype html>app");
  const clock = new FakeClock();
  const registry = new TrackRegistry(join(dir, "tracks.json"));
  await registry.add(parseIssueRef("o/r#1"), new Date(0));
  const passkeys = new PasskeyStore(join(dir, "passkey.json"));
  const remoteKeys = new RemoteKeyStore(join(dir, "remote-keys.json"), clock);
  const enrollment = new EnrollmentStore(join(dir, "remote-enroll.json"), clock);
  const inbox = new Inbox({
    store: new DecisionStore({ dir: join(dir, "decisions"), clock }),
    passkeys,
    remoteKeys,
    registry,
    events: new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} }),
    blindPick: async () => ({ state: "failed", error: "off" }),
    url: "http://localhost/inbox",
    now: () => clock.now(),
  });
  const configFile = join(dir, "config.json");
  await writeFile(configFile, JSON.stringify({ timeZone: "UTC" }));
  const settings = new SettingsService({ configFile, registry, logFile: join(dir, "settings.log"), clock });
  const settingsView = async () => ({ settings: { maxWorkingSessions: 2, timeZone: "UTC", awayHours: null, manager: { model: null, effort: null }, worker: { model: null, effort: null }, triage: { model: null, effort: null } }, tracks: [], log: await settings.recent() });
  const updatesStarted: string[] = [];
  const updatesView = { behind: 0, available: [], installed: [], unlisted: 0, log: [] };
  const whois: string[] = [];
  const server = await startRemoteServer({
    inbox,
    views: {
      now: async () => ({ at: "2026-12-10T12:00:00.000Z", needsYou: [], tracks: [], sessions: [], health: [] }),
      shipped: async () => ({ days: [], timeZone: "UTC", total: 0 }),
      settings: settingsView,
      sessionRows: async () => ({ rows: [{ name: "klyro-worker-x", role: "worker", ref: "o/r#2", state: "running", startedAt: "2026-12-10T10:00:00Z", attach: "a" }] }),
    },
    settings,
    updates: {
      view: async () => updatesView,
      start: async () => {
        updatesStarted.push("update");
        return updatesView;
      },
    },
    remoteKeys,
    enrollment,
    clock,
    port: 0,
    host: HOST,
    httpsPort: 8443,
    login: "owner@example.com",
    whois: async (ip) => {
      whois.push(ip);
      return typeof peer === "function" ? peer() : peer;
    },
    uiDir,
  });
  servers.push(server);
  const call = async (path: string, init: { body?: unknown; headers?: Record<string, string | undefined> } = {}) =>
    new Promise<{ status: number; body: string; json: () => any }>((resolve, reject) => {
      const data = init.body === undefined ? undefined : JSON.stringify(init.body);
      const headers: Record<string, string> = {};
      const all: Record<string, string | undefined> = {
        Host: `${HOST}:8443`,
        "X-Forwarded-For": DEVICE,
        "Tailscale-User-Login": "owner@example.com",
        "X-Klyro": "1",
        ...(data === undefined ? {} : { "Content-Type": "application/json", Origin: ORIGIN }),
        ...init.headers,
      };
      for (const [k, v] of Object.entries(all)) if (v !== undefined) headers[k] = v;
      const req = request({ host: "127.0.0.1", port: server.port, path, method: data === undefined ? "GET" : "POST", headers }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body, json: () => JSON.parse(body) }));
      });
      req.on("error", reject);
      req.end(data);
    });
  const phone = new SoftAuthenticator(ORIGIN, HOST);
  /** Registers `phone` with a fresh enrollment code. */
  const enroll = async (key = phone) => {
    const { code } = await enrollment.issue();
    const options = await call("/api/v1/passkey/options", { body: { code } });
    expect(options.status).toBe(200);
    const done = await call("/api/v1/passkey/register", { body: { response: key.register(options.json()), label: "phone" } });
    expect(done.status).toBe(200);
  };
  return { server, call, inbox, clock, whois, remoteKeys, enrollment, passkeys, settings, configFile, updatesStarted, phone, enroll, dir };
}

describe("remote server: who gets in", () => {
  it("lets in only the owner's login, from a tailnet address, through tailscale serve", async () => {
    const r = await remote();
    expect((await r.call("/decisions")).body).toBe("<!doctype html>app");
    expect((await r.call("/decisions", { headers: { "X-Forwarded-For": undefined } })).status).toBe(403);
    expect((await r.call("/decisions", { headers: { "X-Forwarded-For": "192.168.1.4" } })).status).toBe(403);
    expect((await r.call("/decisions", { headers: { "Tailscale-User-Login": undefined } })).status).toBe(403);
    expect((await r.call("/decisions", { headers: { "Tailscale-User-Login": "someone@else.com" } })).status).toBe(403);
    // tailscale serve sets the last address; anything a device sent in front of it is not believed.
    expect((await r.call("/decisions", { headers: { "X-Forwarded-For": `${DEVICE}, 192.168.1.4` } })).status).toBe(403);
    expect((await r.call("/decisions", { headers: { "X-Forwarded-For": `192.168.1.4, ${DEVICE}` } })).status).toBe(200);
    // One whois per address while the answer is fresh.
    expect(r.whois).toEqual([DEVICE]);
  });

  it("refuses another login or a tagged node by whois, and never caches a refusal", async () => {
    const other = await (await remote({ login: "someone@else.com", tagged: false })).call("/decisions");
    const tagged = await (await remote({ login: "owner@example.com", tagged: true })).call("/decisions");
    expect([other.status, tagged.status]).toEqual([403, 403]);
    // One answer for every refusal: whois tells an outsider nothing.
    expect(tagged.body).toBe(other.body);
    const failing = await remote(async () => {
      throw new Error("timeout");
    });
    expect((await failing.call("/decisions")).status).toBe(403);
    await failing.call("/decisions");
    expect(failing.whois.length).toBe(2);
  });

  it("answers only as this machine's ts.net name, to its own https page, with the X-Klyro header", async () => {
    const r = await remote();
    expect((await r.call("/decisions", { headers: { Host: `evil.example:8443` } })).status).toBe(421);
    expect((await r.call("/decisions", { headers: { Host: `127.0.0.1:${r.server.port}`, "X-Forwarded-Host": `${HOST}:8443` } })).status).toBe(200);
    // A page that rebinds its own name to 127.0.0.1 can set every other header, but not Host.
    expect((await r.call("/api/v1/decisions", { headers: { Host: `evil.example:${r.server.port}`, "X-Forwarded-Host": `${HOST}:8443` } })).status).toBe(421);
    expect((await r.call("/api/v1/decisions", { headers: { Host: `localhost:${r.server.port}`, "X-Forwarded-Host": `${HOST}:8443` } })).status).toBe(421);
    expect((await r.call("/api/v1/decisions", { headers: { Origin: "https://evil.example" } })).status).toBe(403);
    expect((await r.call("/api/v1/decisions", { headers: { Origin: `http://${HOST}:8443` } })).status).toBe(403);
    expect((await r.call("/api/v1/decisions", { headers: { "X-Klyro": undefined } })).status).toBe(403);
    expect((await r.call("/api/v1/settings", { body: { kind: "config", key: "timeZone", value: "UTC" }, headers: { Origin: undefined } })).status).toBe(403);
    expect(r.server.url).toBe(`${ORIGIN}/decisions`);
  });

  it("shares one whois between requests that arrive together, and never sends error details off Klyro's machine", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const r = await remote(async () => {
      await gate;
      return { login: "owner@example.com", tagged: false };
    });
    const burst = Promise.all(["/decisions", "/api/sessions", "/api/decisions", "/sessions"].map((p) => r.call(p)));
    await new Promise((resolve) => setImmediate(resolve));
    release?.();
    expect((await burst).map((x) => x.status)).toEqual([200, 200, 200, 200]);
    expect(r.whois.length).toBe(1);
    r.inbox.store.list = async () => {
      throw new Error("EACCES: /Users/someone/.klyro/state/decisions");
    };
    const failed = await r.call("/api/decisions");
    expect(failed.status).toBe(500);
    expect(failed.body).not.toContain("/Users/");
  });
});

describe("remote server: what each route does", () => {
  it("serves Now, Shipped, Settings, Updates, Decisions and Sessions read-only, under /api/v1 and /api", async () => {
    const r = await remote();
    await r.inbox.post(sampleDecision({ id: "cache" }));
    for (const path of ["now", "shipped", "settings", "updates", "decisions", "sessions", "openapi.json"]) {
      expect((await r.call(`/api/v1/${path}`)).status, path).toBe(200);
    }
    expect((await r.call("/api/decisions")).json()).toMatchObject({ remote: true, passkey: false, decisions: [{ decision: { posted: { id: "cache" } } }] });
    expect((await r.call("/api/v1/sessions")).json().sessions[0].name).toBe("klyro-worker-x");
    expect((await r.call("/api/v1/updates/check", { body: {} })).status).toBe(403);
    // Roles and their prompts are the localhost page's only: a prompt reaches every later session.
    expect((await r.call("/api/v1/roles")).status).toBe(403);
    expect((await r.call("/api/v1/roles", { body: { kind: "set", role: "klyro-lookup", key: "model", value: "opus" } })).status).toBe(403);
    expect((await r.call("/api/v1/roles/prompt/challenge", { body: { role: "worker", text: "x" } })).status).toBe(403);
    expect((await r.call("/api/roles/prompt", { body: { role: "worker", text: "x" } })).status).toBe(403);
    expect((await r.call("/api/v1/nope")).status).toBe(404);
    expect((await r.call("/api/v1/now", { body: {} })).status).toBe(405);
  });

  it("refuses a settings change or an update without a remote signature", async () => {
    const r = await remote();
    const change = await r.call("/api/v1/settings", { body: { kind: "config", key: "timeZone", value: "Europe/Sofia" } });
    expect(change.status).toBe(403);
    expect(change.body).toContain("signature");
    expect((await r.call("/api/v1/updates/run", { body: {} })).status).toBe(403);
    expect(JSON.parse(await readFile(r.configFile, "utf8")).timeZone).toBe("UTC");
    expect(r.updatesStarted).toEqual([]);
  });

  it("makes a settings change and starts an update signed by a remote passkey, for exactly what was signed", async () => {
    const r = await remote();
    await r.enroll();
    const change = { kind: "config", key: "timeZone", value: "Europe/Sofia" };
    const options = (await r.call("/api/v1/sign/challenge", { body: { action: { kind: "settings", change } } })).json();
    const assertion = r.phone.sign(options);
    // Signed for one change, sent with another: refused, and the challenge is spent.
    const swapped = await r.call("/api/v1/settings", { body: { ...change, value: "UTC", assertion } });
    expect(swapped.status).toBe(403);
    const again = (await r.call("/api/v1/sign/challenge", { body: { action: { kind: "settings", change } } })).json();
    const ok = await r.call("/api/v1/settings", { body: { ...change, assertion: r.phone.sign(again) } });
    expect(ok.status).toBe(200);
    expect(ok.json().settings.log[0]).toMatchObject({ by: "remote", command: "klyro config set timeZone Europe/Sofia" });
    expect(JSON.parse(await readFile(r.configFile, "utf8")).timeZone).toBe("Europe/Sofia");

    const update = (await r.call("/api/v1/sign/challenge", { body: { action: { kind: "update" } } })).json();
    const settingsSigned = (await r.call("/api/v1/sign/challenge", { body: { action: { kind: "settings", change } } })).json();
    expect((await r.call("/api/v1/updates/run", { body: { assertion: r.phone.sign(settingsSigned) } })).status).toBe(403);
    const started = await r.call("/api/v1/updates/run", { body: { assertion: r.phone.sign(update) } });
    expect(started.status).toBe(202);
    expect(r.updatesStarted).toEqual(["update"]);
  });

  it("answers a plain decision unsigned, and a passkey one only with a remote passkey's signature", async () => {
    const r = await remote();
    const plain = await r.inbox.post(sampleDecision({ id: "cache" }));
    expect((await r.call("/api/v1/decisions/cache/answer", { body: { chosen: "disk", note: "ok", digest: plain.decision.digest } })).status).toBe(200);
    expect((await r.inbox.store.get("cache")).answer).toMatchObject({ chosen: "disk", by: "remote" });

    const risky = await r.inbox.post(sampleDecision({ id: "deploy", askFirst: "production" }));
    const unsigned = await r.call("/api/v1/decisions/deploy/answer", { body: { chosen: "disk", digest: risky.decision.digest } });
    expect(unsigned.status).toBe(409);
    expect(unsigned.body).not.toContain("localhost");
    expect((await r.call("/api/v1/decisions/deploy/challenge", { body: { chosen: "disk" } })).status).toBe(403);

    await r.enroll();
    expect((await r.call("/api/v1/decisions")).json().passkey).toBe(true);
    const options = (await r.call("/api/v1/decisions/deploy/challenge", { body: { chosen: "disk", note: "go" } })).json();
    const signed = await r.call("/api/v1/decisions/deploy/answer", { body: { chosen: "disk", note: "go", digest: risky.decision.digest, assertion: r.phone.sign(options) } });
    expect(signed.status).toBe(200);
    expect(signed.json()).toMatchObject({ settled: true, signature: { state: "signed" } });
    // `klyro decision verify` checks it again from the files.
    expect(await checkSignedAnswer(await r.inbox.store.get("deploy"), r.passkeys, r.remoteKeys)).toEqual({ state: "signed" });
    // Without the remote keys, the signature is not one Klyro knows.
    expect(await checkSignedAnswer(await r.inbox.store.get("deploy"), r.passkeys)).toMatchObject({ state: "invalid" });
  });

  it("withdraws a plain decision, and never one that needs a signed answer", async () => {
    const r = await remote();
    await r.inbox.post(sampleDecision({ id: "cache" }));
    expect((await r.call("/api/v1/decisions/cache/withdraw", { body: { reason: "not needed" } })).status).toBe(200);
    expect((await r.inbox.store.get("cache")).withdrawn?.reason).toBe("not needed");

    await r.inbox.post(sampleDecision({ id: "deploy", askFirst: "production" }));
    const refused = await r.call("/api/v1/decisions/deploy/withdraw", { body: { reason: "skip it" } });
    expect(refused.status).toBe(403);
    expect((await r.inbox.store.get("deploy")).withdrawn).toBeUndefined();
  });
});

describe("remote passkeys: enrollment and binding", () => {
  it("registers a passkey only with a one-time code from `klyro remote enroll`", async () => {
    const r = await remote();
    expect((await r.call("/api/v1/passkey/options", { body: {} })).status).toBe(403);
    expect((await r.call("/api/v1/passkey/options", { body: { code: "AAAAA-AAAAA" } })).status).toBe(403);
    const { code } = await r.enrollment.issue();
    for (let i = 0; i < 4; i++) expect((await r.call("/api/v1/passkey/options", { body: { code: "WRONG-CODE1" } })).status).toBe(403);
    const lastTry = await r.call("/api/v1/passkey/options", { body: { code: "WRONG-CODE1" } });
    expect(lastTry.body).toContain("thrown away");
    // Five wrong guesses killed the right code too.
    expect((await r.call("/api/v1/passkey/options", { body: { code } })).status).toBe(403);
    // A register without options issued here is refused.
    expect((await r.call("/api/v1/passkey/register", { body: { response: r.phone.register({ challenge: "AAAA" }) } })).status).toBe(403);
    const fresh = await r.enrollment.issue();
    expect((await r.call("/api/v1/passkey/options", { body: { code: fresh.code.toLowerCase().replace("-", " ") } })).status).toBe(200);
    // Used once.
    expect((await r.call("/api/v1/passkey/options", { body: { code: fresh.code } })).status).toBe(403);
  });

  it("never lets a remote key take the local passkey's id", async () => {
    const r = await remote();
    await r.passkeys.save({ id: r.phone.id, publicKey: "x", counter: 0, registeredAt: "2026-12-10T12:00:00.000Z" });
    const { code } = await r.enrollment.issue();
    const options = (await r.call("/api/v1/passkey/options", { body: { code } })).json();
    const refused = await r.call("/api/v1/passkey/register", { body: { response: r.phone.register(options) } });
    expect(refused.status).toBe(403);
    expect(await r.remoteKeys.list()).toEqual([]);
  });

  it("lets a code expire after ten minutes", async () => {
    const r = await remote();
    const { code } = await r.enrollment.issue();
    r.clock.advance(10 * 60_000);
    expect((await r.call("/api/v1/passkey/options", { body: { code } })).status).toBe(403);
  });

  it("binds each passkey to its relying party and origin", async () => {
    const r = await remote();
    await r.enroll();
    const risky = await r.inbox.post(sampleDecision({ id: "deploy", askFirst: "production" }));
    const answer = async (assertion: unknown) =>
      r.call("/api/v1/decisions/deploy/answer", { body: { chosen: "disk", note: "", digest: risky.decision.digest, assertion } });
    const options = async () => (await r.call("/api/v1/decisions/deploy/challenge", { body: { chosen: "disk" } })).json();

    // The localhost passkey (relying party "localhost") does not sign here.
    const local = new SoftAuthenticator("http://localhost:6767", "localhost");
    expect((await answer(local.sign(await options()))).status).toBe(403);
    // The phone's own key, but the page origin claimed is localhost or another port.
    expect((await answer(r.phone.sign(await options(), { origin: "http://localhost:6767" }))).status).toBe(403);
    expect((await answer(r.phone.sign(await options(), { origin: `https://${HOST}` }))).status).toBe(403);
    // A key made for another machine's name.
    const other = new SoftAuthenticator(ORIGIN, "other.tail1234.ts.net");
    Object.defineProperty(other, "credentialId", { value: r.phone.credentialId });
    expect((await answer(other.sign(await options()))).status).toBe(403);
    expect((await r.inbox.store.get("deploy")).answer).toBeUndefined();
    expect((await answer(r.phone.sign(await options()))).status).toBe(200);
  });

  it("refuses a signing page that is not localhost or a ts.net name, and checks stored origins", async () => {
    const clock = new FakeClock();
    const dir = await tempDir();
    const remoteKeys = new RemoteKeyStore(join(dir, "k.json"), clock);
    expect(() => new Signer({ clock, origin: "https://mac.example.com", remoteKeys })).toThrow("ts.net");
    expect(() => new Signer({ clock, origin: "http://mac.tail1234.ts.net:8443", remoteKeys })).toThrow();
    expect(() => new Signer({ clock, origin: ORIGIN })).toThrow("remote key store");
    expect(new Signer({ clock, origin: ORIGIN, remoteKeys }).rpId).toBe(HOST);
    expect(new Signer({ clock, origin: "https://mac.tail1234.ts.net", remoteKeys }).rpId).toBe(HOST);
  });

  it("keeps at most five remote passkeys, and removes one by its id's start", async () => {
    const r = await remote();
    const keys = Array.from({ length: 5 }, () => new SoftAuthenticator(ORIGIN, HOST));
    for (const k of keys) await r.enroll(k);
    const { code } = await r.enrollment.issue();
    const sixth = await r.call("/api/v1/passkey/options", { body: { code } });
    expect(sixth.status).toBe(403);
    expect(sixth.body).toContain("at most 5");
    expect((await r.remoteKeys.remove(keys[0]?.id.slice(0, 8) ?? ""))?.id).toBe(keys[0]?.id);
    expect(await r.remoteKeys.list()).toHaveLength(4);
  });
});

describe("tailscale", () => {
  it("knows the tailnet ranges", () => {
    expect(isTailnetAddress("100.64.0.1")).toBe(true);
    expect(isTailnetAddress("::ffff:100.127.255.1")).toBe(true);
    expect(isTailnetAddress("100.128.0.1")).toBe(false);
    expect(isTailnetAddress("192.168.1.5")).toBe(false);
    expect(isTailnetAddress("fd7a:115c:a1e0::1")).toBe(true);
    expect(isTailnetAddress("::1")).toBe(false);
  });

  it("reads this machine from the Mac app's CLI when none is on PATH", async () => {
    const status = {
      BackendState: "Running",
      Self: { TailscaleIPs: ["100.101.1.2", "fd7a:115c:a1e0::2"], DNSName: "Mac.tail1234.ts.net.", UserID: 7 },
      User: { "7": { LoginName: "owner@example.com" } },
    };
    const runner = fakeRunner((program, args) => (program === "tailscale" ? undefined : args[0] === "status" ? { stdout: JSON.stringify(status) } : { stdout: JSON.stringify({ UserProfile: { LoginName: "x@y" }, Node: { Tags: ["tag:server"] } }) }));
    const ts = new Tailscale(runner.run);
    expect(await ts.self()).toEqual({ ipv4: "100.101.1.2", dnsName: "mac.tail1234.ts.net", login: "owner@example.com" });
    expect(await ts.whois("100.101.1.3")).toEqual({ login: "x@y", tagged: true });
    expect(runner.calls.map((c) => c.program)).toEqual(["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"]);
  });

  it("fails clearly when Tailscale is stopped", async () => {
    const ts = new Tailscale(fakeRunner(() => ({ stdout: JSON.stringify({ BackendState: "Stopped" }) })).run);
    await expect(ts.self()).rejects.toThrow("Tailscale is Stopped");
  });
});

describe("RemoteAccess", () => {
  const rec = (port: number, backend = "http://127.0.0.1:6780"): ServeRecord => ({ host: HOST, port, backend, adopted: false, addedAt: "2026-12-10T12:00:00.000Z" });

  it("follows the settings and the serve record without a restart, and logs each problem once", async () => {
    let settings: RemoteSettings = { enabled: false, login: null, port: 6780, httpsPort: 8443 };
    let record: ServeRecord | undefined;
    const started: string[] = [];
    const closed: string[] = [];
    const log: string[] = [];
    const access = new RemoteAccess({
      settings: async () => settings,
      record: async () => record,
      start: async (r, login) => {
        const id = `${login}:${r.port}:${r.backend}`;
        started.push(id);
        return { port: 6780, url: `https://${r.host}:${r.port}/decisions`, close: async () => void closed.push(id) };
      },
      log: (l) => log.push(l),
    });
    await access.tick();
    settings = { ...settings, enabled: true, login: "o" };
    await access.tick();
    await access.tick();
    expect(log.filter((l) => l.includes("klyro remote setup"))).toHaveLength(1);
    record = rec(443);
    await access.tick();
    await access.tick();
    settings = { ...settings, login: "p" };
    await access.tick();
    record = rec(8443, "http://127.0.0.1:6781");
    await access.tick();
    settings = { ...settings, enabled: false };
    await access.tick();
    expect(started).toEqual(["o:443:http://127.0.0.1:6780", "p:443:http://127.0.0.1:6780", "p:8443:http://127.0.0.1:6781"]);
    expect(closed).toEqual(started);
    expect(log.at(-1)).toContain("Remote access is off");
  });
});

describe("klyro remote", () => {
  async function cli(serve: () => unknown, options: { env?: Record<string, string>; terminal?: boolean } = {}) {
    const paths = await tempPaths();
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC" }));
    const status = {
      BackendState: "Running",
      Self: { TailscaleIPs: ["100.101.1.2"], DNSName: `${HOST}.`, UserID: 7 },
      User: { "7": { LoginName: "owner@example.com" } },
    };
    const runner = fakeRunner((_p, args) => {
      if (args[0] === "status") return { stdout: JSON.stringify(status) };
      if (args[0] === "serve" && args[1] === "status") return { stdout: JSON.stringify(serve()) };
      if (args[0] === "serve") return { stdout: "" };
      return undefined;
    });
    let out = "";
    const run = async (...args: string[]) => {
      out = "";
      await buildProgram({
        env: options.env ?? {},
        isTerminal: () => options.terminal ?? true,
        paths,
        clock: new FakeClock(),
        run: runner.run,
        out: (t) => {
          out += t;
        },
        fail: () => {},
        interactive: async () => 0,
        stdin: async () => "",
      }).parseAsync(["node", "klyro", ...args]);
      return out;
    };
    const changes = () => runner.calls.filter((c) => c.args[0] === "serve" && c.args[1] !== "status").map((c) => c.args.join(" "));
    return { run, paths, changes };
  }

  const owners = { TCP: { "443": { HTTPS: true } }, Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } } };
  const withKlyro = (config: Record<string, Record<string, unknown>>) => ({
    TCP: { ...config.TCP, "8443": { HTTPS: true } },
    Web: { ...config.Web, [`${HOST}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:6780" } } } },
  });

  it("sets up beside the owner's own route and removes only its own", async () => {
    // The add command runs before the second status read, so serve the route from then on.
    let reads = 0;
    const kk = await cli(() => (reads++ === 0 ? owners : withKlyro(owners as never)));
    const out = await kk.run("remote", "setup");
    expect(out).toContain(`https://${HOST}:8443 → http://127.0.0.1:6780`);
    expect(kk.changes()).toEqual(["serve --bg --https=8443 http://127.0.0.1:6780"]);
    expect(JSON.parse(await readFile(join(kk.paths.stateDir, "remote-serve.json"), "utf8"))).toMatchObject({ host: HOST, port: 8443, adopted: false });
    expect(JSON.parse(await readFile(kk.paths.configFile, "utf8")).remote).toMatchObject({ enabled: true, login: "owner@example.com" });
    const off = await kk.run("remote", "off");
    expect(off).toContain("rest of your serve config is unchanged");
    expect(kk.changes()).toEqual(["serve --bg --https=8443 http://127.0.0.1:6780", "serve --https=8443 off"]);
  });

  it("stops and changes nothing when every port it may use is taken", async () => {
    const busy = { ...owners, AllowFunnel: { [`${HOST}:8443`]: true } };
    const k = await cli(() => busy);
    await expect(k.run("remote", "setup")).rejects.toThrow("--https-port");
    expect(k.changes()).toEqual([]);
    expect(JSON.parse(await readFile(k.paths.configFile, "utf8")).remote).toBeUndefined();
  });

  it("leaves a route someone changed after setup", async () => {
    let reads = 0;
    const changed = { TCP: { "8443": { HTTPS: true } }, Web: { [`${HOST}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9000" } } } } };
    const k = await cli(() => (reads++ === 0 ? {} : reads === 2 ? withKlyro({ TCP: {}, Web: {} }) : changed));
    await k.run("remote", "setup", "--https-port", "8443");
    const off = await k.run("remote", "off");
    expect(off).toContain("left as it is");
    expect(k.changes()).toEqual(["serve --bg --https=8443 http://127.0.0.1:6780"]);
  });

  it("keeps a route it added on record even when the check after adding fails, so off still removes it", async () => {
    let reads = 0;
    const k = await cli(() => (reads++ === 0 ? {} : reads === 2 ? { TCP: { "443": { HTTPS: true } } } : withKlyro({ TCP: {}, Web: {} })));
    await expect(k.run("remote", "setup", "--https-port", "8443")).rejects.toThrow("as expected");
    expect(JSON.parse(await readFile(join(k.paths.stateDir, "remote-serve.json"), "utf8"))).toMatchObject({ port: 8443, adopted: false });
    await k.run("remote", "off");
    expect(k.changes()).toEqual(["serve --bg --https=8443 http://127.0.0.1:6780", "serve --https=8443 off"]);
  });

  it("prints an enrollment code only to the owner in a terminal, never to a session or a script", async () => {
    const serve = () => withKlyro({ TCP: {}, Web: {} });
    const setup = await cli(serve);
    await setup.run("remote", "setup", "--https-port", "8443");
    const asSession = await cli(serve, { env: { KLYRO_SESSION: "klyro-manager-o-r-1" } });
    await expect(asSession.run("remote", "enroll")).rejects.toThrow("yourself");
    const piped = await cli(serve, { terminal: false });
    await expect(piped.run("remote", "enroll")).rejects.toThrow("yourself");
    await writeFile(piped.paths.configFile, await readFile(setup.paths.configFile, "utf8"));
    const owner = await cli(serve);
    await writeFile(owner.paths.configFile, await readFile(setup.paths.configFile, "utf8"));
    await mkdir(owner.paths.stateDir, { recursive: true });
    await writeFile(join(owner.paths.stateDir, "remote-serve.json"), await readFile(join(setup.paths.stateDir, "remote-serve.json"), "utf8"));
    expect(await owner.run("remote", "enroll")).toMatch(/Code: [A-Z2-9]{5}-[A-Z2-9]{5}/);
  });
});

describe("errors sent over Tailscale", () => {
  it("name no path on Klyro's machine", async () => {
    const { withoutPaths } = await import("../src/web/paths-text.js");
    expect(withoutPaths("cannot read /Users/someone/.config/klyro/tracks.json: EACCES")).toBe("cannot read <path>: EACCES");
    expect(withoutPaths("in ~/.local/state/klyro, and /home/x/y")).toBe("in <path>, and <path>");
    expect(withoutPaths("o/r#1 is not a track")).toBe("o/r#1 is not a track");
  });
});
