import { useState } from "react";
import { actionCommand } from "../../../../src/web/shared-actions";
import { useActions } from "../../action-dialog";

/** Runs a parent issue as a track, as `klyro track add` does. */
export function AddTrack() {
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
