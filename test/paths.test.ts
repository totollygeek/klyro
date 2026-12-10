import { describe, expect, it } from "vitest";
import { resolvePaths } from "../src/paths.js";

describe("resolvePaths", () => {
  it("uses the XDG defaults under home", () => {
    const paths = resolvePaths({}, "/home/me");
    expect(paths.configFile).toBe("/home/me/.config/klyro/config.json");
    expect(paths.stateDir).toBe("/home/me/.local/state/klyro");
    expect(paths.logsDir).toBe("/home/me/.local/state/klyro/logs");
    expect(paths.cacheDir).toBe("/home/me/.local/state/klyro/cache");
  });

  it("honours XDG variables", () => {
    const paths = resolvePaths({ XDG_CONFIG_HOME: "/x/config", XDG_STATE_HOME: "/x/state" }, "/home/me");
    expect(paths.configDir).toBe("/x/config/klyro");
    expect(paths.stateDir).toBe("/x/state/klyro");
  });

  it("ignores relative XDG values, as the spec requires", () => {
    const paths = resolvePaths({ XDG_CONFIG_HOME: "relative/dir", XDG_STATE_HOME: "" }, "/home/me");
    expect(paths.configDir).toBe("/home/me/.config/klyro");
    expect(paths.stateDir).toBe("/home/me/.local/state/klyro");
  });

  it("lets KLYRO_* overrides win over XDG", () => {
    const paths = resolvePaths(
      { KLYRO_CONFIG_DIR: "/k/c", KLYRO_STATE_DIR: "/k/s", XDG_CONFIG_HOME: "/x/config" },
      "/home/me",
    );
    expect(paths.configDir).toBe("/k/c");
    expect(paths.stateDir).toBe("/k/s");
  });
});
