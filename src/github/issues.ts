import type { Blocker, Ticket, Track } from "../tickets/model.js";
import { formatIssueRef, type IssueRef, refFromNameWithOwner } from "../tickets/ref.js";
import {
  ASK_BEFORE_MERGE_LABEL,
  KLYRO_LABELS,
  readStatus,
  STATUSES,
  statusLabel,
  TRACK_LABEL,
  type TicketStatus,
} from "../tickets/status.js";
import type { GitHubClient } from "./client.js";

/** GitHub allows 100 sub-issues per parent, so one page reads them all, in one consistent order. */
const SUB_ISSUES_PER_TRACK = 100;
const BLOCKERS_PER_ISSUE = 25;
const LABELS_PER_ISSUE = 100;

export class IssueNotFoundError extends Error {
  constructor(readonly ref: IssueRef) {
    super(`${formatIssueRef(ref)} was not found, or this token cannot read it`);
    this.name = "IssueNotFoundError";
  }
}

export class StatusConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StatusConflictError";
  }
}

interface GqlError {
  type?: string;
  path?: Array<string | number>;
}

/**
 * GitHub answers a missing repo or issue with NOT_FOUND errors on the
 * `repository` or `repository.issue` path, not with a null result. Those
 * become IssueNotFoundError. Any other error, including one about a nested
 * node such as a blocker in a repo the token cannot read, passes through with
 * GitHub's own message.
 */
async function query<T>(client: GitHubClient, ref: IssueRef, text: string, variables: Record<string, unknown>): Promise<T> {
  try {
    return await client.graphql<T>(text, variables);
  } catch (error) {
    const errors = (error as { errors?: GqlError[] }).errors;
    const missing = (e: GqlError) =>
      e.type === "NOT_FOUND" &&
      Array.isArray(e.path) &&
      e.path[0] === "repository" &&
      (e.path.length === 1 || (e.path.length === 2 && e.path[1] === "issue"));
    if (Array.isArray(errors) && errors.length > 0 && errors.every(missing)) throw new IssueNotFoundError(ref);
    throw error;
  }
}

interface GqlLabels {
  totalCount: number;
  nodes: Array<{ name: string } | null> | null;
}

interface GqlTicket {
  number: number;
  title: string;
  url: string;
  state: string;
  repository: { nameWithOwner: string };
  labels: GqlLabels | null;
  blockedBy: {
    totalCount: number;
    nodes: Array<{ number: number; state: string; repository: { nameWithOwner: string } } | null> | null;
  } | null;
  issueDependenciesSummary: { totalBlockedBy: number } | null;
}

type GqlParent = Pick<GqlTicket, "number" | "title" | "url" | "state" | "labels"> & {
  subIssues: { pageInfo: { hasNextPage: boolean }; nodes: Array<GqlTicket | null> | null };
};

const LABEL_FIELDS = `labels(first: ${LABELS_PER_ISSUE}) { totalCount nodes { name } }`;

const TICKET_FIELDS = `
  number title url state
  repository { nameWithOwner }
  ${LABEL_FIELDS}
  blockedBy(first: ${BLOCKERS_PER_ISSUE}) { totalCount nodes { number state repository { nameWithOwner } } }
  issueDependenciesSummary { totalBlockedBy }
`;

const TRACK_QUERY = `
query KlyroTrack($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      number title url state
      ${LABEL_FIELDS}
      subIssues(first: ${SUB_ISSUES_PER_TRACK}) {
        pageInfo { hasNextPage }
        nodes { ${TICKET_FIELDS} }
      }
    }
  }
}`;

const TICKET_QUERY = `
query KlyroTicket($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      ${TICKET_FIELDS}
      parent { number repository { nameWithOwner } }
    }
  }
}`;

