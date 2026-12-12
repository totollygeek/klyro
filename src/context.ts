import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Clock, systemClock } from "./clock.js";
import { type KlyroConfig, loadConfig } from "./config.js";
import { runBlindPick } from "./decisions/blind.js";
import { Inbox } from "./decisions/inbox.js";
import { EnrollmentStore, RemoteKeyStore } from "./decisions/remote-keys.js";
import { ServeRecordStore } from "./remote/serve.js";
import { PasskeyStore } from "./decisions/passkey.js";
import { DecisionStore } from "./decisions/store.js";
import type { Runner } from "./exec.js";
import { EventBus } from "./events/bus.js";
import { createGitHubClient, fetchViewer, type GitHubClient, type GitHubClientOptions } from "./github/client.js";
import { closeIssue, fetchLinkedPulls, fetchPullFiles, squashMerge } from "./github/pulls.js";
import { Clerk } from "./pipeline/clerk.js";
import { PipelineRunner } from "./pipeline/runner.js";
import { pluginDir } from "./plugin/hooks.js";
import { ClerkStateStore } from "./pipeline/state.js";
import { SearchCache } from "./github/search-cache.js";
import { resolveToken } from "./github/token.js";
import { Workspaces } from "./sessions/git.js";
import { SessionRegistry } from "./sessions/registry.js";
import { SessionService } from "./sessions/service.js";
import { type SandboxSupport, sandboxReadiness } from "./sessions/sandbox.js";
import { Tmux } from "./sessions/tmux.js";
import type { Env, KlyroPaths } from "./paths.js";
import { TrackRegistry } from "./tracks/registry.js";
import { TrackService } from "./tracks/service.js";
import { runDoctor } from "./doctor.js";
import { AwayMode, awayFile } from "./away.js";
import { detectPlatform, type Platform } from "./platform/index.js";
import { SettingsService } from "./settings.js";
import { promptsDir, rolesView } from "./roles.js";
import type { FeedChange, RolesView } from "./web/shared.js";
import { WebViews } from "./web/views.js";
import { SessionTerminals } from "./web/terminal.js";
import { UPDATE_FILES, UpdatesService, updateDir } from "./updates.js";
import { reportsDir } from "./scorecard.js";
import { triageResumedFile, triageRunsFile } from "./triage-cost.js";
import { frictionFile } from "./friction.js";
import { CLONE_ROOT } from "./root.js";
import { cleanEndedSession, Janitor } from "./janitor/janitor.js";

/** The state files (`stateDir`) and the track list (`configDir`) this module opens its stores on, so the live feed watches the same paths. */
export const klyroFiles = {
  sessions: (stateDir: string) => join(stateDir, "sessions.json"),
  clerk: (stateDir: string) => join(stateDir, "clerk.json"),
  passkey: (stateDir: string) => join(stateDir, "passkey.json"),
  remoteKeys: (stateDir: string) => join(stateDir, "remote-keys.json"),
  remoteServe: (stateDir: string) => join(stateDir, "remote-serve.json"),
  tracks: (configDir: string) => join(configDir, "tracks.json"),
} as const;

export interface ContextDeps {
  readonly env: Env;
  readonly paths: KlyroPaths;
  readonly run: Runner;
  readonly clock?: Clock;
  /** The clone Klyro runs from; tests pass a temporary one. */
  readonly root?: string;
  /** Klyro's plugin folder; tests pass their own. */
  readonly pluginDir?: string;
  /** Lets tests reach a fake GitHub. */
  readonly github?: Pick<GitHubClientOptions, "fetch" | "throttle">;
  /** Whether the owner types in a terminal; tests stand in for it. */
  readonly isTerminal?: () => boolean;
}

/** The sessions Klyro started, `<state>/sessions.json`. */
export function sessionRegistry(paths: KlyroPaths): SessionRegistry {
  return new SessionRegistry(klyroFiles.sessions(paths.stateDir));
}

/** The web terminal: sessions' screens and their WebSocket, for the registry's sessions only. */
export function sessionTerminals(deps: ContextDeps, log?: (line: string) => void): SessionTerminals {
  return new SessionTerminals({ registry: sessionRegistry(deps.paths), run: deps.run, env: deps.env, clock: deps.clock ?? systemClock, ...(log !== undefined ? { log } : {}) });
}

