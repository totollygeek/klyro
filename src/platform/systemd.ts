import { mkdir, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Runner } from "../exec.js";
import { ensurePrivateDir, writeFileAtomic } from "../fsutil.js";
import { exists, validateJob } from "./common.js";
import { assertJobName, type JobSpec, type JobStatus, type Scheduler } from "./types.js";

export const UNIT_PREFIX = "klyro-";

/** A run that takes longer than this has hung; it fails, and the doctor shows it. */
export const RUN_TIMEOUT = "2h";

export interface SystemdOptions {
  readonly run: Runner;
  /** The owner's home; units go to $XDG_CONFIG_HOME/systemd/user, default ~/.config/systemd/user. */
  readonly home: string;
  /** Where each job's stdout and stderr go. */
  readonly logsDir: string;
  /** The user whose services these are, for the linger check. */
  readonly uid: number;
}

export function unitName(name: string, kind: "service" | "timer"): string {
  assertJobName(name);
  return `${UNIT_PREFIX}${name}.${kind}`;
}

/**
 * Renders a job as systemd user units: a service, and for a job with an
 * interval a timer that starts it. A job without one is a service kept
 * running, restarted when it exits.
 */
export function renderUnits(job: JobSpec, logsDir: string): { service: string; timer?: string } {
  validateJob(job, "unit file");
  const interval = job.intervalSeconds !== undefined;
  const service = [
    "[Unit]",
    `Description=Klyro ${job.name}`,
    "",
    "[Service]",
    interval ? "Type=oneshot" : "Type=simple",
    `ExecStart=${job.program.map((arg) => quote(arg, true)).join(" ")}`,
    ...(job.workingDir !== undefined ? [`WorkingDirectory=${path(job.workingDir)}`] : []),
    ...Object.entries(job.env ?? {}).map(([name, value]) => `Environment=${quote(`${name}=${value}`, false)}`),
    `StandardOutput=append:${path(join(logsDir, `${job.name}.out.log`))}`,
    `StandardError=append:${path(join(logsDir, `${job.name}.err.log`))}`,
    ...(interval ? [`TimeoutStartSec=${RUN_TIMEOUT}`] : ["Restart=always", "RestartSec=10"]),
    "",
    ...(interval ? [] : ["[Install]", "WantedBy=default.target", ""]),
  ].join("\n");
  if (!interval) return { service };
  const timer = [
    "[Unit]",
    `Description=Run Klyro ${job.name} every ${job.intervalSeconds} seconds`,
    "",
    "[Timer]",
    // Soon after the timer starts (install or login), then every interval.
    "OnActiveSec=10s",
    `OnUnitActiveSec=${job.intervalSeconds}s`,
    "AccuracySec=30s",
    `Unit=${unitName(job.name, "service")}`,
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ].join("\n");
  return { service, timer };
}

