import { mkdir, writeFile } from "node:fs/promises";
import { type IncomingMessage, request } from "node:http";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { Inbox } from "../src/decisions/inbox.js";
import { PasskeyStore } from "../src/decisions/passkey.js";
import { EnrollmentStore, RemoteKeyStore } from "../src/decisions/remote-keys.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import type { RunOptions } from "../src/exec.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { ControlAttachment, ControlParser, type ControlProcess, type ControlSpawn, unescapeOutput } from "../src/sessions/tmux-control.js";
import { SettingsService } from "../src/settings.js";
import { parseIssueRef } from "../src/tickets/ref.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { buildOpenApi } from "../src/web/api.js";
import { type RunningRemoteServer, startRemoteServer } from "../src/web/remote.js";
import { screenSchema } from "../src/web/schemas-terminal.js";
import { LOCAL_PAGE_CSP, type RunningInboxServer, SECURITY_HEADERS, startInboxServer } from "../src/web/server.js";
import { MAX_INPUT_BYTES, MAX_TERMINALS, SessionTerminals } from "../src/web/terminal.js";
import { WebViews } from "../src/web/views.js";
import { FakeClock, tempDir } from "./helpers.js";

const SESSION = "klyro-worker-o-r-2-abc123";

describe("tmux control-mode parser", () => {
  it("unescapes octal bytes and leaves the rest, UTF-8 included", () => {
    expect(unescapeOutput(Buffer.from("hi\\015\\012\\134x")).toString("latin1")).toBe("hi\r\n\\x");
    expect(unescapeOutput(Buffer.from("\\033[31mrot\\033[0m")).toString()).toBe("\x1b[31mrot\x1b[0m");
    expect(unescapeOutput(Buffer.from("ü ✓")).toString("utf8")).toBe("ü ✓");
    // Not an escape: fewer than three octal digits, or digits 8 and 9.
    expect(unescapeOutput(Buffer.from("a\\01")).toString()).toBe("a\\01");
    expect(unescapeOutput(Buffer.from("\\089")).toString()).toBe("\\089");
  });

  it("reads output of several panes, blocks, notifications and the exit, across chunk edges", () => {
    const parser = new ControlParser();
    const text =
      "%begin 1700000000 10 0\n%end 1700000000 10 0\n%session-changed $0 s\n" +
      "%output %0 one\\015\\012\n%output %12 other pane\n" +
      "%begin 1700000000 11 1\nline a\n%end 1700000000 99 1\n\x1b[1mbold\x1b[0m\n%end 1700000000 11 1\n" +
      "%begin 1700000000 12 1\nunknown command: nope\n%error 1700000000 12 1\n" +
      "%extended-output %0 15 : late\\012\n%exit server exited\n";
    const bytes = Buffer.from(text);
    const events = [];
    // One byte at a time: every line is split somewhere.
    for (let i = 0; i < bytes.length; i++) events.push(...parser.push(bytes.subarray(i, i + 1)));
    expect(events.map((e) => (e.kind === "output" ? { ...e, data: e.data.toString() } : e.kind === "block" ? { ...e, lines: e.lines.map(String) } : e))).toEqual([
      { kind: "block", fromClient: false, error: false, lines: [] },
      { kind: "notification", line: "%session-changed $0 s" },
      { kind: "output", pane: "%0", data: "one\r\n" },
      { kind: "output", pane: "%12", data: "other pane" },
      // An %end of another command inside a block is the block's content.
      { kind: "block", fromClient: true, error: false, lines: ["line a", "%end 1700000000 99 1", "\x1b[1mbold\x1b[0m"] },
      { kind: "block", fromClient: true, error: true, lines: ["unknown command: nope"] },
      { kind: "output", pane: "%0", data: "late\n" },
      { kind: "exit", reason: "server exited" },
    ]);
  });

  it("keeps a multi-byte character split between chunks whole", () => {
    const parser = new ControlParser();
    const bytes = Buffer.from("%output %1 ✓\n");
    const events = [...parser.push(bytes.subarray(0, 12)), ...parser.push(bytes.subarray(12))];
    expect(events).toHaveLength(1);
    expect(events[0]?.kind === "output" && events[0].data.toString("utf8")).toBe("✓");
  });
});

