import { Octokit } from "octokit";

export interface GitHubClientOptions {
  readonly token: string;
  readonly userAgent?: string;
  /** Replaces global fetch; tests pass a fake. */
  readonly fetch?: typeof fetch;
  /** Longest wait, in seconds, that a rate-limited request may sleep before its one retry. */
  readonly maxRetryAfterSeconds?: number;
  readonly onWarn?: (message: string) => void;
  /**
   * Throttling on by default. Its limiter is shared by every client in the
   * process and spaces writes (GraphQL included) about a second apart, so
   * tests turn it off.
   */
  readonly throttle?: boolean;
}

export type GitHubClient = Octokit;

/**
 * Builds the one Octokit client Klyro uses. Throttling and retries come from
 * the plugins bundled in `octokit`. A rate-limited request is retried once,
 * and only when GitHub asks for a short wait; otherwise the error reaches the
 * caller, where the search cache serves the last good answer.
 */
export function createGitHubClient(options: GitHubClientOptions): GitHubClient {
  const maxWait = options.maxRetryAfterSeconds ?? 60;
  const warn = options.onWarn ?? ((message: string) => process.stderr.write(`${message}\n`));
  const shouldRetry = (kind: string) => (retryAfter: number, request: { method: string; url: string; request: { retryCount: number } }) => {
    const retry = request.request.retryCount === 0 && retryAfter <= maxWait;
    warn(`GitHub ${kind} on ${request.method} ${request.url}; ${retry ? `retrying in ${retryAfter}s` : "not retrying"}`);
    return retry;
  };
  return new Octokit({
    auth: options.token,
    userAgent: options.userAgent ?? "klyro",
    ...(options.fetch ? { request: { fetch: options.fetch } } : {}),
    log: { debug: () => {}, info: () => {}, warn, error: warn },
    throttle: {
      enabled: options.throttle ?? true,
      onRateLimit: shouldRetry("rate limit"),
      onSecondaryRateLimit: shouldRetry("secondary rate limit"),
    },
    // The plugin's defaults plus 429, which the throttling handlers own.
    retry: { doNotRetry: [400, 401, 403, 404, 410, 422, 429, 451] },
  });
}

export interface ViewerInfo {
  readonly login: string;
  readonly rateLimit: { readonly remaining: number; readonly limit: number; readonly resetAt: string };
}

export async function fetchViewer(client: GitHubClient): Promise<ViewerInfo> {
  const data = await client.graphql<{ viewer: { login: string }; rateLimit: ViewerInfo["rateLimit"] }>(
    "query { viewer { login } rateLimit { remaining limit resetAt } }",
  );
  return { login: data.viewer.login, rateLimit: data.rateLimit };
}
