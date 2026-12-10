import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import type { Runner } from "../exec.js";
import type { KlyroPaths } from "../paths.js";
import { createLaunchdScheduler } from "./launchd.js";
import { type Platform, UnsupportedPlatformError } from "./types.js";

export * from "./types.js";

export interface PlatformDeps {
  readonly platform: NodeJS.Platform;
  readonly run: Runner;
  readonly paths: KlyroPaths;
  readonly home?: string;
  readonly uid?: number;
}

/** Picks the platform adapter. All OS-specific calls go through it. */
export function detectPlatform(deps: PlatformDeps): Platform {
  if (deps.platform !== "darwin") throw new UnsupportedPlatformError(deps.platform);
  return {
    name: "macos",
    scheduler: createLaunchdScheduler({
      run: deps.run,
      agentsDir: join(deps.home ?? homedir(), "Library", "LaunchAgents"),
      logsDir: deps.paths.logsDir,
      uid: deps.uid ?? userInfo().uid,
    }),
    keepAwake: { wrap: (argv) => ["/usr/bin/caffeinate", "-i", ...argv] },
  };
}
