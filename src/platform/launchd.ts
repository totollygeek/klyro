import { readFile, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Runner } from "../exec.js";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "../fsutil.js";
import { assertJobName, type JobSpec, type JobStatus, type Scheduler } from "./types.js";

export const LABEL_PREFIX = "dev.klyro.";

const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|KEY|CREDENTIAL/i;

export interface LaunchdOptions {
  readonly run: Runner;
  /** Usually ~/Library/LaunchAgents. */
  readonly agentsDir: string;
  /** Where each job's stdout and stderr go. */
  readonly logsDir: string;
  readonly uid: number;
}

export function labelFor(name: string): string {
  assertJobName(name);
  return `${LABEL_PREFIX}${name}`;
}

/** Renders a launchd property list for a job. */
export function renderPlist(job: JobSpec, logsDir: string): string {
  const label = labelFor(job.name);
  if (!isAbsolute(job.program[0])) {
    // launchd runs jobs with a minimal PATH, so a bare name would not be found.
    throw new Error(`Job "${job.name}": the program must be an absolute path, not "${job.program[0]}".`);
  }
  for (const name of Object.keys(job.env ?? {})) {
    if (SECRET_NAME.test(name)) {
      // Agent plists are world-readable; secrets come from `gh auth token` at run time.
      throw new Error(`Job "${job.name}": "${name}" looks like a secret and must not go into a plist.`);
    }
  }
  if (job.intervalSeconds !== undefined && (!Number.isInteger(job.intervalSeconds) || job.intervalSeconds < 1)) {
    throw new Error(`Job "${job.name}": intervalSeconds must be a positive whole number.`);
  }
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    key("Label", str(label)),
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...job.program.map((arg) => `    ${str(arg)}`),
    `  </array>`,
  ];
  if (job.intervalSeconds !== undefined) {
    lines.push(key("StartInterval", `<integer>${job.intervalSeconds}</integer>`), key("RunAtLoad", "<true/>"));
  } else {
    lines.push(key("KeepAlive", "<true/>"), key("RunAtLoad", "<true/>"));
  }
  if (job.workingDir !== undefined) lines.push(key("WorkingDirectory", str(job.workingDir)));
  if (job.env !== undefined && Object.keys(job.env).length > 0) {
    lines.push(`  <key>EnvironmentVariables</key>`, `  <dict>`);
    for (const [name, value] of Object.entries(job.env)) {
      lines.push(`    <key>${escapeXml(name)}</key>`, `    ${str(value)}`);
    }
    lines.push(`  </dict>`);
  }
  lines.push(
    key("StandardOutPath", str(join(logsDir, `${job.name}.out.log`))),
    key("StandardErrorPath", str(join(logsDir, `${job.name}.err.log`))),
    key("ProcessType", str("Background")),
    `</dict>`,
    `</plist>`,
    ``,
  );
  return lines.join("\n");
}

export function createLaunchdScheduler(options: LaunchdOptions): Scheduler {
  const domain = `gui/${options.uid}`;
  const plistPath = (name: string) => join(options.agentsDir, `${labelFor(name)}.plist`);

  return {
    kind: "launchd",

    async install(job) {
      const path = plistPath(job.name);
      const plist = renderPlist(job, options.logsDir);
      // launchd does not create the log directory; without it the job cannot start.
      await ensurePrivateDir(options.logsDir);
      // Agent plists are read by launchd as the user; 0644 is launchd's norm.
      await writeFileAtomic(path, plist, 0o644);
      // Reload so a changed plist takes effect. bootout fails when the job is
      // not loaded, which is fine.
      await options.run("launchctl", ["bootout", `${domain}/${labelFor(job.name)}`]);
      const result = await options.run("launchctl", ["bootstrap", domain, path]);
      if (result.code !== 0) {
        throw new Error(`launchctl bootstrap ${labelFor(job.name)} failed (${result.code}): ${result.stderr.trim()}`);
      }
    },

    async uninstall(name) {
      await options.run("launchctl", ["bootout", `${domain}/${labelFor(name)}`]);
      await rm(plistPath(name), { force: true });
    },

    async status(name) {
      const installed = await exists(plistPath(name));
      const result = await options.run("launchctl", ["print", `${domain}/${labelFor(name)}`]);
      return parseLaunchctlPrint(name, installed, result.code === 0 ? result.stdout : undefined);
    },
  };
}

/** Reads `launchctl print` output; `output` is undefined when the job is not loaded. */
export function parseLaunchctlPrint(name: string, installed: boolean, output: string | undefined): JobStatus {
  if (output === undefined) return { name, installed, loaded: false, running: false };
  const state = /^\s*state = (\S+)/m.exec(output)?.[1];
  const exit = /^\s*last exit code = (-?\d+)/m.exec(output)?.[1];
  return {
    name,
    installed,
    loaded: true,
    running: state === "running",
    ...(exit !== undefined ? { lastExitCode: Number(exit) } : {}),
  };
}

async function exists(file: string): Promise<boolean> {
  try {
    await readFile(file);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

function key(name: string, value: string): string {
  return `  <key>${name}</key>\n  ${value}`;
}

function str(value: string): string {
  return `<string>${escapeXml(value)}</string>`;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}
