import { createHash, randomBytes } from "node:crypto";
import { chmod, cp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { AGENT_MODELS, type KlyroConfig } from "./config.js";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "./fsutil.js";
import { additionsBlock, effectivePrompt, type RoleView, type RolesView } from "./web/shared.js";

export { additionsBlock, effectivePrompt };

/**
 * Per-role settings and the owner's prompt additions (SPEC "Roles").
 *
 * Roles are the three sessions Klyro starts (manager, worker, triage) and the
 * helper agents shipped in `plugin/agents/`. The shipped prompts stay in the
 * repo and are never changed here: an install changes only by pulling merged
 * PRs. The owner's additions live in `<config>/prompts/<role>.md` and reach a
 * session as `--append-system-prompt` text, and a helper agent through a
 * generated copy of the plugin in the state directory (buildRolePlugin).
 */

export const SESSION_ROLES = ["manager", "worker", "triage"] as const;
export type SessionRole = (typeof SESSION_ROLES)[number];
export type AgentModel = (typeof AGENT_MODELS)[number];
export { AGENT_MODELS };

/** The most characters an owner's additions may hold. */
export const MAX_ADDITIONS = 4_000;

export class RoleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RoleError";
  }
}

export function isSessionRole(role: string): role is SessionRole {
  return (SESSION_ROLES as readonly string[]).includes(role);
}

export interface AgentFile {
  readonly name: string;
  /** Its file name in `agents/`. */
  readonly file: string;
  /** The frontmatter's model, when it names one. */
  readonly model?: string;
  readonly tools?: string;
  readonly text: string;
}

/** The helper agents the plugin ships, by name. */
export async function readAgents(pluginDir: string): Promise<AgentFile[]> {
  const dir = join(pluginDir, "agents");
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  const agents: AgentFile[] = [];
  for (const file of files) {
    const text = await readFile(join(dir, file), "utf8");
    const front = frontmatter(text);
    const name = /^name:\s*(\S+)\s*$/m.exec(front ?? "")?.[1] ?? file.replace(/\.md$/, "");
    const model = /^model:\s*(\S+)\s*$/m.exec(front ?? "")?.[1];
    const tools = /^tools:\s*(.+?)\s*$/m.exec(front ?? "")?.[1];
    agents.push({ name, file, text, ...(model !== undefined ? { model } : {}), ...(tools !== undefined ? { tools } : {}) });
  }
  return agents;
}

/** Every role the owner can tune: the sessions, then the helper agents. */
export async function roleNames(pluginDir: string): Promise<string[]> {
  return [...SESSION_ROLES, ...(await readAgents(pluginDir)).map((a) => a.name)];
}

/** Refuses a name that is not a session role or a shipped helper agent, so it never reaches a path. */
export async function checkRole(pluginDir: string, role: string): Promise<void> {
  const names = await roleNames(pluginDir);
  if (!names.includes(role)) throw new RoleError(`"${role}" is not a role; roles are ${names.join(", ")}`);
}

/** `<config>/prompts`: each role's additions. */
export function promptsDir(configDir: string): string {
  return join(configDir, "prompts");
}

export function additionsFile(configDir: string, role: string): string {
  return join(promptsDir(configDir), `${role}.md`);
}

/** The owner's additions for one role; "" when there are none. */
export async function readAdditions(configDir: string, role: string): Promise<string> {
  try {
    return (await readFile(additionsFile(configDir, role), "utf8")).trim();
  } catch (error) {
    if (isNotFound(error)) return "";
    throw error;
  }
}

/**
 * Checks an owner's additions and returns them as stored: line endings made
 * plain, trimmed. Control characters (other than newline and tab) and the
 * Unicode direction overrides that can hide text are refused, not stripped,
 * so what the owner saw is what is stored.
 */
export function checkAdditions(text: string): string {
  const normal = text.replace(/\r\n?/g, "\n").trim();
  if (normal.length > MAX_ADDITIONS) throw new RoleError(`additions hold at most ${MAX_ADDITIONS} characters; these hold ${normal.length}`);
  const control = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.exec(normal);
  if (control !== null) {
    const code = control[0].codePointAt(0)?.toString(16).padStart(4, "0") ?? "";
    throw new RoleError(`additions may not hold control or hidden characters (U+${code.toUpperCase()})`);
  }
  return normal;
}

/** Characters added and removed between two texts, from their common start and end. */
export function changeSize(before: string, after: string): { added: number; removed: number } {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end += 1;
  return { added: after.length - start - end, removed: before.length - start - end };
}

/** What Klyro ships for a role: the rules and its skill for a session, the agent file for a helper. */
export async function shippedPrompt(pluginDir: string, role: string): Promise<string> {
  if (isSessionRole(role)) {
    const rules = await readFile(join(pluginDir, "rules", "KLYRO-RULES.md"), "utf8");
    const skill = await readFile(join(pluginDir, "skills", role, "SKILL.md"), "utf8").catch(() => "");
    return [rules.trim(), skill.trim()].filter((t) => t !== "").join("\n\n---\n\n");
  }
  const agent = (await readAgents(pluginDir)).find((a) => a.name === role);
  if (agent === undefined) throw new RoleError(`"${role}" is not a role`);
  return agent.text.trim();
}

