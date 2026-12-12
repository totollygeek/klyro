import { useState } from "react";
import type { TicketCard, TicketStatusName, TrackBoard } from "../../../../src/web/shared";
import { useActions } from "../../action-dialog";
import { specs } from "../../action-specs";

/** A ticket's PR, found by the branch its worker pushes (`klyro/<n>`). */
function pullsLink(card: TicketCard): string {
  const match = /^([^/]+)\/([^#]+)#(\d+)$/.exec(card.ref);
  if (match === null) return card.url;
  return `https://github.com/${match[1]}/${match[2]}/pulls?q=${encodeURIComponent(`is:pr head:klyro/${match[3]}`)}`;
}

/** The small menu on each card: status, start a worker, approve the merge, open the issue or its PR. */
export function TicketMenu({ card, status, board }: { card: TicketCard; status: TicketStatusName; board: TrackBoard }) {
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
