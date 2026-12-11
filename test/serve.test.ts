import { describe, expect, it } from "vitest";
import { checkServe, isKlyroRoute, parseServeStatus, planRemoval, planServe, portsInUse, type ServeRecord, ServeRecordStore, serveOrigin } from "../src/remote/serve.js";
import { Tailscale } from "../src/remote/tailscale.js";
import { fakeRunner, tempDir } from "./helpers.js";
import { join } from "node:path";

const HOST = "mac.tail1234.ts.net";
const BACKEND = "http://127.0.0.1:6780";
const PORTS = [443, 8443];

/** Klyro's own route on `port`, as `tailscale serve status --json` prints it. */
function klyroOn(port: number) {
  return {
    TCP: { [String(port)]: { HTTPS: true } },
    Web: { [`${HOST}:${port}`]: { Handlers: { "/": { Proxy: BACKEND } } } },
  };
}

function record(port: number, adopted = false): ServeRecord {
  return { host: HOST, port, backend: BACKEND, adopted, addedAt: "2026-12-10T12:00:00.000Z" };
}

const ownersApp = {
  TCP: { "443": { HTTPS: true } },
  Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } },
};

describe("planning Klyro's tailscale serve route", () => {
  it("takes 443 when nothing on the node uses it", () => {
    expect(planServe(parseServeStatus("{}"), { host: HOST, backend: BACKEND, ports: PORTS })).toEqual({ action: "add", port: 443 });
    expect(planServe(parseServeStatus(""), { host: HOST, backend: BACKEND, ports: PORTS })).toEqual({ action: "add", port: 443 });
  });

  it("moves to remote.httpsPort when the owner's own app has 443", () => {
    expect(planServe(ownersApp, { host: HOST, backend: BACKEND, ports: PORTS })).toEqual({ action: "add", port: 8443 });
  });

  it("treats 443 as taken when only another path is served there", () => {
    const pathOnly = {
      TCP: { "443": { HTTPS: true } },
      Web: { [`${HOST}:443`]: { Handlers: { "/grafana": { Proxy: "http://127.0.0.1:3001" } } } },
    };
    expect(planServe(pathOnly, { host: HOST, backend: BACKEND, ports: PORTS })).toEqual({ action: "add", port: 8443 });
  });

  it("never adds a route where funnel is on, even with no handler there", () => {
    const funnel = { ...ownersApp, AllowFunnel: { [`${HOST}:443`]: true, [`${HOST}:8443`]: true } };
    const plan = planServe(funnel, { host: HOST, backend: BACKEND, ports: PORTS });
    expect(plan.action).toBe("refuse");
    expect(plan.action === "refuse" && plan.reason).toContain("funnel is on");
    expect(plan.action === "refuse" && plan.reason).toContain("--https-port");
  });

  it("counts foreground serves and TCP forwards as taken", () => {
    const busy = {
      TCP: { "8443": { TCPForward: "127.0.0.1:22" } },
      Foreground: { abc: { TCP: { "443": { HTTPS: true } }, Web: { [`${HOST}:443`]: { Handlers: { "/": { Text: "hi" } } } } } },
    };
    expect([...portsInUse(busy).keys()].sort()).toEqual([443, 8443]);
    const plan = planServe(busy, { host: HOST, backend: BACKEND, ports: PORTS });
    expect(plan).toMatchObject({ action: "refuse" });
    expect(plan.action === "refuse" && plan.reason).toContain("TCP forward to 127.0.0.1:22");
  });

  it("keeps the route it recorded, and adopts an identical one it did not record", () => {
    const config = { ...ownersApp, ...{ TCP: { ...ownersApp.TCP, ...klyroOn(8443).TCP }, Web: { ...ownersApp.Web, ...klyroOn(8443).Web } } };
    expect(planServe(config, { host: HOST, backend: BACKEND, ports: PORTS, record: record(8443) })).toEqual({ action: "keep", port: 8443, adopted: false });
    expect(planServe(config, { host: HOST, backend: BACKEND, ports: PORTS })).toEqual({ action: "keep", port: 8443, adopted: true });
  });

  it("leaves a foreign route on Klyro's recorded port alone and picks a free port", () => {
    const replaced = { TCP: { "443": { HTTPS: true } }, Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9999" } } } } };
    expect(isKlyroRoute(replaced, 443, HOST, BACKEND)).toBe(false);
    expect(planServe(replaced, { host: HOST, backend: BACKEND, ports: PORTS, record: record(443) })).toEqual({ action: "add", port: 8443 });
  });

  it("uses only the port the owner named", () => {
    expect(planServe(ownersApp, { host: HOST, backend: BACKEND, ports: [443] })).toMatchObject({ action: "refuse" });
    expect(planServe(ownersApp, { host: HOST, backend: BACKEND, ports: [10443] })).toEqual({ action: "add", port: 10443 });
  });

  it("does not count a route with extra handlers, HTTP or another host as Klyro's", () => {
    const extra = { TCP: { "8443": { HTTPS: true } }, Web: { [`${HOST}:8443`]: { Handlers: { "/": { Proxy: BACKEND }, "/x": { Proxy: "http://127.0.0.1:1" } } } } };
    expect(isKlyroRoute(extra, 8443, HOST, BACKEND)).toBe(false);
    expect(isKlyroRoute({ ...klyroOn(8443), TCP: { "8443": { HTTPS: true, HTTP: true } } }, 8443, HOST, BACKEND)).toBe(false);
    expect(isKlyroRoute(klyroOn(8443), 8443, "other.tail1234.ts.net", BACKEND)).toBe(false);
    expect(isKlyroRoute({ ...klyroOn(8443), AllowFunnel: { [`${HOST}:8443`]: true } }, 8443, HOST, BACKEND)).toBe(false);
    expect(isKlyroRoute(klyroOn(8443), 8443, HOST, `${BACKEND}/`)).toBe(true);
  });

  it("refuses a serve config it cannot read rather than guessing", () => {
    expect(() => parseServeStatus("not json")).toThrow("did not print JSON");
    expect(() => parseServeStatus(JSON.stringify({ TCP: "x" }))).toThrow("unexpected");
  });
});

describe("removing Klyro's route", () => {
  it("removes only the route Klyro added, as Klyro added it", () => {
    const config = { TCP: { ...ownersApp.TCP, ...klyroOn(8443).TCP }, Web: { ...ownersApp.Web, ...klyroOn(8443).Web } };
    expect(planRemoval(config, record(8443))).toEqual({ action: "remove", port: 8443 });
    expect(planRemoval(config, record(8443, true))).toMatchObject({ action: "forget" });
    expect(planRemoval(config, undefined)).toMatchObject({ action: "leave" });
  });

  it("leaves a route someone changed, and forgets one already gone", () => {
    const changed = { TCP: { "8443": { HTTPS: true } }, Web: { [`${HOST}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } } };
    expect(planRemoval(changed, record(8443))).toMatchObject({ action: "leave" });
    expect(planRemoval({ ...klyroOn(8443), AllowFunnel: { [`${HOST}:8443`]: true } }, record(8443))).toMatchObject({ action: "leave" });
    expect(planRemoval(ownersApp, record(8443))).toMatchObject({ action: "forget" });
  });
});

describe("doctor's view of the route", () => {
  it("is fine when the route is there, and names what is wrong otherwise", () => {
    expect(checkServe(klyroOn(8443), record(8443), HOST, BACKEND)).toEqual({ ok: true, detail: `https://${HOST}:8443 → ${BACKEND}` });
    expect(checkServe({}, record(8443), HOST, BACKEND)).toMatchObject({ ok: false, detail: expect.stringContaining("missing") });
    expect(checkServe(ownersApp, undefined, HOST, BACKEND)).toMatchObject({ ok: false, detail: expect.stringContaining("no tailscale serve route") });
    expect(checkServe(ownersApp, record(443), HOST, BACKEND)).toMatchObject({ ok: false, detail: expect.stringContaining("points elsewhere") });
    expect(checkServe({ ...klyroOn(8443), AllowFunnel: { [`${HOST}:8443`]: true } }, record(8443), HOST, BACKEND)).toMatchObject({
      ok: false,
      detail: expect.stringContaining("reachable from the internet"),
    });
    expect(checkServe(klyroOn(8443), record(8443), "new.tail1234.ts.net", BACKEND)).toMatchObject({ ok: false, detail: expect.stringContaining("now new.tail1234.ts.net") });
    expect(checkServe(klyroOn(8443), record(8443), HOST, "http://127.0.0.1:6781")).toMatchObject({ ok: false, detail: expect.stringContaining("remote.port") });
  });

  it("shows 443 without a port", () => {
    expect(serveOrigin(HOST, 443)).toBe(`https://${HOST}`);
    expect(serveOrigin(HOST, 8443)).toBe(`https://${HOST}:8443`);
  });
});

describe("the tailscale serve commands", () => {
  it("reads the config, adds one background HTTPS route and removes one port, never reset or funnel", async () => {
    const runner = fakeRunner((_program, args) => (args[0] === "serve" && args[1] === "status" ? { stdout: JSON.stringify(ownersApp) } : { stdout: "" }));
    const ts = new Tailscale(runner.run);
    expect(await ts.serveStatus()).toEqual(ownersApp);
    await ts.serveAdd(8443, BACKEND);
    await ts.serveRemove(8443);
    expect(runner.calls.map((c) => c.args)).toEqual([
      ["serve", "status", "--json"],
      ["serve", "--bg", "--https=8443", BACKEND],
      ["serve", "--https=8443", "off"],
    ]);
    expect(runner.calls.flatMap((c) => c.args)).not.toContain("reset");
    expect(runner.calls.map((c) => c.args[0])).not.toContain("funnel");
  });

  it("keeps the record it wrote", async () => {
    const store = new ServeRecordStore(join(await tempDir(), "remote-serve.json"));
    expect(await store.read()).toBeUndefined();
    await store.save(record(443));
    expect(await store.read()).toEqual(record(443));
    await store.remove();
    expect(await store.read()).toBeUndefined();
  });
});
