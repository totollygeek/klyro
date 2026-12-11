import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { guardBash } from "../src/plugin/hooks.js";
import { pluginDir } from "../src/plugin/hooks.js";
import { buildRolePlugin, changeSize, checkAdditions, MAX_ADDITIONS, readAgents, rolePluginRoot, sessionParams } from "../src/roles.js";
import { MAX_ISSUED, PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { buildSessionSettings, WORKER_DENY } from "../src/sessions/sandbox.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { SessionService, TRIAGE_SESSION, type TmuxHost } from "../src/sessions/service.js";
import type { NewSessionOptions, TmuxSession } from "../src/sessions/tmux.js";
import { SettingsService } from "../src/settings.js";
import { parseIssueRef } from "../src/tickets/ref.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const PLUGIN = pluginDir();
const BIN = "/opt/klyro clone/dist/bin.js";

describe("role config", () => {
  it("keeps today's behaviour by default: the triage uses the manager's model and effort, and no agent is overridden", () => {
    const config = parseConfig({});
    expect(config.sessions.triage).toEqual({ model: null, effort: null });
    expect(config.sessions.agents).toEqual({});
    const managed = parseConfig({ sessions: { manager: { model: "opus", effort: "high" } } });
    expect(sessionParams(managed, "triage")).toEqual({ model: "opus", effort: "high" });
    const own = parseConfig({ sessions: { manager: { model: "opus" }, triage: { model: "sonnet" } } });
    expect(sessionParams(own, "triage")).toEqual({ model: "sonnet", effort: null });
    expect(() => parseConfig({ sessions: { agents: { "klyro-lookup": "gpt-5" } } })).toThrow();
    expect(() => parseConfig({ sessions: { agents: { "../x": "opus" } } })).toThrow();
  });
});

describe("checkAdditions", () => {
  it("trims and normalises line endings, and refuses too much text, control characters and hidden direction marks", () => {
    expect(checkAdditions("  a\r\nb\rc\t\n ")).toBe("a\nb\nc");
    expect(checkAdditions("x".repeat(MAX_ADDITIONS))).toHaveLength(MAX_ADDITIONS);
    expect(() => checkAdditions("x".repeat(MAX_ADDITIONS + 1))).toThrow("at most 4000");
    expect(() => checkAdditions("ok\u0000")).toThrow("U+0000");
    expect(() => checkAdditions("ok\u001b[31m")).toThrow("U+001B");
    expect(() => checkAdditions("evil\u202Etxt")).toThrow("U+202E");
    expect(() => checkAdditions("zero\u200Bwidth")).toThrow("U+200B");
  });

  it("measures a change by what it added and removed", () => {
    expect(changeSize("", "hello")).toEqual({ added: 5, removed: 0 });
    expect(changeSize("hello world", "hello there world")).toEqual({ added: 6, removed: 0 });
    expect(changeSize("abcdef", "abXYef")).toEqual({ added: 2, removed: 2 });
    expect(changeSize("abc", "")).toEqual({ added: 0, removed: 3 });
  });
});

async function roleDirs() {
  const root = await tempDir();
  return { stateDir: join(root, "state"), configDir: join(root, "config") };
}

describe("buildRolePlugin", () => {
  it("uses the shipped plugin and writes nothing when no agent is overridden", async () => {
    const { stateDir, configDir } = await roleDirs();
    // Session additions alone need no copy: they go in by --append-system-prompt.
    await mkdir(join(configDir, "prompts"), { recursive: true });
    await writeFile(join(configDir, "prompts", "worker.md"), "Be brief.");
    expect(await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config: parseConfig({}), bin: BIN })).toBe(PLUGIN);
    await expect(stat(rolePluginRoot(stateDir))).rejects.toThrow();
  });

  it("copies the plugin with the agent's model replaced, the additions appended and the CLI named by its absolute path, and reuses the copy", async () => {
    const { stateDir, configDir } = await roleDirs();
    await mkdir(join(configDir, "prompts"), { recursive: true });
    await writeFile(join(configDir, "prompts", "klyro-code-reviewer.md"), "Check SQL migrations twice.\n");
    const config = parseConfig({ sessions: { agents: { "klyro-lookup": "sonnet" } } });
    const dir = await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config, bin: BIN });
    expect(dir.startsWith(rolePluginRoot(stateDir))).toBe(true);

    const agents = await readAgents(dir);
    const shipped = await readAgents(PLUGIN);
    expect(agents.find((a) => a.name === "klyro-lookup")?.model).toBe("sonnet");
    expect(shipped.find((a) => a.name === "klyro-lookup")?.model).toBe("haiku");
    const reviewer = agents.find((a) => a.name === "klyro-code-reviewer");
    // The tools line is the shipped one: tools are never the owner's to change here.
    expect(reviewer?.tools).toBe(shipped.find((a) => a.name === "klyro-code-reviewer")?.tools);
    expect(reviewer?.text).toContain("## Owner's additions for klyro-code-reviewer");
    expect(reviewer?.text.trimEnd().endsWith("Check SQL migrations twice.")).toBe(true);
    expect(reviewer?.model).toBe(shipped.find((a) => a.name === "klyro-code-reviewer")?.model);

    const hooks = await readFile(join(dir, "hooks", "hooks.json"), "utf8");
    expect(hooks).not.toContain("${CLAUDE_PLUGIN_ROOT}/..");
    const commands = Object.values(JSON.parse(hooks).hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)));
    expect(commands.every((c) => c.includes(`"${BIN}" hook `))).toBe(true);
    expect(await readFile(join(dir, "bin", "klyro"), "utf8")).toContain(`'${BIN}' "$@"`);
    expect((await stat(join(dir, "bin", "klyro"))).mode & 0o111).not.toBe(0);
    // The shipped plugin is never changed.
    expect(await readFile(join(PLUGIN, "hooks", "hooks.json"), "utf8")).toContain("${CLAUDE_PLUGIN_ROOT}/../dist/bin.js");

    const again = await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config, bin: BIN });
    expect(again).toBe(dir);
    expect(await readdir(rolePluginRoot(stateDir))).toEqual([dir.split("/").at(-1)]);

    // A change makes a new copy; the old one goes unless a running session uses it.
    const changed = parseConfig({ sessions: { agents: { "klyro-lookup": "opus" } } });
    const next = await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config: changed, bin: BIN, inUse: [dir] });
    expect(next).not.toBe(dir);
    expect((await readdir(rolePluginRoot(stateDir))).sort()).toEqual([dir, next].map((d) => d.split("/").at(-1)).sort());
    await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config: changed, bin: BIN });
    expect(await readdir(rolePluginRoot(stateDir))).toEqual([next.split("/").at(-1)]);
  });
});

