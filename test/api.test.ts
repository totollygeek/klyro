import { EventEmitter } from "node:events";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import { parseIssueRef } from "../src/tickets/ref.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { API_PREFIX, API_ROUTES, apiPath, assertHandlers, buildOpenApi, matchRoute, openApiText } from "../src/web/api.js";
import { FEED_HEARTBEAT_MS, FEED_POLL_MS, LiveFeed, type LiveFeedDeps, MAX_LISTENERS } from "../src/web/feed.js";
import { type FeedEvent, feedEventSchema } from "../src/web/schemas.js";
import { sampleDecision } from "./decision-fixtures.js";
import { FakeClock, tempDir } from "./helpers.js";

const root = fileURLToPath(new URL("..", import.meta.url));

describe("the versioned API", () => {
  it("serves every path under /api/v1 and, for the web app, under /api", () => {
    expect(apiPath("/api/v1/decisions")).toBe("/decisions");
    expect(apiPath("/api/decisions")).toBe("/decisions");
    expect(apiPath("/decisions")).toBeUndefined();
    expect(matchRoute("POST", "/decisions/cache/answer")).toMatchObject({ route: { id: "postDecisionAnswer" }, params: { id: "cache" } });
    expect(matchRoute("POST", "/decisions/..%2f/answer")).toEqual({ status: 404 });
    expect(matchRoute("GET", "/decisions/cache/answer")).toEqual({ status: 405 });
  });

  it("has one id and one method-and-path per route, and a body schema for every POST", () => {
    expect(new Set(API_ROUTES.map((r) => r.id)).size).toBe(API_ROUTES.length);
    expect(new Set(API_ROUTES.map((r) => `${r.method} ${r.path}`)).size).toBe(API_ROUTES.length);
    for (const r of API_ROUTES) expect(r.method === "POST" ? r.body !== undefined : r.body === undefined, r.id).toBe(true);
  });

  it("matches api/openapi.json, which `./zuke openapi` writes", async () => {
    expect(await readFile(join(root, "api", "openapi.json"), "utf8")).toBe(openApiText());
  });

  it("documents exactly the routes the servers dispatch, with their schemas and remote rules", () => {
    const doc = buildOpenApi() as { openapi: string; servers: Array<{ url: string }>; paths: Record<string, Record<string, any>>; components: { schemas: Record<string, unknown> } };
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.servers).toEqual([{ url: API_PREFIX }]);
    const operations = Object.entries(doc.paths).flatMap(([path, ops]) => Object.entries(ops).map(([method, op]) => `${method.toUpperCase()} ${path} ${op.operationId} ${op["x-klyro-remote"]}`));
    expect(operations.sort()).toEqual(API_ROUTES.map((r) => `${r.method} ${r.path} ${r.id} ${r.remote}`).sort());
    // Every reference resolves to a component.
    const refs = [...JSON.stringify(doc).matchAll(/"\$ref":"#\/components\/schemas\/([^"]+)"/g)].map((m) => m[1] ?? "");
    for (const ref of refs) expect(doc.components.schemas[ref], ref).toBeDefined();
    expect(doc.paths["/decisions/{id}/answer"]?.post.requestBody.content["application/json"].schema).toEqual({ $ref: "#/components/schemas/AnswerRequest" });
    // A body field with a default is optional for the client.
    expect((doc.components.schemas.AnswerRequest as { required: string[] }).required).not.toContain("note");
    expect(doc.paths["/events"]?.get.responses["200"].content["text/event-stream"]).toBeDefined();
  });

  it("refuses a server whose handlers disagree with the table", () => {
    const all = Object.fromEntries(API_ROUTES.map((r) => [r.id, async () => undefined]));
    expect(() => assertHandlers(all, "local")).toThrow("must not handle postSignChallenge");
    expect(() => assertHandlers(all, "remote")).toThrow("remote server must not handle");
    expect(() => assertHandlers({ ...all, getSomething: async () => undefined }, "local")).toThrow("getSomething");
    const { getNow: _drop, ...missing } = all;
    expect(() => assertHandlers(missing, "remote")).toThrow("no handler for getNow");
  });
});

