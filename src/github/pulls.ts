import { formatIssueRef, type IssueRef, refFromNameWithOwner } from "../tickets/ref.js";
import type { GitHubClient } from "./client.js";
import type { PullFile } from "../pipeline/dependencies.js";

/** GitHub's combined state of every check run and commit status on a commit. */
export type ChecksState = "success" | "pending" | "failure" | "none";

/** GitHub's `mergeStateStatus`, lowercased. */
export type MergeState = "behind" | "blocked" | "clean" | "dirty" | "draft" | "has_hooks" | "unknown" | "unstable";

export type ReviewDecision = "approved" | "changes_requested" | "review_required" | "none";

/** A commit status on the head commit, as its newest report per context. */
export interface CommitStatus {
  readonly context: string;
  readonly state: "success" | "pending" | "failure" | "error";
  /** GitHub login of whoever set it; Klyro trusts its own statuses only when the owner's login set them. */
  readonly creator: string;
}

/** A pull request that closes a ticket when it merges. */
export interface LinkedPull {
  readonly ref: IssueRef;
  readonly url: string;
  readonly state: "open" | "closed" | "merged";
  readonly draft: boolean;
  readonly headSha: string;
  readonly headRef: string;
  readonly checks: ChecksState;
  readonly mergeState: MergeState;
  readonly reviewDecision: ReviewDecision;
  /**
   * A reviewer with write access, other than the author, approved the head
   * commit, and no such reviewer's newest verdict asks for changes.
   */
  readonly approvedAtHead: boolean;
  /** How many issues this PR closes on merge. */
  readonly closesCount: number;
  readonly mergedAt?: string;
  /** GitHub login of the PR's author. */
  readonly author: string;
  readonly baseRef: string;
  /** The repo's default branch; Klyro merges only PRs into it. */
  readonly defaultBranch: string;
  /** GitHub's `mergeable`: false only when it found conflicts. */
  readonly conflicting: boolean;
  /** Commit statuses on the head commit; empty when the head has none. */
  readonly statuses: readonly CommitStatus[];
}

const PULLS_PER_TICKET = 10;

const LINKED_PULLS_QUERY = `
query KlyroLinkedPulls($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      closedByPullRequestsReferences(first: ${PULLS_PER_TICKET}, includeClosedPrs: true) {
        nodes {
          number url state isDraft mergedAt headRefName headRefOid baseRefName mergeable mergeStateStatus reviewDecision
          author { login }
          repository { nameWithOwner defaultBranchRef { name } }
          commits(last: 1) { nodes { commit { oid statusCheckRollup { state } status { contexts { context state creator { login } } } } } }
          closingIssuesReferences(first: 1) { totalCount }
          latestOpinionatedReviews(first: 100, writersOnly: true) { nodes { state author { login } commit { oid } } }
        }
      }
    }
  }
}`;

interface GqlPull {
  number: number;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  mergedAt: string | null;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  mergeable: string;
  mergeStateStatus: string;
  reviewDecision: string | null;
  author: { login: string } | null;
  repository: { nameWithOwner: string; defaultBranchRef: { name: string } | null };
  commits: {
    nodes: Array<{
      commit: {
        oid: string;
        statusCheckRollup: { state: string } | null;
        status?: { contexts: Array<{ context: string; state: string; creator: { login: string } | null }> } | null;
      };
    } | null> | null;
  };
  closingIssuesReferences: { totalCount: number } | null;
  latestOpinionatedReviews: {
    nodes: Array<{ state: string; author: { login: string } | null; commit: { oid: string } | null } | null> | null;
  } | null;
}

/** Every pull request that closes `ticket` on merge, open ones first. */
export async function fetchLinkedPulls(client: GitHubClient, ticket: IssueRef): Promise<LinkedPull[]> {
  const data = await client.graphql<{
    repository: { issue: { closedByPullRequestsReferences: { nodes: Array<GqlPull | null> | null } } | null } | null;
  }>(LINKED_PULLS_QUERY, { owner: ticket.owner, repo: ticket.repo, number: ticket.number });
  const nodes = data.repository?.issue?.closedByPullRequestsReferences.nodes ?? [];
  const order = { open: 0, merged: 1, closed: 2 } as const;
  return nodes
    .filter((n): n is GqlPull => n !== null)
    .map(toPull)
    .sort((a, b) => order[a.state] - order[b.state] || b.ref.number - a.ref.number);
}

