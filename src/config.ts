import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "./fsutil.js";

const clockTime = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "must be a 24-hour time such as 23:00");

const timeZone = z.string().refine(isValidTimeZone, "must be an IANA time zone such as Europe/Sofia");

/** Claude Code's `--permission-mode` choices. */
export const PERMISSION_MODES = ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"] as const;
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
/** Models a helper agent's frontmatter may be switched to (src/roles.ts). */
export const AGENT_MODELS = ["haiku", "sonnet", "opus", "fable"] as const;

/** Model and effort for one role; unset leaves Claude Code's own default. */
const roleSettings = z
  .strictObject({
    model: z.string().min(1).nullable().default(null),
    effort: z.enum(EFFORT_LEVELS).nullable().default(null),
  })
  .prefault({});

export const configSchema = z.strictObject({
  version: z.literal(1).default(1),
  /** IANA time zone for away hours and daily jobs. Defaults to the machine's. */
  timeZone: timeZone.default(() => systemTimeZone()),
  /** Most worker sessions working at once, across all tracks. */
  maxWorkingSessions: z.number().int().min(1).max(20).default(3),
  /** When set, sessions route questions to the inbox in this window. */
  awayHours: z.strictObject({ start: clockTime, end: clockTime }).nullable().default(null),
  sessions: z
    .strictObject({
      /** The Claude Code CLI to run; a name on PATH or an absolute path. */
      claude: z.string().min(1).default("claude"),
      /** Passed as `--permission-mode`; unset leaves Claude Code's own default. */
      permissionMode: z.enum(PERMISSION_MODES).nullable().default(null),
      /** Load Klyro's Claude Code plugin (rules, playbooks, guards) into every session. */
      plugin: z.boolean().default(true),
      manager: roleSettings,
      worker: roleSettings,
      /** The daily triage session; a field left unset uses the manager's. */
      triage: roleSettings,
      /**
       * A model per helper agent (`plugin/agents/<name>.md`), replacing its
       * frontmatter's; an agent left out keeps the shipped one (src/roles.ts).
       */
      agents: z.record(z.string().regex(/^klyro-[a-z0-9-]+$/, "must be a Klyro helper agent such as klyro-lookup"), z.enum(AGENT_MODELS)).default({}),
      sandbox: z
        .strictObject({
          /**
           * Start each session with Klyro's own Claude Code settings: deny rules
           * for credentials and Klyro's secrets, and for workers the Bash
           * sandbox with a network allowlist (src/sessions/sandbox.ts).
           */
          enabled: z.boolean().default(true),
          /**
           * What a worker does where the Bash sandbox cannot run (Linux without
           * bubblewrap or socat): "refuse" starts no worker; "guard-only" starts
           * it with the deny rules and the plugin's guard but no OS sandbox.
           */
          whenUnavailable: z.enum(["refuse", "guard-only"]).default("refuse"),
          /** More folders a worker's sandboxed commands may write to, beside its worktree, temp and the package caches. */
          writable: z.array(z.string().min(1)).default([]),
        })
        .prefault({}),
      network: z
        .strictObject({
          /** More hosts a worker's sandboxed commands may reach, beside GitHub and the package registries; `*.example.com` covers subdomains. */
          allow: z.array(z.string().regex(/^(\*\.)?[A-Za-z0-9.-]+(:\d+)?$/, "must be a host such as example.com or *.example.com")).default([]),
        })
        .prefault({}),
    })
    .prefault({}),
  inbox: z
    .strictObject({
      /** The local port the inbox page is served on, at http://localhost:<port>. */
      port: z.number().int().min(1024).max(65535).default(6767),
      /** Model for the second, blind pick on important decisions; unset uses Claude Code's default. */
      blindPickModel: z.string().min(1).nullable().default(null),
    })
    .prefault({}),
  snapshots: z
    .strictObject({
      /** Where daily snapshots go: an absolute path outside Klyro's own folders. Unset: ~/klyro-snapshots. */
      dir: z.string().refine((p) => p.startsWith("/"), "must be an absolute path").nullable().default(null),
      /** How many days of snapshots to keep. */
      keepDays: z.number().int().min(1).max(365).default(14),
    })
    .prefault({}),
  selfImprovement: z
    .strictObject({
      /** Run the daily friction triage and the weekly scorecard. */
      enabled: z.boolean().default(true),
      /** The Klyro repository the triage sends fixes to, as owner/repo; usually your own fork or clone's origin. */
      repo: z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, "must be owner/repo").default("totollygeek/klyro"),
      /**
       * The triage's stop rule: after this many runs in a row that fixed nothing
       * and opened no PR or issue, it stops starting sessions until
       * `klyro triage --resume`. 0 never stops.
       */
      triageStopAfter: z.number().int().min(0).max(30).default(3),
    })
    .prefault({}),
  remote: z
    .strictObject({
      /** Serve Klyro to the owner's other devices over Tailscale, through `tailscale serve`. */
      enabled: z.boolean().default(false),
      /** The only Tailscale login let in, recorded by `klyro remote setup`. */
      login: z.string().min(1).nullable().default(null),
      /** The loopback port `tailscale serve` proxies to; nothing else reaches it. */
      port: z.number().int().min(1024).max(65535).default(6780),
      /** The HTTPS port `klyro remote setup` uses when 443 is taken in the owner's own serve config. */
      httpsPort: z.number().int().min(1).max(65535).default(8443),
    })
    .prefault({}),
  qualityGate: z
    .strictObject({
      /**
       * Scanners whose absence keeps klyro/security from passing. A scanner
       * left out of this list may be missing: the gap is written in the
       * status and the PR body instead.
       */
      requiredScanners: z.array(z.enum(["gitleaks", "osv-scanner", "semgrep"])).default(["gitleaks"]),
      /** The ruleset `klyro check scan` passes to semgrep as --config. `auto` needs semgrep's metrics on, so it is not the default. */
      semgrepConfig: z.string().min(1).default("p/default"),
    })
    .prefault({}),
  github: z
    .strictObject({
      /** Pause between two GitHub searches, so bursts stay under the search limit. */
      searchSpacingMs: z.number().int().min(0).max(60_000).default(2_000),
    })
    .prefault({}),
  janitor: z
    .strictObject({
      /**
       * Clean up after workers: worktrees, `klyro/*` branches of merged or
       * closed tickets, per-session files and the Docker resources workers
       * made. Uncommitted or unpushed work is never removed, only reported.
       */
      enabled: z.boolean().default(true),
      /** The clerk's run sweeps at most this often; `klyro janitor run` sweeps at once. */
      intervalMinutes: z.number().int().min(10).max(24 * 60).default(60),
      /** Remove the Docker containers, networks, volumes and images Klyro's workers made. */
      docker: z.boolean().default(true),
      /** A kept worktree (uncommitted or unpushed work) untouched this many days is reported to its track's manager. */
      reportKeptAfterDays: z.number().int().min(1).max(365).default(7),
      /** The Now page warns when kept worktrees take more than this many GB. */
      warnGb: z.number().min(1).max(10_000).default(20),
      /**
       * Git-ignored folders and files a worktree may hold and still be removed:
       * dependencies, builds and caches that come back from the repo. Names
       * match a path segment; `*.ext` matches a file name's end. Any other
       * ignored file (`.env`, `*.db`, `*.sqlite`...) keeps the worktree.
       */
      disposableIgnored: z
        .array(z.string().min(1))
        .default([
          "node_modules", "dist", "build", "out", ".next", ".nuxt", "target", ".venv", "venv", "__pycache__", "coverage",
          ".turbo", ".cache", ".parcel-cache", ".pytest_cache", ".mypy_cache", ".gradle", ".DS_Store", ".eslintcache",
          "*.log", "*.tsbuildinfo", "*.pyc",
        ]),
    })
    .prefault({}),
});

