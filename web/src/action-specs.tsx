import { useState } from "react";
import { TICKET_STATUSES } from "../../src/web/shared";
import { actionCommand, terminalLink } from "../../src/web/shared-actions";
import type { ActionSpec } from "./action-dialog";

/** Says how to answer a first start's trust prompt, with the way there. */
function TrustNote({ session }: { session: string }) {
  return (
    <div className="notice">
      <p>
        If this is the first session in its folder, Claude Code asks whether to trust the folder before it starts work.{" "}
        <a href={terminalLink(session)}>Open the terminal</a> to answer it.
      </p>
      <AttachLine session={session} />
    </div>
  );
}

/** The terminal command that reaches a session, to copy, for when the page's terminal is not at hand. */
function AttachLine({ session }: { session: string }) {
  const command = actionCommand({ kind: "session-attach", session });
  const [copied, setCopied] = useState(false);
  return (
    <p className="small attach">
      Or in a terminal: <code>{command}</code>{" "}
      {typeof navigator !== "undefined" && navigator.clipboard !== undefined && (
        <button
          type="button"
          className="secondary small-button"
          onClick={() =>
            void navigator.clipboard.writeText(command).then(
              () => setCopied(true),
              () => setCopied(false),
            )
          }
        >
          {copied ? "Copied" : "Copy"}
        </button>
      )}
    </p>
  );
}

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** The dialogs behind each kind of button. */
export const specs = {
  peek: (session: string): ActionSpec => ({
    title: `Peek at ${session}`,
    fields: [{ name: "lines", label: "Lines", type: "number", initial: 40, min: 1, max: 500 }],
    build: (v) => (typeof v.lines === "number" ? { kind: "session-peek", session, lines: v.lines } : undefined),
    runLabel: "Peek",
    auto: true,
  }),
  send: (session: string): ActionSpec => ({
    title: `Send a message to ${session}`,
    text: "It is typed into the session and submitted, as if you typed it there.",
    fields: [{ name: "text", label: "Message", type: "textarea" }],
    build: (v) => (text(v.text) !== "" ? { kind: "session-send", session, text: text(v.text) } : undefined),
    runLabel: "Send",
  }),
  choose: (session: string): ActionSpec => ({
    title: `Choose an option in ${session}`,
    text: "Its screen now is below; pick the number its menu shows.",
    preview: { kind: "session-peek", session, lines: 30 },
    fields: [{ name: "option", label: "Option", type: "number", initial: 1, min: 1, max: 9 }],
    build: (v) => (typeof v.option === "number" && v.option >= 1 && v.option <= 9 ? { kind: "session-choose", session, option: v.option } : undefined),
    runLabel: "Choose",
  }),
  stop: (session: string, worker: boolean): ActionSpec => ({
    title: `Stop ${session}?`,
    text: worker
      ? "Ends the session. Its worktree is removed unless you keep it, or it has changes that are not committed."
      : "Ends the session.",
    fields: worker
      ? [
          { name: "keep", label: "Keep the worktree and branch for a later start", type: "checkbox" },
          { name: "force", label: "Remove the worktree even with uncommitted changes (they are lost)", type: "checkbox" },
        ]
      : [],
    build: (v) => ({ kind: "session-stop", session, keepWorktree: v.keep === true, force: v.keep !== true && v.force === true }),
    runLabel: "Stop",
  }),
  start: (role: "manager" | "worker", issue: string, track?: string): ActionSpec => ({
    title: `Start the ${role} for ${issue}`,
    build: () => ({ kind: "session-start", role, issue, ...(track !== undefined ? { track } : {}) }),
    runLabel: `Start ${role}`,
    after: (r) => (r.session !== undefined ? <TrustNote session={r.session} /> : null),
  }),
  claim: (issue: string): ActionSpec => ({
    title: `Claim ${issue} and start its worker`,
    text: "The runner claims this one ticket now, with every check a run makes: a free working slot, the track not paused, the ticket startable and its brief reviewed.",
    build: () => ({ kind: "ticket-claim", issue }),
    runLabel: "Claim and start",
    after: (r) => (r.session !== undefined ? <TrustNote session={r.session} /> : null),
  }),
  approveMerge: (issue: string): ActionSpec => ({
    title: `Approve the merge of ${issue}?`,
    text: "The clerk merges its open PR at the current head on its next run, once it is green.",
    build: () => ({ kind: "approve-merge", issue }),
    runLabel: "Approve merge",
  }),
  setStatus: (issue: string, current?: string): ActionSpec => ({
    title: `Set the status of ${issue}`,
    text: "Ready needs a reviewed brief, as in the terminal.",
    // With no known status, nothing is picked: Run waits for a choice.
    fields: [{ name: "status", label: "Status", type: "select", options: current !== undefined ? TICKET_STATUSES : ["", ...TICKET_STATUSES], initial: current ?? "" }],
    build: (v) => (text(v.status) !== "" ? { kind: "ticket-status", issue, status: text(v.status) } : undefined),
    runLabel: "Set status",
  }),
};
