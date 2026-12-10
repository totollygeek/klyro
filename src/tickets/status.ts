/** Where a ticket stands. Exactly one `klyro:<status>` label marks it (SPEC "GitHub model"). */
export const STATUSES = ["new", "ready", "working", "review", "held", "done"] as const;
export type TicketStatus = (typeof STATUSES)[number];

export const STATUS_PREFIX = "klyro:";
export const TRACK_LABEL = "klyro:track";
export const ASK_BEFORE_MERGE_LABEL = "klyro:ask-before-merge";

export interface LabelSpec {
  readonly name: string;
  /** Six hex digits, no `#`, as GitHub takes it. */
  readonly color: string;
  readonly description: string;
}

const STATUS_SPECS: Record<TicketStatus, Omit<LabelSpec, "name">> = {
  new: { color: "ededed", description: "Klyro: not yet briefed" },
  ready: { color: "0e8a16", description: "Klyro: briefed, startable once unblocked" },
  working: { color: "1d76db", description: "Klyro: a worker has claimed it" },
  review: { color: "fbca04", description: "Klyro: PR open, waiting on CI or review" },
  held: { color: "d93f0b", description: "Klyro: waiting on the owner" },
  done: { color: "5319e7", description: "Klyro: PR merged" },
};

export function statusLabel(status: TicketStatus): string {
  return `${STATUS_PREFIX}${status}`;
}

export function isTicketStatus(value: string): value is TicketStatus {
  return (STATUSES as readonly string[]).includes(value);
}

/** Every label Klyro uses, so a repo can be given them all at once. */
export const KLYRO_LABELS: readonly LabelSpec[] = [
  ...STATUSES.map((status) => ({ name: statusLabel(status), ...STATUS_SPECS[status] })),
  { name: TRACK_LABEL, color: "000000", description: "Klyro: a track; its sub-issues are the tickets" },
  { name: ASK_BEFORE_MERGE_LABEL, color: "b60205", description: "Klyro: ask the owner before merging" },
];

export interface ReadStatus {
  readonly status: TicketStatus;
  /** Set when the labels do not say one clear status, so the owner can fix them. */
  readonly problem?: string;
}

/**
 * Reads a ticket's status from its labels and whether the issue is closed.
 *
 * A closed issue is done, whatever its labels say. An open issue with no
 * status label is new. Several status labels are a problem; the most advanced
 * one is used until it is fixed, so a ticket is never started twice.
 */
export function readStatus(labels: readonly string[], closed: boolean): ReadStatus {
  if (closed) return { status: "done" };
  const found = STATUSES.filter((status) => labels.some((label) => label.toLowerCase() === statusLabel(status)));
  if (found.length === 0) return { status: "new" };
  const status = found.at(-1) as TicketStatus;
  if (found.length === 1) return { status };
  return {
    status,
    problem: `has ${found.length} status labels (${found.map(statusLabel).join(", ")}); reading it as ${status}`,
  };
}