function toPull(node: GqlPull): LinkedPull {
  const head = node.commits.nodes?.at(-1)?.commit;
  const author = node.author?.login ?? "";
  // Only reviewers with write access count (writersOnly), and never the author.
  const reviews = (node.latestOpinionatedReviews?.nodes ?? []).filter(
    (r) => r !== null && r.author !== null && r.author.login.toLowerCase() !== author.toLowerCase(),
  );
  return {
    ref: refFromNameWithOwner(node.repository.nameWithOwner, node.number),
    url: node.url,
    state: node.state === "MERGED" ? "merged" : node.state === "CLOSED" ? "closed" : "open",
    draft: node.isDraft,
    headSha: node.headRefOid,
    headRef: node.headRefName,
    // Checks on another commit than the head say nothing about the head.
    checks: head?.oid === node.headRefOid ? checksState(head.statusCheckRollup?.state) : "pending",
    mergeState: oneOf(MERGE_STATES, node.mergeStateStatus.toLowerCase(), "unknown"),
    reviewDecision: oneOf(REVIEW_DECISIONS, node.reviewDecision?.toLowerCase(), "none"),
    approvedAtHead:
      reviews.some((r) => r?.state === "APPROVED" && r.commit?.oid === node.headRefOid) &&
      !reviews.some((r) => r?.state === "CHANGES_REQUESTED"),
    ...(node.mergedAt !== null ? { mergedAt: node.mergedAt } : {}),
    author,
    closesCount: node.closingIssuesReferences?.totalCount ?? 0,
    baseRef: node.baseRefName,
    defaultBranch: node.repository.defaultBranchRef?.name ?? "",
    conflicting: node.mergeable === "CONFLICTING",
    // Statuses on another commit than the head say nothing about the head.
    statuses:
      head?.oid === node.headRefOid
        ? (head.status?.contexts ?? []).map((c) => ({
            context: c.context,
            state: oneOf(STATUS_STATES, c.state.toLowerCase(), "pending"),
            creator: c.creator?.login ?? "",
          }))
        : [],
  };
}

const STATUS_STATES: ReadonlyArray<CommitStatus["state"]> = ["success", "pending", "failure", "error"];

const MERGE_STATES: readonly MergeState[] = ["behind", "blocked", "clean", "dirty", "draft", "has_hooks", "unknown", "unstable"];
const REVIEW_DECISIONS: readonly ReviewDecision[] = ["approved", "changes_requested", "review_required", "none"];

/** A value GitHub may extend later reads as `fallback` until Klyro knows it. */
function oneOf<T extends string>(known: readonly T[], value: string | undefined, fallback: T): T {
  return (known as readonly string[]).includes(value ?? "") ? (value as T) : fallback;
}

function checksState(state: string | undefined): ChecksState {
  switch (state) {
    case "SUCCESS":
      return "success";
    case "FAILURE":
    case "ERROR":
      return "failure";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    default:
      return "none";
  }
}

export class MergeError extends Error {
  constructor(
    readonly pull: IssueRef,
    readonly status: number | undefined,
    detail: string,
  ) {
    super(`${formatIssueRef(pull)}: ${detail}`);
    this.name = "MergeError";
  }
}

/**
 * Squash-merges a PR, but only while its head is still `headSha`: a push
 * after the clerk looked makes GitHub refuse, so nothing unchecked merges.
 */
export async function squashMerge(client: GitHubClient, pull: IssueRef, headSha: string): Promise<void> {
  try {
    await client.rest.pulls.merge({
      owner: pull.owner,
      repo: pull.repo,
      pull_number: pull.number,
      merge_method: "squash",
      sha: headSha,
    });
  } catch (error) {
    const e = error as { status?: number; message?: string };
    throw new MergeError(pull, e.status, e.message ?? String(error));
  }
}

/** A PR's changed files with their patches (GitHub returns at most 3000 files). */
export async function fetchPullFiles(client: GitHubClient, pull: IssueRef): Promise<PullFile[]> {
  const files = await client.paginate(client.rest.pulls.listFiles, { owner: pull.owner, repo: pull.repo, pull_number: pull.number, per_page: 100 });
  return files.map((f) => ({ filename: f.filename, status: f.status, ...(f.patch !== undefined ? { patch: f.patch } : {}) }));
}

/** Closes a ticket as completed, for a PR that merged without closing it. */
export async function closeIssue(client: GitHubClient, ref: IssueRef): Promise<void> {
  await client.rest.issues.update({
    owner: ref.owner,
    repo: ref.repo,
    issue_number: ref.number,
    state: "closed",
    state_reason: "completed",
  });
}

/** Sets a commit status. GitHub keeps every report; the newest per context counts. */
export async function setCommitStatus(
  client: GitHubClient,
  repo: Pick<IssueRef, "owner" | "repo">,
  sha: string,
  status: { context: string; state: "success" | "failure" | "pending"; description: string; targetUrl?: string },
): Promise<void> {
  await client.rest.repos.createCommitStatus({
    owner: repo.owner,
    repo: repo.repo,
    sha,
    context: status.context,
    state: status.state,
    // GitHub refuses a description over 140 characters.
    description: status.description.length > 140 ? `${status.description.slice(0, 139)}…` : status.description,
    ...(status.targetUrl !== undefined ? { target_url: status.targetUrl } : {}),
  });
}

/** A pull request's body and head, read fresh. */
export async function readPull(client: GitHubClient, pull: IssueRef): Promise<{ body: string; headSha: string }> {
  const { data } = await client.rest.pulls.get({ owner: pull.owner, repo: pull.repo, pull_number: pull.number });
  return { body: data.body ?? "", headSha: data.head.sha };
}

export async function setPullBody(client: GitHubClient, pull: IssueRef, body: string): Promise<void> {
  await client.rest.pulls.update({ owner: pull.owner, repo: pull.repo, pull_number: pull.number, body });
}
