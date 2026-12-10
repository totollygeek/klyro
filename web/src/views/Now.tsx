import { useState } from "react";
import type { NeedItem, NowView, TrackBoard } from "../../../src/web/shared";
import { TICKET_STATUSES } from "../../../src/web/shared";
import { ago, api } from "../api";
import { usePoll } from "../usePoll";

/** Done tickets are many and old; the board shows the newest few. */
const DONE_SHOWN = 5;

export function Now() {
  const polled = usePoll(() => api<NowView>("/api/now"), 30_000);
  const [refreshError, setRefreshError] = useState<string>();
  const refresh = async () => {
    try {
      await api<NowView>("/api/now?refresh=1");
      setRefreshError(undefined);
    } catch (e) {
      setRefreshError((e as Error).message);
    }
    await polled.reload();
  };
  const data = polled.data;
  return (
    <section className="view">
      <div className="view-head">
        <h1>Now</h1>
        <div className="head-tools">
          {data !== undefined && <span className="muted">Updated {ago(data.at)}</span>}
          <button type="button" className="secondary" disabled={polled.loading} onClick={() => void refresh()}>
            Refresh
          </button>
        </div>
      </div>
      {polled.error !== undefined && <p className="status error">Could not load: {polled.error}</p>}
      {refreshError !== undefined && <p className="status error">Could not refresh: {refreshError}</p>}
      {data === undefined && polled.error === undefined && <p className="muted">Loading…</p>}
      {data !== undefined && (
        <>
          <section aria-labelledby="needs">
            <h2 id="needs">Needs you</h2>
            {data.needsYou.length === 0 ? <p className="empty">Nothing needs you.</p> : <ul className="needs">{data.needsYou.map((n, i) => <Need key={i} item={n} />)}</ul>}
          </section>

          <section aria-labelledby="tracks">
            <h2 id="tracks">Tracks</h2>
            {data.tracks.length === 0 && (
              <p className="empty">
                No tracks yet. Add one with <code>klyro track add owner/repo#n</code>.
              </p>
            )}
            {data.tracks.map((t) => (
              <Board key={t.ref} board={t} />
            ))}
          </section>

          <section aria-labelledby="sessions">
            <h2 id="sessions">Sessions</h2>
            {data.sessionsError !== undefined && <p className="status error">Could not list sessions: {data.sessionsError}</p>}
            {data.sessions.length === 0 ? (
              <p className="empty">No sessions are running.</p>
            ) : (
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
                  {data.sessions.map((s) => (
                    <tr key={s.name}>
                      <td>
                        <code title={s.attach}>{s.name}</code>
                      </td>
                      <td>{s.role}</td>
                      <td>{s.ref}</td>
                      <td>
                        <span className={`state state-${s.state}`}>{s.state}</span>
                      </td>
                      <td>{ago(s.startedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <section aria-labelledby="health">
            <h2 id="health">Health</h2>
            <ul className="health">
              {data.health.map((h) => (
                <li key={h.name} className={`check check-${h.status}`}>
                  <span className="dot" aria-hidden="true" />
                  <span className="check-name">{h.name}</span>
                  <span className="check-detail">{h.detail}</span>
                  <span className="sr-only">{h.status}</span>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
    </section>
  );
}

function Need({ item }: { item: NeedItem }) {
  const external = item.link !== undefined && !item.link.startsWith("/");
  return (
    <li className={`need need-${item.kind}`}>
      {item.link !== undefined ? (
        <a href={item.link} {...(external ? { target: "_blank", rel: "noreferrer" } : {})}>
          {item.text}
        </a>
      ) : (
        <span>{item.text}</span>
      )}
      {item.command !== undefined && <code className="command">{item.command}</code>}
    </li>
  );
}

function Board({ board }: { board: TrackBoard }) {
  return (
    <article className="board" aria-label={`Track ${board.ref}`}>
      <header className="board-head">
        <a href={board.url} target="_blank" rel="noreferrer">
          <strong>{board.ref}</strong> {board.title}
        </a>
        {board.paused && <span className="badge">paused</span>}
        {!board.fresh && board.error === undefined && <span className="badge disagree">rate limited; last good copy</span>}
        {board.error !== undefined && <span className="badge disagree">{board.error}</span>}
      </header>
      <div className="columns">
        {TICKET_STATUSES.map((status) => {
          const cards = board.columns[status];
          const shown = status === "done" ? cards.slice(-DONE_SHOWN).reverse() : cards;
          return (
            <section key={status} className={`column column-${status}`} aria-label={`${status}, ${cards.length}`}>
              <h3>
                {status} <span className="count">{cards.length}</span>
              </h3>
              {shown.map((c) => (
                <a key={c.ref} className="ticket" href={c.url} target="_blank" rel="noreferrer">
                  <span className="ticket-ref">{c.ref.replace(/^.*#/, "#")}</span> {c.title}
                  {(c.blocked || c.askBeforeMerge || c.problem !== undefined) && (
                    <span className="ticket-flags">
                      {c.blocked && <span className="flag">blocked</span>}
                      {c.askBeforeMerge && <span className="flag">asks before merge</span>}
                      {c.problem !== undefined && <span className="flag warn">{c.problem}</span>}
                    </span>
                  )}
                </a>
              ))}
              {status === "done" && cards.length > DONE_SHOWN && <p className="muted small">and {cards.length - DONE_SHOWN} more</p>}
            </section>
          );
        })}
      </div>
    </article>
  );
}