describe("buildRolePlugin after a crash", () => {
  const config = parseConfig({ sessions: { agents: { "klyro-lookup": "sonnet" } } });

  it("never reuses a copy cut short while it was removed: the marker is there but the hooks are gone", async () => {
    const { stateDir, configDir } = await roleDirs();
    const dir = await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config, bin: BIN });
    await rm(join(dir, "hooks"), { recursive: true });
    expect(await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config, bin: BIN })).toBe(dir);
    expect(await readFile(join(dir, "hooks", "hooks.json"), "utf8")).toContain(`${BIN}\\" hook guard-bash`);
  });

  it("rebuilds over a copy that has files but no marker, or a marker for another hash", async () => {
    const { stateDir, configDir } = await roleDirs();
    const dir = await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config, bin: BIN });
    await rm(join(dir, ".klyro-generated"));
    expect(await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config, bin: BIN })).toBe(dir);
    expect((await readFile(join(dir, ".klyro-generated"), "utf8")).length).toBe(64);
    await writeFile(join(dir, ".klyro-generated"), "");
    await writeFile(join(dir, "hooks", "hooks.json"), "{}");
    await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config, bin: BIN });
    expect(await readFile(join(dir, "hooks", "hooks.json"), "utf8")).toContain("guard-bash");
  });

  it("removes temporary folders a dead run left once they are an hour old", async () => {
    const { stateDir, configDir } = await roleDirs();
    const root = rolePluginRoot(stateDir);
    await mkdir(join(root, ".tmp-old"), { recursive: true });
    await mkdir(join(root, ".tmp-new"), { recursive: true });
    const now = Date.now();
    await utimes(join(root, ".tmp-old"), new Date(now - 2 * 3_600_000), new Date(now - 2 * 3_600_000));
    const dir = await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config, bin: BIN, now });
    expect((await readdir(root)).sort()).toEqual([".tmp-new", dir.split("/").at(-1)].sort());
  });

  it("quotes a CLI path with a quote, a dollar, a space and an apostrophe so the hooks and shim run that exact file", async () => {
    const { stateDir, configDir } = await roleDirs();
    const bin = `/opt/a "b" $HOME it's/dist/bin.js`;
    const dir = await buildRolePlugin({ pluginDir: PLUGIN, stateDir, configDir, config, bin });
    const hooks = JSON.parse(await readFile(join(dir, "hooks", "hooks.json"), "utf8")) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
    const command = hooks.hooks.SessionStart?.[0]?.hooks[0]?.command ?? "";
    // The shell sees the path as one word, exactly as given.
    const words = execFileSync("/bin/sh", ["-c", command.replace(/^.*?; /, "printf '%s\\n' ").replace(/ hook session-start$/, "")], { env: { KLYRO_NODE: "node" } }).toString().trim().split("\n");
    expect(words).toEqual(["node", bin]);
    const shim = (await readFile(join(dir, "bin", "klyro"), "utf8")).replace('exec "${KLYRO_NODE:-node}"', "printf '%s\\n'");
    expect(execFileSync("/bin/sh", ["-c", shim, "sh"]).toString().trim()).toBe(bin);
  });
});

