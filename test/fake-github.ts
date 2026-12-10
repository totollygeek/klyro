/**
 * An in-memory GitHub that answers the GraphQL queries and label REST calls
 * Klyro makes, so tests exercise the real Octokit client end to end.
 */

export interface FakeIssue {
  owner: string;
  repo: string;
  number: number;
  title: string;
  body: string;
  comments: string[];
  state: "OPEN" | "CLOSED";
  labels: string[];
  /** Sub-issues, in order, as `owner/repo#n`. */
  subIssues: string[];
  /** Blockers as `owner/repo#n`. */
  blockedBy: string[];
  /** Blockers GitHub counts but does not list, like ones in a repo the token cannot see. */
  hiddenBlockers: number;
  author: string;
  /** Who last edited the body; null until someone does. Klyro's own writes edit it as the viewer. */
  lastEditedBy: string | null;
}

/** A pull request as the fake keeps it; `closes` lists the tickets it closes on merge. */
export interface FakePull {
  owner: string;
  repo: string;
  number: number;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  author: string;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  defaultBranch: string;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  mergeStateStatus: string;
  reviewDecision: string | null;
  /** Rollup state of the head commit; null when no checks reported. */
  checks: string | null;
  /** Each reviewer's newest verdict, with the commit it was given on. */
  reviews: Array<{ state: string; oid: string; by?: string; writer?: boolean }>;
  closes: string[];
  body: string;
  /**
   * "pass": the head always carries success klyro/security and klyro/review
   * statuses set by the owner, so tests about other rules pass the quality
   * gate. "none": only statuses set through the REST route count.
   */
  gate: "pass" | "none";
}

/** A commit status as set through `POST /repos/{owner}/{repo}/statuses/{sha}`. */
export interface FakeStatus {
  repo: string;
  sha: string;
  context: string;
  state: string;
  description?: string;
  creator: string;
}

export interface FakeRequest {
  readonly method: string;
  readonly path: string;
  readonly operation?: string;
}

export class FakeGitHub {
  readonly issues = new Map<string, FakeIssue>();
  /** Labels defined per repo, keyed `owner/repo`. */
  readonly repoLabels = new Map<string, Set<string>>();
  readonly requests: FakeRequest[] = [];
  readonly pulls: FakePull[] = [];
  /** Bodies of merge requests, so tests can check the method and head sha. */
  readonly merges: Array<Record<string, unknown>> = [];
  /** The login of the token the client reads with. */
  viewer = "owner";
  /** Commit statuses, oldest first. */
  readonly statuses: FakeStatus[] = [];
  /** The signed-in login, which sets statuses: the same token as `viewer`. */
  get login(): string {
    return this.viewer;
  }
  /** When set, every request answers with this rate-limit error. */
  rateLimitedUntilEpochSeconds: number | undefined;

  addIssue(ref: string, fields: Partial<Omit<FakeIssue, "owner" | "repo" | "number">> = {}): FakeIssue {
    const [owner = "", rest = ""] = ref.split("/");
    const [repo = "", num = ""] = rest.split("#");
    const issue: FakeIssue = {
      owner,
      repo,
      number: Number(num),
      title: fields.title ?? `Issue ${ref}`,
      body: fields.body ?? "",
      comments: fields.comments ?? [],
      state: fields.state ?? "OPEN",
      labels: fields.labels ?? [],
      subIssues: fields.subIssues ?? [],
      blockedBy: fields.blockedBy ?? [],
      hiddenBlockers: fields.hiddenBlockers ?? 0,
      author: fields.author ?? "owner",
      lastEditedBy: fields.lastEditedBy ?? null,
    };
    this.issues.set(ref.toLowerCase(), issue);
    return issue;
  }

  addPull(ref: string, fields: Partial<Omit<FakePull, "owner" | "repo" | "number">> = {}): FakePull {
    const [owner = "", rest = ""] = ref.split("/");
    const [repo = "", num = ""] = rest.split("#");
    const pull: FakePull = {
      owner,
      repo,
      number: Number(num),
      state: "OPEN",
      isDraft: false,
      author: "owner",
      headRefName: `klyro/${num}`,
      headRefOid: "a".repeat(40),
      baseRefName: "main",
      defaultBranch: "main",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      reviewDecision: "APPROVED",
      checks: "SUCCESS",
      reviews: [{ state: "APPROVED", oid: fields.headRefOid ?? "a".repeat(40) }],
      closes: [],
      body: "",
      gate: "pass",
      ...fields,
    };
    this.pulls.push(pull);
    return pull;
  }