/**
 * Stands in for `tmux -C attach-session`: it answers each command line with
 * a %begin/%end block, as tmux does, after the attach's own block.
 */
class FakeTmux {
  readonly spawned: Array<{ program: string; args: readonly string[] }> = [];
  readonly lines: string[] = [];
  history = ["old 1", "old 2"];
  screen = ["\x1b[32m$\x1b[0m ls", "a  b", ""];
  failAttach: string | undefined;
  /** Never answers a command, as a hung tmux. */
  silent = false;
  /** Sent in the same chunk right after the cursor block's %end, as tmux may. */
  afterCursor = "";
  ended = 0;
  killed = 0;
  private data: (chunk: Buffer) => void = () => {};
  private exit: (code: number | null, stderr: string) => void = () => {};
  private n = 100;

  readonly spawn: ControlSpawn = (program, args) => {
    this.spawned.push({ program, args });
    const proc: ControlProcess = {
      write: (line) => {
        this.lines.push(line);
        this.answer(line);
      },
      end: () => {
        this.ended++;
        if (this.silent) return;
        setImmediate(() => {
          this.send("%exit\n");
          this.exit(0, "");
        });
      },
      kill: () => {
        this.killed++;
      },
      onData: (listener) => {
        this.data = listener;
      },
      onExit: (listener) => {
        this.exit = listener;
      },
    };
    setImmediate(() => {
      if (this.failAttach !== undefined) return this.exit(1, this.failAttach);
      this.send("%begin 1 1 0\n%end 1 1 0\n%session-changed $1 s\n");
    });
    return proc;
  };

  send(text: string): void {
    this.data(Buffer.from(text));
  }

  /** The bytes of one %output line for pane %3. */
  output(text: string, pane = "%3"): void {
    const escaped = [...Buffer.from(text)].map((b) => (b < 32 || b === 92 ? Buffer.from(`\\${b.toString(8).padStart(3, "0")}`) : Buffer.from([b])));
    this.data(Buffer.concat([Buffer.from(`%output ${pane} `), ...escaped, Buffer.from("\n")]));
  }

