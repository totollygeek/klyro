import type { SessionRow } from "../../../src/web/shared";
import { activityText } from "../../../src/web/shared";
import { terminalLink } from "../../../src/web/shared-actions";
import { useActions } from "../action-dialog";
import { specs } from "../action-specs";
import { ago } from "../api";

/** What the State column says: what the session does, when known, else what tmux says. */
function stateOf(s: SessionRow, now: number): { label: string; className: string } {
  if (s.activity === undefined || s.state === "exited" || s.state === "gone") return { label: s.state, className: s.state };
  return { label: activityText(s.activity, now), className: s.activity.state };
}

/** The session table, shared by the Now view and the Sessions view, where a session's name picks the terminal shown. */
export function SessionTable({
  sessions,
  now = Date.now(),
  selected,
  onSelect,
}: {
  sessions: readonly SessionRow[];
  now?: number;
  selected?: string | undefined;
  onSelect?: (name: string) => void;
}) {
  const { remote } = useActions();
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
          {!remote && <th>Actions</th>}
        </tr>
      </thead>
      <tbody>
        {sessions.map((s) => {
          const state = stateOf(s, now);
          return (
            <tr key={s.name} className={s.name === selected ? "selected" : undefined}>
              <td>
                {onSelect !== undefined ? (
                  <button type="button" className="link" aria-pressed={s.name === selected} onClick={() => onSelect(s.name)}>
                    <code title={s.attach}>{s.name}</code>
                  </button>
                ) : (
                  <code title={s.attach}>{s.name}</code>
                )}
              </td>
              <td>{s.role}</td>
              <td>{s.ref}</td>
              <td>
                <span className={`state state-${state.className}`}>{state.label}</span>
              </td>
              <td>{ago(s.startedAt)}</td>
              {!remote && (
                <td>
                  <SessionActions session={s} />
                </td>
              )}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** What the owner can do with one session: the same as `klyro session …` in a terminal. */
function SessionActions({ session }: { session: SessionRow }) {
  const { ask } = useActions();
  const live = session.state !== "exited" && session.state !== "gone";
  const label = (what: string) => `${what} ${session.name}`;
  return (
    <span className="row-actions">
      {live && (
        <a className="button-link" href={terminalLink(session.name)} aria-label={label("Open terminal for")}>
          Open terminal
        </a>
      )}
      {session.state !== "gone" && (
        <button type="button" className="secondary small-button" aria-label={label("Peek at")} onClick={() => ask(specs.peek(session.name))}>
          Peek
        </button>
      )}
      {live && (
        <button type="button" className="secondary small-button" aria-label={label("Send a message to")} onClick={() => ask(specs.send(session.name))}>
          Send
        </button>
      )}
      {live && (
        <button type="button" className="secondary small-button" aria-label={label("Choose an option in")} onClick={() => ask(specs.choose(session.name))}>
          Choose
        </button>
      )}
      <button type="button" className="secondary small-button" aria-label={label("Stop")} onClick={() => ask(specs.stop(session.name, session.role === "worker"))}>
        Stop
      </button>
    </span>
  );
}

