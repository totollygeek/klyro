import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { type Clock, systemClock } from "../clock.js";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";
import { formatIssueRef, type IssueRef, parseIssueRef, sameIssue } from "../tickets/ref.js";

/**
 * The switches as stored: only those the owner set. Kept free of defaults so
 * that reading and saving the file never writes a default into it.
 */
const storedSwitchesSchema = z.strictObject({
  autoMerge: z.boolean().optional(),
  requireSignature: z.boolean().optional(),
  scenarioBeforeMerge: z.boolean().optional(),
  requireBriefReview: z.boolean().optional(),
  paused: z.boolean().optional(),
  readyFloor: z.number().int().min(0).max(50).optional(),
  qualityGate: z.boolean().optional(),
  holdNewDependencies: z.boolean().optional(),
});

/** Per-track switches (SPEC "Per-track switches"), defaults filled in. */
type StoredSwitches = z.infer<typeof storedSwitchesSchema>;
export type TrackSwitches = { [K in keyof StoredSwitches]-?: Exclude<StoredSwitches[K], undefined> };
export type SwitchName = keyof TrackSwitches;

export const DEFAULT_SWITCHES: TrackSwitches = {
  autoMerge: false,
  requireSignature: true,
  scenarioBeforeMerge: false,
  requireBriefReview: true,
  paused: false,
  readyFloor: 2,
  qualityGate: true,
  holdNewDependencies: true,
};

export const SWITCH_NAMES = Object.keys(DEFAULT_SWITCHES) as SwitchName[];

const entrySchema = z.strictObject({
  ref: z.string().refine((text) => {
    try {
      parseIssueRef(text);
      return true;
    } catch {
      return false;
    }
  }, "must be owner/repo#number"),
  addedAt: z.iso.datetime(),
  /** Only the switches the owner set; the rest take their defaults. */
  switches: storedSwitchesSchema.default({}),
});

const fileSchema = z.strictObject({
  version: z.literal(1),
  tracks: z.array(entrySchema),
});

type RegistryFile = z.infer<typeof fileSchema>;

export interface TrackEntry {
  readonly ref: IssueRef;
  readonly addedAt: string;
  readonly switches: TrackSwitches;
}

export class RegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegistryError";
  }
}

/**
 * The tracks this machine runs, kept in the config directory as tracks.json.
 * GitHub holds the tickets; this file holds only which tracks are active and
 * their switches.
 */
export class TrackRegistry {
  constructor(
    private readonly file: string,
    private readonly clock: Clock = systemClock,
  ) {}

  async list(): Promise<TrackEntry[]> {
    return (await this.read()).tracks.map(toEntry);
  }

  async get(ref: IssueRef): Promise<TrackEntry | undefined> {
    return (await this.list()).find((entry) => sameIssue(entry.ref, ref));
  }

  /** Adds a track; returns false when it was already there. */
  add(ref: IssueRef, now: Date): Promise<boolean> {
    return this.locked(() => this.addLocked(ref, now));
  }

  private async addLocked(ref: IssueRef, now: Date): Promise<boolean> {
    const data = await this.read();
    if (data.tracks.some((entry) => sameIssue(parseIssueRef(entry.ref), ref))) return false;
    data.tracks.push({ ref: formatIssueRef(ref), addedAt: now.toISOString(), switches: {} });
    await this.write(data);
    return true;
  }

  /** Removes a track; returns false when it was not there. */
  remove(ref: IssueRef): Promise<boolean> {
    return this.locked(() => this.removeLocked(ref));
  }

  private async removeLocked(ref: IssueRef): Promise<boolean> {
    const data = await this.read();
    const kept = data.tracks.filter((entry) => !sameIssue(parseIssueRef(entry.ref), ref));
    if (kept.length === data.tracks.length) return false;
    await this.write({ ...data, tracks: kept });
    return true;
  }

  /** Sets one switch. `value` is read as JSON (true, false, 3). */
  setSwitch(ref: IssueRef, name: string, value: string): Promise<TrackSwitches> {
    return this.locked(() => this.setSwitchLocked(ref, name, value));
  }

  /** Read-change-write runs under one lock: the CLI and the web page may change tracks at once. */
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(`${this.file}.lock`, { clock: this.clock, waitMs: 30_000, retryMs: 50 }, fn);
  }

  private async setSwitchLocked(ref: IssueRef, name: string, value: string): Promise<TrackSwitches> {
    if (!(SWITCH_NAMES as string[]).includes(name)) {
      throw new RegistryError(`"${name}" is not a track switch; use one of ${SWITCH_NAMES.join(", ")}`);
    }
    const data = await this.read();
    const entry = data.tracks.find((item) => sameIssue(parseIssueRef(item.ref), ref));
    if (entry === undefined) throw new RegistryError(`${formatIssueRef(ref)} is not a track here; add it first`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = value;
    }
    const switches = { ...entry.switches, [name]: parsed };
    const checked = storedSwitchesSchema.safeParse(switches);
    if (!checked.success) throw new RegistryError(`${name}: ${z.prettifyError(checked.error)}`);
    entry.switches = checked.data;
    await this.write(data);
    return withDefaults(checked.data);
  }

  private async read(): Promise<RegistryFile> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return { version: 1, tracks: [] };
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw new RegistryError(`${this.file}: not valid JSON (${(error as Error).message})`);
    }
    const result = fileSchema.safeParse(raw);
    if (!result.success) throw new RegistryError(`${this.file}:\n${z.prettifyError(result.error)}`);
    return result.data;
  }

  private async write(data: RegistryFile): Promise<void> {
    await ensurePrivateDir(dirname(this.file));
    await writeFileAtomic(this.file, `${JSON.stringify(data, null, 2)}\n`);
  }
}

function toEntry(entry: RegistryFile["tracks"][number]): TrackEntry {
  return {
    ref: parseIssueRef(entry.ref),
    addedAt: entry.addedAt,
    switches: withDefaults(entry.switches),
  };
}

/** The stored switches over the defaults; a switch stored as undefined keeps its default. */
function withDefaults(stored: StoredSwitches): TrackSwitches {
  const set = Object.fromEntries(Object.entries(stored).filter(([, value]) => value !== undefined));
  return { ...DEFAULT_SWITCHES, ...set } as TrackSwitches;
}
