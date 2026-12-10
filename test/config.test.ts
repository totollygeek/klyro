import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ConfigError,
  getConfigValue,
  loadConfig,
  parseConfig,
  saveConfig,
  setConfigValue,
} from "../src/config.js";
import { tempPaths } from "./helpers.js";

describe("config", () => {
  it("uses defaults when no file exists", async () => {
    const paths = await tempPaths();
    const loaded = await loadConfig(paths.configFile);
    expect(loaded.exists).toBe(false);
    expect(loaded.raw).toEqual({});
    expect(loaded.config.version).toBe(1);
    expect(loaded.config.maxWorkingSessions).toBe(3);
    expect(loaded.config.awayHours).toBeNull();
    expect(loaded.config.github.searchSpacingMs).toBe(2000);
    expect(loaded.config.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it("saves only what was set, so defaults such as the time zone stay live", async () => {
    const paths = await tempPaths();
    await saveConfig(paths.configFile, setConfigValue({}, "maxWorkingSessions", "5"));
    expect(JSON.parse(await readFile(paths.configFile, "utf8"))).toEqual({ maxWorkingSessions: 5 });
    const loaded = await loadConfig(paths.configFile);
    expect(loaded.exists).toBe(true);
    expect(loaded.config.maxWorkingSessions).toBe(5);
    expect(loaded.config.github.searchSpacingMs).toBe(2000);
  });

  it("writes owner-only files and tightens an existing config directory", async () => {
    const paths = await tempPaths();
    await mkdir(dirname(paths.configFile), { recursive: true, mode: 0o755 });
    await chmod(dirname(paths.configFile), 0o755);
    await saveConfig(paths.configFile, {});
    expect((await stat(paths.configFile)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(paths.configFile))).mode & 0o777).toBe(0o700);
  });

  it("reports invalid JSON and a non-object file with the file name", async () => {
    const paths = await tempPaths();
    await mkdir(dirname(paths.configFile), { recursive: true });
    await writeFile(paths.configFile, "{ nope");
    await expect(loadConfig(paths.configFile)).rejects.toThrow(/config\.json: not valid JSON/);
    await writeFile(paths.configFile, "[1]");
    await expect(loadConfig(paths.configFile)).rejects.toThrow(/must hold a JSON object/);
  });

  it("rejects unknown keys, so a typo is not silently ignored", () => {
    expect(() => parseConfig({ maxWorkingSesions: 4 })).toThrow(ConfigError);
  });

  it("rejects an unknown time zone and a bad away-hours time", () => {
    expect(() => parseConfig({ timeZone: "Mars/Olympus" })).toThrow(/IANA time zone/);
    expect(() => parseConfig({ awayHours: { start: "25:00", end: "07:00" } })).toThrow(/24-hour time/);
  });

  it("sets nested values, creating parents, and parses JSON or text", () => {
    let raw = setConfigValue({}, "github.searchSpacingMs", "500");
    raw = setConfigValue(raw, "timeZone", "Europe/Sofia");
    raw = setConfigValue(raw, "awayHours", '{"start":"23:00","end":"07:00"}');
    expect(raw).toEqual({
      github: { searchSpacingMs: 500 },
      timeZone: "Europe/Sofia",
      awayHours: { start: "23:00", end: "07:00" },
    });
    expect(getConfigValue(parseConfig(raw), "github.searchSpacingMs")).toBe(500);
  });

  it("refuses keys that are not settings and does not mutate the input", () => {
    const raw = { maxWorkingSessions: 3 };
    expect(() => setConfigValue(raw, "nope", "1")).toThrow(/not a setting/);
    expect(() => setConfigValue(raw, "github.nope", "1")).toThrow(/not a setting/);
    expect(() => setConfigValue(raw, "__proto__.polluted", "1")).toThrow(/not a valid key/);
    expect(() => setConfigValue(raw, "maxWorkingSessions", "0")).toThrow(ConfigError);
    expect(raw).toEqual({ maxWorkingSessions: 3 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("keeps a failed save from replacing the file", async () => {
    const paths = await tempPaths();
    await saveConfig(paths.configFile, { maxWorkingSessions: 4 });
    const before = await readFile(paths.configFile, "utf8");
    await expect(saveConfig(paths.configFile, { maxWorkingSessions: 99 })).rejects.toThrow(ConfigError);
    expect(await readFile(paths.configFile, "utf8")).toBe(before);
  });
});