export type KlyroConfig = z.infer<typeof configSchema>;

/**
 * The config file as written: only the settings the owner set. Defaults are
 * never written into it, so a changed default, or the machine's own time
 * zone, still applies to every setting left unset.
 */
export type RawConfig = Record<string, unknown>;

export class ConfigError extends Error {
  constructor(
    readonly file: string,
    detail: string,
  ) {
    super(`${file}: ${detail}`);
    this.name = "ConfigError";
  }
}

export interface LoadedConfig {
  /** Settings in use, defaults filled in. */
  readonly config: KlyroConfig;
  /** What the file holds. */
  readonly raw: RawConfig;
  /** False when no config file exists yet and the defaults are in use. */
  readonly exists: boolean;
}

export async function loadConfig(file: string): Promise<LoadedConfig> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) return { config: parseConfig({}, file), raw: {}, exists: false };
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(file, `not valid JSON (${(error as Error).message})`);
  }
  if (!isPlainObject(raw)) throw new ConfigError(file, "must hold a JSON object");
  return { config: parseConfig(raw, file), raw, exists: true };
}

export function parseConfig(raw: unknown, file = "config"): KlyroConfig {
  const result = configSchema.safeParse(raw);
  if (!result.success) throw new ConfigError(file, `\n${z.prettifyError(result.error)}`);
  return result.data;
}

/** Validates `raw` and writes it, without filling in defaults. */
export async function saveConfig(file: string, raw: RawConfig): Promise<void> {
  parseConfig(raw, file);
  await ensurePrivateDir(dirname(file));
  await writeFileAtomic(file, `${JSON.stringify(raw, null, 2)}\n`);
}

/**
 * Returns a copy of `raw` with the setting at a dotted key path set, after
 * checking that the result is valid. `value` is parsed as JSON when it parses,
 * otherwise it is taken as text, so `set maxWorkingSessions 4` and
 * `set timeZone Europe/Sofia` both work.
 */
export function setConfigValue(raw: RawConfig, keyPath: string, value: string): RawConfig {
  const keys = keyPath.split(".");
  if (keys.some((key) => key === "" || key === "__proto__" || key === "constructor" || key === "prototype")) {
    throw new ConfigError("config", `"${keyPath}" is not a valid key`);
  }
  // A key is a setting when the full config, defaults included, has it.
  getConfigValue(parseConfig({}), keyPath);

  const copy = structuredClone(raw);
  let node: RawConfig = copy;
  for (const key of keys.slice(0, -1)) {
    const next = node[key];
    if (next === undefined || next === null) {
      node[key] = {};
    } else if (!isPlainObject(next)) {
      throw new ConfigError("config", `"${keyPath}" is not a setting`);
    }
    node = node[key] as RawConfig;
  }
  node[keys.at(-1) as string] = parseValue(value);
  parseConfig(copy);
  return copy;
}

export function getConfigValue(config: KlyroConfig, keyPath: string): unknown {
  let node: unknown = config;
  for (const key of keyPath.split(".")) {
    if (!isPlainObject(node) || !Object.hasOwn(node, key)) {
      throw new ConfigError("config", `"${keyPath}" is not a setting`);
    }
    node = node[key];
  }
  return node;
}

function parseValue(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function isPlainObject(value: unknown): value is RawConfig {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}