/** A stream the feed writes to, without a socket. */
function fakeStream(headers: Record<string, string> = {}) {
  const req = Object.assign(new EventEmitter(), { headers }) as unknown as IncomingMessage;
  const written: string[] = [];
  let status = 0;
  const res = Object.assign(new EventEmitter(), {
    writeHead: (s: number) => {
      status = s;
      return res;
    },
    write: (chunk: string) => written.push(chunk),
    end: (chunk?: string) => {
      if (chunk !== undefined) written.push(chunk);
    },
  }) as unknown as ServerResponse;
  const events = () =>
    written
      .join("")
      .split("\n\n")
      .filter((f) => f.startsWith("id: "))
      .map((f) => ({ id: Number(/^id: (\d+)/.exec(f)?.[1]), event: /\nevent: (\S+)/.exec(f)?.[1], data: feedEventSchema.parse(JSON.parse(/\ndata: (.*)$/m.exec(f)?.[1] ?? "{}")) }));
  return { req, res, written, events, status: () => status, close: () => (req as unknown as EventEmitter).emit("close") };
}

async function feedWorld(options: Pick<LiveFeedDeps, "watch" | "stamp"> = {}) {
  const dir = await tempDir();
  const clock = new FakeClock();
  const store = new DecisionStore({ dir: join(dir, "decisions"), clock });
  const registry = new TrackRegistry(join(dir, "tracks.json"));
  const track = parseIssueRef("o/r#1");
  await registry.add(track, new Date(0));
  const events = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
  let timers = 0;
  let stopped = 0;
  const feed = new LiveFeed({
    store,
    registry,
    events,
    clock,
    ...options,
    every: () => {
      timers++;
      return () => void stopped++;
    },
  });
  return { feed, store, events, track, clock, registry, timers: () => timers, stopped: () => stopped };
}