describe("prompt challenges", () => {
  it("keeps at most 32 challenges, dropping the oldest", async () => {
    const root = await tempDir();
    const passkeys = new PasskeyStore(join(root, "passkey.json"));
    await passkeys.save({ id: "a2V5", publicKey: "x", counter: 0, registeredAt: new Date(0).toISOString() });
    const signer = new Signer({ passkeys, clock: new FakeClock(), origin: "http://localhost:6767" });
    for (let i = 0; i < MAX_ISSUED + 8; i += 1) await signer.promptOptions("worker", `t${i}`);
    expect((signer as unknown as { issued: Map<string, unknown> }).issued.size).toBe(MAX_ISSUED);
  });
});

class FakeTmux implements TmuxHost {
  readonly sessions = new Map<string, TmuxSession & { options: NewSessionOptions }>();
  async newSession(options: NewSessionOptions): Promise<void> {
    this.sessions.set(options.name, { name: options.name, alive: true, createdAt: "", options });
  }
  async list(): Promise<TmuxSession[]> {
    return [...this.sessions.values()];
  }
  async send(): Promise<void> {}
  async capture(): Promise<string> {
    return "";
  }
  async kill(name: string): Promise<boolean> {
    return this.sessions.delete(name);
  }
  attachCommand(name: string): readonly string[] {
    return [name];
  }
}

