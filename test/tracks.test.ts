import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { createGitHubClient } from "../src/github/client.js";
import {
  ensureKlyroLabels,
  fetchIssueBrief,
  fetchTicket,
  fetchTrack,
  ISSUE_BRIEF_QUERY,
  IssueNotFoundError,
  lastBodyEditor,
  setTicketStatus,
} from "../src/github/issues.js";
import { briefHash, parseBrief, withBrief } from "../src/tickets/brief.js";
import { nextStartable } from "../src/tickets/model.js";
import { safeText } from "../src/text.js";
import { formatTrack } from "../src/tracks/format.js";
import { SearchCache } from "../src/github/search-cache.js";
import { parseIssueRef } from "../src/tickets/ref.js";
import { KLYRO_LABELS } from "../src/tickets/status.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { TrackService } from "../src/tracks/service.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

function client(gh: FakeGitHub) {
  return createGitHubClient({ token: "t", fetch: gh.fetch, throttle: false, onWarn: () => {} });
}

function sampleTrack(gh: FakeGitHub) {
  gh.addIssue("octo/app#1", { title: "Epic", subIssues: ["octo/app#2", "octo/app#3", "octo/lib#4", "octo/app#5"] });
  gh.addIssue("octo/app#2", { title: "Done one", state: "CLOSED", labels: ["klyro:review"] });
  gh.addIssue("octo/app#3", { title: "Blocked", labels: ["klyro:ready"], blockedBy: ["octo/app#9"] });
  gh.addIssue("octo/lib#4", { title: "Other repo", labels: ["klyro:ready", "klyro:ask-before-merge"] });
  gh.addIssue("octo/app#5", { title: "Unbriefed" });
  gh.addIssue("octo/app#9", { title: "Blocker" });
}

