import type { IssueRef } from "./ref.js";
import type { TicketStatus } from "./status.js";

export interface Blocker {
  readonly ref: IssueRef;
  readonly closed: boolean;
}

/** A sub-issue of a track. */
export interface Ticket {
  readonly ref: IssueRef;
  readonly title: string;
  readonly url: string;
  readonly closed: boolean;
  readonly status: TicketStatus;
  /** Set when the labels do not say one clear status. */
  readonly statusProblem?: string;
  readonly labels: readonly string[];
  /** Issues this one is blocked by (GitHub issue dependencies). */
  readonly blockedBy: readonly Blocker[];
  /**
   * Blockers GitHub counts but Klyro could not read: past the first page, or
   * in a repo this token cannot see. Any at all keep the ticket from starting.
   */
  readonly blockersUnread: number;
  readonly askBeforeMerge: boolean;
}

/** A parent issue and its sub-issues, in GitHub's sub-issue order. */
export interface Track {
  readonly ref: IssueRef;
  readonly title: string;
  readonly url: string;
  readonly closed: boolean;
  /** Whether the parent carries the `klyro:track` label. */
  readonly labelled: boolean;
  readonly tickets: readonly Ticket[];
  /** True when GitHub has more sub-issues than Klyro read. */
  readonly ticketsTruncated: boolean;
  /** When it was read from GitHub, ISO 8601. */
  readonly fetchedAt: string;
}

/** Why a ticket cannot start now, or undefined when it can. */
export function whyNotStartable(ticket: Ticket): string | undefined {
  if (ticket.closed) return "closed";
  if (ticket.status !== "ready") return `status is ${ticket.status}`;
  if (ticket.statusProblem !== undefined) return "its status labels need fixing";
  if (ticket.blockersUnread > 0) return `has ${ticket.blockersUnread} blocker${ticket.blockersUnread === 1 ? "" : "s"} Klyro cannot read`;
  const open = ticket.blockedBy.filter((blocker) => !blocker.closed);
  if (open.length > 0) return `blocked by ${open.length} open issue${open.length === 1 ? "" : "s"}`;
  return undefined;
}

export function isStartable(ticket: Ticket): boolean {
  return whyNotStartable(ticket) === undefined;
}

/**
 * The first startable ticket in sub-issue order. This reads one copy of the
 * track: the runner must claim only from a fresh read, and never on a paused
 * track.
 */
export function nextStartable(track: Track): Ticket | undefined {
  return track.closed ? undefined : track.tickets.find(isStartable);
}

export function countByStatus(track: Track): Record<TicketStatus, number> {
  const counts: Record<TicketStatus, number> = { new: 0, ready: 0, working: 0, review: 0, held: 0, done: 0 };
  for (const ticket of track.tickets) counts[ticket.status] += 1;
  return counts;
}
