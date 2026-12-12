import type { SessionRow, TrackBoard } from "../../../../src/web/shared";
import { activityText } from "../../../../src/web/shared";
import { terminalLink } from "../../../../src/web/shared-actions";
import { useActions } from "../../action-dialog";
import { specs } from "../../action-specs";

const LIVE_STATES: ReadonlySet<string> = new Set(["running", "needs-trust", "needs-attention"]);

/** A track's manager, its state, and the buttons that start or stop it. */
export function Manager({ board, sessions, now }: { board: TrackBoard; sessions: readonly SessionRow[]; now: number }) {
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