export function trackRegistry(paths: KlyroPaths): TrackRegistry {
  return new TrackRegistry(klyroFiles.tracks(paths.configDir));
}

/** Away mode, read from the state directory and the config. */
export function awayMode(deps: Pick<ContextDeps, "paths" | "clock">): AwayMode {
  return new AwayMode({
    stateDir: deps.paths.stateDir,
    clock: deps.clock ?? systemClock,
    config: async () => (await loadConfig(deps.paths.configFile)).config,
  });
}

/** Changes settings and switches, with a lock and a line in settings.log. */
export function settingsService(deps: Pick<ContextDeps, "paths" | "clock" | "pluginDir">): SettingsService {
  return new SettingsService({
    configFile: deps.paths.configFile,
    registry: trackRegistry(deps.paths),
    logFile: join(deps.paths.stateDir, "settings.log"),
    clock: deps.clock ?? systemClock,
    configDir: deps.paths.configDir,
    pluginDir: deps.pluginDir ?? pluginDir(),
  });
}

/** The Roles section of the Settings view: each role's parameters and prompts, read fresh each time. */
export function rolesSource(deps: Pick<ContextDeps, "paths" | "pluginDir">, passkeys: PasskeyStore): { view(): Promise<RolesView> } {
  return {
    view: async () =>
      rolesView({
        pluginDir: deps.pluginDir ?? pluginDir(),
        configDir: deps.paths.configDir,
        config: (await loadConfig(deps.paths.configFile)).config,
        passkey: (await passkeys.read()) !== undefined,
      }),
  };
}

/** What the web app's Updates view reads and does, for the clone Klyro runs from. */
export function updatesService(deps: ContextDeps): UpdatesService {
  return new UpdatesService({
    root: deps.root ?? CLONE_ROOT,
    stateDir: deps.paths.stateDir,
    run: deps.run,
    node: process.execPath,
    launch: (argv, options) => detectPlatform({ platform: process.platform, run: deps.run, paths: deps.paths, env: deps.env }).detach(argv, options),
  });
}

/**
 * The files the live feed watches for the views whose data has no event of
 * its own (SPEC "Live updates"). One stat per path while a client listens.
 * A folder (prompts/, reports/) is one stat because Klyro writes each file in
 * it by renaming a temporary file into place (writeFileAtomic), which moves
 * the folder's change time; an edit in place would not.
 */
export function feedWatch(deps: ContextDeps): Array<{ readonly what: FeedChange; readonly paths: readonly string[] }> {
  const { configDir, configFile, stateDir } = deps.paths;
  const update = updateDir(stateDir);
  return [
    // The track list and its switches apart from the clerk's state, which each clerk run rewrites: Settings shows only the former.
    // Each path comes from the helper its writer uses, so a renamed file is watched under its new name.
    { what: "switches", paths: [klyroFiles.tracks(configDir)] },
    { what: "tracks", paths: [klyroFiles.clerk(stateDir)] },
    { what: "sessions", paths: [klyroFiles.sessions(stateDir)] },
    { what: "config", paths: [configFile, promptsDir(configDir), klyroFiles.passkey(stateDir), klyroFiles.remoteKeys(stateDir), klyroFiles.remoteServe(stateDir)] },
    { what: "away", paths: [awayFile(stateDir)] },
    // Not update.log: a run adds to it all the time, and the Updates page reads it on its own timer while one runs.
    { what: "updates", paths: [join(update, UPDATE_FILES.status), join(update, UPDATE_FILES.requested), join(deps.root ?? CLONE_ROOT, ".git", "FETCH_HEAD")] },
    { what: "improve", paths: [frictionFile(stateDir), triageRunsFile(stateDir), triageResumedFile(stateDir), reportsDir(stateDir)] },
  ];
}

