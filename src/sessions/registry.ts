import { readFile } from "node:fs/promises";
import { z } from "zod";
import { isNotFound, writeFileAtomic } from "../fsutil.js";

export const ROLES = ["manager", "worker", "triage"] as const;
export type Role = (typeof ROLES)[number];

const recordSchema = z.strictObject({
  /** The tmux session name. */
  name: z.string().min(1),
  role: z.enum(ROLES),
  /** The track (manager) or ticket (worker), as `owner/repo#n`; "friction" for the triage session. */
  ref: z.string().min(1),
  cwd: z.string().min(1),
  worktree: z.strictObject({ repoDir: z.string(), path: z.string(), branch: z.string() }).optional(),
  /** A worker's track, as `owner/repo#n`, when the runner started it. */
  track: z.string().optional(),
  /** The generated plugin folder it loaded (src/roles.ts), kept while it runs. */
  plugin: z.string().optional(),
  startedAt: z.iso.datetime(),
});

export type SessionRecord = z.infer<typeof recordSchema>;

const fileSchema = z.strictObject({ version: z.literal(1), sessions: z.array(recordSchema) });

export class SessionRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionRegistryError";
  }
}

/** The sessions Klyro started, kept in `<state>/sessions.json`. */
export class SessionRegistry {
  constructor(private readonly file: string) {}

  async list(): Promise<SessionRecord[]> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw new SessionRegistryError(`${this.file}: not valid JSON (${(error as Error).message})`);
    }
    const parsed = fileSchema.safeParse(raw);
    if (!parsed.success) throw new SessionRegistryError(`${this.file}:\n${z.prettifyError(parsed.error)}`);
    return parsed.data.sessions;
  }

  async get(name: string): Promise<SessionRecord | undefined> {
    return (await this.list()).find((record) => record.name === name);
  }

  /** Adds a record, or replaces the one with the same name. */
  async put(record: SessionRecord): Promise<void> {
    const others = (await this.list()).filter((r) => r.name !== record.name);
    await this.save([...others, recordSchema.parse(record)]);
  }

  async remove(name: string): Promise<boolean> {
    const all = await this.list();
    const kept = all.filter((r) => r.name !== name);
    if (kept.length === all.length) return false;
    await this.save(kept);
    return true;
  }

  private async save(sessions: SessionRecord[]): Promise<void> {
    await writeFileAtomic(this.file, `${JSON.stringify({ version: 1, sessions }, null, 2)}\n`);
  }
}