describe("the live event stream", () => {
  it("sends new decisions, stuck workers and merges, never the past, and reads nothing with no one listening", async () => {
    const w = await feedWorld();
    await w.store.post(sampleDecision({ id: "old" }));
    await w.events.append(w.track, [{ type: "merged", ticket: "o/r#2", pr: "o/r#9", detail: "merged before anyone listened" }]);
    const s = fakeStream();
    const serving = w.feed.serve(s.req, s.res);
    await w.feed.poll();
    expect(s.status()).toBe(200);
    expect(w.timers()).toBe(1);
    expect(s.events()).toEqual([]);

    await w.store.post(sampleDecision({ id: "deploy", askFirst: "production" }));
    await w.events.append(w.track, [
      { type: "worker-waiting", ticket: "o/r#3", session: "klyro-worker-o-r-3", detail: "waits on a permission prompt" },
      { type: "claimed", ticket: "o/r#4", detail: "not for the app" },
      { type: "merged", ticket: "o/r#3", pr: "o/r#10", detail: "merged" },
    ]);
    await w.feed.poll();
    await w.store.answer("old", { chosen: "disk", note: "", by: "cli" });
    await w.feed.poll();
    await w.feed.poll();
    const shown = (d: FeedEvent) => (d.type === "decision" ? `${d.change} ${d.id}` : d.type === "session" ? d.change : d.type === "merged" ? d.pr : d.what);
    expect(s.events().map((e) => [e.id, e.event, shown(e.data)])).toEqual([
      [1, "decision", "posted deploy"],
      [2, "session", "worker-waiting"],
      [3, "merged", "o/r#10"],
      // The claim has no event of its own: it changes the track's board.
      [4, "changed", "tracks"],
      [5, "decision", "answered old"],
    ]);

    s.close();
    await serving;
    expect(w.stopped()).toBe(1);
    expect(w.feed.listening).toBe(0);
    // With no one listening, a poll reads nothing.
    w.store.list = async () => {
      throw new Error("must not read");
    };
    await w.feed.poll();
  });

  it("lets go of a client that leaves during its first look", async () => {
    const w = await feedWorld();
    const s = fakeStream();
    const list = w.store.list.bind(w.store);
    w.store.list = async () => {
      s.close();
      return list();
    };
    await w.feed.serve(s.req, s.res);
    expect(w.feed.listening).toBe(0);
    expect(w.stopped()).toBe(1);
  });

  it("replays what a client missed when it reconnects with Last-Event-ID", async () => {
    const w = await feedWorld();
    const first = fakeStream();
    const serving = w.feed.serve(first.req, first.res);
    await w.feed.poll();
    await w.store.post(sampleDecision({ id: "a" }));
    await w.feed.poll();
    await w.store.post(sampleDecision({ id: "b" }));
    await w.feed.poll();
    const again = fakeStream({ "last-event-id": "1" });
    const serving2 = w.feed.serve(again.req, again.res);
    expect(again.events().map((e) => e.data.type === "decision" && e.data.id)).toEqual(["b"]);
    first.close();
    again.close();
    await Promise.all([serving, serving2]);
  });

  it("pings quiet streams, and turns away clients past the limit", async () => {
    const w = await feedWorld();
    const streams = Array.from({ length: MAX_LISTENERS }, () => fakeStream());
    const serving = streams.map((s) => w.feed.serve(s.req, s.res));
    await w.feed.poll();
    for (let i = 0; i < FEED_HEARTBEAT_MS / FEED_POLL_MS; i++) await w.feed.poll();
    expect(streams[0]?.written).toContain(": ping\n\n");
    const extra = fakeStream();
    await w.feed.serve(extra.req, extra.res);
    expect(extra.status()).toBe(503);
    for (const s of streams) s.close();
    await Promise.all(serving);
  });

  it("sends one changed event per group when a watched file changes, and learns the files on its first look", async () => {
    const stamps = new Map<string, string>([["/c/config.json", "1"], ["/s/sessions.json", "1"]]);
    const w = await feedWorld({
      watch: [
        { what: "config", paths: ["/c/config.json", "/c/prompts"] },
        { what: "sessions", paths: ["/s/sessions.json"] },
        { what: "improve", paths: ["/s/friction.log"] },
      ],
      stamp: async (path) => stamps.get(path) ?? "",
    });
    const s = fakeStream();
    const serving = w.feed.serve(s.req, s.res);
    await w.feed.poll();
    await w.feed.poll();
    expect(s.events()).toEqual([]);
    stamps.set("/c/config.json", "2");
    stamps.set("/c/prompts", "1");
    stamps.set("/s/friction.log", "1");
    await w.feed.poll();
    await w.feed.poll();
    stamps.delete("/s/sessions.json");
    await w.feed.poll();
    expect(s.events().map((e) => e.data.type === "changed" && e.data.what)).toEqual(["config", "improve", "sessions"]);
    s.close();
    await serving;
    // A new first look after everyone left learns the files again: nothing from the gap is sent.
    stamps.set("/c/config.json", "3");
    const again = fakeStream();
    const serving2 = w.feed.serve(again.req, again.res);
    await w.feed.poll();
    expect(again.events()).toEqual([]);
    again.close();
    await serving2;
  });

  it("stamps real files by default: a write, a new file and a removal each count", async () => {
    const dir = await tempDir();
    const file = join(dir, "config.json");
    await writeFile(file, "{}");
    const w = await feedWorld({ watch: [{ what: "config", paths: [file, join(dir, "prompts")] }] });
    const s = fakeStream();
    const serving = w.feed.serve(s.req, s.res);
    await w.feed.poll();
    await writeFile(file, '{"timeZone":"UTC"}');
    await w.feed.poll();
    await mkdir(join(dir, "prompts"));
    await w.feed.poll();
    await rm(file);
    await w.feed.poll();
    await w.feed.poll();
    expect(s.events().map((e) => e.data.type === "changed" && e.data.what)).toEqual(["config", "config", "config"]);
    s.close();
    await serving;
  });

  it("starts telling a track's events only after its first read, also for a track added later", async () => {
    const w = await feedWorld();
    const s = fakeStream();
    const serving = w.feed.serve(s.req, s.res);
    await w.feed.poll();
    const later = parseIssueRef("o/r#50");
    await w.events.append(later, [{ type: "merged", ticket: "o/r#51", detail: "history" }]);
    await w.registry.add(later, new Date(0));
    await w.feed.poll();
    await w.events.append(later, [{ type: "merged", ticket: "o/r#52", detail: "new" }]);
    await w.feed.poll();
    expect(s.events().map((e) => e.data.type === "merged" && e.data.ticket)).toEqual(["o/r#52"]);
    s.close();
    await serving;
  });
});
