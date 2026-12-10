import { randomBytes } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ConfigError, loadConfig } from "./config.js";
import type { Runner } from "./exec.js";
import { ensurePrivateDir } from "./fsutil.js";
import { createGitHubClient, fetchViewer, type GitHubClientOptions } from "./github/client.js";
import { resolveToken } from "./github/token.js";
import type { Env, KlyroPaths } from "./paths.js";
import { JOBS } from "./install.js";
import { detectPlatform } from "./platform/index.js";

export type CheckStatus = "ok" | "warn" | "fail";

export interface CheckResult {
  readonly name: string;
  readonly status: CheckStatus;
  readonly detail: string;
}

export interface DoctorDeps {
  readonly env: Env;
  readonly paths: KlyroPaths;
  readonly run: Runner;
  readonly platform: NodeJS.Platform;
  readonly nodeVersion: string;
  /** Home directory, where launchd agents live; tests pass a temporary one. */
  readonly home?: string;
  /** Lets tests reach a fake GitHub. */
  readonly github?: Pick<GitHubClientOptions, "fetch" | "throttle">;
}

const MIN_NODE: readonly [number, number] = [26, 0];

/** Tools Klyro runs, with the argument that makes each print its version. */
const TOOLS: ReadonlyArray<readonly [string, string, string]> = [
  ["git", "--version", "needed for worktrees"],
  ["gh", "--version", "needed for GitHub sign-in"],
  ["tmux", "-V", "runs manager and worker sessions"],
  ["claude", "--version", "the Claude Code CLI"],
];

/** Runs every setup check. Never throws: a check that errors reports `fail`. */
export async function runDoctor(deps: DoctorDeps): Promise<CheckResult[]> {
  const checks: Array<Promise<CheckResult>> = [
    guard("node", async () => checkNode(deps.nodeVersion)),
    guard("platform", async () => {
      const platform = detectPlatform({ platform: deps.platform, run: deps.run, paths: deps.paths });
      return { status: "ok", detail: `${platform.name}, jobs via ${platform.scheduler.kind}` };
    }),
    ...TOOLS.map(([tool, flag, why]) =>
      guard(tool, async () => {
        const result = await deps.run(tool, [flag], { timeoutMs: 15_000 });
        if (result.code !== 0) return { status: "fail", detail: `not found or not working (${why})` };
        return { status: "ok", detail: firstLine(result.stdout || result.stderr) };
      }),
    ),
    guard("config", async () => {
      try {
        const loaded = await loadConfig(deps.paths.configFile);
        return loaded.exists
          ? { status: "ok", detail: deps.paths.configFile }
          : { status: "ok", detail: `no ${deps.paths.configFile} yet; defaults in use` };
      } catch (error) {
        if (error instanceof ConfigError) return { status: "fail", detail: error.message };
        throw error;
      }
    }),
    guard("state dir", async () => {
      await ensurePrivateDir(deps.paths.stateDir);
      const probe = join(deps.paths.stateDir, `.doctor-${randomBytes(4).toString("hex")}`);
      await writeFile(probe, "ok");
      await rm(probe, { force: true });
      return { status: "ok", detail: `${deps.paths.stateDir} is writable` };
    }),
    guard("jobs", async () => {
      const { scheduler } = detectPlatform({
        platform: deps.platform,
        run: deps.run,
        paths: deps.paths,
        ...(deps.home !== undefined ? { home: deps.home } : {}),
      });
      const statuses = await Promise.all(JOBS.map((job) => scheduler.status(job.name)));
      const missing = statuses.filter((s) => !s.installed || !s.loaded).map((s) => s.name);
      const failing = statuses.filter((s) => s.lastExitCode !== undefined && s.lastExitCode !== 0);
      if (missing.length > 0) return { status: "warn", detail: `${missing.join(", ")} not scheduled; run \`klyro install\`` };
      if (failing.length > 0) {
        return { status: "warn", detail: failing.map((s) => `${s.name} last exited ${s.lastExitCode}`).join(", ") + `; see ${deps.paths.logsDir}` };
      }
      return { status: "ok", detail: `${statuses.map((s) => s.name).join(" and ")} scheduled` };
    }),
    checkGitHub(deps),
  ];
  return Promise.all(checks);
}

async function checkGitHub(deps: DoctorDeps): Promise<CheckResult> {
  let token;
  try {
    token = await resolveToken(deps.env, deps.run);
  } catch (error) {
    return { name: "github", status: "fail", detail: (error as Error).message };
  }
  return guard("github", async () => {
    const client = createGitHubClient({
      token: token.token,
      ...deps.github,
      maxRetryAfterSeconds: 0,
      onWarn: () => {},
    });
    const viewer = await fetchViewer(client);
    const { remaining, limit, resetAt } = viewer.rateLimit;
    const low = remaining < limit * 0.1;
    return {
      status: low ? "warn" : "ok",
      detail: `signed in as ${viewer.login} (token from ${token.source}); ${remaining}/${limit} API points left${low ? `, resets ${resetAt}` : ""}`,
    };
  });
}

function checkNode(version: string): Omit<CheckResult, "name"> {
  const match = /^v?(\d+)\.(\d+)/.exec(version);
  if (match === null) return { status: "warn", detail: `cannot read version "${version}"` };
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const ok = major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
  return ok
    ? { status: "ok", detail: version }
    : { status: "fail", detail: `${version}; Klyro needs ${MIN_NODE.join(".")} or newer` };
}

async function guard(name: string, check: () => Promise<Omit<CheckResult, "name">>): Promise<CheckResult> {
  try {
    return { name, ...(await check()) };
  } catch (error) {
    return { name, status: "fail", detail: (error as Error).message };
  }
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

export function formatReport(results: readonly CheckResult[]): string {
  const mark: Record<CheckStatus, string> = { ok: "ok  ", warn: "warn", fail: "FAIL" };
  const width = Math.max(...results.map((r) => r.name.length));
  return results.map((r) => `${mark[r.status]}  ${r.name.padEnd(width)}  ${r.detail}`).join("\n");
}
