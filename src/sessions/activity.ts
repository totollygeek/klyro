import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import type { ActivityJson } from "../web/shared.js";

/**
 * What a session last told Klyro through its hooks. Claude Code's hooks write
 * it (`klyro hook …`), and `klyro worker ask` does too. Liveness between hooks
 * comes from the transcript's modification time, so no hook runs on every
 * tool call.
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
  /** For a worker question: when it was asked. A later Stop keeps the question and this time. */
  askedAt: z.iso.datetime().optional(),
});
export type ActivityRecord = z.infer<typeof recordSchema>;

/** A session with no transcript write for this long, and no Stop or prompt recorded, is quiet: maybe hung. */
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

export function activityFile(stateDir: string, session: string): string {
  if (!SAFE_NAME.test(session)) throw new Error(`not a Klyro session name: ${session}`);
  return join(stateDir, "sessions", session, "activity.json");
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
 * gave. Two rules keep a wait from being lost:
 * - a Stop after `klyro worker ask` keeps the question (the worker ended its
 *   turn to wait for the answer), with the time of the Stop;
 * - an idle-prompt notification does not replace a wait or a Stop already recorded.
 */
export async function recordActivity(stateDir: string, session: string, input: ActivityInput, now: number): Promise<ActivityRecord> {
  const previous = await readActivity(stateDir, session).catch(() => undefined);
  const at = new Date(now).toISOString();
  const transcriptPath = input.transcriptPath ?? previous?.transcriptPath;
  const keep = (): boolean => {
    if (previous === undefined) return false;
    if (input.event === "stop" && previous.event === "worker-ask") return true;
    if (input.event === "notification" && input.notificationType === "idle_prompt") {
      return previous.event !== "start" && previous.event !== "prompt";
    }
    return false;
  };
  let record: ActivityRecord;
  if (previous !== undefined && keep()) {
    record = { ...previous, ...(previous.event === "worker-ask" ? { at } : {}), ...(transcriptPath !== undefined ? { transcriptPath } : {}) };
  } else {
    record = {
      event: input.event,
      at,
      ...(transcriptPath !== undefined ? { transcriptPath } : {}),
      ...(input.message !== undefined && input.message !== "" ? { message: input.message.slice(0, 500) } : {}),
      ...(input.notificationType !== undefined ? { notificationType: input.notificationType } : {}),
      ...(input.event === "worker-ask" ? { askedAt: at } : {}),
    };
  }
  await writeFileAtomic(activityFile(stateDir, session), `${JSON.stringify(record)}\n`);
  return record;
}

/** When the transcript was last written, or undefined when it cannot be read. */
export async function transcriptMtime(path: string | undefined): Promise<number | undefined> {
  if (path === undefined) return undefined;
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return undefined;
  }
}

export interface DeriveInput {
  /** What tmux and the screen say: running, needs-trust, needs-attention (a menu), exited or gone. */
  readonly tmux: "running" | "needs-trust" | "needs-attention" | "exited" | "gone";
  readonly record?: ActivityRecord;
  readonly transcriptMtime?: number;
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
        if (PERMISSION_TYPES.has(type)) return { state: "waiting-permission", since: recordAt, ...detail };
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
  if (now - lastWrite > QUIET_MS) return { state: "quiet", since: lastWrite };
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
