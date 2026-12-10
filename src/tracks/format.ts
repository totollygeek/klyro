import { countByStatus, nextStartable, type Ticket, whyNotStartable } from "../tickets/model.js";
import { formatIssueRef } from "../tickets/ref.js";
import { STATUSES } from "../tickets/status.js";
import { safeText } from "../text.js";
import type { TrackSwitches } from "./registry.js";
import type { TrackView } from "./service.js";

/** One block per track: header, switches, then a row per ticket. */
export function formatTrack(view: TrackView): string {
  const { track } = view;
  const lines = [`${formatIssueRef(track.ref)}  ${safeText(track.title)}${track.closed ? "  (closed)" : ""}`];
  lines.push(`  ${safeText(track.url)}`);
  if (!view.fresh) lines.push(`  GitHub is rate limited; showing the copy read ${track.fetchedAt}`);
  if (!track.labelled) lines.push(`  not labelled klyro:track`);
  if (track.ticketsTruncated) lines.push(`  has more sub-issues than Klyro reads; only the first ${track.tickets.length} are shown`);
  if (view.entry === undefined) lines.push(`  not a track on this machine; \`klyro track add ${formatIssueRef(track.ref)}\` adds it`);
  else lines.push(`  switches: ${formatSwitches(view.entry.switches)}`);
  const counts = countByStatus(track);
  lines.push(`  ${STATUSES.map((status) => `${status} ${counts[status]}`).join(" · ")}`);
  lines.push(`  next: ${nextLine(view)}`);
  if (track.tickets.length === 0) {
    lines.push(`  no sub-issues yet`);
    return lines.join("\n");
  }
  const refWidth = Math.max(...track.tickets.map((t) => formatIssueRef(t.ref).length));
  for (const [index, ticket] of track.tickets.entries()) {
    lines.push(`  ${String(index + 1).padStart(2)}. ${formatIssueRef(ticket.ref).padEnd(refWidth)}  ${ticket.status.padEnd(7)}  ${safeText(ticket.title)}`);
    for (const note of ticketNotes(ticket)) lines.push(`      ${" ".repeat(refWidth)}  ${note}`);
  }
  return lines.join("\n");
}

/** What the runner would claim next, and why nothing when it would claim nothing. */
function nextLine(view: TrackView): string {
  const next = nextStartable(view.track);
  if (view.track.closed) return "nothing, the track is closed";
  if (view.entry === undefined) return "nothing, not a track on this machine";
  if (view.entry.switches.paused) return "nothing, the track is paused";
  if (next === undefined) return "nothing startable";
  return view.fresh ? formatIssueRef(next.ref) : `${formatIssueRef(next.ref)} (from the cached copy; may be out of date)`;
}

function ticketNotes(ticket: Ticket): string[] {
  const notes: string[] = [];
  if (ticket.statusProblem !== undefined) notes.push(`! ${safeText(ticket.statusProblem)}`);
  const open = ticket.blockedBy.filter((b) => !b.closed);
  if (open.length > 0) notes.push(`blocked by ${open.map((b) => formatIssueRef(b.ref)).join(", ")}`);
  if (ticket.blockersUnread > 0) notes.push(`${ticket.blockersUnread} blocker(s) Klyro cannot read`);
  if (ticket.status === "ready" && whyNotStartable(ticket) === undefined) notes.push("startable");
  if (ticket.askBeforeMerge) notes.push("asks before merge");
  return notes;
}

export function formatSwitches(switches: TrackSwitches): string {
  return Object.entries(switches)
    .map(([name, value]) => `${name}=${String(value)}`)
    .join(" ");
}
