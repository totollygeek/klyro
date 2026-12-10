import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export type Env = Readonly<Record<string, string | undefined>>;

export interface KlyroPaths {
  /** Holds config.json. */
  readonly configDir: string;
  readonly configFile: string;
  /** Holds everything Klyro writes while it runs: caches, events, logs. */
  readonly stateDir: string;
  readonly logsDir: string;
  readonly cacheDir: string;
}

/**
 * Resolves Klyro's directories with the same XDG layout on macOS and Linux.
 *
 * Order for each directory: the KLYRO_* override, then the XDG variable, then
 * the XDG default under the home directory. The XDG spec says a relative
 * value must be ignored, so only absolute values count.
 */
export function resolvePaths(env: Env = process.env, home: string = homedir()): KlyroPaths {
  const configDir =
    absolute(env.KLYRO_CONFIG_DIR) ??
    joinIf(absolute(env.XDG_CONFIG_HOME), "klyro") ??
    join(home, ".config", "klyro");
  const stateDir =
    absolute(env.KLYRO_STATE_DIR) ??
    joinIf(absolute(env.XDG_STATE_HOME), "klyro") ??
    join(home, ".local", "state", "klyro");
  return {
    configDir,
    configFile: join(configDir, "config.json"),
    stateDir,
    logsDir: join(stateDir, "logs"),
    cacheDir: join(stateDir, "cache"),
  };
}

function absolute(value: string | undefined): string | undefined {
  return value !== undefined && value !== "" && isAbsolute(value) ? value : undefined;
}

function joinIf(base: string | undefined, child: string): string | undefined {
  return base === undefined ? undefined : join(base, child);
}