/** What the web app's Now, Shipped and Settings views read. GitHub is signed in to on first use. */
export function createWebViews(deps: ContextDeps, store: DecisionStore): WebViews {
  let tracks: Promise<TrackService> | undefined;
  let sessions: Promise<SessionService> | undefined;
  return new WebViews({
    registry: trackRegistry(deps.paths),
    tracks: () => {
      tracks ??= signIn(deps).then((client) => trackServiceFor(deps, client));
      // A failed sign-in is tried again on the next view.
      return tracks.catch((error: unknown) => {
        tracks = undefined;
        throw error;
      });
    },
    sessions: () => {
      sessions ??= createSessionService(deps);
      return sessions.catch((error: unknown) => {
        sessions = undefined;
        throw error;
      });
    },
    store,
    events: eventBus(deps),
    doctor: () => runDoctor({ env: deps.env, paths: deps.paths, run: deps.run, platform: process.platform, nodeVersion: process.version }),
    config: async () => (await loadConfig(deps.paths.configFile)).config,
    settings: settingsService(deps),
    clock: deps.clock ?? systemClock,
    escalations: async () => Object.values((await new ClerkStateStore(klyroFiles.clerk(deps.paths.stateDir)).read()).escalated),
  });
}

/** Builds the services a command needs, signed in to GitHub. */
export async function createTrackService(deps: ContextDeps): Promise<TrackService> {
  await loadConfig(deps.paths.configFile); // fail early on a broken config
  return trackServiceFor(deps, await signIn(deps));
}

/** A GitHub client signed in with the owner's token. */
export async function signIn(deps: ContextDeps): Promise<GitHubClient> {
  const token = await resolveToken(deps.env, deps.run);
  return createGitHubClient({ token: token.token, ...deps.github });
}

function trackServiceFor(deps: ContextDeps, client: GitHubClient): TrackService {
  const clock = deps.clock ?? systemClock;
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
  let support: Promise<SandboxSupport> | undefined;
  return new SessionService({
    tmux: new Tmux(deps.run, clock, deps.env),
    workspaces: new Workspaces(deps.run, deps.paths.stateDir),
    registry: sessionRegistry(deps.paths),
    config,
    stateDir: deps.paths.stateDir,
    clock,
    pluginDir: deps.pluginDir ?? pluginDir(),
    node: process.execPath,
    roles: { configDir: deps.paths.configDir, bin: fileURLToPath(new URL("./bin.js", import.meta.url)) },
    ...withKeepAwake(deps),
    ended: (record, options) => cleanEndedSession({ run: deps.run, stateDir: deps.paths.stateDir, config: config.janitor, clock }, record, options),
    sandbox: {
      configDir: deps.paths.configDir,
      // Probed once, when the first worker starts: the OS sandbox and Claude Code's version.
      support: () => (support ??= sandboxReadiness(process.platform, deps.run, config.sessions.claude)),
    },
  });
}

/**
 * The platform's keep-awake wrapper. Where it may not work here, it is probed
 * when the first session starts, not before: a runner that starts nothing
 * never pays for it.
 */
function withKeepAwake(deps: ContextDeps): { keepAwake?: (argv: readonly string[]) => Promise<string[]> } {
  let platform: Platform;
  try {
    platform = detectPlatform({ platform: process.platform, run: deps.run, paths: deps.paths, env: deps.env });
  } catch {
    return {};
  }
  let works: Promise<boolean> | undefined;
  return {
    keepAwake: async (argv) => {
      works ??= platform.keepAwake.available?.().catch(() => false) ?? Promise.resolve(true);
      return (await works) ? platform.keepAwake.wrap(argv) : [...argv];
    },
  };
}

/** The decision inbox, with its store, passkey, events and blind pick. */
export async function createInbox(deps: ContextDeps): Promise<{ inbox: Inbox; passkeys: PasskeyStore; remoteKeys: RemoteKeyStore; config: KlyroConfig }> {
  const clock = deps.clock ?? systemClock;
  const { config } = await loadConfig(deps.paths.configFile);
  const passkeys = new PasskeyStore(klyroFiles.passkey(deps.paths.stateDir));
  const remoteKeys = remoteKeyStore(deps);
  const inbox = new Inbox({
    store: new DecisionStore({ dir: join(deps.paths.stateDir, "decisions"), clock }),
    passkeys,
    remoteKeys,
    registry: trackRegistry(deps.paths),
    events: eventBus(deps),
    blindPick: (decision) =>
      runBlindPick(decision, { run: deps.run, env: deps.env, claude: config.sessions.claude, model: config.inbox.blindPickModel }),
    url: inboxUrl(config),
    now: () => clock.now(),
  });
  return { inbox, passkeys, remoteKeys, config };
}