describe("sessions with role settings", () => {
  async function start(config: Record<string, unknown>, additions: Record<string, string> = {}) {
    const { stateDir, configDir } = await roleDirs();
    await mkdir(join(configDir, "prompts"), { recursive: true });
    for (const [role, text] of Object.entries(additions)) await writeFile(join(configDir, "prompts", `${role}.md`), text);
    const tmux = new FakeTmux();
    const registry = new SessionRegistry(join(stateDir, "sessions.json"));
    const svc = new SessionService({
      tmux,
      workspaces: { ensureWorktree: async () => ({ repoDir: "/r", path: "/wt", branch: "klyro/1" }), removeWorktree: async () => {} },
      registry,
      config: parseConfig(config),
      stateDir,
      clock: new FakeClock(),
      pluginDir: PLUGIN,
      roles: { configDir, bin: BIN },
    });
    return { svc, tmux, registry, stateDir };
  }

  it("starts the triage with its own model and effort, and the owner's additions after the shipped prompt", async () => {
    const { svc, tmux } = await start({ sessions: { manager: { model: "opus" }, triage: { model: "sonnet", effort: "low" } } }, { triage: "Group by repo first." });
    await svc.startTriage("go");
    const command = tmux.sessions.get(TRIAGE_SESSION)?.options.command ?? [];
    expect(command.slice(0, 7)).toEqual(["claude", "--name", TRIAGE_SESSION, "--model", "sonnet", "--effort", "low"]);
    expect(command[command.indexOf("--plugin-dir") + 1]).toBe(PLUGIN);
    const append = command[command.indexOf("--append-system-prompt") + 1] ?? "";
    expect(append).toContain("## Owner's additions for triage");
    expect(append).toContain("never override the Klyro rules");
    expect(append.endsWith("Group by repo first.")).toBe(true);
    expect(command.slice(-2)).toEqual(["--", "go"]);
  });

  it("adds nothing for a role without additions, and loads the generated plugin it records while the session runs", async () => {
    const { svc, tmux, registry, stateDir } = await start({ sessions: { agents: { "klyro-gatherer": "haiku" } } });
    const view = await svc.startManager(parseIssueRef("o/r#1"), { prompt: "go" });
    const command = tmux.sessions.get(view.record.name)?.options.command ?? [];
    expect(command).not.toContain("--append-system-prompt");
    const plugin = command[command.indexOf("--plugin-dir") + 1] ?? "";
    expect(plugin.startsWith(rolePluginRoot(stateDir))).toBe(true);
    expect((await registry.list())[0]?.plugin).toBe(plugin);
  });

  it("refuses to start a session whose additions file was edited by hand into something invalid", async () => {
    const { svc } = await start({}, { worker: "bad\u0007bell" });
    await expect(svc.startWorker(parseIssueRef("o/r#2"), { prompt: "go" })).rejects.toThrow("additions for worker are not valid");
  });
});

describe("SettingsService role changes", () => {
  async function settings() {
    const root = await tempDir();
    const configDir = join(root, "config");
    const logFile = join(root, "settings.log");
    const svc = new SettingsService({
      configFile: join(configDir, "config.json"),
      registry: new TrackRegistry(join(configDir, "tracks.json")),
      logFile,
      clock: new FakeClock(),
      configDir,
      pluginDir: PLUGIN,
    });
    return { svc, configDir, logFile };
  }

  it("sets a session's model and effort and an agent's model through the config, logging each command", async () => {
    const { svc, configDir, logFile } = await settings();
    expect((await svc.setRole("triage", "effort", "low", "cli")).command).toBe("klyro role set triage effort low");
    await svc.setRole("klyro-editor", "model", "opus", "page");
    const raw = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
    expect(raw).toEqual({ sessions: { triage: { effort: "low" }, agents: { "klyro-editor": "opus" } } });
    await svc.setRole("klyro-editor", "model", "default", "cli");
    expect(JSON.parse(await readFile(join(configDir, "config.json"), "utf8")).sessions.agents).toEqual({});
    await expect(svc.setRole("klyro-editor", "effort", "high", "cli")).rejects.toThrow("only its model");
    await expect(svc.setRole("triage", "effort", "huge", "cli")).rejects.toThrow();
    await expect(svc.setRole("janitor", "model", "opus", "cli")).rejects.toThrow("is not a role");
    expect((await svc.recent()).map((e) => e.command)).toEqual([
      "klyro role set klyro-editor model default",
      "klyro role set klyro-editor model opus",
      "klyro role set triage effort low",
    ]);
    expect((await readFile(logFile, "utf8")).trim().split("\n")).toHaveLength(3);
  });

  it("writes additions owner-only and logs only their size", async () => {
    const { svc, configDir } = await settings();
    const result = await svc.setPrompt("manager", "Answer in Bulgarian.\r\n", "cli");
    expect(result).toEqual({ command: "klyro role prompt manager --file <file>", added: 20, removed: 0 });
    const file = join(configDir, "prompts", "manager.md");
    expect(await readFile(file, "utf8")).toBe("Answer in Bulgarian.\n");
    expect((await stat(file)).mode & 0o077).toBe(0);
    const [entry] = await svc.recent();
    expect(entry?.note).toContain("+20/-0 characters");
    expect(JSON.stringify(await svc.recent())).not.toContain("Bulgarian");
    await svc.setPrompt("manager", "", "cli");
    await expect(stat(file)).rejects.toThrow();
  });
});

