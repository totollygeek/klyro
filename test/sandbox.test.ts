import { describe, expect, it } from "vitest";
import {
  buildSessionSettings,
  DEFAULT_ALLOWED_DOMAINS,
  EXCLUDED_COMMANDS,
  parseClaudeVersion,
  sandboxSupport,
  versionAtLeast,
} from "../src/sessions/sandbox.js";
import { fakeRunner } from "./helpers.js";

const base = { stateDir: "/Users/me/.local/state/klyro", configDir: "/Users/me/.config/klyro", allowDomains: [], writable: [] };

describe("buildSessionSettings", () => {
  it("denies credentials and Klyro's secrets to the file tools, with absolute and home-relative patterns only", () => {
    const settings = buildSessionSettings({ ...base, role: "worker", sandbox: true, failIfUnavailable: true });
    const deny = (settings.permissions as { deny: string[] }).deny;
    for (const path of ["~/.ssh", "~/.aws", "~/.gnupg", "~/.config/gh", "~/.netrc", "~/.config/gcloud", "~/.azure", "~/.kube"]) {
      expect(deny).toContain(`Read(${path}/**)`);
      expect(deny).toContain(`Edit(${path}/**)`);
    }
    expect(deny).toContain("Read(//Users/me/.local/state/klyro/decisions/**)");
    expect(deny).toContain("Read(//Users/me/.local/state/klyro/passkey.json)");
    expect(deny).toContain("Edit(//Users/me/.config/klyro/**)");
    expect(deny).toContain("Edit(~/.npmrc)");
    // A single leading slash would anchor at the settings file's folder.
    expect(deny.every((rule) => /^(?:Read|Edit)\((?:~\/|\/\/)/.test(rule))).toBe(true);
  });

  it("turns the worker's sandbox on with no way out, a strict allowlist the owner can extend, and credentials-bound commands excluded", () => {
    const settings = buildSessionSettings({
      ...base,
      role: "worker",
      sandbox: true,
      failIfUnavailable: true,
      allowDomains: ["*.example.com", "github.com"],
      writable: ["~/.gradle"],
    });
    expect(settings.permissions).toMatchObject({ blockWritesOutsideWorkingDirectories: true });
    expect(settings.sandbox).toEqual({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      excludedCommands: [...EXCLUDED_COMMANDS],
      filesystem: { allowWrite: expect.arrayContaining(["~/.npm", "~/.gradle"]) },
      network: { allowedDomains: [...DEFAULT_ALLOWED_DOMAINS, "*.example.com"], strictAllowlist: true },
    });
    expect(DEFAULT_ALLOWED_DOMAINS).toEqual(expect.arrayContaining(["github.com", "api.github.com", "*.githubusercontent.com", "registry.npmjs.org", "pypi.org", "proxy.golang.org", "crates.io"]));
    // Only the package managers' own caches, never a whole cache folder.
    const writes = (settings.sandbox as { filesystem: { allowWrite: string[] } }).filesystem.allowWrite;
    for (const cache of ["~/.cache/pip", "~/.zuke", "~/.cargo/registry"]) expect(writes).toContain(cache);
    for (const broad of ["~/.cache", "~/Library/Caches", "~"]) expect(writes).not.toContain(broad);
  });

  it("gives a manager or the triage the deny rules alone", () => {
    for (const role of ["manager", "triage"] as const) {
      const settings = buildSessionSettings({ ...base, role, sandbox: false, failIfUnavailable: false });
      expect(Object.keys(settings)).toEqual(["permissions"]);
    }
  });
});

describe("sandboxSupport", () => {
  it("probes Seatbelt on macOS, and bubblewrap and socat on Linux", async () => {
    expect(await sandboxSupport("darwin", fakeRunner(() => ({ code: 0 })).run)).toMatchObject({ ok: true });
    expect(await sandboxSupport("darwin", fakeRunner(() => ({ code: 1 })).run)).toMatchObject({ ok: false });
    expect(await sandboxSupport("linux", fakeRunner(() => ({ code: 0 })).run)).toMatchObject({ ok: true });
    const noSocat = fakeRunner((program) => (program === "socat" ? undefined : { code: 0 })).run;
    expect(await sandboxSupport("linux", noSocat)).toEqual({ ok: false, detail: expect.stringMatching(/^socat missing/) });
    expect((await sandboxSupport("win32", fakeRunner(() => ({ code: 0 })).run)).ok).toBe(false);
  });

  it("reads Claude Code's version", () => {
    expect(parseClaudeVersion("2.1.336 (Claude Code)")).toEqual([2, 1, 336]);
    expect(parseClaudeVersion("claude")).toBeUndefined();
    expect(versionAtLeast([2, 1, 336], [2, 1, 314])).toBe(true);
    expect(versionAtLeast([2, 1, 300], [2, 1, 314])).toBe(false);
    expect(versionAtLeast([3, 0, 0], [2, 1, 314])).toBe(true);
  });
});