  private answer(line: string): void {
    if (this.silent) return;
    const n = ++this.n;
    let body: string[] = [];
    let after = "";
    if (line.startsWith("display-message") && line.includes("pane_id")) body = [`%3 ${this.history.length}`];
    else if (line.startsWith("display-message")) {
      body = [`4 1 ${this.screen.length}`];
      after = this.afterCursor;
    } else if (line.startsWith("capture-pane") && line.includes("-E -1")) body = this.history;
    else if (line.startsWith("capture-pane")) body = this.screen;
    setImmediate(() => this.send(`%begin 2 ${n} 1\n${body.map((b) => `${b}\n`).join("")}%end 2 ${n} 1\n${after}`));
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("control attachment", () => {
  it("attaches to the named session only, sized to the browser, and starts with history, screen and cursor", async () => {
    const tmux = new FakeTmux();
    const a = new ControlAttachment({ spawn: tmux.spawn, env: {}, session: SESSION, cols: 120, rows: 3 });
    const snapshot = (await a.ready).toString();
    expect(tmux.spawned).toEqual([{ program: "tmux", args: ["-L", "klyro", "-C", "attach-session", "-t", `=${SESSION}`] }]);
    expect(tmux.lines).toEqual([
      "refresh-client -C 120x3",
      `display-message -p -t '=${SESSION}:' '#{pane_id} #{history_size}'`,
      // Sent together, the cursor read right after the screen.
      "capture-pane -p -e -J -S -2000 -E -1 -t %3",
      "capture-pane -p -e -t %3",
      "display-message -p -t %3 '#{cursor_x} #{cursor_y} #{pane_height}'",
    ]);
    expect(snapshot).toBe("\x1b[H\x1b[2Jold 1\r\nold 2\r\n\x1b[32m$\x1b[0m ls\r\na  b\r\n\x1b[2;5H");
    a.close();
  });

  it("hands on the pane's output after the snapshot, never another pane's, and types and resizes through the control channel", async () => {
    const tmux = new FakeTmux();
    tmux.history = [];
    const a = new ControlAttachment({ spawn: tmux.spawn, env: {}, session: SESSION, cols: 80, rows: 24 });
    // Before the capture: already in the snapshot, so dropped.
    tmux.output("before");
    await a.ready;
    expect(tmux.lines.some((l) => l.includes("-E -1"))).toBe(false); // no history to read
    tmux.output("queued\r\n");
    const seen: string[] = [];
    a.onOutput((d) => seen.push(d.toString()));
    tmux.output("live ✓");
    tmux.output("not ours", "%4");
    expect(seen).toEqual(["queued\r\n", "live ✓"]);

    a.input(Buffer.from("ls\r"));
    a.input(Buffer.alloc(300, 0x61));
    a.resize(100, 30);
    const sent = tmux.lines.slice(-4);
    expect(sent[0]).toBe("send-keys -t %3 -H 6c 73 0d");
    expect(sent[1]).toBe(`send-keys -t %3 -H ${Array(256).fill("61").join(" ")}`);
    expect(sent[2]).toBe(`send-keys -t %3 -H ${Array(44).fill("61").join(" ")}`);
    expect(sent[3]).toBe("refresh-client -C 100x30");

    const exited: string[] = [];
    a.onExit((r) => exited.push(r));
    a.close();
    await tick();
    expect(tmux.ended).toBe(1);
    expect(exited).toHaveLength(1);
  });

  it("keeps output that comes in the same chunk right after the capture's last block", async () => {
    const tmux = new FakeTmux();
    tmux.afterCursor = "%output %3 AFTER\\015\\012\n";
    const a = new ControlAttachment({ spawn: tmux.spawn, env: {}, session: SESSION, cols: 80, rows: 3 });
    await a.ready;
    const seen: string[] = [];
    a.onOutput((d) => seen.push(d.toString()));
    expect(seen).toEqual(["AFTER\r\n"]);
    a.close();
  });

  it("fails ready when tmux does not answer in time, and kills a client that does not exit after the detach", async () => {
    const tmux = new FakeTmux();
    tmux.silent = true;
    const timers: Array<{ ms: number; fn: () => void }> = [];
    const after = (ms: number, fn: () => void) => {
      const timer = { ms, fn };
      timers.push(timer);
      return () => {
        if (timers.includes(timer)) timers.splice(timers.indexOf(timer), 1);
      };
    };
    const a = new ControlAttachment({ spawn: tmux.spawn, env: {}, session: SESSION, cols: 80, rows: 24, after });
    expect(timers.map((t) => t.ms)).toEqual([10_000]);
    timers.shift()?.fn();
    await expect(a.ready).rejects.toThrow("tmux did not answer within 10 seconds");
    expect(tmux.ended).toBe(1);
    expect(tmux.killed).toBe(0);
    expect(timers.map((t) => t.ms)).toEqual([2_000]);
    timers.shift()?.fn();
    expect(tmux.killed).toBe(1);
  });

  it("refuses a name that is not a session name, and fails ready when tmux cannot attach", async () => {
    const tmux = new FakeTmux();
    expect(() => new ControlAttachment({ spawn: tmux.spawn, env: {}, session: "x; kill-server", cols: 1, rows: 1 })).toThrow(/not a session name/);
    expect(tmux.spawned).toHaveLength(0);
    tmux.failAttach = "can't find session: =gone";
    const a = new ControlAttachment({ spawn: tmux.spawn, env: {}, session: "gone", cols: 10, rows: 10 });
    await expect(a.ready).rejects.toThrow("can't find session: =gone");
  });
});

// ---- the servers ----

const inboxServers: RunningInboxServer[] = [];
const remoteServers: RunningRemoteServer[] = [];
afterEach(async () => {
  for (const s of inboxServers.splice(0)) await s.close();
  for (const s of remoteServers.splice(0)) await s.close();
});

async function setup(options: { maxBuffered?: number; log?: (line: string) => void } = {}) {
  const dir = await tempDir();
  const clock = new FakeClock();
  const tracks = new TrackRegistry(join(dir, "tracks.json"));
  await tracks.add(parseIssueRef("o/r#1"), new Date(0));
  const sessions = new SessionRegistry(join(dir, "sessions.json"));
  await sessions.put({ name: SESSION, role: "worker", ref: "o/r#2", cwd: dir, startedAt: "2026-12-10T10:00:00.000Z" });
  const runs: Array<{ program: string; args: readonly string[]; options?: RunOptions }> = [];
  const tmux = new FakeTmux();
  const timers: Array<() => void> = [];
  const terminal = new SessionTerminals({
    registry: sessions,
    run: async (program, args, options) => {
      runs.push({ program, args, ...(options !== undefined ? { options } : {}) });
      return { code: 0, stdout: args.includes("-e") ? "\x1b[1m$\x1b[0m\n" : "$\n", stderr: "" };
    },
    env: { PATH: "/bin", TMUX: "/tmp/owner", CLAUDECODE: "1" },
    clock,
    spawn: tmux.spawn,
    after: (_ms, fn) => {
      timers.push(fn);
      return () => {
        if (timers.includes(fn)) timers.splice(timers.indexOf(fn), 1);
      };
    },
    ...(options.maxBuffered !== undefined ? { maxBuffered: options.maxBuffered } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  });
  const passkeys = new PasskeyStore(join(dir, "passkey.json"));
  const remoteKeys = new RemoteKeyStore(join(dir, "remote-keys.json"), clock);
  const inbox = new Inbox({
    store: new DecisionStore({ dir: join(dir, "decisions"), clock }),
    passkeys,
    remoteKeys,
    registry: tracks,
    events: new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} }),
    blindPick: async () => ({ state: "failed", error: "off" }),
    url: "http://localhost/inbox",
    now: () => clock.now(),
  });
  const configFile = join(dir, "config.json");
  await writeFile(configFile, JSON.stringify({ timeZone: "UTC" }));
  const settings = new SettingsService({ configFile, registry: tracks, logFile: join(dir, "settings.log"), clock });
  const views = new WebViews({
    registry: tracks,
    tracks: async () => {
      throw new Error("not signed in");
    },
    sessions: async () => ({ list: async () => [] }),
    store: inbox.store,
    events: new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} }),
    doctor: async () => [],
    config: async () => ({}) as never,
    settings,
    clock,
  });
  const uiDir = join(dir, "ui");
  await mkdir(uiDir, { recursive: true });
  await writeFile(join(uiDir, "index.html"), "<!doctype html>app");
  return { dir, clock, terminal, tmux, runs, timers, inbox, passkeys, remoteKeys, settings, views, uiDir };
}

