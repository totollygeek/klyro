import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import type { ActivityJson } from "../web/shared.js";

/**
 * What a session last told Klyro through its hooks. Claude Code's hooks write
 * it (`klyro hook …`), and `klyro worker ask` does too. Liveness between hooks
 * comes from the transcript's modification time (its subagents' transcripts
 * included) and from the screen changing, so no hook runs on every tool call.
 */
export const ACTIVITY_EVENTS = [
  /** SessionStart: the session began or resumed; records where its transcript is. */
  "start",
  /** UserPromptSubmit: a message was typed in (by the owner or by Klyro); a turn begins. */
  "prompt",
  /** Notification: Claude Code shows the owner something (a permission prompt, an idle prompt, a question). */
  "notification",
  /** PreToolUse AskUserQuestion: the session asks in chat and waits for an answer. */
  "ask",
  /** `klyro worker ask`: a worker asked its manager and waits for the answer. */
  "worker-ask",
  /** Stop: the turn ended. */
  "stop",
  /** SessionEnd: Claude Code ended (or cleared) the session. */
  "session-end",
] as const;
export type ActivityEvent = (typeof ACTIVITY_EVENTS)[number];

const recordSchema = z.object({
  event: z.enum(ACTIVITY_EVENTS),
  at: z.iso.datetime(),
  transcriptPath: z.string().optional(),
  message: z.string().optional(),
  notificationType: z.string().optional(),
  /** A worker's open question: when it was asked, carried on later records until a typed message answers it. */
  askedAt: z.iso.datetime().optional(),
  question: z.string().optional(),
});
export type ActivityRecord = z.infer<typeof recordSchema>;

/** A session with no transcript write or screen change for this long, and no Stop or wait recorded, is quiet: maybe hung. */
export const QUIET_MS = 10 * 60_000;
/**
 * A record counts as newer than the transcript when it is at most this much
 * older than the last write: Claude Code writes the tool result or the hook's
 * own lines just after the hook ran.
 */
export const RECORD_TOLERANCE_MS = 15_000;

/** Notification types that mean a permission dialog waits for a choice. */
const PERMISSION_TYPES: ReadonlySet<string> = new Set(["permission_prompt"]);
/** Notification types that mean the session waits for typed input or an answer. */
const INPUT_TYPES: ReadonlySet<string> = new Set(["elicitation_dialog", "elicitation_url_dialog", "agent_needs_input"]);

export const ACTIVITY_STATES = [
  "working",
  "waiting-permission",
  "waiting-input",
  "waiting-manager",
  "idle",
  "quiet",
  "needs-trust",
  "exited",
  "gone",
] as const;
export type ActivityState = (typeof ACTIVITY_STATES)[number];

export interface SessionActivity {
  readonly state: ActivityState;
  /** When this state began, as epoch milliseconds. */
  readonly since: number;
  /** The prompt's text or the question, when there is one. */
  readonly detail?: string;
}

/** Session names are tmux-safe (`[A-Za-z0-9_-]`); anything else is never used as a path. */
const SAFE_NAME = /^[A-Za-z0-9_-]{1,200}$/;

function sessionDir(stateDir: string, session: string): string {
  if (!SAFE_NAME.test(session)) throw new Error(`not a Klyro session name: ${session}`);
  return join(stateDir, "sessions", session);
}

export function activityFile(stateDir: string, session: string): string {
  return join(sessionDir(stateDir, session), "activity.json");
}

