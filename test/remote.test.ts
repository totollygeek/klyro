import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Inbox } from "../src/decisions/inbox.js";
import { PasskeyStore } from "../src/decisions/passkey.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import { RemoteAccess } from "../src/remote/access.js";
import { isTailnetAddress, type Peer, Tailscale } from "../src/remote/tailscale.js";
import { parseIssueRef } from "../src/tickets/ref.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { type RunningRemoteServer, startRemoteServer } from "../src/web/remote.js";
import { sampleDecision } from "./decision-fixtures.js";
import { FakeClock, fakeRunner, tempDir } from "./helpers.js";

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
  const inbox = new Inbox({
    store: new DecisionStore({ dir: join(dir, "decisions"), clock }),
    passkeys: new PasskeyStore(join(dir, "passkey.json")),
    registry,
    events: new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} }),
    blindPick: async () => ({ state: "failed", error: "off" }),
    url: "http://localhost/inbox",
    now: () => clock.now(),
  });
  const whois: string[] = [];
  const server = await startRemoteServer({
    inbox,
    views: { sessionRows: async () => ({ rows: [{ name: "klyro-worker-x", role: "worker", ref: "o/r#2", state: "running", startedAt: "2026-12-10T10:00:00Z", attach: "a" }] }) },
    clock,
    address: "127.0.0.1",
    port: 0,
    hosts: ["mac.tail1234.ts.net", "127.0.0.1"],
    login: "owner@example.com",
    whois: async (ip) => {
      whois.push(ip);
      return typeof peer === "function" ? peer() : peer;
    },
    isTailnet: (ip) => ip === "127.0.0.1" || ip === "::ffff:127.0.0.1",
    uiDir,
  });
  servers.push(server);
  const host = `mac.tail1234.ts.net:${server.port}`;
  const call = async (path: string, init: { body?: unknown; headers?: Record<string, string>; host?: string } = {}) => {
    const { request } = await import("node:http");
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      const data = init.body === undefined ? undefined : JSON.stringify(init.body);
      const req = request(
        {
          host: "127.0.0.1",
          port: server.port,
          path,
          method: data === undefined ? "GET" : "POST",
          headers: {
            Host: init.host ?? host,
            "X-Klyro": "1",
            ...(data === undefined ? {} : { "Content-Type": "application/json", Origin: `http://${init.host ?? host}` }),
            ...init.headers,
          },
        },
        (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on("error", reject);
      req.end(data);
    });
  };
  return { server, call, inbox, clock, whois };
}

describe("remote server", () => {
  it("serves the inbox and session list to the recorded login, and nothing else", async () => {
    const r = await remote();
    await r.inbox.post(sampleDecision({ id: "cache" }));
    expect((await r.call("/decisions")).body).toBe("<!doctype html>app");
    expect((await r.call("/sessions")).status).toBe(200);
    const decisions = JSON.parse((await r.call("/api/decisions")).body);
    expect(decisions).toMatchObject({ remote: true, decisions: [{ decision: { posted: { id: "cache" } } }] });
    expect(JSON.parse((await r.call("/api/sessions")).body).sessions[0].name).toBe("klyro-worker-x");
    for (const path of ["/now", "/settings", "/api/now", "/api/settings", "/api/shipped"]) expect((await r.call(path)).status).toBe(404);
    expect((await r.call("/api/passkey/options", { body: {} })).status).toBe(404);
    expect((await r.call("/api/decisions/cache/challenge", { body: { chosen: "disk" } })).status).toBe(404);
    // Roles and their prompts are the localhost page's only.
    expect((await r.call("/api/roles")).status).toBe(404);
    expect((await r.call("/api/roles", { body: { kind: "set", role: "klyro-lookup", key: "model", value: "opus" } })).status).toBe(404);
    expect((await r.call("/api/roles/prompt/challenge", { body: { role: "worker", text: "x" } })).status).toBe(404);
    expect((await r.call("/api/roles/prompt", { body: { role: "worker", text: "x" } })).status).toBe(404);
    // One whois per address while the answer is fresh.
    expect(r.whois.length).toBe(1);
  });

  it("shares one whois between requests that arrive together, and never sends error details off Klyro's machine", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const r = await remote(async () => {
      await gate;
      return { login: "owner@example.com", tagged: false };
    });
    const burst = Promise.all(["/decisions", "/api/sessions", "/api/decisions", "/sessions", "/decisions", "/sessions"].map((p) => r.call(p)));
    await new Promise((resolve) => setImmediate(resolve));
    release?.();
    expect((await burst).map((x) => x.status)).toEqual([200, 200, 200, 200, 200, 200]);
    expect(r.whois.length).toBe(1);
    r.inbox.store.list = async () => {
      throw new Error("EACCES: /Users/someone/.klyro/state/decisions");
    };
    const failed = await r.call("/api/decisions");
    expect(failed.status).toBe(500);
    expect(failed.body).not.toContain("/Users/");
  });

  it("answers a decision without a passkey, and sends a passkey one to the localhost page", async () => {
    const r = await remote();
    const plain = await r.inbox.post(sampleDecision({ id: "cache" }));
    const ok = await r.call("/api/decisions/cache/answer", { body: { chosen: "disk", note: "ok", digest: plain.decision.digest } });
    expect(ok.status).toBe(200);
    expect((await r.inbox.store.get("cache")).answer).toMatchObject({ chosen: "disk", by: "remote" });
    const risky = await r.inbox.post(sampleDecision({ id: "deploy", askFirst: "production" }));
    const refused = await r.call("/api/decisions/deploy/answer", { body: { chosen: "disk", digest: risky.decision.digest } });
    expect(refused.status).toBe(403);
    expect(refused.body).toContain("localhost page");
  });

  it("refuses another login, a tagged node, a failed whois, a wrong Host and another page", async () => {
    expect((await (await remote({ login: "someone@else.com", tagged: false })).call("/decisions")).status).toBe(403);
    expect((await (await remote({ login: "owner@example.com", tagged: true })).call("/decisions")).status).toBe(403);
    const failing = await remote(async () => {
      throw new Error("timeout");
    });
    expect((await failing.call("/decisions")).status).toBe(403);
    // A refusal is never cached: the next request asks again.
    await failing.call("/decisions");
    expect(failing.whois.length).toBe(2);
    const r = await remote();
    expect((await r.call("/decisions", { host: `evil.example:${r.server.port}` })).status).toBe(421);
    expect((await r.call("/api/decisions", { headers: { Origin: "http://evil.example" } })).status).toBe(403);
    expect((await r.call("/api/decisions", { headers: { "X-Klyro": "" } })).status).toBe(403);
  });

  it("never binds a wildcard address", async () => {
    await expect(startRemoteServer({ address: "0.0.0.0" } as never)).rejects.toThrow("one Tailscale address");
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
    // Found once, the app's CLI is used from then on.
    expect(runner.calls.map((c) => c.program)).toEqual(["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"]);
  });

  it("fails clearly when Tailscale is stopped", async () => {
    const ts = new Tailscale(fakeRunner(() => ({ stdout: JSON.stringify({ BackendState: "Stopped" }) })).run);
    await expect(ts.self()).rejects.toThrow("Tailscale is Stopped");
  });
});