/** The model and effort a session role starts with; the triage falls back to the manager's. */
export function sessionParams(config: KlyroConfig, role: SessionRole): { model: string | null; effort: string | null } {
  const own = config.sessions[role];
  if (role !== "triage") return own;
  return { model: own.model ?? config.sessions.manager.model, effort: own.effort ?? config.sessions.manager.effort };
}

/** What one agent changes in the generated plugin. */
interface AgentOverride {
  readonly model?: AgentModel;
  readonly additions?: string;
}

export interface RolePluginInput {
  /** The shipped plugin in the clone. */
  readonly pluginDir: string;
  readonly stateDir: string;
  readonly configDir: string;
  readonly config: KlyroConfig;
  /** The CLI the plugin's hooks and `klyro` shim run: the clone's dist/bin.js. */
  readonly bin: string;
  /** Generated folders a running session still uses; they are kept. */
  readonly inUse?: readonly string[];
  /** Now, in ms; temporary folders over an hour old are removed. */
  readonly now?: number;
}

/** Where generated plugin folders go. Sessions may not edit it (src/sessions/sandbox.ts). */
export function rolePluginRoot(stateDir: string): string {
  return join(stateDir, "role-plugin");
}

/**
 * Returns the plugin folder a new session loads: the shipped one when no
 * helper agent has a model or additions of the owner's, otherwise a copy in
 * `<state>/role-plugin/<hash>` with those agents' frontmatter model replaced
 * and the additions appended. The hash covers every shipped file and every
 * override, so an update or a change makes a new copy and an unchanged setup
 * reuses the last one. The copy is built under a temporary name and renamed
 * into place, so a session never loads a half-written one. Copies no running
 * session uses are removed.
 */