export async function readActivity(stateDir: string, session: string): Promise<ActivityRecord | undefined> {
  let text: string;
  try {
    text = await readFile(activityFile(stateDir, session), "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  try {
    const parsed = recordSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export interface ActivityInput {
  readonly event: ActivityEvent;
  readonly transcriptPath?: string;
  readonly message?: string;
  readonly notificationType?: string;
}

/**
 * Records what a session just did, keeping the transcript path an earlier hook
 * gave. Three rules keep a wait from being lost:
 * - a worker's open question (`askedAt`, `question`) is carried on every
 *   record until a typed message (the answer) or a new start replaces it;
 * - a Stop while a question is open records the worker as waiting on its
 *   manager again, from when it asked, with the time of the Stop;
 * - an idle-prompt notification does not replace a wait or a Stop already recorded.
 */
export async function recordActivity(stateDir: string, session: string, input: ActivityInput, now: number): Promise<ActivityRecord> {
  const previous = await readActivity(stateDir, session).catch(() => undefined);
  const at = new Date(now).toISOString();
  const transcriptPath = input.transcriptPath ?? previous?.transcriptPath;
  const path = transcriptPath !== undefined ? { transcriptPath } : {};
  let asking: { askedAt?: string; question?: string } = {};
  if (input.event === "worker-ask") {
    asking = { askedAt: at, ...(input.message !== undefined ? { question: input.message.slice(0, 500) } : {}) };
  } else if (input.event !== "prompt" && input.event !== "start" && previous?.askedAt !== undefined) {
    asking = { askedAt: previous.askedAt, ...(previous.question !== undefined ? { question: previous.question } : {}) };
  }
  let record: ActivityRecord;
  if (input.event === "stop" && asking.askedAt !== undefined) {
    record = { event: "worker-ask", at, ...path, ...asking, ...(asking.question !== undefined ? { message: asking.question } : {}) };
  } else if (
    previous !== undefined &&
    input.event === "notification" &&
    input.notificationType === "idle_prompt" &&
    previous.event !== "start" &&
    previous.event !== "prompt"
  ) {
    record = { ...previous, ...path };
  } else {
    record = {
      event: input.event,
      at,
      ...path,
      ...(input.message !== undefined && input.message !== "" ? { message: input.message.slice(0, 500) } : {}),
      ...(input.notificationType !== undefined ? { notificationType: input.notificationType } : {}),
      ...asking,
    };
  }
  await writeFileAtomic(activityFile(stateDir, session), `${JSON.stringify(record)}\n`);
  return record;
}

/**
 * When the session last wrote a transcript: its own, or one of its subagents'
 * (`<project>/<session id>/subagents/*.jsonl`, written while a Task runs).
 * Undefined when none can be read.
 */
export async function transcriptMtime(path: string | undefined): Promise<number | undefined> {
  if (path === undefined) return undefined;
  const times: number[] = [];
  try {
    times.push((await stat(path)).mtimeMs);
  } catch {
    // none yet
  }
  const subagents = join(dirname(path), basename(path, ".jsonl"), "subagents");
  const files = await readdir(subagents).catch((): string[] => []);
  for (const file of files) {
    if (!file.endsWith(".jsonl")) continue;
    try {
      times.push((await stat(join(subagents, file))).mtimeMs);
    } catch {
      // removed meanwhile
    }
  }
  return times.length > 0 ? Math.max(...times) : undefined;
}

/**
 * The screen with what changes while nothing happens taken out: the status
 * line ("esc to interrupt", its elapsed time and token count), digits and
 * spinner glyphs. What is left changes when the session prints something.
 */
export function screenDigest(screen: string): string {
  const kept = screen
    .split("\n")
    .filter((line) => !/esc to interrupt/i.test(line))
    .map((line) => line.replace(/[^A-Za-z\s.,:;/_()[\]'"`-]/g, "").replace(/\s+/g, " ").trim())
    .filter((line) => line !== "")
    .join("\n");
  return createHash("sha256").update(kept).digest("hex");
}

/** `changedAt` is missing until Klyro has seen the screen change once. */
const screenSchema = z.object({ digest: z.string(), changedAt: z.number().optional() });

/**
 * When the session's screen last changed, as far as Klyro saw: each look keeps
 * a digest of it. Undefined on the first look, which proves nothing yet.
 */
export async function screenChangedAt(stateDir: string, session: string, screen: string, now: number): Promise<number | undefined> {
  const file = join(sessionDir(stateDir, session), "screen.json");
  const digest = screenDigest(screen);
  let kept: z.infer<typeof screenSchema> | undefined;
  try {
    const parsed = screenSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    if (parsed.success) kept = parsed.data;
  } catch {
    kept = undefined;
  }
  if (kept?.digest === digest) return kept.changedAt;
  const changedAt = kept === undefined ? undefined : now;
  await writeFileAtomic(file, `${JSON.stringify({ digest, ...(changedAt !== undefined ? { changedAt } : {}) })}\n`);
  return changedAt;
}

/**
 * The option numbers of the Claude Code menu at the bottom of a screen: the
 * last run of numbered lines in it that holds the `❯` cursor. A numbered list
 * in the session's own text has no cursor, so it never counts.
 */
export function menuOptions(screen: string): number[] {
  const lines = screen.trimEnd().split("\n").slice(-25);
  let block: Array<{ n: number; cursor: boolean }> = [];
  let last: typeof block = [];
  for (const line of lines) {
    const match = /^\s*(❯)?\s*(\d)\.\s/.exec(line);
    if (match !== null) {
      block.push({ n: Number(match[2]), cursor: match[1] !== undefined });
      continue;
    }
    // A wrapped option's second line keeps the block going.
    if (block.length > 0 && /^\s{3,}\S/.test(line)) continue;
    if (block.some((b) => b.cursor)) last = block;
    block = [];
  }
  if (block.some((b) => b.cursor)) last = block;
  return last.map((b) => b.n);
}

export interface DeriveInput {
  /** What tmux and the screen say: running, needs-trust, needs-attention (a menu), exited or gone. */
  readonly tmux: "running" | "needs-trust" | "needs-attention" | "exited" | "gone";
  readonly record?: ActivityRecord;
  readonly transcriptMtime?: number;
  /** When the screen last changed, from screenChangedAt; it keeps a session that prints from going quiet. */
  readonly screenChangedAt?: number;
  /** When the session started, epoch milliseconds. */
  readonly startedAt: number;
  readonly now: number;
}

/**
 * What a session is doing, from tmux, its screen, its last hook record and its
 * transcript's age. Pure: the caller reads the files and the clock.
 */
export function deriveActivity(input: DeriveInput): SessionActivity {
  const { record, now } = input;
  const recordAt = record !== undefined ? Date.parse(record.at) : undefined;
  // The last sign of life: a transcript write, the start, or a hook that begins work.
  let lastWrite = Math.max(input.transcriptMtime ?? -Infinity, input.startedAt);
  if (record !== undefined && recordAt !== undefined && (record.event === "start" || record.event === "prompt")) {
    lastWrite = Math.max(lastWrite, recordAt);
  }
  const detail = record?.message !== undefined ? { detail: record.message } : {};

  if (input.tmux === "exited" || input.tmux === "gone") return { state: input.tmux, since: lastWrite };
  if (input.tmux === "needs-trust") return { state: "needs-trust", since: lastWrite };
  if (input.tmux === "needs-attention") {
    // The screen shows a menu; a recorded permission notification says since when and what.
    const fromRecord = record?.event === "notification" && recordAt !== undefined && recordAt + RECORD_TOLERANCE_MS >= lastWrite;
    return { state: "waiting-permission", since: fromRecord ? Math.min(recordAt, now) : lastWrite, ...(fromRecord ? detail : {}) };
  }

  const current = record !== undefined && recordAt !== undefined && recordAt + RECORD_TOLERANCE_MS >= lastWrite;
  if (current && record !== undefined && recordAt !== undefined) {
    switch (record.event) {
      case "notification": {
        const type = record.notificationType ?? "";
        // A permission prompt counts only while the screen shows its menu (handled above):
        // with no menu it was answered, and the tool it allowed may run a long time.
        if (PERMISSION_TYPES.has(type)) break;
        if (INPUT_TYPES.has(type)) return { state: "waiting-input", since: recordAt, ...detail };
        if (type === "idle_prompt") return { state: "idle", since: Math.min(lastWrite, recordAt) };
        break;
      }
      case "ask":
        return { state: "waiting-input", since: recordAt, ...detail };
      case "worker-ask":
        return { state: "waiting-manager", since: Date.parse(record.askedAt ?? record.at), ...detail };
      case "stop":
      case "session-end":
        return { state: "idle", since: recordAt };
      default:
        break;
    }
  }
  // A screen that keeps changing (a build printing output) is alive even while the transcript is still.
  const alive = Math.max(lastWrite, input.screenChangedAt ?? -Infinity);
  if (now - alive > QUIET_MS) return { state: "quiet", since: alive };
  return { state: "working", since: lastWrite };
}

/** The activity as the web page and the CLI's JSON show it. */
export function activityJson(activity: SessionActivity): ActivityJson {
  return {
    state: activity.state,
    since: new Date(activity.since).toISOString(),
    ...(activity.detail !== undefined ? { detail: activity.detail } : {}),
  };
}
