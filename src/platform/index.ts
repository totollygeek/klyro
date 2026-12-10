import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import type { Runner } from "../exec.js";
import type { Env, KlyroPaths } from "../paths.js";
import { createLaunchdScheduler } from "./launchd.js";
import { createSystemdScheduler } from "./systemd.js";
import { type Platform, UnsupportedPlatformError } from "./types.js";

export * from "./types.js";

export interface PlatformDeps {
  readonly platform: NodeJS.Platform;
  readonly run: Runner;
  readonly paths: KlyroPaths;
  readonly home?: string;
  readonly uid?: number;
  /** The installing shell's environment; systemd's own is asked for where it matters. */
  readonly env?: Env;
}

/** Holds a sleep and idle lock while the command runs; the command's exit code is passed on. */
const INHIBIT = ["systemd-inhibit", "--what=idle:sleep", "--who=klyro", "--why=a Klyro session is working", "--mode=block"] as const;

/** Picks the platform adapter. All OS-specific calls go through it. */
export function detectPlatform(deps: PlatformDeps): Platform {
  const home = deps.home ?? homedir();
  if (deps.platform === "darwin") {
    return {
      name: "macos",
      scheduler: createLaunchdScheduler({
        run: deps.run,
        agentsDir: join(home, "Library", "LaunchAgents"),
        logsDir: deps.paths.logsDir,
        uid: deps.uid ?? userInfo().uid,
      }),
      keepAwake: { wrap: (argv) => ["/usr/bin/caffeinate", "-i", ...argv] },
    };
  }
  if (deps.platform === "linux") {
    return {
      name: "linux",
      scheduler: createSystemdScheduler({
        run: deps.run,
        home,
        logsDir: deps.paths.logsDir,
        uid: deps.uid ?? process.getuid?.() ?? userInfo().uid,
      }),
      keepAwake: {
        wrap: (argv) => [...INHIBIT, ...argv],
        // A server may not let a user take the sleep lock; a session then runs without it.
        available: async () => (await deps.run(INHIBIT[0], [...INHIBIT.slice(1), "true"], { timeoutMs: 10_000 })).code === 0,
      },
    };
  }
  throw new UnsupportedPlatformError(deps.platform);
}