export async function buildRolePlugin(input: RolePluginInput): Promise<string> {
  const agents = await readAgents(input.pluginDir);
  const overrides = new Map<string, AgentOverride>();
  for (const agent of agents) {
    const model = input.config.sessions.agents[agent.name];
    const additions = checkStored(agent.name, await readAdditions(input.configDir, agent.name));
    if (model === undefined && additions === "") continue;
    overrides.set(agent.name, { ...(model !== undefined ? { model } : {}), ...(additions !== "" ? { additions } : {}) });
  }
  if (overrides.size === 0) return input.pluginDir;

  const files = await listFiles(input.pluginDir);
  const hash = createHash("sha256");
  hash.update(`klyro-role-plugin\0${input.bin}\0`);
  hash.update(JSON.stringify([...overrides].sort(([a], [b]) => a.localeCompare(b))));
  for (const file of files) {
    hash.update(`\0${file}\0`);
    hash.update(await readFile(join(input.pluginDir, file)));
  }
  const digest = hash.digest("hex");
  const root = rolePluginRoot(input.stateDir);
  const target = join(root, digest.slice(0, 20));
  await ensurePrivateDir(root);
  if (!(await isBuilt(target, digest))) {
    // A folder left half-built or half-removed by a run that died is never reused.
    await removeAside(root, target);
    const tmp = join(root, `${TMP}${randomBytes(6).toString("hex")}`);
    try {
      await cp(input.pluginDir, tmp, { recursive: true });
      await rewriteForCopy(tmp, input.bin);
      for (const agent of agents) {
        const override = overrides.get(agent.name);
        if (override !== undefined) await rewriteAgent(join(tmp, "agents", agent.file), agent.name, override);
      }
      await writeFile(join(tmp, BUILT), digest);
      await rename(tmp, target).catch(async (error: unknown) => {
        // Another start built the same copy first.
        if (!(await isBuilt(target, digest))) throw error;
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
  await prune(root, new Set([target, ...(input.inUse ?? [])]), input.now ?? Date.now());
  return target;
}

const BUILT = ".klyro-generated";
const TMP = ".tmp-";
/** A temporary folder this old belongs to a run that died. */
const STALE_TMP_MS = 60 * 60_000;

function checkStored(role: string, additions: string): string {
  try {
    return checkAdditions(additions);
  } catch (error) {
    throw new RoleError(`the owner's additions for ${role} are not valid (${(error as Error).message}); fix them with \`klyro role prompt ${role}\``);
  }
}

/**
 * A copy is reused only when its marker names the hash it was built for and
 * the files its hooks and shim need are there: a copy cut short by a crash
 * must never load, because a missing guard hook lets every call run.
 */
async function isBuilt(dir: string, digest: string): Promise<boolean> {
  try {
    if ((await readFile(join(dir, BUILT), "utf8")) !== digest) return false;
    await stat(join(dir, "hooks", "hooks.json"));
    await stat(join(dir, "bin", "klyro"));
    return true;
  } catch {
    return false;
  }
}

/** Moves a folder out of the way under a temporary name, then removes it, so it never stays half-removed under its own name. */
async function removeAside(root: string, dir: string): Promise<void> {
  const aside = join(root, `${TMP}${randomBytes(6).toString("hex")}`);
  try {
    await rename(dir, aside);
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }
  await rm(aside, { recursive: true, force: true }).catch(() => undefined);
}

async function listFiles(dir: string, base = dir): Promise<string[]> {
  const out: string[] = [];
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(full, base)));
    else if (entry.isFile()) out.push(relative(base, full));
  }
  return out;
}

const PLUGIN_BIN = "${CLAUDE_PLUGIN_ROOT}/../dist/bin.js";

/**
 * The shipped plugin finds Klyro's CLI beside itself (`../dist/bin.js`);
 * the copy lives in the state directory, so its hooks and `klyro` shim name
 * the clone's CLI by its absolute path. A hook left pointing elsewhere would
 * fail, and the guard hooks fail open, so a copy that still has a relative
 * path is refused.
 */
async function rewriteForCopy(dir: string, bin: string): Promise<void> {
  const hooksFile = join(dir, "hooks", "hooks.json");
  const quoted = bin.replace(/[\\"$`]/g, (c) => `\\${c}`);
  const hooks = (await readFile(hooksFile, "utf8")).replaceAll(PLUGIN_BIN, JSON.stringify(quoted).slice(1, -1));
  if (hooks.includes("${CLAUDE_PLUGIN_ROOT}/..")) throw new RoleError("the plugin's hooks name a path outside the plugin that the generated copy cannot keep");
  await writeFile(hooksFile, hooks);
  const shim = join(dir, "bin", "klyro");
  await writeFile(shim, `#!/bin/sh\n# Klyro's CLI for sessions (generated copy of the plugin).\nexec "\${KLYRO_NODE:-node}" '${bin.replaceAll("'", `'\\''`)}' "$@"\n`);
  await chmod(shim, 0o755);
}

async function rewriteAgent(path: string, name: string, override: AgentOverride): Promise<void> {
  let text = await readFile(path, "utf8");
  if (override.model !== undefined) {
    const front = frontmatter(text);
    if (front === undefined) throw new RoleError(`${name}'s agent file has no frontmatter`);
    const next = /^model:.*$/m.test(front) ? front.replace(/^model:.*$/m, `model: ${override.model}`) : `${front}\nmodel: ${override.model}`;
    text = text.replace(front, next);
  }
  if (override.additions !== undefined) text = `${text.trimEnd()}\n\n${additionsBlock(name, override.additions)}\n`;
  await writeFile(path, text);
}

/** The frontmatter between the leading `---` lines, without them. */
function frontmatter(text: string): string | undefined {
  return /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text)?.[1];
}

async function prune(root: string, keep: ReadonlySet<string>, now: number): Promise<void> {
  for (const entry of await readdir(root)) {
    const dir = join(root, entry);
    if (keep.has(dir)) continue;
    if (entry.startsWith(TMP)) {
      const age = await stat(dir).then((s) => now - s.mtimeMs, () => 0);
      if (age > STALE_TMP_MS) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      continue;
    }
    await removeAside(root, dir).catch(() => undefined);
  }
}

/** Writes or removes a role's additions file, owner-only. */
export async function writeAdditions(configDir: string, role: string, additions: string): Promise<void> {
  const file = additionsFile(configDir, role);
  if (additions === "") {
    await rm(file, { force: true });
    return;
  }
  await ensurePrivateDir(promptsDir(configDir));
  await writeFileAtomic(file, `${additions}\n`);
}

/** Every role with its parameters, its shipped prompt and the owner's additions, for the Settings page and `klyro role list`. */
export async function rolesView(input: { pluginDir: string; configDir: string; config: KlyroConfig; passkey: boolean }): Promise<RolesView> {
  const roles: RoleView[] = [];
  for (const role of SESSION_ROLES) {
    const own = input.config.sessions[role];
    roles.push({
      name: role,
      kind: "session",
      model: own.model,
      effort: own.effort,
      shipped: await shippedPrompt(input.pluginDir, role),
      additions: await readAdditions(input.configDir, role),
    });
  }
  for (const agent of await readAgents(input.pluginDir)) {
    roles.push({
      name: agent.name,
      kind: "agent",
      model: input.config.sessions.agents[agent.name] ?? null,
      ...(agent.model !== undefined ? { shippedModel: agent.model } : {}),
      ...(agent.tools !== undefined ? { tools: agent.tools } : {}),
      shipped: agent.text.trim(),
      additions: await readAdditions(input.configDir, agent.name),
    });
  }
  return { roles, maxAdditions: MAX_ADDITIONS, passkey: input.passkey };
}
