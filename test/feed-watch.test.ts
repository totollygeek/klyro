import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { AwayMode } from "../src/away.js";
import { type ContextDeps, feedWatch } from "../src/context.js";
import { writeAdditions } from "../src/roles.js";
import { recordTriageStart, resumeTriage } from "../src/triage-cost.js";
import { recordRequested, UPDATE_FILES, updateDir } from "../src/updates.js";
import { FakeClock, tempDir } from "./helpers.js";

/** Every file under `dir`, as full paths. */
async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

describe("feedWatch", () => {
  it("watches the files the real writers write, under the group that reloads their views", async () => {
    const stateDir = await tempDir();
    const configDir = await tempDir();
    const deps = { paths: { configDir, configFile: join(configDir, "config.json"), stateDir, logsDir: stateDir, cacheDir: stateDir }, root: configDir } as unknown as ContextDeps;
    const clock = new FakeClock(Date.parse("2026-12-11T12:00:00Z"));

    await new AwayMode({ stateDir, clock, config: () => Promise.reject(new Error("not read")) }).set(true);
    await recordTriageStart(stateDir, clock.now(), 1);
    await resumeTriage(stateDir, clock.now());
    await recordRequested(stateDir, clock.now());
    await writeAdditions(configDir, "worker", "Keep PRs small.");

    const groups = feedWatch(deps);
    const groupOf = (file: string) => groups.find((g) => g.paths.some((p) => p === file || p === dirname(file)))?.what;
    const written = [...(await filesUnder(stateDir)), ...(await filesUnder(configDir))];
    expect(Object.fromEntries(written.map((f) => [f.slice(f.startsWith(stateDir) ? stateDir.length : configDir.length), groupOf(f)]))).toEqual({
      "/away": "away",
      "/triage-runs.jsonl": "improve",
      "/triage.resumed": "improve",
      [join(updateDir(stateDir), "requested.json").slice(stateDir.length)]: "updates",
      "/prompts/worker.md": "config",
    });
    // A running update adds to its log all the time; watching it would reload Now and Updates at every look.
    expect(groupOf(join(updateDir(stateDir), UPDATE_FILES.log))).toBeUndefined();
  });
});
