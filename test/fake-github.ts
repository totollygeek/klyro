/**
 * An in-memory GitHub that answers the GraphQL queries and label REST calls
 * Klyro makes, so tests exercise the real Octokit client end to end.
 */

export interface FakeIssue {
  owner: string;
  repo: string;
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  labels: string[];
  /** Sub-issues, in order, as `owner/repo#n`. */
  subIssues: string[];
  /** Blockers as `owner/repo#n`. */
  blockedBy: string[];
  /** Blockers GitHub counts but does not list, like ones in a repo the token cannot see. */
  hiddenBlockers: number;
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
      state: fields.state ?? "OPEN",
      labels: fields.labels ?? [],
      subIssues: fields.subIssues ?? [],
      blockedBy: fields.blockedBy ?? [],
      hiddenBlockers: fields.hiddenBlockers ?? 0,
    };
    this.issues.set(ref.toLowerCase(), issue);
    return issue;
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
    const operation = /query (\w+)/.exec(body.query)?.[1] ?? "unknown";
    this.requests.push({ method: "POST", path: "/graphql", operation });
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
    return json(200, { errors: [{ message: `fake: unknown operation ${operation}` }] });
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
    m = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/.exec(path);
    if (m && method === "GET") {
      const issue = this.issues.get(`${m[1]}/${m[2]}#${m[3]}`.toLowerCase());
      if (issue === undefined) return json(404, { message: "Not Found" });
      return json(200, { number: issue.number, state: issue.state.toLowerCase(), labels: issue.labels.map((name) => ({ name })) });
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