export function createSystemdScheduler(options: SystemdOptions): Scheduler {
  const systemctl = (...args: string[]) => options.run("systemctl", ["--user", ...args]);
  const must = async (...args: string[]) => {
    const result = await systemctl(...args);
    if (result.code !== 0) throw new Error(`systemctl --user ${args.join(" ")} failed (${result.code}): ${result.stderr.trim()}`);
  };

  // The user's systemd fixed its unit search path when it started, from its
  // own XDG_CONFIG_HOME, which may not be the shell's: read the path from it,
  // once. The first writable entry ending in /systemd/user is the config one.
  let unitsDir: Promise<string> | undefined;
  const fallback = join(options.home, ".config", "systemd", "user");
  const dir = () =>
    (unitsDir ??= systemctl("show", "--property=UnitPath").then(
      (result) => (result.code === 0 ? configUnitDir(result.stdout) : undefined) ?? fallback,
      () => fallback,
    ));
  const file = async (name: string, kind: "service" | "timer") => join(await dir(), unitName(name, kind));

  return {
    kind: "systemd",

    async install(job) {
      const units = renderUnits(job, options.logsDir);
      const serviceFile = await file(job.name, "service");
      const timerFile = await file(job.name, "timer");
      const wasKeptRunning = (await exists(serviceFile)) && !(await exists(timerFile));
      // systemd does not create the log directory; without it the job cannot start.
      await ensurePrivateDir(options.logsDir);
      await mkdir(await dir(), { recursive: true });
      await writeFileAtomic(serviceFile, units.service, 0o644);
      if (units.timer !== undefined) {
        await writeFileAtomic(timerFile, units.timer, 0o644);
      } else {
        // A job that used to run on a timer and is now kept running.
        await systemctl("disable", "--now", unitName(job.name, "timer"));
        await rm(timerFile, { force: true });
      }
      await must("daemon-reload");
      if (units.timer !== undefined) {
        // A job that used to be kept running: drop its start-at-login link and
        // stop the old process, so only the timer starts it now.
        await systemctl("disable", unitName(job.name, "service"));
        if (wasKeptRunning) await systemctl("stop", unitName(job.name, "service"));
        await must("enable", unitName(job.name, "timer"));
        // Restart so a changed interval takes effect now, not at the next run.
        await must("restart", unitName(job.name, "timer"));
      } else {
        await must("enable", unitName(job.name, "service"));
        await must("restart", unitName(job.name, "service"));
      }
    },

    async uninstall(name) {
      // Each unit on its own, so one that is not there does not keep the other running.
      for (const kind of ["timer", "service"] as const) {
        await systemctl("disable", unitName(name, kind));
        await systemctl("stop", unitName(name, kind));
      }
      await rm(await file(name, "timer"), { force: true });
      await rm(await file(name, "service"), { force: true });
      await systemctl("daemon-reload");
      // A unit that last failed stays listed until its failure is cleared.
      await systemctl("reset-failed", unitName(name, "timer"), unitName(name, "service"));
    },

    async status(name) {
      const hasTimer = await exists(await file(name, "timer"));
      const installed = await exists(await file(name, "service"));
      const props = "--property=LoadState,ActiveState,SubState,UnitFileState,ExecMainCode,ExecMainStatus,ExecMainExitTimestampMonotonic";
      const service = await systemctl("show", unitName(name, "service"), props);
      const timer = hasTimer ? await systemctl("show", unitName(name, "timer"), props) : undefined;
      return parseSystemctlShow(
        name,
        installed,
        service.code === 0 ? service.stdout : undefined,
        timer === undefined ? undefined : timer.code === 0 ? timer.stdout : "",
      );
    },

    async survivesLogout() {
      // Without lingering, user services stop when the owner's last session ends.
      const result = await options.run("loginctl", ["show-user", String(options.uid), "--property=Linger", "--value"]);
      return result.code === 0 && result.stdout.trim() === "yes";
    },
  };
}

/** The owner's own unit folder in `systemctl --user show --property=UnitPath` output. */
export function configUnitDir(output: string): string | undefined {
  const paths = /^UnitPath=(.*)$/m.exec(output)?.[1]?.trim().split(/\s+/) ?? [];
  return paths.find((p) => isAbsolute(p) && p.endsWith("/systemd/user") && !/^\/(run|etc|usr)\//.test(p));
}

/** systemd's ExecMainCode for a process killed by a signal. */
const CLD_KILLED = "2";
const CLD_DUMPED = "3";

/**
 * Reads `systemctl --user show` output for a job's service and, when it has
 * one, its timer. `service` is undefined when systemctl failed. A job is
 * loaded when the unit that starts it (the timer, or the kept-running
 * service) is enabled and active; a service waiting to restart is active.
 */
export function parseSystemctlShow(name: string, installed: boolean, service: string | undefined, timer?: string): JobStatus {
  if (service === undefined) return { name, installed, loaded: false, running: false };
  const s = props(service);
  const starter = timer !== undefined ? props(timer) : s;
  const loaded =
    s.LoadState === "loaded" && starter.UnitFileState === "enabled" && (starter.ActiveState === "active" || starter.ActiveState === "activating");
  const exited = s.ExecMainExitTimestampMonotonic !== undefined && s.ExecMainExitTimestampMonotonic !== "0";
  const status = Number(s.ExecMainStatus);
  // A signal is reported as a shell would: 128 plus its number.
  const killed = s.ExecMainCode === CLD_KILLED || s.ExecMainCode === CLD_DUMPED;
  return {
    name,
    installed,
    loaded,
    running: s.SubState === "running" || s.SubState === "start",
    ...(exited && Number.isInteger(status) ? { lastExitCode: killed ? 128 + status : status } : {}),
  };
}

function props(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) out[line.slice(0, at)] = line.slice(at + 1).trim();
  }
  return out;
}

/** A quoted value: `%` kept literal, and in ExecStart `$` too. */
function quote(value: string, exec: boolean): string {
  if (/[\n\r\0]/.test(value)) throw new Error(`a unit file value cannot hold a line break: ${JSON.stringify(value)}`);
  let escaped = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
  if (exec) escaped = escaped.replaceAll("$", "$$$$");
  return `"${escaped}"`;
}

/** A path setting: specifiers kept literal; it cannot be quoted. */
function path(value: string): string {
  if (/[\n\r\0]/.test(value) || !isAbsolute(value)) throw new Error(`a unit file path must be absolute and on one line: ${JSON.stringify(value)}`);
  return value.replaceAll("%", "%%");
}
