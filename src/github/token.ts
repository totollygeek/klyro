import type { Runner } from "../exec.js";
import type { Env } from "../paths.js";

export type TokenSource = "GITHUB_TOKEN" | "GH_TOKEN" | "gh auth token";

export interface ResolvedToken {
  readonly token: string;
  readonly source: TokenSource;
}

export class NoTokenError extends Error {
  constructor() {
    super("No GitHub token: set GITHUB_TOKEN, or sign in with `gh auth login`.");
    this.name = "NoTokenError";
  }
}

/**
 * Finds a GitHub token: GITHUB_TOKEN, then GH_TOKEN, then the GitHub CLI's
 * stored login. The token itself is never logged or printed; callers show
 * only its source.
 */
export async function resolveToken(env: Env, run: Runner): Promise<ResolvedToken> {
  for (const name of ["GITHUB_TOKEN", "GH_TOKEN"] as const) {
    const value = env[name]?.trim();
    if (value) return { token: value, source: name };
  }
  const result = await run("gh", ["auth", "token"], { timeoutMs: 10_000 });
  const token = result.stdout.trim();
  if (result.code === 0 && token !== "") return { token, source: "gh auth token" };
  throw new NoTokenError();
}
