import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import type { Runner } from "../exec.js";
import type { Env, KlyroPaths } from "../paths.js";
import { SECRET_NAME } from "./common.js";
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
      // launchd stops a job's own process group; a new session is outside it.
      detach: async (argv, options) => spawnDetached(argv, options?.log),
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
      // systemd stops everything in a unit's control group, a new session too: run it as a unit of its own.
      detach: async (argv, options) => {
        const result = await deps.run("systemd-run", systemdRunArgs(argv, deps.env ?? process.env, Date.now(), options?.log), { timeoutMs: 30_000 });
        if (result.code !== 0) throw new Error(`systemd-run failed: ${(result.stderr || result.stdout).trim()}`);
      },
    };
  }
  throw new UnsupportedPlatformError(deps.platform);
}

/** Starts `argv` in a session of its own, with no terminal and no pipes back to this process; its output goes to `log` when given. */
function spawnDetached(argv: readonly string[], log?: string): Promise<void> {
  const [program, ...args] = argv;
  if (program === undefined) return Promise.reject(new Error("nothing to start"));
  const out = log !== undefined ? openSync(log, "a", 0o600) : undefined;
  return new Promise<void>((resolve, reject) => {
    const child = spawn(program, args, { detached: true, stdio: out !== undefined ? ["ignore", out, out] : "ignore" });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  }).finally(() => {
    // The child holds its own copy of the file.
    if (out !== undefined) closeSync(out);
  });
}

/**
 * The environment a detached run needs from this one: the tools on PATH and
 * Klyro's own directories. Never a token: systemd-run's arguments are visible
 * to every process on the machine, and gh finds its own sign-in.
 */
const PASSED_ENV = /^(PATH|HOME|LANG|LC_[A-Z]+|KLYRO_[A-Z_]+|XDG_[A-Z_]+|CLAUDE_CONFIG_DIR)$/;

export function systemdRunArgs(argv: readonly string[], env: Env, now: number, log?: string): string[] {
  const passed = Object.entries(env)
    .filter((entry): entry is [string, string] => PASSED_ENV.test(entry[0]) && !SECRET_NAME.test(entry[0]) && entry[1] !== undefined)
    .map(([name, value]) => `--setenv=${name}=${value}`);
  // systemd expands `%` specifiers in a property value: `%%` keeps the path literal.
  const file = log?.replaceAll("%", "%%");
  const output = file !== undefined ? [`--property=StandardOutput=append:${file}`, `--property=StandardError=append:${file}`] : [];
  return ["--user", "--collect", "--quiet", `--unit=klyro-detached-${now}`, ...passed, ...output, "--", ...argv];
}
