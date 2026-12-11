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

/** The session to show: `?session=` first, else the one last shown, each only while it is listed. */
export function chooseSession(rows: readonly SessionRow[], search: string, stored: string | null): string | undefined {
  const listed = (name: string | null) => name !== null && rows.some((r) => r.name === name);
  const asked = new URLSearchParams(search).get("session");
  if (listed(asked)) return asked ?? undefined;
  return listed(stored) ? (stored ?? undefined) : undefined;
}

/** Opens a link from the terminal only when it is http or https, in a new tab that cannot reach this page. */
export function openLink(uri: string, open: (url: string, target: string, features: string) => unknown = (u, t, f) => window.open(u, t, f)): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  open(url.href, "_blank", "noopener,noreferrer");
  return true;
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

/**
 * xterm.js's own replies to queries in the output it draws: cursor position
 * and status (CSI … R, CSI … n), device attributes (CSI … c), focus in and out
 * (CSI I, CSI O), window reports (CSI … t), mode reports (CSI ? … $ y), colour
 * and other OSC replies, and DCS replies. tmux already answers the pane's
 * program, so these never go to the session. A modified F3 (CSI 1;m R) looks
 * like a cursor report and is dropped with them.
 */
const REPORTS =
  /^(?:\x1b\[\??[\d;]*[Rn]|\x1b\[[?>=]?[\d;]*c|\x1b\[[IO]|\x1b\[[\d;]*t|\x1b\[\?[\d;]*\$y|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)+$/;

/** Whether data xterm.js gives is the owner's typing for the session: only while the terminal has focus, never a report. */
export function forwardable(data: string, focused: boolean): boolean {
  return focused && !REPORTS.test(data);
}