/** Passkeys registered from the owner's other devices over Tailscale. */
export function remoteKeyStore(deps: Pick<ContextDeps, "paths" | "clock">): RemoteKeyStore {
  return new RemoteKeyStore(klyroFiles.remoteKeys(deps.paths.stateDir), deps.clock ?? systemClock);
}

/** One-time codes from `klyro remote enroll`. */
export function enrollmentStore(deps: Pick<ContextDeps, "paths" | "clock">): EnrollmentStore {
  return new EnrollmentStore(join(deps.paths.stateDir, "remote-enroll.json"), deps.clock ?? systemClock);
}

/** What `klyro remote setup` added to `tailscale serve`. */
export function serveRecordStore(deps: Pick<ContextDeps, "paths">): ServeRecordStore {
  return new ServeRecordStore(klyroFiles.remoteServe(deps.paths.stateDir));
}

export function inboxUrl(config: KlyroConfig): string {
  return `http://localhost:${config.inbox.port}/decisions`;
}

export function decisionStore(deps: Pick<ContextDeps, "paths" | "clock">): DecisionStore {
  return new DecisionStore({ dir: join(deps.paths.stateDir, "decisions"), clock: deps.clock ?? systemClock });
}

export function eventBus(deps: Pick<ContextDeps, "paths" | "clock">): EventBus {
  return new EventBus({ dir: join(deps.paths.stateDir, "events"), clock: deps.clock ?? systemClock });
}

/** The runner, signed in to GitHub, with sessions and events. */
export async function createRunner(deps: ContextDeps): Promise<PipelineRunner> {
  const clock = deps.clock ?? systemClock;
  const { config } = await loadConfig(deps.paths.configFile);
  return new PipelineRunner({
    tracks: trackServiceFor(deps, await signIn(deps)),
    registry: trackRegistry(deps.paths),
    sessions: await createSessionService(deps),
    events: eventBus(deps),
    config,
    stateDir: deps.paths.stateDir,
    clock,
  });
}

export async function createClerk(deps: ContextDeps, options: { dryRun?: boolean } = {}): Promise<Clerk> {
  const clock = deps.clock ?? systemClock;
  await loadConfig(deps.paths.configFile);
  const client = await signIn(deps);
  let login: string | undefined;
  return new Clerk({
    tracks: trackServiceFor(deps, client),
    registry: trackRegistry(deps.paths),
    sessions: await createSessionService(deps),
    events: eventBus(deps),
    pulls: {
      linked: (ticket) => fetchLinkedPulls(client, ticket),
      merge: (pull, sha) => squashMerge(client, pull, sha),
      closeIssue: (ref) => closeIssue(client, ref),
      files: (pull) => fetchPullFiles(client, pull),
      viewer: async () => (login ??= (await fetchViewer(client)).login),
    },
    state: new ClerkStateStore(klyroFiles.clerk(deps.paths.stateDir)),
    inbox: (await createInbox(deps)).inbox,
    stateDir: deps.paths.stateDir,
    clock,
    ...(options.dryRun ? { dryRun: true } : {}),
  });
}

/** The janitor, with the sessions and the clerk's last read of the tickets; it needs no GitHub sign-in. */
export async function createJanitor(deps: ContextDeps): Promise<{ janitor: Janitor; config: KlyroConfig }> {
  const clock = deps.clock ?? systemClock;
  const { config } = await loadConfig(deps.paths.configFile);
  const janitor = new Janitor({
    run: deps.run,
    stateDir: deps.paths.stateDir,
    clock,
    config: config.janitor,
    sessions: await createSessionService(deps),
    registry: sessionRegistry(deps.paths),
    clerkState: () => new ClerkStateStore(klyroFiles.clerk(deps.paths.stateDir)).read(),
    events: eventBus(deps),
  });
  return { janitor, config };
}