/** Reads a track: the parent issue and every sub-issue, in GitHub's order. */
export async function fetchTrack(client: GitHubClient, ref: IssueRef, now: () => number): Promise<Track> {
  const data = await query<{ repository: { issue: GqlParent | null } | null }>(client, ref, TRACK_QUERY, {
    owner: ref.owner,
    repo: ref.repo,
    number: ref.number,
  });
  const parent = data.repository?.issue;
  if (parent === null || parent === undefined) throw new IssueNotFoundError(ref);
  const tickets = (parent.subIssues.nodes ?? []).filter((n): n is GqlTicket => n !== null).map(toTicket);
  return {
    ref,
    title: parent.title,
    url: parent.url,
    closed: parent.state === "CLOSED",
    labelled: labelNames(parent.labels).some((name) => name.toLowerCase() === TRACK_LABEL),
    tickets,
    ticketsTruncated: parent.subIssues.pageInfo.hasNextPage,
    fetchedAt: new Date(now()).toISOString(),
  };
}

export interface TicketWithParent {
  readonly ticket: Ticket;
  readonly parent?: IssueRef;
}

/** Reads one ticket and the track it belongs to, if any. */
export async function fetchTicket(client: GitHubClient, ref: IssueRef): Promise<TicketWithParent> {
  const data = await query<{
    repository: { issue: (GqlTicket & { parent: { number: number; repository: { nameWithOwner: string } } | null }) | null } | null;
  }>(client, ref, TICKET_QUERY, { owner: ref.owner, repo: ref.repo, number: ref.number });
  const issue = data.repository?.issue;
  if (issue === null || issue === undefined) throw new IssueNotFoundError(ref);
  const ticket = toTicket(issue);
  return issue.parent === null
    ? { ticket }
    : { ticket, parent: refFromNameWithOwner(issue.parent.repository.nameWithOwner, issue.parent.number) };
}

function toTicket(node: GqlTicket): Ticket {
  const labels = labelNames(node.labels);
  const closed = node.state === "CLOSED";
  const read = readStatus(labels, closed);
  // A status label past the labels read could change the status, so say so.
  const labelProblem =
    (node.labels?.totalCount ?? 0) > labels.length
      ? `has more than ${labels.length} labels; its status may be one Klyro did not read`
      : undefined;
  const problem = [read.problem, labelProblem].filter((p) => p !== undefined).join("; ");
  const blockedBy: Blocker[] = (node.blockedBy?.nodes ?? [])
    .filter((b): b is NonNullable<typeof b> => b !== null)
    .map((b) => ({ ref: refFromNameWithOwner(b.repository.nameWithOwner, b.number), closed: b.state === "CLOSED" }));
  // A blocker in a repo the token cannot read may be missing from the nodes;
  // the summary still counts it. Either count above what was read blocks the start.
  const knownBlockers = Math.max(node.blockedBy?.totalCount ?? 0, node.issueDependenciesSummary?.totalBlockedBy ?? 0);
  return {
    ref: refFromNameWithOwner(node.repository.nameWithOwner, node.number),
    title: node.title,
    url: node.url,
    closed,
    status: read.status,
    ...(problem !== "" ? { statusProblem: problem } : {}),
    labels,
    blockedBy,
    blockersUnread: Math.max(0, knownBlockers - blockedBy.length),
    askBeforeMerge: labels.some((name) => name.toLowerCase() === ASK_BEFORE_MERGE_LABEL),
  };
}

function labelNames(labels: GqlLabels | null): string[] {
  return (labels?.nodes ?? []).filter((n): n is { name: string } => n !== null).map((n) => n.name);
}

/** Repos whose labels this client already made sure of, so status moves cost no extra calls. */
const ensuredRepos = new WeakMap<GitHubClient, Set<string>>();

/**
 * Creates any of Klyro's labels the repo lacks. Existing labels are left as
 * they are, so an owner's own colours survive. Checked once per repo per
 * client.
 */