async function local(options: { maxBuffered?: number } = {}) {
  const s = await setup(options);
  const server = await startInboxServer({ inbox: s.inbox, passkeys: s.passkeys, clock: s.clock, port: 0, views: s.views, settings: s.settings, uiDir: s.uiDir, terminal: s.terminal });
  inboxServers.push(server);
  const origin = `http://localhost:${server.port}`;
  return { ...s, server, origin };
}

interface Opened {
  readonly ws: WebSocket;
  readonly messages: Array<{ binary: boolean; text: string }>;
  readonly closed: Promise<number>;
  next(count: number): Promise<void>;
}

/** Opens a terminal socket; rejects with the HTTP status when the upgrade is refused. */
function open(port: number, path: string, headers: Record<string, string>): Promise<Opened> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    const messages: Array<{ binary: boolean; text: string }> = [];
    const waiters: Array<() => void> = [];
    ws.on("message", (data, binary) => {
      messages.push({ binary, text: Buffer.from(data as Buffer).toString() });
      for (const w of waiters.splice(0)) w();
    });
    const closed = new Promise<number>((done) => ws.on("close", (code) => done(code)));
    ws.on("unexpected-response", (_req, res) => {
      let body = "";
      res.on("data", (c: Buffer) => (body += c));
      res.on("end", () => reject(Object.assign(new Error(`refused ${res.statusCode}: ${body}`), { status: res.statusCode, body })));
    });
    ws.on("error", (error) => reject(error));
    ws.on("open", () =>
      resolve({
        ws,
        messages,
        closed,
        next: async (count) => {
          while (messages.length < count) await new Promise<void>((r) => waiters.push(r));
        },
      }),
    );
  });
}

