import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { type Clock, systemClock } from "./clock.js";
import type { KlyroConfig } from "./config.js";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "./fsutil.js";
import { withLock } from "./lock.js";

/** After this long without a prompt typed by the owner, away hours count. */
export const IDLE_BEFORE_AWAY_MS = 30 * 60_000;

/**
 * Whether a local time falls in a daily window. The window may cross
 * midnight (23:00 to 07:00); a window that starts where it ends is empty.
 */
export function inWindow(window: { readonly start: string; readonly end: string }, at: number, timeZone: string): boolean {
  const minutes = (hhmm: string) => {
    const [h, m] = hhmm.split(":").map(Number);
    return (h ?? 0) * 60 + (m ?? 0);
  };
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(at));
  const now = Number(parts.find((p) => p.type === "hour")?.value) * 60 + Number(parts.find((p) => p.type === "minute")?.value);
  const start = minutes(window.start);
  const end = minutes(window.end);
  if (start === end) return false;
  return start < end ? now >= start && now < end : now >= start || now < end;
}

export interface AwayState {
  readonly away: boolean;
  /** "flag": the owner said so; "hours": inside away hours and idle. */
  readonly why?: "flag" | "hours";
  readonly since?: string;
}

/**
 * Away mode: the owner set it with `klyro away on`, or it is
 * inside their away hours and they have typed nothing for half an hour.
 * Files under the state directory hold both, so every session and job reads
 * the same answer.
 */
/** `<state>/away`: present while away mode is on. */
export function awayFile(stateDir: string): string {
  return join(stateDir, "away");
}

export class AwayMode {
  constructor(
    private readonly deps: { readonly stateDir: string; readonly clock: Clock; readonly config: () => Promise<KlyroConfig> },
  ) {}

  private get flagFile(): string {
    return awayFile(this.deps.stateDir);
  }

  private get promptFile(): string {
    return join(this.deps.stateDir, "last-owner-prompt");
  }

  async state(): Promise<AwayState> {
    const flag = await readFile(this.flagFile, "utf8").catch((error: unknown) => {
      if (isNotFound(error)) return undefined;
      throw error;
    });
    if (flag !== undefined) return { away: true, why: "flag", since: flag.trim() };
    const { awayHours, timeZone } = await this.deps.config();
    const now = this.deps.clock.now();
    if (awayHours === null || !inWindow(awayHours, now, timeZone)) return { away: false };
    const stamp = await readFile(this.promptFile, "utf8").catch(() => "");
    const last = Date.parse(stamp.trim()) || 0;
    return now - last >= IDLE_BEFORE_AWAY_MS ? { away: true, why: "hours" } : { away: false };
  }

  async set(on: boolean): Promise<void> {
    if (on) {
      await ensurePrivateDir(this.deps.stateDir);
      await writeFileAtomic(this.flagFile, `${new Date(this.deps.clock.now()).toISOString()}\n`);
    } else {
      await rm(this.flagFile, { force: true });
    }
  }

  /** Called for each prompt the owner typed; returns whether it ended away mode. */
  async ownerPrompted(): Promise<boolean> {
    await ensurePrivateDir(this.deps.stateDir);
    await writeFileAtomic(this.promptFile, `${new Date(this.deps.clock.now()).toISOString()}\n`);
    const was = await this.state();
    if (was.why === "flag") {
      await this.set(false);
      return true;
    }
    return false;
  }
}

/**
 * Klyro writes what it types into a session here, so the prompt hook can tell
 * Klyro's messages from the owner's: only the owner's count as the owner
 * being present.
 */
export function sentFile(stateDir: string, session: string): string {
  return join(stateDir, "sent", `${createHash("sha256").update(session).digest("hex").slice(0, 16)}`);
}

export function promptDigest(text: string): string {
  return createHash("sha256").update(text.trim()).digest("hex");
}

/** How many unread messages per session the file remembers; older ones drop off. */
export const SENT_KEEP = 32;

const sentLock = { clock: systemClock, waitMs: 10_000, retryMs: 20 } as const;

/**
 * Adds a message Klyro typed. Messages queue while a session is busy, so the
 * file keeps every one not yet seen by the prompt hook, not only the last.
 */
export async function recordSent(stateDir: string, session: string, text: string): Promise<void> {
  const file = sentFile(stateDir, session);
  await ensurePrivateDir(join(stateDir, "sent"));
  await withLock(`${file}.lock`, sentLock, async () => {
    const lines = [...(await readSent(file)), promptDigest(text)].slice(-SENT_KEEP);
    await writeFileAtomic(file, `${lines.join("\n")}\n`);
  });
}

/** Whether Klyro typed this prompt; a match is used up, so the owner typing the same words later still counts. */
export async function wasSentByKlyro(stateDir: string, session: string, prompt: string): Promise<boolean> {
  const file = sentFile(stateDir, session);
  const lines = await readSent(file);
  const digest = promptDigest(prompt);
  if (!lines.includes(digest)) return false;
  await withLock(`${file}.lock`, sentLock, async () => {
    const now = await readSent(file);
    const at = now.indexOf(digest);
    if (at >= 0) now.splice(at, 1);
    await writeFileAtomic(file, now.length === 0 ? "" : `${now.join("\n")}\n`);
  });
  return true;
}

async function readSent(file: string): Promise<string[]> {
  const text = await readFile(file, "utf8").catch((error: unknown) => {
    if (isNotFound(error)) return "";
    throw error;
  });
  return text.split("\n").filter((line) => line !== "");
}

/** Why a question to the owner is refused while away; the session decides or posts a decision instead. */
export const AWAY_ASK_REASON =
  "The owner is away. Do not ask in chat. When the evidence decides it, decide, and report the choice in one line with its evidence. " +
  "Otherwise post the question to the decision inbox (load `klyro:decision-brief`, then `klyro decision post`) and keep working on what does not depend on it.";