export async function ensureKlyroLabels(client: GitHubClient, owner: string, repo: string): Promise<string[]> {
  const key = `${owner}/${repo}`.toLowerCase();
  let ensured = ensuredRepos.get(client);
  if (ensured === undefined) {
    ensured = new Set();
    ensuredRepos.set(client, ensured);
  }
  if (ensured.has(key)) return [];
  const existing = await client.paginate(client.rest.issues.listLabelsForRepo, { owner, repo, per_page: 100 });
  const have = new Set(existing.map((label) => label.name.toLowerCase()));
  const created: string[] = [];
  for (const spec of KLYRO_LABELS) {
    if (have.has(spec.name)) continue;
    try {
      await client.rest.issues.createLabel({ owner, repo, ...spec });
      created.push(spec.name);
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
    }
  }
  ensured.add(key);
  return created;
}

/** A 422 from createLabel because another run created the label meanwhile. */
function isAlreadyExists(error: unknown): boolean {
  const e = error as { status?: number; response?: { data?: { errors?: Array<{ code?: string }> } } };
  return e.status === 422 && (e.response?.data?.errors ?? []).some((item) => item.code === "already_exists");
}

export interface SetStatusOptions {
  /**
   * Refuse unless the ticket's current status is one of these, read fresh from
   * GitHub just before the write. The runner's claim passes `["ready"]`.
   */
  readonly from?: readonly TicketStatus[];
}

/**
 * Gives a ticket exactly one status label: adds the new one, then removes
 * every other `klyro:<status>` label. A failure between the two leaves both,
 * which reads as the more advanced status with a problem flag, and such a
 * ticket is never started. Only labels change; the issue is never opened or
 * closed, and a closed issue only accepts `done`.
 *
 * Labels have no compare-and-swap, so `from` narrows a race but cannot close
 * it; the runner's claim adds its own lock (phase 4).
 */
export async function setTicketStatus(
  client: GitHubClient,
  ref: IssueRef,
  status: TicketStatus,
  options: SetStatusOptions = {},
): Promise<void> {
  const { data: issue } = await client.rest.issues.get({ owner: ref.owner, repo: ref.repo, issue_number: ref.number });
  if (issue.pull_request !== undefined) throw new StatusConflictError(`${formatIssueRef(ref)} is a pull request, not an issue`);
  const names = issue.labels.map((label) => (typeof label === "string" ? label : (label.name ?? "")));
  const closed = issue.state === "closed";
  if (closed && status !== "done") {
    throw new StatusConflictError(`${formatIssueRef(ref)} is closed; reopen it before setting it to ${status}`);
  }
  if (options.from !== undefined) {
    const current = readStatus(names, closed);
    if (!options.from.includes(current.status) || current.problem !== undefined) {
      throw new StatusConflictError(
        `${formatIssueRef(ref)} is ${current.status}${current.problem ? ` (${current.problem})` : ""}, not ${options.from.join(" or ")}`,
      );
    }
  }
  await ensureKlyroLabels(client, ref.owner, ref.repo);
  const target = statusLabel(status);
  if (!names.some((name) => name.toLowerCase() === target)) {
    await client.rest.issues.addLabels({ owner: ref.owner, repo: ref.repo, issue_number: ref.number, labels: [target] });
  }
  const others = STATUSES.map(statusLabel).filter((name) => name !== target);
  for (const name of names) {
    if (others.includes(name.toLowerCase())) await removeLabel(client, ref, name);
  }
}

export async function markTrack(client: GitHubClient, ref: IssueRef): Promise<void> {
  await ensureKlyroLabels(client, ref.owner, ref.repo);
  await client.rest.issues.addLabels({ owner: ref.owner, repo: ref.repo, issue_number: ref.number, labels: [TRACK_LABEL] });
}

export async function unmarkTrack(client: GitHubClient, ref: IssueRef): Promise<void> {
  await removeLabel(client, ref, TRACK_LABEL);
}

async function removeLabel(client: GitHubClient, ref: IssueRef, name: string): Promise<void> {
  try {
    await client.rest.issues.removeLabel({ owner: ref.owner, repo: ref.repo, issue_number: ref.number, name });
  } catch (error) {
    // 404: the label is already gone, which is the outcome we want.
    if ((error as { status?: number }).status !== 404) throw error;
  }
}

