import { sep } from "node:path";
import type { Runner } from "../exec.js";
import { SessionService } from "../sessions/service.js";

/**
 * A worker session's name, as `SessionService.nameFor("worker", …)` makes
 * it. It is also the worker's `COMPOSE_PROJECT_NAME`, so a compose project
 * of that name is Klyro's.
 */
export const WORKER_SESSION = /^klyro-worker-[a-z0-9_-]+-[0-9a-f]{6}$/;

/** An image tag compose gives a worker's project: `<session>-<service>` or `<session>_<service>`. */
const KLYRO_TAG = /^klyro-worker-[a-z0-9_-]+-[0-9a-f]{6}[-_]/;

/** The label a worker puts on what it starts with plain `docker run` or `docker build`. */
export const SESSION_LABEL = "klyro.session";
const PROJECT_LABEL = "com.docker.compose.project";
const WORKING_DIR_LABEL = "com.docker.compose.project.working_dir";

/** A dangling image Klyro made is removed only once it is this old, even while its session lives. */
export const DANGLING_AFTER_MS = 24 * 60 * 60_000;

export type DockerKind = "container" | "network" | "volume" | "image";

export interface DockerItem {
  readonly kind: DockerKind;
  /** What `docker <kind> rm` takes: the id, or a volume's name. */
  readonly id: string;
  readonly name: string;
  /** The worker session that made it. */
  readonly session: string;
  readonly running?: boolean;
  readonly bytes?: number;
  /** An image without a tag. */
  readonly dangling?: boolean;
  readonly createdAt?: number;
}

export interface DockerFindings {
  /** False when docker is not installed or its daemon does not answer; `note` says which. */
  readonly available: boolean;
  readonly note?: string;
  readonly items: DockerItem[];
  /** Resources with signs of more than one owner; never removed. */
  readonly ambiguous: string[];
}

type Labels = Readonly<Record<string, string>>;

/**
 * Finds the Docker resources Klyro's workers made, by evidence only: a
 * compose project or `klyro.session` label naming a worker session, or a
 * compose working folder or bind mount inside a Klyro worktree. Anything
 * with signs of another owner is left. It never runs an unfiltered prune.
 */
export class DockerJanitor {
  constructor(
    private readonly run: Runner,
    /** Klyro's worktrees folder, and its real path when that differs. */
    private readonly roots: readonly string[],
  ) {}

  private docker(args: readonly string[], timeoutMs = 60_000) {
    return this.run("docker", args, { timeoutMs });
  }

  /** Whether docker answers, with its server version or why not. */
  async probe(): Promise<{ available: boolean; detail: string }> {
    const result = await this.docker(["version", "--format", "{{.Server.Version}}"], 15_000);
    if (result.code === 127) return { available: false, detail: "docker is not installed" };
    if (result.code !== 0) return { available: false, detail: "the Docker daemon is not running" };
    return { available: true, detail: `Docker ${result.stdout.trim()}` };
  }

