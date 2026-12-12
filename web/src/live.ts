/**
 * Live updates from the server's event stream (GET /api/events), shared by
 * every view on the page. EventSource cannot send the X-Klyro header the API
 * requires, so the stream is read with fetch. The stream is open only while
 * a view listens; when it fails or the server has none, the views poll as
 * before and the stream is tried again later.
 */

/** `local` is true for a change the page itself made (an action it ran), false for one the stream reported. */
type Listener = (local: boolean) => void;

const listeners = new Set<Listener>();
/** The first retry waits this long, doubling up to MAX_RETRY_MS. */
const FIRST_RETRY_MS = 5_000;
const MAX_RETRY_MS = 60_000;
/** Events that come together cause one reload. */
const SETTLE_MS = 300;

let controller: AbortController | undefined;
let retry: ReturnType<typeof setTimeout> | undefined;
let settle: ReturnType<typeof setTimeout> | undefined;
let settleLocal = false;
let wait = FIRST_RETRY_MS;
let lastId: string | undefined;
let connected = false;

/** Calls `fn` after the server reports a change or the page itself made one; returns the unsubscribe. */
export function onChange(fn: Listener): () => void {
  listeners.add(fn);
  if (listeners.size === 1) connect();
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0) disconnect();
  };
}

/** Whether the stream is open now; while it is, the views need not poll. */
export function streaming(): boolean {
  return connected;
}

/** Tells every view that something changed: `local` after an action the page ran. */
export function changed(local = true): void {
  settleLocal ||= local;
  if (settle !== undefined) clearTimeout(settle);
  settle = setTimeout(() => {
    const wasLocal = settleLocal;
    settle = undefined;
    settleLocal = false;
    for (const fn of [...listeners]) fn(wasLocal);
  }, SETTLE_MS);
}

function disconnect(): void {
  controller?.abort();
  controller = undefined;
  connected = false;
  if (retry !== undefined) clearTimeout(retry);
  retry = undefined;
  if (settle !== undefined) clearTimeout(settle);
  settle = undefined;
  settleLocal = false;
  wait = FIRST_RETRY_MS;
}

function again(): void {
  connected = false;
  if (listeners.size === 0 || retry !== undefined) return;
  retry = setTimeout(() => {
    retry = undefined;
    connect();
  }, wait);
  wait = Math.min(wait * 2, MAX_RETRY_MS);
}

function connect(): void {
  if (typeof fetch !== "function" || listeners.size === 0) return;
  const own = new AbortController();
  controller = own;
  const done = () => {
    if (controller === own) again();
  };
  void read(own).then(done, done);
}

async function read(own: AbortController): Promise<void> {
  const response = await fetch("/api/events", {
    headers: { "X-Klyro": "1", Accept: "text/event-stream", ...(lastId !== undefined ? { "Last-Event-ID": lastId } : {}) },
    signal: own.signal,
  });
  if (!response.ok || response.body === null || !(response.headers.get("content-type") ?? "").startsWith("text/event-stream")) return;
  wait = FIRST_RETRY_MS;
  connected = true;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    let end = buffer.indexOf("\n\n");
    while (end !== -1) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      end = buffer.indexOf("\n\n");
      // Comments (pings) and the retry line carry no event.
      const lines = frame.split("\n");
      const id = lines.find((l) => l.startsWith("id:"))?.slice(3).trim();
      if (id !== undefined && id !== "") lastId = id;
      if (lines.some((l) => l.startsWith("data:"))) changed(false);
    }
  }
}
