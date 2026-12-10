import { describe, expect, it } from "vitest";
import { isStartable, nextStartable, type Ticket, type Track, whyNotStartable } from "../src/tickets/model.js";
import { formatIssueRef, parseIssueRef, sameIssue } from "../src/tickets/ref.js";
import { KLYRO_LABELS, readStatus } from "../src/tickets/status.js";

describe("parseIssueRef", () => {
  it("reads the short form and a github.com link", () => {
    expect(parseIssueRef("octo/klyro#12")).toEqual({ owner: "octo", repo: "klyro", number: 12 });
    expect(parseIssueRef(" https://github.com/octo/my.repo/issues/7?x=1 ")).toEqual({ owner: "octo", repo: "my.repo", number: 7 });
    expect(formatIssueRef(parseIssueRef("a-b/c_d#3"))).toBe("a-b/c_d#3");
  });

  it("refuses anything else", () => {
    for (const bad of ["octo/klyro", "octo#1", "octo/klyro#0", "../x#1", "octo/..#1", "https://github.com/o/r/pull/1", "o/r#1 extra"]) {
      expect(() => parseIssueRef(bad), bad).toThrow(/is not an issue/);
    }
  });

  it("compares owner and repo without case", () => {
    expect(sameIssue(parseIssueRef("Octo/Klyro#1"), parseIssueRef("octo/klyro#1"))).toBe(true);
    expect(sameIssue(parseIssueRef("octo/klyro#1"), parseIssueRef("octo/klyro#2"))).toBe(false);
  });
});

describe("readStatus", () => {
  it("reads one status label, none as new, closed as done", () => {
    expect(readStatus(["bug", "klyro:ready"], false)).toEqual({ status: "ready" });
    expect(readStatus(["Klyro:Working"], false)).toEqual({ status: "working" });
    expect(readStatus(["bug"], false)).toEqual({ status: "new" });
    expect(readStatus(["klyro:ready"], true)).toEqual({ status: "done" });
  });

  it("flags several status labels and takes the most advanced", () => {
    const read = readStatus(["klyro:working", "klyro:ready"], false);
    expect(read.status).toBe("working");
    expect(read.problem).toMatch(/2 status labels/);
  });

  it("defines a valid label for every status and marker", () => {
    expect(KLYRO_LABELS.map((l) => l.name)).toContain("klyro:track");
    for (const label of KLYRO_LABELS) expect(label.color).toMatch(/^[0-9a-f]{6}$/);
  });
});

function ticket(n: number, fields: Partial<Ticket> = {}): Ticket {
  return {
    ref: { owner: "o", repo: "r", number: n },
    title: `t${n}`,
    url: "",
    closed: false,
    status: "ready",
    labels: [],
    blockedBy: [],
    blockersUnread: 0,
    askBeforeMerge: false,
    ...fields,
  };
}

describe("startable tickets", () => {
  it("needs ready, open, clear labels and every blocker closed", () => {
    expect(isStartable(ticket(1))).toBe(true);
    expect(whyNotStartable(ticket(1, { status: "new" }))).toBe("status is new");
    expect(whyNotStartable(ticket(1, { closed: true }))).toBe("closed");
    expect(whyNotStartable(ticket(1, { statusProblem: "x" }))).toMatch(/labels/);
    expect(whyNotStartable(ticket(1, { blockersUnread: 1 }))).toBe("has 1 blocker Klyro cannot read");
    const blocked = ticket(1, { blockedBy: [{ ref: { owner: "o", repo: "r", number: 9 }, closed: false }] });
    expect(whyNotStartable(blocked)).toBe("blocked by 1 open issue");
    const cleared = ticket(1, { blockedBy: [{ ref: { owner: "o", repo: "r", number: 9 }, closed: true }] });
    expect(isStartable(cleared)).toBe(true);
  });

  it("picks the first startable ticket in sub-issue order, none on a closed track", () => {
    const track: Track = {
      ref: { owner: "o", repo: "r", number: 100 },
      title: "T",
      url: "",
      closed: false,
      labelled: true,
      tickets: [ticket(1, { status: "working" }), ticket(2, { status: "new" }), ticket(3), ticket(4)],
      ticketsTruncated: false,
      fetchedAt: "",
    };
    expect(nextStartable(track)?.ref.number).toBe(3);
    expect(nextStartable({ ...track, closed: true })).toBeUndefined();
  });
});