describe("fetchTrack", () => {
  it("reads the parent and its sub-issues across repos, in order", async () => {
    const gh = new FakeGitHub();
    sampleTrack(gh);
    const track = await fetchTrack(client(gh), parseIssueRef("octo/app#1"), () => 0);
    expect(track).toMatchObject({ title: "Epic", closed: false, labelled: false, fetchedAt: "1970-01-01T00:00:00.000Z" });
    expect(track.tickets.map((t) => [`${t.ref.repo}#${t.ref.number}`, t.status])).toEqual([
      ["app#2", "done"],
      ["app#3", "ready"],
      ["lib#4", "ready"],
      ["app#5", "new"],
    ]);
    expect(track.tickets[1]?.blockedBy).toEqual([{ ref: { owner: "octo", repo: "app", number: 9 }, closed: false }]);
    expect(track.tickets[2]?.askBeforeMerge).toBe(true);
  });

  it("reads up to 100 sub-issues in one request and flags any beyond", async () => {
    const gh = new FakeGitHub();
    const subs = Array.from({ length: 101 }, (_, i) => `octo/app#${i + 10}`);
    for (const ref of subs) gh.addIssue(ref);
    gh.addIssue("octo/app#1", { subIssues: subs.slice(0, 100) });
    let track = await fetchTrack(client(gh), parseIssueRef("octo/app#1"), () => 0);
    expect(track.tickets).toHaveLength(100);
    expect(track.ticketsTruncated).toBe(false);
    expect(gh.requests.filter((r) => r.operation === "KlyroTrack")).toHaveLength(1);
    gh.issue("octo/app#1").subIssues = subs;
    track = await fetchTrack(client(gh), parseIssueRef("octo/app#1"), () => 0);
    expect(track.ticketsTruncated).toBe(true);
  });

  it("counts blockers it could not read: past the first page, or hidden from the token", async () => {
    const gh = new FakeGitHub();
    const blockers = Array.from({ length: 30 }, (_, i) => `octo/app#${i + 100}`);
    for (const ref of blockers) gh.addIssue(ref, { state: "CLOSED" });
    gh.addIssue("octo/app#2", { labels: ["klyro:ready"], blockedBy: blockers });
    gh.addIssue("octo/app#3", { labels: ["klyro:ready"], hiddenBlockers: 1 });
    gh.addIssue("octo/app#1", { subIssues: ["octo/app#2", "octo/app#3"] });
    const track = await fetchTrack(client(gh), parseIssueRef("octo/app#1"), () => 0);
    expect(track.tickets.map((t) => t.blockersUnread)).toEqual([5, 1]);
    expect(nextStartable(track)).toBeUndefined();
  });

  it("flags a ticket whose status label may be past the labels it read", async () => {
    const gh = new FakeGitHub();
    const many = Array.from({ length: 100 }, (_, i) => `l${i}`);
    gh.addIssue("octo/app#2", { labels: [...many, "klyro:working"] });
    gh.addIssue("octo/app#1", { subIssues: ["octo/app#2"] });
    const track = await fetchTrack(client(gh), parseIssueRef("octo/app#1"), () => 0);
    expect(track.tickets[0]?.statusProblem).toMatch(/more than 100 labels/);
  });

  it("keeps GitHub's message when the error is about a nested node", async () => {
    const gh = new FakeGitHub();
    const nested = (async () =>
      new Response(
        JSON.stringify({
          data: { repository: { issue: null } },
          errors: [{ type: "NOT_FOUND", path: ["repository", "issue", "subIssues", "nodes", 0, "blockedBy"], message: "Could not resolve to a node" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    const c = createGitHubClient({ token: "t", fetch: nested, throttle: false, onWarn: () => {} });
    const error = await fetchTrack(c, parseIssueRef("octo/app#1"), () => 0).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(IssueNotFoundError);
    expect(String(error)).toMatch(/Could not resolve to a node/);
    void gh;
  });

  it("says when the issue does not exist", async () => {
    await expect(fetchTrack(client(new FakeGitHub()), parseIssueRef("octo/app#404"), () => 0)).rejects.toBeInstanceOf(
      IssueNotFoundError,
    );
  });
});

describe("fetchTicket", () => {
  it("reads a ticket and its parent track", async () => {
    const gh = new FakeGitHub();
    sampleTrack(gh);
    const result = await fetchTicket(client(gh), parseIssueRef("octo/lib#4"));
    expect(result.ticket.title).toBe("Other repo");
    expect(result.parent).toEqual({ owner: "octo", repo: "app", number: 1 });
    expect((await fetchTicket(client(gh), parseIssueRef("octo/app#9"))).parent).toBeUndefined();
  });
});

describe("labels", () => {
  it("creates only the Klyro labels a repo lacks", async () => {
    const gh = new FakeGitHub();
    gh.repoLabels.set("octo/app", new Set(["klyro:ready", "bug"]));
    const created = await ensureKlyroLabels(client(gh), "octo", "app");
    expect(created).toHaveLength(KLYRO_LABELS.length - 1);
    expect(created).not.toContain("klyro:ready");
    expect(await ensureKlyroLabels(client(gh), "octo", "app")).toEqual([]);
  });

  it("leaves exactly one status label and keeps the others", async () => {
    const gh = new FakeGitHub();
    gh.repoLabels.set("octo/app", new Set(["bug", "klyro:ready", "klyro:held"]));
    gh.addIssue("octo/app#3", { labels: ["bug", "klyro:ready", "klyro:held"] });
    await setTicketStatus(client(gh), parseIssueRef("octo/app#3"), "working");
    expect(gh.issue("octo/app#3").labels).toEqual(["bug", "klyro:working"]);
  });

  it("refuses a status the ticket is not in, and any status but done on a closed issue", async () => {
    const gh = new FakeGitHub();
    gh.addIssue("octo/app#3", { labels: ["klyro:working"] });
    gh.addIssue("octo/app#4", { labels: ["klyro:review"], state: "CLOSED" });
    const c = client(gh);
    await expect(setTicketStatus(c, parseIssueRef("octo/app#3"), "working", { from: ["ready"] })).rejects.toThrow(
      /is working, not ready/,
    );
    expect(gh.issue("octo/app#3").labels).toEqual(["klyro:working"]);
    await expect(setTicketStatus(c, parseIssueRef("octo/app#4"), "ready")).rejects.toThrow(/is closed/);
    await setTicketStatus(c, parseIssueRef("octo/app#4"), "done");
    expect(gh.issue("octo/app#4").labels).toEqual(["klyro:done"]);
  });

  it("leaves both labels when the removal fails, which never reads as startable", async () => {
    const gh = new FakeGitHub();
    gh.addIssue("octo/app#3", { labels: ["klyro:ready"] });
    const c = client(gh);
    const realFetch = gh.fetch;
    const failingDelete = (async (input: string | URL | Request, init?: RequestInit) =>
      (init?.method ?? "GET").toUpperCase() === "DELETE"
        ? new Response(JSON.stringify({ message: "Resource not accessible by integration" }), { status: 403, headers: { "content-type": "application/json" } })
        : realFetch(input, init)) as typeof fetch;
    const flaky = createGitHubClient({ token: "t", fetch: failingDelete, throttle: false, onWarn: () => {} });
    await expect(setTicketStatus(flaky, parseIssueRef("octo/app#3"), "working")).rejects.toThrow();
    expect(gh.issue("octo/app#3").labels).toEqual(["klyro:ready", "klyro:working"]);
    const track = await fetchTicket(c, parseIssueRef("octo/app#3"));
    expect(track.ticket).toMatchObject({ status: "working", statusProblem: expect.stringMatching(/2 status labels/) });
  });

  it("removes a status label whatever its case", async () => {
    const gh = new FakeGitHub();
    gh.repoLabels.set("octo/app", new Set(["Klyro:Held"]));
    gh.addIssue("octo/app#3", { labels: ["Klyro:Held"] });
    await setTicketStatus(client(gh), parseIssueRef("octo/app#3"), "ready");
    expect(gh.issue("octo/app#3").labels).toEqual(["klyro:ready"]);
  });

  it("adds the new status before removing the old one", async () => {
    const gh = new FakeGitHub();
    gh.addIssue("octo/app#3", { labels: [] });
    gh.repoLabels.set("octo/app", new Set());
    gh.issue("octo/app#3").labels = [];
    const c = client(gh);
    await setTicketStatus(c, parseIssueRef("octo/app#3"), "ready");
    gh.requests.length = 0;
    await setTicketStatus(c, parseIssueRef("octo/app#3"), "working");
    // Labels were made sure of once for this client; no second listing.
    expect(gh.requests.filter((r) => r.path === "/repos/octo/app/labels")).toEqual([]);
    const writes = gh.requests.filter((r) => r.method === "POST" || r.method === "DELETE").map((r) => r.method);
    expect(writes).toEqual(["POST", "DELETE"]);
    expect(gh.issue("octo/app#3").labels).toEqual(["klyro:working"]);
  });
});

describe("TrackRegistry", () => {
  it("adds, refuses duplicates, removes, and keeps only set switches on disk", async () => {
    const file = join(await tempDir(), "tracks.json");
    const registry = new TrackRegistry(file);
    const ref = parseIssueRef("octo/app#1");
    expect(await registry.add(ref, new Date("2026-12-10T10:00:00Z"))).toBe(true);
    expect(await registry.add(parseIssueRef("Octo/App#1"), new Date())).toBe(false);
    expect((await registry.list())[0]?.switches).toEqual({
      autoMerge: false,
      requireSignature: true,
      scenarioBeforeMerge: false,
      requireBriefReview: true,
      paused: false,
      readyFloor: 2,
      qualityGate: true,
      holdNewDependencies: true,
    });
    await registry.setSwitch(ref, "autoMerge", "true");
    expect(JSON.parse(await readFile(file, "utf8")).tracks[0].switches).toEqual({ autoMerge: true });
    await expect(registry.setSwitch(ref, "readyFloor", "-1")).rejects.toThrow(/readyFloor/);
    await expect(registry.setSwitch(ref, "nope", "1")).rejects.toThrow(/not a track switch/);
    await expect(registry.setSwitch(parseIssueRef("octo/app#2"), "paused", "true")).rejects.toThrow(/not a track here/);
    expect(await registry.remove(ref)).toBe(true);
    expect(await registry.remove(ref)).toBe(false);
  });
});

describe("TrackService", () => {
  async function service(gh: FakeGitHub, clock = new FakeClock()) {
    return new TrackService({
      client: client(gh),
      registry: new TrackRegistry(join(await tempDir(), "tracks.json")),
      cache: new SearchCache({ dir: await tempDir(), clock, spacingMs: 0 }),
      clock,
    });
  }

  it("adds a track by labelling and registering it", async () => {
    const gh = new FakeGitHub();
    sampleTrack(gh);
    const svc = await service(gh);
    const { view, added } = await svc.add(parseIssueRef("octo/app#1"));
    expect(added).toBe(true);
    expect(gh.issue("octo/app#1").labels).toEqual(["klyro:track"]);
    expect(view.track.labelled).toBe(true);
    expect(view.entry?.switches.autoMerge).toBe(false);
    expect(await svc.remove(parseIssueRef("octo/app#1"))).toBe(true);
    expect(gh.issue("octo/app#1").labels).toEqual([]);
  });

  it("keeps the track registered when removing its label fails, so remove can be retried", async () => {
    const gh = new FakeGitHub();
    sampleTrack(gh);
    const svc = await service(gh);
    await svc.add(parseIssueRef("octo/app#1"));
    gh.rateLimitedUntilEpochSeconds = 2_000_000_000;
    await expect(svc.remove(parseIssueRef("octo/app#1"))).rejects.toThrow();
    gh.rateLimitedUntilEpochSeconds = undefined;
    expect(await svc.remove(parseIssueRef("octo/app#1"))).toBe(true);
  });

  it("refuses a closed parent", async () => {
    const gh = new FakeGitHub();
    gh.addIssue("octo/app#1", { state: "CLOSED" });
    await expect((await service(gh)).add(parseIssueRef("octo/app#1"))).rejects.toThrow(/closed/);
  });

  it("serves the last good copy of a track while GitHub is rate limited", async () => {
    const gh = new FakeGitHub();
    sampleTrack(gh);
    const clock = new FakeClock();
    const svc = await service(gh, clock);
    await svc.read(parseIssueRef("octo/app#1"));
    gh.rateLimitedUntilEpochSeconds = Math.floor(clock.now() / 1000) + 600;
    const view = await svc.read(parseIssueRef("octo/app#1"));
    expect(view.fresh).toBe(false);
    expect(view.track.tickets).toHaveLength(4);
  });
});

describe("formatTrack", () => {
  it("escapes control and bidi characters from GitHub titles", async () => {
    const gh = new FakeGitHub();
    gh.addIssue("octo/app#1", { title: "Epic\u001b[2J\u001b]8;;https://evil\u0007", subIssues: ["octo/app#2"] });
    gh.addIssue("octo/app#2", { title: "fix \u202emoc.live" });
    const track = await fetchTrack(client(gh), parseIssueRef("octo/app#1"), () => 0);
    const text = formatTrack({ track, fresh: true });
    expect(text).not.toMatch(/[\u001b\u0007\u202e]/);
    expect(text).toContain("Epic\\u001b[2J");
    expect(text).toContain("fix \\u202emoc.live");
    expect(safeText("plain title")).toBe("plain title");
  });

  it("names nothing next on a paused track, and marks a stale copy", async () => {
    const gh = new FakeGitHub();
    sampleTrack(gh);
    const track = await fetchTrack(client(gh), parseIssueRef("octo/app#1"), () => 0);
    const entry = {
      ref: track.ref,
      addedAt: "2026-12-10T00:00:00.000Z",
      switches: { autoMerge: false, requireSignature: true, scenarioBeforeMerge: false, requireBriefReview: true, paused: false, readyFloor: 2, qualityGate: true, holdNewDependencies: true },
    };
    expect(formatTrack({ track, fresh: true, entry })).toContain("next: octo/lib#4\n");
    expect(formatTrack({ track, fresh: false, entry })).toContain("next: octo/lib#4 (from the cached copy; may be out of date)");
    expect(formatTrack({ track, fresh: false, entry })).toContain("GitHub is rate limited");
    expect(formatTrack({ track, fresh: true, entry: { ...entry, switches: { ...entry.switches, paused: true } } })).toContain(
      "next: nothing, the track is paused",
    );
    expect(formatTrack({ track, fresh: true })).toContain("next: nothing, not a track on this machine");
  });
});

describe("klyro track and ticket commands", () => {
  async function cli(gh: FakeGitHub) {
    const paths = await tempPaths();
    let output = "";
    let failed = false;
    const run = async (...argv: string[]) => {
      output = "";
      const program = buildProgram({
        env: { GITHUB_TOKEN: "t" },
        paths,
        run: fakeRunner(() => undefined).run,
        out: (text) => {
          output += text;
        },
        fail: () => {
          failed = true;
        },
        interactive: async () => 0,
        github: { fetch: gh.fetch, throttle: false },
        clock: new FakeClock(),
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", ...argv]);
      return failed ? `${output}[failed]` : output;
    };
    return run;
  }

  it("adds a track, shows it, moves a ticket and lists tracks", async () => {
    const gh = new FakeGitHub();
    sampleTrack(gh);
    const klyro = await cli(gh);

    const added = await klyro("track", "add", "https://github.com/octo/app/issues/1");
    expect(added).toContain("Added octo/app#1 as a track.");
    expect(added).toContain("next: octo/lib#4");
    expect(added).toContain("blocked by octo/app#9");

    await expect(klyro("ticket", "status", "octo/app#5", "ready")).rejects.toThrow(/has no brief/);
    // A new ticket needs what `klyro brief write --ready` needs: a brief with Security, and a current review.
    gh.issue("octo/app#5").body =
      "<!-- klyro:brief -->\n## Goal\n\nG\n\n## Acceptance\n\n- a\n\n## Out of scope\n\nNone.\n\n## Accepted edge cases\n\nNone.\n<!-- /klyro:brief -->";
    await expect(klyro("ticket", "status", "octo/app#5", "ready")).rejects.toThrow(/"## Security" is missing/);
    const brief = parseBrief(
      "## Goal\n\nG\n\n## Acceptance\n\n- `klyro x` prints y\n\n## Security\n\nNone: the change only rewords a help line.\n\n## Out of scope\n\nNone.\n\n## Accepted edge cases\n\nNone.",
      "write",
    );
    gh.issue("octo/app#5").body = withBrief("", brief);
    await expect(klyro("ticket", "status", "octo/app#5", "ready")).rejects.toThrow(/brief is not reviewed; check and review it/);
    gh.issue("octo/app#5").body = withBrief("", brief, "0".repeat(64));
    await expect(klyro("ticket", "status", "octo/app#5", "ready")).rejects.toThrow(/not reviewed \(it changed after its review\)/);
    gh.issue("octo/app#5").body = withBrief("", brief, briefHash(brief, parseIssueRef("octo/app#5")));
    gh.issue("octo/app#5").lastEditedBy = "mallory";
    await expect(klyro("ticket", "status", "octo/app#5", "ready")).rejects.toThrow(/someone other than the owner last edited the issue/);
    gh.issue("octo/app#5").lastEditedBy = "owner";
    expect(await klyro("ticket", "status", "octo/app#5", "ready")).toBe("octo/app#5 is now ready.\n");
    expect(gh.issue("octo/app#5").labels).toEqual(["klyro:ready"]);

    const shown = await klyro("ticket", "show", "octo/app#3");
    expect(shown).toContain("track: octo/app#1");
    expect(shown).toContain("startable: blocked by 1 open issue");

    expect(await klyro("track", "set", "octo/app#1", "paused", "true")).toContain("paused=true");
    expect(await klyro("track", "list")).toContain("octo/app#1  autoMerge=false requireSignature=true");

    const all = await klyro("track", "show");
    expect(all).toContain("octo/app#1  Epic");
    expect(all).toContain("ready 3");
  });

  it("refuses an unknown status", async () => {
    const klyro = await cli(new FakeGitHub());
    await expect(klyro("ticket", "status", "octo/app#5", "shipped")).rejects.toThrow(/not a status/);
  });
});

describe("who last edited an issue body", () => {
  it("asks GitHub only for fields its Issue type has, in one request", () => {
    // Issue has no lastEditedBy; these were checked against GitHub's live schema.
    const issue = ISSUE_BRIEF_QUERY.replace(/\s+/g, " ");
    expect(issue).toContain("viewer { login }");
    expect(issue).toContain("author { login } lastEditedAt editor { login } userContentEdits(first: 1) { nodes { editor { login } } }");
    expect(issue).not.toContain("lastEditedBy");
  });

  it("is refused by the fake when the query names a field GitHub does not have", async () => {
    const gh = new FakeGitHub();
    gh.addIssue("o/r#2");
    const client = createGitHubClient({ token: "t", fetch: gh.fetch, throttle: false, onWarn: () => {} });
    await expect(
      client.graphql(ISSUE_BRIEF_QUERY.replace("lastEditedAt", "lastEditedBy { login }"), { owner: "o", repo: "r", number: 2 }),
    ).rejects.toThrow(/Field 'lastEditedBy' doesn't exist on type 'Issue'/);
    expect(await fetchIssueBrief(client, parseIssueRef("o/r#2"))).toMatchObject({ editor: "owner", viewer: "owner" });
  });

  it("is the author until the body is edited, then the editor GitHub's newest edit agrees on", () => {
    const base = { author: { login: "filer" }, lastEditedAt: null, editor: null, userContentEdits: { nodes: [] } };
    expect(lastBodyEditor(base)).toBe("filer");
    const edited = { ...base, lastEditedAt: "2026-12-10T10:00:00Z", editor: { login: "owner" } };
    expect(lastBodyEditor({ ...edited, userContentEdits: { nodes: [{ editor: { login: "Owner" } }, { editor: { login: "filer" } }] } })).toBe("owner");
    // The two records disagree, or one is missing (a deleted account): nobody to trust.
    expect(lastBodyEditor({ ...edited, userContentEdits: { nodes: [{ editor: { login: "mallory" } }] } })).toBeUndefined();
    expect(lastBodyEditor({ ...edited, userContentEdits: { nodes: [] } })).toBeUndefined();
    expect(lastBodyEditor({ ...edited, editor: null, userContentEdits: { nodes: [{ editor: { login: "owner" } }] } })).toBeUndefined();
  });
});