export interface IssueText {
  readonly title: string;
  readonly body: string;
  readonly closed: boolean;
  readonly labels: readonly string[];
}

/** Reads an issue's title, body and labels. */
export async function fetchIssueText(client: GitHubClient, ref: IssueRef): Promise<IssueText> {
  try {
    const { data } = await client.rest.issues.get({ owner: ref.owner, repo: ref.repo, issue_number: ref.number });
    if (data.pull_request !== undefined) throw new StatusConflictError(`${formatIssueRef(ref)} is a pull request, not an issue`);
    return {
      title: data.title,
      body: data.body ?? "",
      closed: data.state === "closed",
      labels: data.labels.map((label) => (typeof label === "string" ? label : (label.name ?? ""))),
    };
  } catch (error) {
    if ((error as { status?: number }).status === 404) throw new IssueNotFoundError(ref);
    throw error;
  }
}

export interface IssueBrief extends Omit<IssueText, "title"> {
  /**
   * Who last edited the issue body, or its author when nobody did; undefined
   * for a deleted account, or when GitHub's two records of the last edit
   * disagree. A brief counts as reviewed only when this is the owner, whose
   * token Klyro writes with.
   */
  readonly editor?: string;
  /** The login of the token Klyro reads with: the owner. */
  readonly viewer: string;
}

/**
 * GitHub's Issue has no `lastEditedBy`. `editor` is who made the last body
 * edit and `lastEditedAt` when (null when the body was never edited; a title
 * change moves neither). `userContentEdits` lists body edits newest first,
 * so `first: 1` is the last one; both must name the same editor.
 */
export const ISSUE_BRIEF_QUERY = `
query KlyroIssueBrief($owner: String!, $repo: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      body state
      ${LABEL_FIELDS}
      author { login }
      lastEditedAt
      editor { login }
      userContentEdits(first: 1) { nodes { editor { login } } }
    }
  }
}`;

/** Reads an issue's body, labels and last editor, and the owner's login, in one GraphQL request. */
export async function fetchIssueBrief(client: GitHubClient, ref: IssueRef): Promise<IssueBrief> {
  const data = await query<{
    viewer: { login: string };
    repository: {
      issue: {
        body: string;
        state: string;
        labels: GqlLabels | null;
        author: { login: string } | null;
        lastEditedAt: string | null;
        editor: { login: string } | null;
        userContentEdits: { nodes: Array<{ editor: { login: string } | null } | null> | null } | null;
      } | null;
    } | null;
  }>(client, ref, ISSUE_BRIEF_QUERY, { owner: ref.owner, repo: ref.repo, number: ref.number });
  const issue = data.repository?.issue;
  if (issue === null || issue === undefined) throw new IssueNotFoundError(ref);
  const editor = lastBodyEditor(issue);
  return {
    body: issue.body,
    closed: issue.state === "CLOSED",
    labels: labelNames(issue.labels),
    ...(editor !== undefined ? { editor } : {}),
    viewer: data.viewer.login,
  };
}

export function lastBodyEditor(issue: {
  author: { login: string } | null;
  lastEditedAt: string | null;
  editor: { login: string } | null;
  userContentEdits: { nodes: Array<{ editor: { login: string } | null } | null> | null } | null;
}): string | undefined {
  if (issue.lastEditedAt === null) return issue.author?.login;
  const editor = issue.editor?.login;
  const newest = issue.userContentEdits?.nodes?.[0]?.editor?.login;
  if (editor === undefined || newest === undefined || editor.toLowerCase() !== newest.toLowerCase()) return undefined;
  return editor;
}

export async function updateIssueBody(client: GitHubClient, ref: IssueRef, body: string): Promise<void> {
  await client.rest.issues.update({ owner: ref.owner, repo: ref.repo, issue_number: ref.number, body });
}

export async function commentOnIssue(client: GitHubClient, ref: IssueRef, body: string): Promise<void> {
  await client.rest.issues.createComment({ owner: ref.owner, repo: ref.repo, issue_number: ref.number, body });
}
