import { join } from "node:path";
import { type Clock, systemClock } from "./clock.js";
import { loadConfig } from "./config.js";
import type { Runner } from "./exec.js";
import { createGitHubClient, type GitHubClientOptions } from "./github/client.js";
import { SearchCache } from "./github/search-cache.js";
import { resolveToken } from "./github/token.js";
import { Workspaces } from "./sessions/git.js";
import { SessionRegistry } from "./sessions/registry.js";
import { SessionService } from "./sessions/service.js";
import { Tmux } from "./sessions/tmux.js";
import type { Env, KlyroPaths } from "./paths.js";
import { TrackRegistry } from "./tracks/registry.js";
import { TrackService } from "./tracks/service.js";

export interface ContextDeps {
  readonly env: Env;
  readonly paths: KlyroPaths;
  readonly run: Runner;
  readonly clock?: Clock;
  /** Lets tests reach a fake GitHub. */
  readonly github?: Pick<GitHubClientOptions, "fetch" | "throttle">;
}

export function trackRegistry(paths: KlyroPaths): TrackRegistry {
  return new TrackRegistry(join(paths.configDir, "tracks.json"));
}

/** Builds the services a command needs, signed in to GitHub. */
export async function createTrackService(deps: ContextDeps): Promise<TrackService> {
  const clock = deps.clock ?? systemClock;
  await loadConfig(deps.paths.configFile); // fail early on a broken config
  const token = await resolveToken(deps.env, deps.run);
  const client = createGitHubClient({ token: token.token, ...deps.github });
  return new TrackService({
    client,
    registry: trackRegistry(deps.paths),
    // GraphQL reads have their own rate limit, separate from search's, so
    // they keep their own pause; they need no spacing.
    cache: new SearchCache({ dir: join(deps.paths.cacheDir, "graphql"), clock, spacingMs: 0 }),
    clock,
  });
}

/** Builds the session service. It needs no GitHub token: `gh` clones with its own sign-in. */
export async function createSessionService(deps: ContextDeps): Promise<SessionService> {
  const clock = deps.clock ?? systemClock;
  const { config } = await loadConfig(deps.paths.configFile);
  return new SessionService({
    tmux: new Tmux(deps.run, clock, deps.env),
    workspaces: new Workspaces(deps.run, deps.paths.stateDir),
    registry: new SessionRegistry(join(deps.paths.stateDir, "sessions.json")),
    config,
    stateDir: deps.paths.stateDir,
    clock,
  });
}