describe("RemoteAccess", () => {
  it("starts once Tailscale is up, moves when the address changes, and logs each problem once", async () => {
    let ip: string | undefined;
    const started: string[] = [];
    const closed: string[] = [];
    const log: string[] = [];
    const access = new RemoteAccess({
      settings: async () => ({ enabled: true, login: "o", port: 6780 }),
      tailscale: {
        self: async () => {
          if (ip === undefined) throw new Error("Tailscale is Stopped");
          return { ipv4: ip, dnsName: "", login: "o" };
        },
      },
      start: async (self) => {
        started.push(self.ipv4);
        return { address: self.ipv4, port: 6780, url: `http://${self.ipv4}:6780/decisions`, close: async () => void closed.push(self.ipv4) };
      },
      log: (l) => log.push(l),
    });
    await access.tick();
    await access.tick();
    ip = "100.64.0.1";
    await access.tick();
    await access.tick();
    ip = "100.64.0.2";
    await access.tick();
    await access.stop();
    expect(started).toEqual(["100.64.0.1", "100.64.0.2"]);
    expect(closed).toEqual(["100.64.0.1", "100.64.0.2"]);
    expect(log.filter((l) => l.includes("waits for Tailscale"))).toHaveLength(1);
  });

  it("follows the remote settings without a restart: off stops, a new login or port restarts", async () => {
    let settings: { enabled: boolean; login: string | null; port: number } = { enabled: false, login: null, port: 6780 };
    const started: string[] = [];
    const closed: string[] = [];
    const log: string[] = [];
    let selfCalls = 0;
    const access = new RemoteAccess({
      settings: async () => settings,
      tailscale: {
        self: async () => {
          selfCalls++;
          return { ipv4: "100.64.0.1", dnsName: "mac.tail.ts.net", login: "o" };
        },
      },
      start: async (_self, s) => {
        const id = `${s.login}:${s.port}`;
        started.push(id);
        return { address: "100.64.0.1", port: s.port, url: `http://100.64.0.1:${s.port}/decisions`, close: async () => void closed.push(id) };
      },
      log: (l) => log.push(l),
    });
    await access.tick();
    expect(selfCalls).toBe(0);
    settings = { enabled: true, login: "o", port: 6780 };
    await access.tick();
    await access.tick();
    settings = { enabled: true, login: "p", port: 6780 };
    await access.tick();
    settings = { enabled: true, login: "p", port: 6781 };
    await access.tick();
    settings = { enabled: false, login: "p", port: 6781 };
    await access.tick();
    expect(started).toEqual(["o:6780", "p:6780", "p:6781"]);
    expect(closed).toEqual(["o:6780", "p:6780", "p:6781"]);
    expect(log.at(-1)).toContain("Remote access is off");
  });
});