  /**
   * Every resource attributable to a worker session. `known` holds the worker
   * session names Klyro knows (records, worktrees); an image tagged
   * `<name>-…` or `<name>_…` for one of them is that session's.
   */
  async find(known: ReadonlySet<string>): Promise<DockerFindings> {
    const probe = await this.probe();
    if (!probe.available) return { available: false, note: probe.detail, items: [], ambiguous: [] };
    const items: DockerItem[] = [];
    const ambiguous: string[] = [];
    const add = (kind: DockerKind, id: string, name: string, verdict: Verdict, extra: Partial<DockerItem> = {}) => {
      if (verdict.ambiguous !== undefined) ambiguous.push(`${kind} ${name}: ${verdict.ambiguous}`);
      else if (verdict.session !== undefined) items.push({ kind, id, name, session: verdict.session, ...extra });
    };

    for (const c of await this.inspect("container", ["ps", "-aq", "--no-trunc"])) {
      const labels = labelsOf(c, ["Config", "Labels"]);
      const mounts = arrayOf(c.Mounts).filter((m) => m.Type === "bind").map((m) => String(m.Source ?? ""));
      const state = objectOf(c.State);
      add("container", String(c.Id ?? ""), String(c.Name ?? "").replace(/^\//, ""), this.attribute(labels, mounts), { running: state.Running === true });
    }
    for (const n of await this.inspect("network", ["network", "ls", "-q", "--no-trunc"])) {
      add("network", String(n.Id ?? ""), String(n.Name ?? ""), this.attribute(labelsOf(n, ["Labels"]), []));
    }
    for (const v of await this.inspect("volume", ["volume", "ls", "-q"])) {
      const name = String(v.Name ?? "");
      add("volume", name, name, this.attribute(labelsOf(v, ["Labels"]), []));
    }
    for (const i of await this.inspect("image", ["image", "ls", "-aq", "--no-trunc"])) {
      const tags = (Array.isArray(i.RepoTags) ? i.RepoTags : []).filter((t): t is string => typeof t === "string" && t !== "<none>:<none>");
      let verdict = this.attribute(labelsOf(i, ["Config", "Labels"]), []);
      // An image built FROM a worker's image inherits its labels: a label counts only on an image
      // tagged for that session, or with no tag outside Klyro's.
      const labelled = verdict.session;
      if (labelled !== undefined) {
        const own = tags.some((t) => t.startsWith(`${labelled}-`) || t.startsWith(`${labelled}_`));
        const foreign = tags.filter((t) => !KLYRO_TAG.test(t));
        if (!own && foreign.length > 0) verdict = { ambiguous: `labelled for ${labelled} but tagged ${foreign.join(", ")}` };
      }
      const byTag = new Set(tags.flatMap((t) => [...known].filter((name) => t.startsWith(`${name}-`) || t.startsWith(`${name}_`))));
      const sessions = new Set([...(verdict.session !== undefined ? [verdict.session] : []), ...byTag]);
      const final: Verdict =
        verdict.ambiguous !== undefined ? verdict : sessions.size > 1 ? { ambiguous: `points at ${[...sessions].join(", ")}` } : { session: [...sessions][0] };
      const created = Date.parse(String(i.Created ?? ""));
      add("image", String(i.Id ?? ""), tags[0] ?? String(i.Id ?? "").slice(0, 19), final, {
        dangling: tags.length === 0,
        ...(typeof i.Size === "number" ? { bytes: i.Size } : {}),
        ...(Number.isFinite(created) ? { createdAt: created } : {}),
      });
    }
    return { available: true, items, ambiguous };
  }

  /**
   * Removes the items in a safe order: containers (forced, with their
   * anonymous volumes), then networks, volumes and images. One call per item,
   * so one refusal (an image still in use) stops nothing else.
   */
  async remove(items: readonly DockerItem[]): Promise<{ removed: DockerItem[]; notes: string[] }> {
    const removed: DockerItem[] = [];
    const notes: string[] = [];
    const order: DockerKind[] = ["container", "network", "volume", "image"];
    for (const kind of order) {
      for (const item of items.filter((i) => i.kind === kind)) {
        const args = kind === "container" ? ["rm", "-f", "-v", item.id] : [kind, "rm", item.id];
        const result = await this.docker(args);
        if (result.code === 0) removed.push(item);
        else notes.push(`docker could not remove ${kind} ${item.name}: ${firstLine(result.stderr) || "no reason given"}`);
      }
    }
    return { removed, notes };
  }

  /** Lists ids with `list`, then inspects them in batches; an error reads as none. */
  private async inspect(kind: DockerKind, list: readonly string[]): Promise<Array<Record<string, unknown>>> {
    const listed = await this.docker(list);
    if (listed.code !== 0) return [];
    const ids = [...new Set(listed.stdout.split("\n").map((l) => l.trim()).filter((l) => l !== ""))];
    const out: Array<Record<string, unknown>> = [];
    for (let i = 0; i < ids.length; i += 100) {
      const result = await this.docker([kind, "inspect", ...ids.slice(i, i + 100)]);
      // A resource removed between the list and the inspect fails the call; what was found still prints.
      try {
        const parsed: unknown = JSON.parse(result.stdout || "[]");
        if (Array.isArray(parsed)) for (const entry of parsed) if (isObject(entry)) out.push(entry);
      } catch {
        // unreadable: nothing from this batch counts
      }
    }
    return out;
  }

  /**
   * Which session a resource belongs to. Each sign names a session or says
   * "someone else's"; a resource is Klyro's only when every sign that names
   * an owner agrees.
   */
  private attribute(labels: Labels, bindSources: readonly string[]): Verdict {
    const sessions = new Set<string>();
    const project = labels[PROJECT_LABEL];
    if (project !== undefined && WORKER_SESSION.test(project)) sessions.add(project);
    const own = labels[SESSION_LABEL];
    if (own !== undefined && WORKER_SESSION.test(own)) sessions.add(own);
    let foreign: string | undefined;
    const workingDir = labels[WORKING_DIR_LABEL];
    if (workingDir !== undefined && workingDir !== "") {
      const session = this.sessionForPath(workingDir);
      if (session !== undefined) sessions.add(session);
      else foreign = `its compose folder ${workingDir} is outside Klyro's worktrees`;
    }
    for (const source of bindSources) {
      const session = this.sessionForPath(source);
      if (session !== undefined) sessions.add(session);
    }
    if (sessions.size === 0) return {};
    if (foreign !== undefined) return { ambiguous: `labelled for ${[...sessions].join(", ")} but ${foreign}` };
    if (sessions.size > 1) return { ambiguous: `points at ${[...sessions].join(", ")}` };
    return { session: [...sessions][0] };
  }

  /** The worker session whose worktree holds `path`, if any. */
  sessionForPath(path: string): string | undefined {
    for (const root of this.roots) {
      if (!path.startsWith(root + sep)) continue;
      const [owner, repo, number] = path.slice(root.length + 1).split(sep);
      if (owner === undefined || repo === undefined || number === undefined || !/^\d+$/.test(number)) return undefined;
      return SessionService.nameFor("worker", { owner, repo, number: Number(number) });
    }
    return undefined;
  }
}

interface Verdict {
  readonly session?: string | undefined;
  readonly ambiguous?: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectOf(value: unknown): Record<string, unknown> {
  return isObject(value) ? value : {};
}

function arrayOf(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

function labelsOf(entry: Record<string, unknown>, path: readonly string[]): Labels {
  let node: unknown = entry;
  for (const key of path) node = objectOf(node)[key];
  const labels: Record<string, string> = {};
  for (const [key, value] of Object.entries(objectOf(node))) if (typeof value === "string") labels[key] = value;
  return labels;
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}