describe("web terminal socket", () => {
  it("streams a registered session to the localhost page and types its keys into it", async () => {
    const { server, origin, tmux } = await local();
    const t = await open(server.port, `/api/v1/sessions/${SESSION}/terminal`, { Host: `localhost:${server.port}`, Origin: origin });
    t.ws.send(JSON.stringify({ cols: 90, rows: 3 }));
    await t.next(1);
    expect(t.messages[0]?.binary).toBe(true);
    expect(t.messages[0]?.text).toContain("old 2\r\n\x1b[32m$\x1b[0m ls");
    expect(tmux.spawned[0]?.args).toEqual(["-L", "klyro", "-C", "attach-session", "-t", `=${SESSION}`]);
    tmux.output("hello\r\n");
    await t.next(2);
    expect(t.messages[1]).toEqual({ binary: true, text: "hello\r\n" });

    t.ws.send(Buffer.from("y\r"), { binary: true });
    t.ws.send(JSON.stringify({ cols: 100, rows: 40 }));
    while (!tmux.lines.includes("refresh-client -C 100x40")) await tick();
    expect(tmux.lines).toContain("send-keys -t %3 -H 79 0d");

    // Closing the page detaches; the session keeps running.
    t.ws.close();
    while (tmux.ended === 0) await tick();
    expect(tmux.lines.some((l) => l.startsWith("kill"))).toBe(false);
  });

  it("refuses an upgrade without the page's own Origin, as another name, or for another path", async () => {
    const { server, origin, tmux } = await local();
    const path = `/api/v1/sessions/${SESSION}/terminal`;
    const host = `localhost:${server.port}`;
    await expect(open(server.port, path, { Host: host })).rejects.toMatchObject({ status: 403 });
    await expect(open(server.port, path, { Host: host, Origin: "http://evil.example" })).rejects.toMatchObject({ status: 403 });
    await expect(open(server.port, path, { Host: host, Origin: `http://localhost:${server.port + 1}` })).rejects.toMatchObject({ status: 403 });
    await expect(open(server.port, path, { Host: host, Origin: `https://localhost:${server.port}` })).rejects.toMatchObject({ status: 403 });
    // DNS rebinding: another name pointed at this machine, with its own page as Origin.
    await expect(open(server.port, path, { Host: `evil.example:${server.port}`, Origin: `http://evil.example:${server.port}` })).rejects.toMatchObject({ status: 421 });
    await expect(open(server.port, path, { Host: `[::1]:${server.port}`, Origin: `http://[::1]:${server.port}` })).rejects.toMatchObject({ status: 421 });
    await expect(open(server.port, "/api/v1/events", { Host: host, Origin: origin })).rejects.toMatchObject({ status: 404 });
    await expect(open(server.port, "/api/v1/sessions/..%2f/terminal", { Host: host, Origin: origin })).rejects.toMatchObject({ status: 404 });
    await expect(open(server.port, "/api/v1/sessions/Has%20Space/terminal", { Host: host, Origin: origin })).rejects.toMatchObject({ status: 404 });
    expect(tmux.spawned).toHaveLength(0);
    // 127.0.0.1 works as its own origin.
    const t = await open(server.port, path, { Host: `127.0.0.1:${server.port}`, Origin: `http://127.0.0.1:${server.port}` });
    t.ws.close();
  });

  it("attaches only to a session in Klyro's registry, never to another tmux target", async () => {
    const { server, origin, tmux } = await local();
    for (const name of ["klyro-unknown", "owner-own-session"]) {
      const t = await open(server.port, `/api/v1/sessions/${name}/terminal`, { Host: `localhost:${server.port}`, Origin: origin });
      t.ws.send(JSON.stringify({ cols: 80, rows: 24 }));
      expect(await t.closed).toBe(4404);
      expect(JSON.parse(t.messages[0]?.text ?? "{}")).toEqual({ error: `no Klyro session named ${name}` });
    }
    expect(tmux.spawned).toHaveLength(0);
  });

  it("closes with an error when the first message is not a size, or does not come in time", async () => {
    const { server, origin, tmux, timers } = await local();
    const headers = { Host: `localhost:${server.port}`, Origin: origin };
    const path = `/api/v1/sessions/${SESSION}/terminal`;
    for (const first of ["hello", JSON.stringify({ cols: 0, rows: 10 }), JSON.stringify({ cols: 80, rows: 1001 }), JSON.stringify({ cols: 80, rows: 24, x: 1 })]) {
      const t = await open(server.port, path, headers);
      t.ws.send(first);
      expect(await t.closed).toBe(1008);
      expect(JSON.parse(t.messages[0]?.text ?? "{}").error).toMatch(/terminal's size/);
    }
    const t = await open(server.port, path, headers);
    while (timers.length === 0) await tick();
    timers[0]?.();
    expect(await t.closed).toBe(1011);
    expect(JSON.parse(t.messages[0]?.text ?? "{}").error).toMatch(/did not come within 10 seconds/);
    expect(tmux.spawned).toHaveLength(0);
  });

  it("says why when tmux cannot attach", async () => {
    const { server, origin, tmux } = await local();
    tmux.failAttach = "can't find session";
    const t = await open(server.port, `/api/sessions/${SESSION}/terminal`, { Host: `localhost:${server.port}`, Origin: origin });
    t.ws.send(JSON.stringify({ cols: 80, rows: 24 }));
    expect(await t.closed).toBe(1011);
    expect(JSON.parse(t.messages[0]?.text ?? "{}").error).toContain("can't find session");
  });

  it("opens at most 16 terminals, even when upgrades come at once, and frees a slot when one closes", async () => {
    const { server, origin } = await local();
    const headers = { Host: `localhost:${server.port}`, Origin: origin };
    const path = `/api/v1/sessions/${SESSION}/terminal`;
    const results = await Promise.allSettled(Array.from({ length: MAX_TERMINALS + 1 }, () => open(server.port, path, headers)));
    const opened = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const refused = results.flatMap((r) => (r.status === "rejected" ? [r.reason as { status?: number }] : []));
    expect(opened).toHaveLength(MAX_TERMINALS);
    expect(refused.map((r) => r.status)).toEqual([503]);
    opened[0]?.ws.close();
    await opened[0]?.closed;
    let again: Opened | undefined;
    for (let i = 0; i < 50 && again === undefined; i++) again = await open(server.port, path, headers).catch(async () => (await tick(), undefined));
    expect(again).toBeDefined();
    for (const t of [...opened, again]) t?.ws.close();
  });

  it("closes a socket that sends more than 1 MiB at once", async () => {
    const { server, origin, tmux } = await local();
    const t = await open(server.port, `/api/v1/sessions/${SESSION}/terminal`, { Host: `localhost:${server.port}`, Origin: origin });
    t.ws.send(JSON.stringify({ cols: 80, rows: 24 }));
    await t.next(1);
    t.ws.send(Buffer.alloc(MAX_INPUT_BYTES + 1, 0x61), { binary: true });
    expect(await t.closed).toBe(1009);
    expect(tmux.lines.some((l) => l.startsWith("send-keys"))).toBe(false);
  });

  it("closes a page that leaves too much output unread", async () => {
    const { server, origin, tmux } = await local({ maxBuffered: -1 });
    const t = await open(server.port, `/api/v1/sessions/${SESSION}/terminal`, { Host: `localhost:${server.port}`, Origin: origin });
    t.ws.send(JSON.stringify({ cols: 80, rows: 24 }));
    await t.next(1);
    tmux.output("more");
    expect(await t.closed).toBe(1011);
    expect(JSON.parse(t.messages[1]?.text ?? "{}").error).toMatch(/does not keep up/);
  });

  it("refuses an upgrade that does not come from this machine", async () => {
    const { terminal } = await setup();
    const socket = new PassThrough();
    let written = "";
    socket.on("data", (c: Buffer) => (written += c.toString()));
    const req = {
      socket: { remoteAddress: "192.168.1.5" },
      url: `/api/v1/sessions/${SESSION}/terminal`,
      headers: { host: "localhost:6767", origin: "http://localhost:6767", upgrade: "websocket" },
    } as unknown as IncomingMessage;
    await terminal.upgrade(req, socket, Buffer.alloc(0), 6767);
    await tick();
    expect(written).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/);
    expect(written).toContain("only this machine may open a terminal");
  });

  it("logs why an upgrade failed before the server drops the connection", async () => {
    const lines: string[] = [];
    const { terminal } = await setup({ log: (line) => lines.push(line) });
    (terminal as unknown as { sockets: { handleUpgrade: () => void } }).sockets.handleUpgrade = () => {
      throw new Error("bad handshake");
    };
    const req = {
      socket: { remoteAddress: "127.0.0.1" },
      url: `/api/v1/sessions/${SESSION}/terminal`,
      headers: { host: "localhost:6767", origin: "http://localhost:6767", upgrade: "websocket" },
    } as unknown as IncomingMessage;
    await expect(terminal.upgrade(req, new PassThrough(), Buffer.alloc(0), 6767)).rejects.toThrow("bad handshake");
    expect(lines).toEqual([`terminal for ${SESSION} could not open: bad handshake`]);
  });

  it("answers a plain GET of the terminal with 426, and serves the /sessions page", async () => {
    const { origin } = await local();
    const plain = await fetch(`${origin}/api/v1/sessions/${SESSION}/terminal`, { headers: { "X-Klyro": "1" } });
    expect(plain.status).toBe(426);
    const page = await fetch(`${origin}/sessions`);
    expect(page.status).toBe(200);
    // Only the localhost Sessions page allows the inline styles xterm.js writes; other pages and the API stay strict.
    expect(page.headers.get("content-security-policy")).toBe(LOCAL_PAGE_CSP);
    for (const other of ["/now", "/decisions", "/settings", "/inbox"]) {
      const strict = await fetch(`${origin}${other}`);
      expect(strict.status).toBe(200);
      expect(strict.headers.get("content-security-policy")).toBe(SECURITY_HEADERS["Content-Security-Policy"]);
    }
    expect(SECURITY_HEADERS["Content-Security-Policy"]).not.toContain("unsafe-inline");
    expect(LOCAL_PAGE_CSP).toContain("script-src 'self';");
    expect(plain.headers.get("content-security-policy")).toBe(SECURITY_HEADERS["Content-Security-Policy"]);
  });
});

