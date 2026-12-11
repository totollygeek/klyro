import type { SessionRow } from "../../../../src/web/shared";

/** Waits between reconnects to a session's terminal; the last one repeats. */
export const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;

export function backoff(attempt: number): number {
  return BACKOFF_MS[Math.min(Math.max(attempt, 0), BACKOFF_MS.length - 1)] ?? 15_000;
}

/** Keys and pastes go to the server in pieces of at most this many bytes. */
export const INPUT_CHUNK = 64 * 1024;

export function chunks(bytes: Uint8Array, size = INPUT_CHUNK): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.subarray(i, i + size));
  return out;
}

/** The session's terminal socket on the page's own origin. */
export function terminalUrl(page: { protocol: string; host: string }, name: string): string {
  return `${page.protocol === "https:" ? "wss:" : "ws:"}//${page.host}/api/v1/sessions/${encodeURIComponent(name)}/terminal`;
}

export const SCREEN_POLL_MS = 1_000;

export function screenPath(name: string, ansi: boolean): string {
  return `/api/v1/sessions/${encodeURIComponent(name)}/screen${ansi ? "?ansi=1" : ""}`;
}

/** The ticket's issue and, for a worker, its pull request (branch `klyro/<n>`), from a ref `owner/repo#n`. */
export function refLinks(ref: string, role: string): { issue?: string; pr?: string } {
  const m = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)#(\d+)$/.exec(ref);
  if (m === null) return {};
  const base = `https://github.com/${m[1]}/${m[2]}`;
  return {
    issue: `${base}/issues/${m[3]}`,
    ...(role === "worker" ? { pr: `${base}/pulls?q=${encodeURIComponent(`is:pr head:klyro/${m[3]}`)}` } : {}),
  };
}

export interface TrackGroup {
  /** The track as `owner/repo#n`, or undefined for sessions of no track (the triage). */
  readonly track: string | undefined;
  readonly sessions: readonly SessionRow[];
}

/** Sessions by track, tracks in name order, each manager first; sessions with no track last. */
export function groupByTrack(rows: readonly SessionRow[]): TrackGroup[] {
  const groups = new Map<string | undefined, SessionRow[]>();
  for (const row of rows) {
    const list = groups.get(row.track) ?? [];
    list.push(row);
    groups.set(row.track, list);
  }
  const order = (a: SessionRow, b: SessionRow) => (a.role === "manager" ? 0 : 1) - (b.role === "manager" ? 0 : 1) || a.name.localeCompare(b.name);
  return [...groups.entries()]
    .sort(([a], [b]) => (a === undefined ? 1 : b === undefined ? -1 : a.localeCompare(b)))
    .map(([track, sessions]) => ({ track, sessions: sessions.sort(order) }));
}

export const STORED_SESSION = "klyro.session";

/** The session to show: `?session=` first, else the one last shown, while it is still listed. */
export function chooseSession(rows: readonly SessionRow[], search: string, stored: string | null): string | undefined {
  const asked = new URLSearchParams(search).get("session");
  if (asked !== null && asked !== "") return asked;
  return stored !== null && rows.some((r) => r.name === stored) ? stored : undefined;
}

/** A text message from the server: `{"error": …}` before it closes. */
export function serverError(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    return typeof parsed.error === "string" ? parsed.error : undefined;
  } catch {
    return undefined;
  }
}
