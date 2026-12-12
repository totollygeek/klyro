// @vitest-environment happy-dom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { changed } from "./live";
import { usePoll } from "./usePoll";

let loads = 0;
/** What GET /api/events answers: an open stream, or none. */
let open = false;

function Probe({ always = false }: { always?: boolean }) {
  usePoll(async () => ++loads, 1_000, "", always);
  return <input aria-label="note" type="text" />;
}

beforeEach(() => {
  loads = 0;
  open = false;
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  vi.stubGlobal("fetch", async () =>
    open
      ? new Response(new ReadableStream<Uint8Array>({ start: () => {} }), { status: 200, headers: { "Content-Type": "text/event-stream" } })
      : new Response("{}", { status: 404 }),
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Lets the pending fetches and React updates settle. */
const settle = () => act(async () => {});

describe("usePoll", () => {
  it("does not poll while the event stream is open", async () => {
    open = true;
    render(<Probe />);
    await settle();
    expect(loads).toBe(1);
    await act(async () => vi.advanceTimersByTime(3_000));
    expect(loads).toBe(1);
  });

  it("keeps polling while the stream is open when asked to, for data no event reports", async () => {
    open = true;
    render(<Probe always />);
    await settle();
    await act(async () => vi.advanceTimersByTime(3_000));
    expect(loads).toBe(4);
  });

  it("polls while the stream is down", async () => {
    render(<Probe />);
    await settle();
    await act(async () => vi.advanceTimersByTime(3_000));
    expect(loads).toBe(4);
  });

  it("reloads after the owner's own action even while a field has focus, and keeps typed text from a stream reload", async () => {
    const { getByLabelText } = render(<Probe />);
    await settle();
    const note = getByLabelText("note") as HTMLInputElement;
    note.focus();
    await act(async () => {
      changed(false);
      vi.advanceTimersByTime(300);
    });
    // An empty field holds nothing to lose.
    expect(loads).toBe(2);
    note.value = "half a sentence";
    await act(async () => {
      changed(false);
      vi.advanceTimersByTime(300);
    });
    expect(loads).toBe(2);
    await act(async () => {
      changed();
      vi.advanceTimersByTime(300);
    });
    expect(loads).toBe(3);
  });
});