describe("session screen route", () => {
  it("reads the registered session's screen, with ANSI escapes only when asked", async () => {
    const { origin, runs } = await local();
    const plain = await fetch(`${origin}/api/v1/sessions/${SESSION}/screen`, { headers: { "X-Klyro": "1" } });
    expect(plain.status).toBe(200);
    const body = screenSchema.parse(await plain.json());
    expect(body).toEqual({ name: SESSION, screen: "$\n", ansi: false, at: "2026-12-10T12:00:00.000Z" });
    const ansi = screenSchema.parse(await (await fetch(`${origin}/api/v1/sessions/${SESSION}/screen?ansi=1`, { headers: { "X-Klyro": "1" } })).json());
    expect(ansi.screen).toBe("\x1b[1m$\x1b[0m\n");
    expect(runs.map((r) => r.args)).toEqual([
      ["-L", "klyro", "capture-pane", "-p", "-t", `=${SESSION}:`],
      ["-L", "klyro", "capture-pane", "-p", "-e", "-t", `=${SESSION}:`],
    ]);
    // The owner's own tmux and Claude Code's variables stay out, as for every Klyro tmux call.
    expect(runs[0]?.options?.env?.TMUX).toBeUndefined();
    expect(runs[0]?.options?.env?.CLAUDECODE).toBeUndefined();
    expect((await fetch(`${origin}/api/v1/sessions/klyro-unknown/screen`, { headers: { "X-Klyro": "1" } })).status).toBe(404);
    expect(runs).toHaveLength(2);
  });
});

