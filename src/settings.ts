import { appendFile, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Clock } from "./clock.js";
import { getConfigValue, loadConfig, parseConfig, saveConfig, setConfigValue } from "./config.js";
import { ensurePrivateDir, isNotFound } from "./fsutil.js";
import { withLock } from "./lock.js";
import { parseIssueRef, formatIssueRef } from "./tickets/ref.js";
import type { TrackRegistry, TrackSwitches } from "./tracks/registry.js";
import { changeCommand, type SettingsLogEntry } from "./web/shared.js";

export interface SettingsDeps {
  readonly configFile: string;
  readonly registry: Pick<TrackRegistry, "setSwitch">;
  /** One JSON line per change: when, from where, and the command. */
  readonly logFile: string;
  readonly clock: Clock;
}

/** Where a change came from. */
export type ChangeSource = "page" | "cli";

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
        if (typeof parsed.at === "string" && typeof parsed.command === "string" && (parsed.by === "page" || parsed.by === "cli")) {
          entries.push({ at: parsed.at, by: parsed.by, command: parsed.command });
        }
      } catch {
        // an empty or torn line
      }
    }
    return entries;
  }

  private async log(by: ChangeSource, command: string): Promise<void> {
    await ensurePrivateDir(dirname(this.deps.logFile));
    const entry: SettingsLogEntry = { at: new Date(this.deps.clock.now()).toISOString(), by, command };
    await appendFile(this.deps.logFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  }
}
