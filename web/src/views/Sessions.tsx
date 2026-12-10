import type { SessionRow, SessionsResponse } from "../../../src/web/shared";
import { activityText } from "../../../src/web/shared";
import { ago, api } from "../api";
import { usePoll } from "../usePoll";

/** What the State column says: what the session does, when known, else what tmux says. */
function stateOf(s: SessionRow, now: number): { label: string; className: string } {
  if (s.activity === undefined || s.state === "exited" || s.state === "gone") return { label: s.state, className: s.state };
  return { label: activityText(s.activity, now), className: s.activity.state };
}

/** The session table, shared by the Now view and the remote Sessions view. */
export function SessionTable({ sessions, now = Date.now() }: { sessions: readonly SessionRow[]; now?: number }) {
  if (sessions.length === 0) return <p className="empty">No sessions are running.</p>;
  return (
    <table className="table">
      <thead>
        <tr>
          <th>Session</th>
          <th>Role</th>
          <th>Issue</th>
          <th>State</th>
          <th>Started</th>
        </tr>
      </thead>
      <tbody>
        {sessions.map((s) => {
          const state = stateOf(s, now);
          return (
            <tr key={s.name}>
              <td>
                <code title={s.attach}>{s.name}</code>
              </td>
              <td>{s.role}</td>
              <td>{s.ref}</td>
              <td>
                <span className={`state state-${state.className}`}>{state.label}</span>
              </td>
              <td>{ago(s.startedAt)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** Served over Tailscale, where the Now view is not. */
export function Sessions() {
  const polled = usePoll(() => api<SessionsResponse>("/api/sessions"), 15_000);
  const data = polled.data;
  return (
    <section className="view">
      <div className="view-head">
        <h1>Sessions</h1>
      </div>
      {polled.error !== undefined && <p className="status error">Could not load sessions: {polled.error}</p>}
      {data === undefined && polled.error === undefined && <p className="muted">Loading…</p>}
      {data?.error !== undefined && <p className="status error">Could not list sessions: {data.error}</p>}
      {data !== undefined && <SessionTable sessions={data.sessions} />}
    </section>
  );
}
