import type { Env, KlyroPaths } from "./paths.js";
import type { JobSpec, Scheduler } from "./platform/types.js";

export interface InstallDeps {
  readonly scheduler: () => Scheduler;
  readonly env: Env;
  readonly paths: KlyroPaths;
  /** The Node binary running Klyro now; jobs use the same one. */
  readonly node: string;
  /** Absolute path of Klyro's compiled entry point, dist/bin.js. */
  readonly bin: string;
}

/** Scheduled jobs, with how often they run (SPEC "Components"); one without an interval is kept running. */
export const JOBS: ReadonlyArray<{ readonly name: string; readonly args: readonly string[]; readonly intervalSeconds?: number }> = [
  { name: "runner", args: ["runner"], intervalSeconds: 15 * 60 },
  { name: "clerk", args: ["clerk"], intervalSeconds: 10 * 60 },
  { name: "inbox", args: ["inbox", "serve"] },
  // Each step does its work only once a day (the scorecard once a week).
  { name: "daily", args: ["daily"], intervalSeconds: 60 * 60 },
];

/** Variables a job needs from the shell that installs it; nothing secret. */
const PASSED_ON = ["PATH", "KLYRO_CONFIG_DIR", "KLYRO_STATE_DIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "LANG"] as const;

/**
 * The job specs `klyro install` writes. Scheduled jobs start with a bare
 * PATH, so the installing shell's PATH goes with them: that is where gh,
 * git, tmux and claude were found. The GitHub token never does: each run
 * asks `gh auth token`.
 */
export function jobSpecs(deps: Pick<InstallDeps, "env" | "node" | "bin">): JobSpec[] {
  const env: Record<string, string> = {};
  for (const name of PASSED_ON) {
    const value = deps.env[name];
    if (value !== undefined && value !== "") env[name] = value;
  }
  return JOBS.map((job) => ({
    name: job.name,
    program: [deps.node, deps.bin, ...job.args],
    ...(job.intervalSeconds !== undefined ? { intervalSeconds: job.intervalSeconds } : {}),
    env,
  }));
}

/** systemd stops a user's services at logout unless lingering is on. */
export const LINGER_HINT =
  "warning: these jobs stop when you log out. Run `loginctl enable-linger $USER` (it may ask for a password) so they keep running, and after a reboot.";

export async function installJobs(deps: InstallDeps): Promise<string[]> {
  const scheduler = deps.scheduler();
  const lines: string[] = [];
  for (const job of jobSpecs(deps)) {
    await scheduler.install(job);
    lines.push(
      `installed ${job.name}: ${job.intervalSeconds !== undefined ? `every ${job.intervalSeconds / 60} minutes` : "kept running"} (${scheduler.kind})`,
    );
  }
  lines.push(`logs in ${deps.paths.logsDir}`);
  if (scheduler.survivesLogout !== undefined && !(await scheduler.survivesLogout())) lines.push(LINGER_HINT);
  return lines;
}

export async function uninstallJobs(deps: InstallDeps): Promise<string[]> {
  const scheduler = deps.scheduler();
  const lines: string[] = [];
  for (const job of JOBS) {
    await scheduler.uninstall(job.name);
    lines.push(`removed ${job.name}`);
  }
  return lines;
}