describe("the CLI", () => {
  it("prints a role's effective prompt and changes it from a file", async () => {
    const paths = await tempPaths();
    const out: string[] = [];
    const program = (args: string[]) =>
      buildProgram({ env: {}, paths, run: fakeRunner(() => undefined).run, out: (t) => out.push(t), fail: () => {}, interactive: async () => 0, clock: new FakeClock() }).parseAsync(
        ["node", "klyro", ...args],
      );
    const file = join(await tempDir(), "add.md");
    await writeFile(file, "Keep PRs under 300 lines.");
    await program(["role", "prompt", "worker", "--file", file]);
    expect(out.join("")).toContain("klyro role prompt worker --file <file> (+25/-0 characters)");
    out.length = 0;
    await program(["role", "show", "worker"]);
    const shown = out.join("");
    expect(shown).toContain("# Klyro rules");
    expect(shown.trimEnd().endsWith("Keep PRs under 300 lines.")).toBe(true);
    out.length = 0;
    await program(["role", "list"]);
    expect(out.join("")).toContain("klyro-lookup  agent  model haiku (shipped)");
  });
});

describe("workers cannot change roles", () => {
  it("denies every `klyro role` command to a worker, and `role set` and `role prompt` to every session's guard", () => {
    expect(WORKER_DENY).toContain("Bash(klyro role *)");
    const deny = (buildSessionSettings({ role: "worker", stateDir: "/s", configDir: "/c", sandbox: false, failIfUnavailable: false, allowDomains: [], writable: [] }).permissions as { deny: string[] }).deny;
    expect(deny).toContain("Bash(klyro role *)");
    // Nobody's file tools may change the generated plugin copies or the additions in the config folder.
    expect(deny).toContain("Edit(//s/role-plugin/**)");
    expect(deny).toContain("Edit(//c/**)");
    expect(guardBash("klyro role prompt worker --file x.md", "worker")).toBeDefined();
    expect(guardBash("klyro role show worker", "worker")).toBeDefined();
    expect(guardBash("klyro role set klyro-lookup model opus", "manager")).toBeDefined();
    expect(guardBash("klyro role prompt manager --clear", "manager")).toBeDefined();
    expect(guardBash("klyro role show worker", "manager")).toBeUndefined();
    for (const command of [
      "node /Users/me/klyro/dist/bin.js role set klyro-lookup model opus",
      '"${KLYRO_NODE:-node}" ~/klyro/dist/bin.js role prompt worker --clear',
      "/Users/me/klyro/dist/bin.js role prompt worker --file x.md",
      "npx klyro role prompt worker --file x.md",
      "cd /tmp && npx klyro role set triage model opus",
    ]) expect(guardBash(command, "manager"), command).toBeDefined();
    expect(guardBash("node dist/bin.js role show worker", "manager")).toBeUndefined();
  });
});
