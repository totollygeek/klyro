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
import { INBOX_HTML } from "../src/web/assets.js";
import { type RunningInboxServer, startInboxServer } from "../src/web/server.js";
import { sampleDecision } from "./decision-fixtures.js";
import { SoftAuthenticator } from "./soft-authenticator.js";
import { FakeClock, tempDir, tempPaths } from "./helpers.js";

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
  const server = await startInboxServer({ inbox, passkeys, clock, port: 0 });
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
  return { server, origin, api, inbox, events };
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
  it("serves the page as localhost only, with a strict CSP and no inline script", async () => {
    const { server, origin } = await serve();
    const page = await fetch(`${origin}/inbox`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(INBOX_HTML).not.toMatch(/<script(?![^>]*\bsrc=)/);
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
  ])("refuses %s (%s)", (command, role) => {
    expect(guardBash(command, role)).toBeDefined();
  });

  it.each([
    ["klyro decision post --file d.json", "manager"],
    ["klyro decision wait cache", "worker"],
    ["klyro decision acted cache disk", "manager"],
    ["curl -s http://localhost:6767/api/decisions -H 'X-Klyro: 1'", "manager"],
  ])("allows %s (%s)", (command, role) => {
    expect(guardBash(command, role)).toBeUndefined();
  });
});
