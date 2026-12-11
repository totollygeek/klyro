import { appendFile, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Clock } from "./clock.js";
import { getConfigValue, loadConfig, parseConfig, type RawConfig, saveConfig, setConfigValue } from "./config.js";
import { ensurePrivateDir, isNotFound } from "./fsutil.js";
import { withLock } from "./lock.js";
import { parseIssueRef, formatIssueRef } from "./tickets/ref.js";
import { AGENT_MODELS, changeSize, checkAdditions, checkRole, isSessionRole, readAdditions, RoleError, writeAdditions } from "./roles.js";
import type { TrackRegistry, TrackSwitches } from "./tracks/registry.js";
import { changeCommand, roleCommand, type SettingsLogEntry } from "./web/shared.js";

export interface SettingsDeps {
  readonly configFile: string;
  readonly registry: Pick<TrackRegistry, "setSwitch">;
  /** One JSON line per change: when, from where, and the command. */
  readonly logFile: string;
  readonly clock: Clock;
  /** Holds `prompts/<role>.md`; role changes need it. */
  readonly configDir?: string;
  /** The shipped plugin, whose agents are roles; role changes need it. */
  readonly pluginDir?: string;
}

/** Where a change came from. */
export type ChangeSource = "page" | "cli" | "remote";

/**
 * Changes settings and track switches for the CLI and the web page alike, so
 * both run the same checks, take the same lock and write the same log line.
 */
export class SettingsService {
  constructor(private readonly deps: SettingsDeps) {}

  /** Sets one config key; returns the value now in use and the command it ran. */
  async setConfig(key: string, value: string, by: ChangeSource): Promise<{ value: unknown; command: string }> {
    const lock = { clock: this.deps.clock, waitMs: 30_000, retryMs: 50 };
    const next = await withLock(`${this.deps.configFile}.lock`, lock, async () => {
      const { raw } = await loadConfig(this.deps.configFile);
      const changed = setConfigValue(raw, key, value);
      await saveConfig(this.deps.configFile, changed);
      return changed;
    });
    // The CLI accepts any key; the command is logged as typed.
    const command = changeCommand({ kind: "config", key: key as never, value });
    await this.log(by, command);
    return { value: getConfigValue(parseConfig(next), key), command };
  }

  async setSwitch(track: string, name: string, value: string, by: ChangeSource): Promise<{ switches: TrackSwitches; command: string }> {
    const ref = parseIssueRef(track);
    const switches = await this.deps.registry.setSwitch(ref, name, value);
    const command = changeCommand({ kind: "switch", track: formatIssueRef(ref), name: name as never, value });
    await this.log(by, command);
    return { switches, command };
  }

  /**
   * Sets a role's model or effort: `sessions.<role>.<key>` for a session,
   * `sessions.agents.<role>` (model only) for a helper agent. "default"
   * returns to Klyro's default.
   */
  async setRole(role: string, key: string, value: string, by: ChangeSource): Promise<{ command: string }> {
    const { pluginDir } = this.roleDeps();
    await checkRole(pluginDir, role);
    if (key !== "model" && key !== "effort") throw new RoleError(`a role has a model and an effort, not "${key}"`);
    const unset = value === "default" || value === "null" || value === "";
    await this.withConfigLock(async () => {
      const { raw } = await loadConfig(this.deps.configFile);
      let changed: RawConfig;
      if (isSessionRole(role)) {
        changed = setConfigValue(raw, `sessions.${role}.${key}`, unset ? "null" : value);
      } else {
        if (key !== "model") throw new RoleError("a helper agent's effort is not a setting; only its model is");
        if (!unset && !(AGENT_MODELS as readonly string[]).includes(value)) throw new RoleError(`a helper agent's model is one of ${AGENT_MODELS.join(", ")} or default`);
        changed = structuredClone(raw);
        const sessions = (isRecord(changed.sessions) ? changed.sessions : (changed.sessions = {})) as RawConfig;
        const agents = (isRecord(sessions.agents) ? sessions.agents : (sessions.agents = {})) as RawConfig;
        if (unset) delete agents[role];
        else agents[role] = value;
      }
      await saveConfig(this.deps.configFile, changed);
    });
    const command = roleCommand({ kind: "set", role, key, value: unset ? "default" : value });
    await this.log(by, command);
    return { command };
  }

  /**
   * Sets a role's prompt additions ("" clears them). The text is checked
   * (size, control characters) and the log keeps only how many characters
   * were added and removed, never the text.
   */
  async setPrompt(role: string, text: string, by: ChangeSource): Promise<{ command: string; added: number; removed: number }> {
    const { pluginDir, configDir } = this.roleDeps();
    await checkRole(pluginDir, role);
    const next = checkAdditions(text);
    const size = await this.withConfigLock(async () => {
      const before = await readAdditions(configDir, role);
      await writeAdditions(configDir, role, next);
      return changeSize(before, next);
    });
    const command = roleCommand({ kind: "prompt", role, clear: next === "" });
    await this.log(by, command, `+${size.added}/-${size.removed} characters; applies to sessions started from now on`);
    return { command, ...size };
  }

  private roleDeps(): { pluginDir: string; configDir: string } {
    const { pluginDir, configDir } = this.deps;
    if (pluginDir === undefined || configDir === undefined) throw new RoleError("role settings are not available here");
    return { pluginDir, configDir };
  }

  private withConfigLock<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(`${this.deps.configFile}.lock`, { clock: this.deps.clock, waitMs: 30_000, retryMs: 50 }, fn);
  }

  /** The newest changes first. A line that does not parse is skipped. */
  async recent(limit = 30): Promise<SettingsLogEntry[]> {
    let text: string;
    try {
      text = await readFile(this.deps.logFile, "utf8");
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    const entries: SettingsLogEntry[] = [];
    for (const line of text.split("\n").reverse()) {
      if (entries.length >= limit) break;
      try {
        const parsed = JSON.parse(line) as Partial<SettingsLogEntry>;
        if (typeof parsed.at === "string" && typeof parsed.command === "string" && (parsed.by === "page" || parsed.by === "cli" || parsed.by === "remote")) {
          entries.push({ at: parsed.at, by: parsed.by, command: parsed.command, ...(typeof parsed.note === "string" ? { note: parsed.note } : {}) });
        }
      } catch {
        // an empty or torn line
      }
    }
    return entries;
  }

  private async log(by: ChangeSource, command: string, note?: string): Promise<void> {
    await ensurePrivateDir(dirname(this.deps.logFile));
    const entry: SettingsLogEntry = { at: new Date(this.deps.clock.now()).toISOString(), by, command, ...(note !== undefined ? { note } : {}) };
    await appendFile(this.deps.logFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  }
}

function isRecord(value: unknown): value is RawConfig {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