  issue(ref: string): FakeIssue {
    const issue = this.issues.get(ref.toLowerCase());
    if (issue === undefined) throw new Error(`fake: no issue ${ref}`);
    return issue;
  }

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (this.rateLimitedUntilEpochSeconds !== undefined) {
      this.requests.push({ method, path: url.pathname });
      return json(403, { message: "API rate limit exceeded" }, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(this.rateLimitedUntilEpochSeconds),
      });
    }
    if (url.pathname === "/graphql") return this.graphql(body);
    this.requests.push({ method, path: decodeURIComponent(url.pathname) });
    return this.rest(method, decodeURIComponent(url.pathname), body);
  }) as typeof fetch;

  private graphql(body: { query: string; variables: Record<string, unknown> }): Response {
    const operation = /query (\w+)/.exec(body.query)?.[1] ?? (body.query.includes("viewer {") ? "viewer" : "unknown");
    this.requests.push({ method: "POST", path: "/graphql", operation });
    if (operation === "viewer") {
      return json(200, { data: { viewer: { login: this.login }, rateLimit: { remaining: 5000, limit: 5000, resetAt: "2026-12-10T13:00:00Z" } } });
    }
    const v = body.variables;
    const issue = this.issues.get(`${v.owner}/${v.repo}#${v.number}`.toLowerCase());
    if (operation === "KlyroTrack") {
      if (issue === undefined) return json(200, {
        data: { repository: { issue: null } },
        errors: [{ type: "NOT_FOUND", path: ["repository", "issue"], message: `Could not resolve to an Issue with the number of ${v.number}.` }],
      });
      const all = issue.subIssues.map((ref) => this.issue(ref));
      const page = all.slice(0, 100);
      const hasNextPage = all.length > 100;
      return json(200, {
        data: {
          repository: {
            issue: {
              ...this.issueFields(issue),
              subIssues: {
                pageInfo: { hasNextPage },
                nodes: page.map((sub) => this.ticketFields(sub)),
              },
            },
          },
        },
      });
    }
    if (operation === "KlyroIssueBrief") {
      // Answer only fields real GitHub has, so a wrong field fails here as it would live.
      const unknown = graphqlNames(body.query).filter((name) => !ISSUE_BRIEF_NAMES.has(name));
      if (unknown.length > 0) {
        return json(200, { errors: unknown.map((name) => ({ message: `Field '${name}' doesn't exist on type 'Issue'` })) });
      }
      if (issue === undefined) return json(200, {
        data: { viewer: { login: this.viewer }, repository: { issue: null } },
        errors: [{ type: "NOT_FOUND", path: ["repository", "issue"], message: `Could not resolve to an Issue with the number of ${v.number}.` }],
      });
      const edited = issue.lastEditedBy !== null;
      return json(200, {
        data: {
          viewer: { login: this.viewer },
          repository: {
            issue: {
              body: issue.body,
              state: issue.state,
              labels: { totalCount: issue.labels.length, nodes: issue.labels.map((name) => ({ name })) },
              author: { login: issue.author },
              lastEditedAt: edited ? "2026-12-10T10:00:00Z" : null,
              editor: edited ? { login: issue.lastEditedBy } : null,
              userContentEdits: { nodes: edited ? [{ editor: { login: issue.lastEditedBy } }, { editor: { login: issue.author } }] : [] },
            },
          },
        },
      });
    }
    if (operation === "KlyroTicket") {
      if (issue === undefined) return json(200, {
        data: { repository: { issue: null } },
        errors: [{ type: "NOT_FOUND", path: ["repository", "issue"], message: `Could not resolve to an Issue with the number of ${v.number}.` }],
      });
      const parent = [...this.issues.values()].find((p) =>
        p.subIssues.some((ref) => ref.toLowerCase() === `${issue.owner}/${issue.repo}#${issue.number}`.toLowerCase()),
      );
      return json(200, {
        data: {
          repository: {
            issue: {
              ...this.ticketFields(issue),
              parent: parent ? { number: parent.number, repository: { nameWithOwner: `${parent.owner}/${parent.repo}` } } : null,
            },
          },
        },
      });
    }
    if (operation === "KlyroLinkedPulls") {
      if (issue === undefined) return json(200, { data: { repository: { issue: null } } });
      const key = `${issue.owner}/${issue.repo}#${issue.number}`.toLowerCase();
      const nodes = this.pulls
        .filter((p) => p.closes.some((ref) => ref.toLowerCase() === key))
        .map((p) => ({
          number: p.number,
          url: `https://github.com/${p.owner}/${p.repo}/pull/${p.number}`,
          state: p.state,
          isDraft: p.isDraft,
          mergedAt: p.state === "MERGED" ? "2026-12-10T11:00:00Z" : null,
          headRefName: p.headRefName,
          headRefOid: p.headRefOid,
          baseRefName: p.baseRefName,
          mergeable: p.mergeable,
          mergeStateStatus: p.mergeStateStatus,
          reviewDecision: p.reviewDecision,
          author: { login: p.author },
          repository: { nameWithOwner: `${p.owner}/${p.repo}`, defaultBranchRef: { name: p.defaultBranch } },
          commits: {
            nodes: [
              {
                commit: {
                  oid: p.headRefOid,
                  statusCheckRollup: p.checks === null ? null : { state: p.checks },
                  status: { contexts: this.contextsOf(p) },
                },
              },
            ],
          },
          closingIssuesReferences: { totalCount: p.closes.length },
          latestOpinionatedReviews: {
            nodes: p.reviews
              // GitHub drops reviewers without write access when writersOnly is set.
              .filter((r) => r.writer !== false || !body.query.includes("writersOnly: true"))
              .map((r) => ({ state: r.state, author: { login: r.by ?? "reviewer" }, commit: { oid: r.oid } })),
          },
        }));
      return json(200, { data: { repository: { issue: { closedByPullRequestsReferences: { nodes } } } } });
    }
    return json(200, { errors: [{ message: `fake: unknown operation ${operation}` }] });
  }

  /** The newest status per context on the PR's head, as GitHub's `Commit.status.contexts` lists them. */
  private contextsOf(p: FakePull) {
    const all = [
      ...(p.gate === "pass"
        ? ["klyro/security", "klyro/review"].map((context) => ({ context, state: "SUCCESS", creator: this.login }))
        : []),
      ...this.statuses
        .filter((st) => st.repo.toLowerCase() === `${p.owner}/${p.repo}`.toLowerCase() && st.sha === p.headRefOid)
        .map((st) => ({ context: st.context, state: st.state.toUpperCase(), creator: st.creator })),
    ];
    const newest = new Map(all.map((c) => [c.context, c]));
    return [...newest.values()].map((c) => ({ context: c.context, state: c.state, creator: { login: c.creator } }));
  }

  private issueFields(issue: FakeIssue) {
    return {
      number: issue.number,
      title: issue.title,
      url: `https://github.com/${issue.owner}/${issue.repo}/issues/${issue.number}`,
      state: issue.state,
      labels: { totalCount: issue.labels.length, nodes: issue.labels.slice(0, 100).map((name) => ({ name })) },
    };
  }

  private ticketFields(issue: FakeIssue) {
    const blockers = issue.blockedBy.map((ref) => this.issue(ref));
    return {
      ...this.issueFields(issue),
      repository: { nameWithOwner: `${issue.owner}/${issue.repo}` },
      blockedBy: {
        totalCount: blockers.length,
        nodes: blockers.slice(0, 25).map((b) => ({
          number: b.number,
          state: b.state,
          repository: { nameWithOwner: `${b.owner}/${b.repo}` },
        })),
      },
      issueDependenciesSummary: { totalBlockedBy: blockers.length + issue.hiddenBlockers },
    };
  }

  private rest(method: string, path: string, body: Record<string, unknown> | undefined): Response {
    let m = /^\/repos\/([^/]+)\/([^/]+)\/labels$/.exec(path);
    if (m) {
      const labels = this.labelsOf(`${m[1]}/${m[2]}`);
      if (method === "GET") return json(200, [...labels].map((name) => ({ name })));
      if (method === "POST") {
        const name = String(body?.name);
        if (labels.has(name)) return json(422, { message: "Validation Failed", errors: [{ resource: "Label", code: "already_exists", field: "name" }] });
        labels.add(name);
        return json(201, { name });
      }
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/merge$/.exec(path);
    if (m && method === "PUT") {
      const pull = this.pulls.find((p) => `${p.owner}/${p.repo}#${p.number}`.toLowerCase() === `${m?.[1]}/${m?.[2]}#${m?.[3]}`.toLowerCase());
      if (pull === undefined) return json(404, { message: "Not Found" });
      this.merges.push({ pull: `${pull.owner}/${pull.repo}#${pull.number}`, ...body });
      if (body?.sha !== undefined && body.sha !== pull.headRefOid) return json(409, { message: "Head branch was modified. Review and try the merge again." });
      if (pull.state !== "OPEN") return json(405, { message: "Pull Request is not mergeable" });
      pull.state = "MERGED";
      return json(200, { merged: true, sha: "m".repeat(40) });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/statuses\/([0-9a-f]{40})$/.exec(path);
    if (m && method === "POST") {
      this.statuses.push({
        repo: `${m[1]}/${m[2]}`,
        sha: m[3] ?? "",
        context: String(body?.context),
        state: String(body?.state),
        ...(typeof body?.description === "string" ? { description: body.description } : {}),
        creator: this.login,
      });
      return json(201, { state: body?.state, context: body?.context });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(path);
    if (m && (method === "GET" || method === "PATCH")) {
      const pull = this.pulls.find((p) => `${p.owner}/${p.repo}#${p.number}`.toLowerCase() === `${m?.[1]}/${m?.[2]}#${m?.[3]}`.toLowerCase());
      if (pull === undefined) return json(404, { message: "Not Found" });
      if (method === "PATCH" && typeof body?.body === "string") pull.body = body.body;
      return json(200, { number: pull.number, body: pull.body, head: { sha: pull.headRefOid } });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/.exec(path);
    if (m && method === "PATCH") {
      const issue = this.issues.get(`${m[1]}/${m[2]}#${m[3]}`.toLowerCase());
      if (issue === undefined) return json(404, { message: "Not Found" });
      if (body?.state === "closed") issue.state = "CLOSED";
      if (typeof body?.body === "string") {
        issue.body = body.body;
        issue.lastEditedBy = this.viewer;
      }
      return json(200, { number: issue.number, state: issue.state.toLowerCase() });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/.exec(path);
    if (m && method === "GET") {
      const issue = this.issues.get(`${m[1]}/${m[2]}#${m[3]}`.toLowerCase());
      if (issue === undefined) return json(404, { message: "Not Found" });
      return json(200, {
        number: issue.number,
        title: issue.title,
        body: issue.body,
        state: issue.state.toLowerCase(),
        labels: issue.labels.map((name) => ({ name })),
      });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/comments$/.exec(path);
    if (m && method === "POST") {
      const issue = this.issues.get(`${m[1]}/${m[2]}#${m[3]}`.toLowerCase());
      if (issue === undefined) return json(404, { message: "Not Found" });
      issue.comments.push(String(body?.body));
      return json(201, { id: issue.comments.length });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/labels(?:\/(.+))?$/.exec(path);
    if (m) {
      const issue = this.issues.get(`${m[1]}/${m[2]}#${m[3]}`.toLowerCase());
      if (issue === undefined) return json(404, { message: "Not Found" });
      const asLabels = () => issue.labels.map((name) => ({ name }));
      if (method === "GET") return json(200, asLabels());
      if (method === "POST") {
        // Real GitHub creates a missing label here; the fake is stricter, so a
        // test fails if Klyro forgets to create its labels first.
        for (const name of (body?.labels as string[]) ?? []) {
          if (!this.labelsOf(`${issue.owner}/${issue.repo}`).has(name)) return json(422, { message: `label ${name} does not exist` });
          if (!issue.labels.includes(name)) issue.labels.push(name);
        }
        return json(200, asLabels());
      }
      if (method === "DELETE" && m[4] !== undefined) {
        const before = issue.labels.length;
        issue.labels = issue.labels.filter((name) => name !== m?.[4]);
        return issue.labels.length === before ? json(404, { message: "Label does not exist" }) : json(200, asLabels());
      }
    }
    return json(404, { message: `fake: no route ${method} ${path}` });
  }

  private labelsOf(repo: string): Set<string> {
    let labels = this.repoLabels.get(repo.toLowerCase());
    if (labels === undefined) {
      labels = new Set();
      this.repoLabels.set(repo.toLowerCase(), labels);
    }
    return labels;
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/**
 * The names a KlyroIssueBrief query may use: its variables and types, and
 * fields that exist on GitHub's Query, Repository, Issue, LabelConnection,
 * Label, Actor and UserContentEdit types (checked against GitHub's schema).
 */
const ISSUE_BRIEF_NAMES = new Set([
  "query", "KlyroIssueBrief", "owner", "repo", "number", "String", "Int", "name",
  "viewer", "login", "repository", "issue", "body", "state", "labels", "first", "totalCount", "nodes",
  "author", "lastEditedAt", "editor", "userContentEdits",
]);

/** Every name in a GraphQL document, minus `$`-variables and literal values. */
function graphqlNames(query: string): string[] {
  return [...query.replace(/\$\w+/g, "").matchAll(/[A-Za-z_]\w*/g)].map((m) => m[0]).filter((n) => !/^\d/.test(n));
}