describe("web terminal over Tailscale", () => {
  const HOST = "mac.tail1234.ts.net";
  async function remote() {
    const s = await setup();
    const server = await startRemoteServer({
      inbox: s.inbox,
      views: {
        now: async () => ({ at: "2026-12-10T12:00:00.000Z", needsYou: [], tracks: [], sessions: [], health: [] }),
        shipped: async () => ({ days: [], timeZone: "UTC", total: 0 }),
        settings: async () => ({}) as never,
        sessionRows: async () => ({ rows: [] }),
      },
      settings: s.settings,
      remoteKeys: s.remoteKeys,
      enrollment: new EnrollmentStore(join(s.dir, "remote-enroll.json"), s.clock),
      terminal: s.terminal,
      clock: s.clock,
      port: 0,
      host: HOST,
      httpsPort: 443,
      login: "owner@example.com",
      whois: async () => ({ login: "owner@example.com", tagged: false }),
      isTailnet: () => true,
      uiDir: s.uiDir,
    });
    remoteServers.push(server);
    const headers = { Host: HOST, "X-Forwarded-For": "100.64.0.9", "Tailscale-User-Login": "owner@example.com", "X-Klyro": "1" };
    const get = (path: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port: server.port, path, headers }, (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        });
        req.on("error", reject);
        req.end();
      });
    return { ...s, server, headers, get };
  }

  it("serves the screen read-only and refuses the terminal socket, with or without an upgrade", async () => {
    const { server, headers, get, tmux } = await remote();
    const screen = await get(`/api/v1/sessions/${SESSION}/screen`);
    expect(screen.status).toBe(200);
    expect(JSON.parse(screen.body).screen).toBe("$\n");
    expect((await get(`/api/v1/sessions/${SESSION}/terminal`)).status).toBe(403);
    await expect(open(server.port, `/api/v1/sessions/${SESSION}/terminal`, { ...headers, Origin: `https://${HOST}` })).rejects.toMatchObject({ status: 403 });
    expect(tmux.spawned).toHaveLength(0);
    // The Tailscale page keeps the strict policy: it shows the screen as plain text, without xterm.js.
    const page = await new Promise<string | undefined>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: server.port, path: "/sessions", headers }, (res) => {
        res.resume();
        resolve(res.headers["content-security-policy"] as string | undefined);
      });
      req.on("error", reject);
      req.end();
    });
    expect(page).toBe(SECURITY_HEADERS["Content-Security-Policy"]);
    expect(page).not.toContain("unsafe-inline");
  });

  it("documents the routes' remote rules in the OpenAPI document", () => {
    const doc = buildOpenApi() as { paths: Record<string, Record<string, Record<string, unknown>>> };
    const socket = doc.paths["/sessions/{name}/terminal"]?.get;
    expect(socket?.["x-klyro-remote"]).toBe("local-only");
    expect(Object.keys(socket?.responses as object)).toContain("101");
    expect(doc.paths["/sessions/{name}/screen"]?.get?.["x-klyro-remote"]).toBe("read");
  });
});
