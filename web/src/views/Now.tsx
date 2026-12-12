import { useEffect, useState } from "react";
import type { HealthItem, NeedItem, NowView, SessionRow, TicketCard, TicketStatusName, TrackBoard } from "../../../src/web/shared";
import { activityText, TICKET_STATUSES } from "../../../src/web/shared";
import { actionCommand, terminalLink } from "../../../src/web/shared-actions";
import { ActionButton } from "../action-button";
import { useActions } from "../action-dialog";
import { specs } from "../action-specs";
import { ago, api } from "../api";
import { usePoll } from "../usePoll";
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
            <ul className="health">
              {data.health.map((h) => (
                <Health key={h.name} item={h} />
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

/** "Run runner now" and "Run clerk now": each shows what it would do first, then runs on the owner's word. */
function Jobs() {
  const { ask, remote } = useActions();
  if (remote) return null;
  return (
    <>
      <button
        type="button"
        className="secondary"
        onClick={() =>
          ask({
            title: "Run the runner now",
            text: "First, what it would claim now. Running it claims those tickets and starts their workers.",
            preview: { kind: "runner", peek: true },
            build: () => ({ kind: "runner", peek: false }),
            runLabel: "Run runner now",
          })
        }
      >
        Run runner
      </button>
      <button
        type="button"
        className="secondary"
        onClick={() =>
          ask({
            title: "Run the clerk now",
            text: "First, what it would do now (a dry run). Running it moves tickets, merges what is ready and writes events.",
            preview: { kind: "clerk", dryRun: true },
            build: () => ({ kind: "clerk", dryRun: false }),
            runLabel: "Run clerk now",
          })
        }
      >
        Run clerk
      </button>
    </>
  );
}

/** Runs a parent issue as a track, as `klyro track add` does. */
function AddTrack() {
  const { ask } = useActions();
  const [issue, setIssue] = useState("");
  const trimmed = issue.trim();
  return (
    <form
      className="add-track"
      onSubmit={(e) => {
        e.preventDefault();
        if (trimmed === "") return;
        ask({
          title: `Add ${trimmed} as a track`,
          text: "Labels the issue klyro:track and runs its sub-issues as tickets here.",
          build: () => ({ kind: "track-add", issue: trimmed }),
          runLabel: "Add track",
        });
        setIssue("");
      }}
    >
      <label htmlFor="add-track">Add a track</label>
      <input id="add-track" type="text" value={issue} placeholder="owner/repo#123 or the issue's URL" onChange={(e) => setIssue(e.target.value)} />
      <button type="submit" disabled={trimmed === ""}>
        Add track
      </button>
      {trimmed !== "" && <code className="command">{actionCommand({ kind: "track-add", issue: trimmed })}</code>}
    </form>
  );
}

const LIVE_STATES: ReadonlySet<string> = new Set(["running", "needs-trust", "needs-attention"]);

/** A track's manager, its state, and the buttons that start or stop it. */
function Manager({ board, sessions, now }: { board: TrackBoard; sessions: readonly SessionRow[]; now: number }) {
  const { ask, remote } = useActions();
  const row = sessions.find((s) => s.role === "manager" && s.ref.toLowerCase() === board.ref.toLowerCase() && LIVE_STATES.has(s.state));
  const state = row === undefined ? "no manager running" : row.state === "needs-trust" ? "manager waits for you to trust its folder" : row.activity !== undefined ? `manager ${activityText(row.activity, now)}` : `manager ${row.state}`;
  return (
    <span className="lane-tools">
      <span className={`badge${row === undefined || row.state !== "running" ? " disagree" : ""}`}>{state}</span>
      {row !== undefined && (
        <a className="button-link" href={terminalLink(row.name)}>
          Open terminal
        </a>
      )}
      {!remote && row === undefined && (
        <button type="button" className="secondary small-button" onClick={() => ask(specs.start("manager", board.ref))}>
          Start manager
        </button>
      )}
      {!remote && row !== undefined && (
        <button type="button" className="secondary small-button" onClick={() => ask(specs.stop(row.name, false))}>
          Stop manager
        </button>
      )}
      {!remote && (
        <button
          type="button"
          className="secondary small-button"
          onClick={() =>
            ask({
              title: `${board.paused ? "Resume" : "Pause"} ${board.ref}?`,
              text: board.paused ? "The runner claims its ready tickets again." : "The runner claims none of its tickets until you resume it; running workers go on.",
              build: () => ({ kind: "track-pause", issue: board.ref, paused: !board.paused }),
              runLabel: board.paused ? "Resume" : "Pause",
            })
          }
        >
          {board.paused ? "Resume" : "Pause"}
        </button>
      )}
      {!remote && (
        <button
          type="button"
          className="secondary small-button"
          onClick={() =>
            ask({
              title: `Remove ${board.ref}?`,
              text: "Stops running this track here and removes its klyro:track label. Its tickets keep their labels; running sessions are not stopped.",
              build: () => ({ kind: "track-remove", issue: board.ref }),
              runLabel: "Remove track",
            })
          }
        >
          Remove track
        </button>
      )}
    </span>
  );
}

/** A ticket's PR, found by the branch its worker pushes (`klyro/<n>`). */
function pullsLink(card: TicketCard): string {
  const match = /^([^/]+)\/([^#]+)#(\d+)$/.exec(card.ref);
  if (match === null) return card.url;
  return `https://github.com/${match[1]}/${match[2]}/pulls?q=${encodeURIComponent(`is:pr head:klyro/${match[3]}`)}`;
}

/** The small menu on each card: status, start a worker, approve the merge, open the issue or its PR. */
function TicketMenu({ card, status, board }: { card: TicketCard; status: TicketStatusName; board: TrackBoard }) {
  const { ask, remote } = useActions();
  const [open, setOpen] = useState(false);
  // A ready ticket is claimed through the runner's checks; a working one whose worker is gone gets a new worker on the same track.
  const restart = status === "working" && card.activity?.state === "no-worker";
  const merging = status === "review" || status === "held";
  return (
    <div className="ticket-menu">
      <button type="button" className="secondary small-button" aria-expanded={open} aria-label={`Actions for ${card.ref}`} onClick={() => setOpen(!open)}>
        …
      </button>
      {open && (
        <div className="menu" role="group" aria-label={`${card.ref} actions`}>
          {!remote && (
            <button type="button" className="secondary small-button" onClick={() => ask(specs.setStatus(card.ref, status))}>
              Set status
            </button>
          )}
          {!remote && status === "ready" && (
            <button type="button" className="secondary small-button" onClick={() => ask(specs.claim(card.ref))}>
              Start worker
            </button>
          )}
          {!remote && restart && (
            <button type="button" className="secondary small-button" onClick={() => ask(specs.start("worker", card.ref, board.ref))}>
              Restart worker
            </button>
          )}
          {!remote && merging && !board.requireSignature && (
            <button type="button" className="secondary small-button" onClick={() => ask(specs.approveMerge(card.ref))}>
              Approve merge
            </button>
          )}
          {merging && board.requireSignature && <a href="/decisions">Approve on Decisions (signed)</a>}
          <a href={card.url} target="_blank" rel="noreferrer">
            Open issue
          </a>
          {status !== "new" && status !== "ready" && (
            <a href={pullsLink(card)} target="_blank" rel="noreferrer">
              Open PR
            </a>
          )}
        </div>
      )}
    </div>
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
