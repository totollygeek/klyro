import { useEffect, useState } from "react";
import type { HealthItem, NeedItem, NowView, SessionRow, TicketCard, TrackBoard } from "../../../src/web/shared";
import { activityText, TICKET_STATUSES } from "../../../src/web/shared";
import { ActionButton } from "../action-button";
import { ago, api } from "../api";
import { usePoll } from "../usePoll";
import { AddTrack } from "./now/AddTrack";
import { Jobs } from "./now/Jobs";
import { Manager } from "./now/Manager";
import { TicketMenu } from "./now/TicketMenu";
import { SessionTable } from "./Sessions";

/** Done tickets are many and old; the board shows the newest few. */
const DONE_SHOWN = 5;
/** Working and review show this many cards per track, the ones that most need a look first. */
const ACTIVE_SHOWN = 5;
const CAPPED: ReadonlySet<string> = new Set(["working", "review"]);

/** A card whose worker is anything but working: waiting, idle, quiet or missing. */
function stuck(card: TicketCard): boolean {
  return card.activity !== undefined && card.activity.state !== "working";
}

/** A problem first, then a stuck worker, then blocked, then asks before merge; otherwise the board's own order. */
function needsLook(card: TicketCard): number {
  if (card.problem !== undefined) return 0;
  if (stuck(card)) return 1;
  if (card.blocked) return 2;
  if (card.askBeforeMerge) return 3;
  return 4;
}

function shownCards(status: string, cards: readonly TicketCard[]): readonly TicketCard[] {
  if (status === "done") return cards.slice(-DONE_SHOWN).reverse();
  if (!CAPPED.has(status)) return cards;
  return [...cards].sort((a, b) => needsLook(a) - needsLook(b)).slice(0, ACTIVE_SHOWN);
}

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
  const waiting = data?.needsYou.length ?? 0;
  // The tab's title counts what needs the owner, so it shows from another tab.
  useEffect(() => {
    document.title = waiting > 0 ? `(${waiting}) Now · Klyro` : "Now · Klyro";
  }, [waiting]);
  return (
    <section className="view">
      <div className="view-head">
        <h1>Now</h1>
        <div className="head-tools">
          {data !== undefined && <span className="muted">Updated {ago(data.at)}</span>}
          <Jobs />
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
            {data.tracks.length === 0 && <p className="empty">No tracks yet. Add a parent issue below to run it as a track.</p>}
            {data.tracks.map((t) => (
              <Board key={t.ref} board={t} sessions={data.sessions} now={Date.parse(data.at)} />
            ))}
            <AddTrack />
          </section>

          <section aria-labelledby="sessions">
            <h2 id="sessions">Sessions</h2>
            {data.sessionsError !== undefined && <p className="status error">Could not list sessions: {data.sessionsError}</p>}
            <SessionTable sessions={data.sessions} now={Date.parse(data.at)} />
          </section>

          <section aria-labelledby="health">
            <h2 id="health">Health</h2>
            <HealthSummary items={data.health} />
          </section>
        </>
      )}
    </section>
  );
}

/** A compact summary: what is not ok, one line each; the Health page has every check and its fixes. */
function HealthSummary({ items }: { items: NowView["health"] }) {
  const problems = items.filter((h) => h.status !== "ok");
  return (
    <>
      {problems.length === 0 ? (
        <p className="empty">All {items.length} checks are ok.</p>
      ) : (
        <ul className="health">
          {problems.map((h) => (
            <Health key={h.name} item={h} />
          ))}
        </ul>
      )}
      <p className="muted small">
        <a href="/health">Every check, and the buttons that fix them, on the Health page</a>
      </p>
    </>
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
      {item.actions !== undefined && item.actions.length > 0 && (
        <span className="need-actions">
          {item.actions.map((a, i) => (
            <ActionButton key={i} action={a} />
          ))}
        </span>
      )}
      {/* The terminal's way to it, to copy, beside the buttons (a trust prompt is never a dead end). */}
      {item.command !== undefined && <code className="command">{item.command}</code>}
    </li>
  );
}

function Health({ item }: { item: HealthItem }) {
  return (
    <li className={`check check-${item.status}`}>
      <span className="dot" aria-hidden="true" />
      <span className="check-name">{item.name}</span>
      <span className="check-detail">
        {item.detail}
        {item.actions?.map((a, i) => (
          <ActionButton key={i} action={a} />
        ))}
      </span>
      <span className="sr-only">{item.status}</span>
    </li>
  );
}

function Board({ board, sessions, now }: { board: TrackBoard; sessions: readonly SessionRow[]; now: number }) {
  return (
    <article className="board" aria-label={`Track ${board.ref}`}>
      <header className="board-head">
        <a href={board.url} target="_blank" rel="noreferrer">
          <strong>{board.ref}</strong> {board.title}
        </a>
        {board.paused && <span className="badge">paused</span>}
        {!board.fresh && board.error === undefined && <span className="badge disagree">rate limited; last good copy</span>}
        {board.error !== undefined && <span className="badge disagree">{board.error}</span>}
        <Manager board={board} sessions={sessions} now={now} />
      </header>
      <div className="columns">
        {TICKET_STATUSES.map((status) => {
          const cards = board.columns[status];
          const shown = shownCards(status, cards);
          return (
            <section key={status} className={`column column-${status}`} aria-label={`${status}, ${cards.length}`}>
              <h3>
                {status} <span className="count">{cards.length}</span>
              </h3>
              {shown.map((c) => (
                <div key={c.ref} className="ticket-wrap">
                  <a className="ticket" href={c.url} target="_blank" rel="noreferrer">
                    <span className="ticket-ref">{c.ref.replace(/^.*#/, "#")}</span> {c.title}
                    {(c.blocked || c.askBeforeMerge || c.problem !== undefined || c.activity !== undefined) && (
                      <span className="ticket-flags">
                        {c.activity !== undefined && (
                          <span className={`flag activity${stuck(c) ? " warn" : ""}`}>{activityText(c.activity, now)}</span>
                        )}
                        {c.blocked && <span className="flag">blocked</span>}
                        {c.askBeforeMerge && <span className="flag">asks before merge</span>}
                        {c.problem !== undefined && <span className="flag warn">{c.problem}</span>}
                      </span>
                    )}
                  </a>
                  <TicketMenu card={c} status={status} board={board} />
                </div>
              ))}
              {cards.length > shown.length && (
                <p className="muted small">
                  <a href={board.url} target="_blank" rel="noreferrer">
                    and {cards.length - shown.length} more
                  </a>
                </p>
              )}
            </section>
          );
        })}
      </div>
    </article>
  );
}
