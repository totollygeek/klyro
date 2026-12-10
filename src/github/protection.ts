import type { GitHubClient } from "./client.js";

/** What guards a repo's default branch: classic branch protection and rulesets together. */
export interface BranchProtection {
  readonly repo: string;
  readonly branch: string;
  /** A pull request is required before anything reaches the branch. */
  readonly requiresPullRequest: boolean;
  /** The most approvals any rule requires. */
  readonly approvals: number;
  /** How many status checks must pass. */
  readonly statusChecks: number;
  /** Set when classic protection could not be read (it needs admin access); rulesets were still read. */
  readonly classicUnreadable?: string;
}

/** The gaps against Klyro's bar: a PR, at least one approval, and at least one required check. */
export function protectionGaps(p: BranchProtection): string[] {
  const gaps: string[] = [];
  if (!p.requiresPullRequest) gaps.push("no rule requires a pull request");
  else if (p.approvals < 1) gaps.push("pull requests need no approval");
  if (p.statusChecks < 1) gaps.push("no status check is required");
  return gaps;
}

interface Rule {
  readonly type?: string;
  readonly parameters?: { readonly required_approving_review_count?: number; readonly required_status_checks?: readonly unknown[] };
}

interface ClassicProtection {
  readonly required_pull_request_reviews?: { readonly required_approving_review_count?: number } | null;
  readonly required_status_checks?: { readonly contexts?: readonly string[]; readonly checks?: readonly unknown[] } | null;
}

/**
 * Reads how the default branch of `owner/repo` is protected. Rulesets are
 * readable with read access; classic protection needs admin, so a 403 there
 * is recorded and the rulesets alone decide.
 */
export async function readBranchProtection(client: GitHubClient, owner: string, repo: string): Promise<BranchProtection> {
  const { data: info } = await client.rest.repos.get({ owner, repo });
  const branch = info.default_branch;
  const { data: rules } = (await client.request("GET /repos/{owner}/{repo}/rules/branches/{branch}", { owner, repo, branch, per_page: 100 })) as {
    data: Rule[];
  };
  let classic: ClassicProtection | undefined;
  let classicUnreadable: string | undefined;
  try {
    classic = (await client.request("GET /repos/{owner}/{repo}/branches/{branch}/protection", { owner, repo, branch })).data as ClassicProtection;
  } catch (error) {
    const status = (error as { status?: number }).status;
    // 404: the branch has no classic protection.
    if (status !== 404) classicUnreadable = status === 403 ? "classic protection needs admin access to read" : (error as Error).message;
  }
  let requiresPullRequest = classic?.required_pull_request_reviews != null;
  let approvals = classic?.required_pull_request_reviews?.required_approving_review_count ?? 0;
  let statusChecks = (classic?.required_status_checks?.checks?.length ?? 0) || (classic?.required_status_checks?.contexts?.length ?? 0);
  for (const rule of rules) {
    if (rule.type === "pull_request") {
      requiresPullRequest = true;
      approvals = Math.max(approvals, rule.parameters?.required_approving_review_count ?? 0);
    }
    if (rule.type === "required_status_checks") statusChecks = Math.max(statusChecks, rule.parameters?.required_status_checks?.length ?? 0);
  }
  return {
    repo: `${owner}/${repo}`,
    branch,
    requiresPullRequest,
    approvals,
    statusChecks,
    ...(classicUnreadable !== undefined ? { classicUnreadable } : {}),
  };
}
