import type { Env } from "../paths.js";
import { type ActivityInput, recordActivity } from "../sessions/activity.js";

/**
 * The hooks that only record a session's activity. They run on every turn end
 * and notification, so `bin.ts` runs them without loading the whole CLI.
 */
export const ACTIVITY_HOOKS: ReadonlySet<string> = new Set(["notification", "stop", "session-end"]);

/** What a hook's stdin says, as an activity record; undefined for a hook that records nothing. */
export function hookActivity(hook: string, input: Readonly<Record<string, unknown>>): ActivityInput | undefined {
  const text = (key: string) => (typeof input[key] === "string" ? (input[key] as string) : undefined);
  const transcript = text("transcript_path");
  const path = transcript !== undefined ? { transcriptPath: transcript } : {};
  switch (hook) {
    case "notification": {
      const message = text("message");
      const type = text("notification_type");
      return { event: "notification", ...path, ...(message !== undefined ? { message } : {}), ...(type !== undefined ? { notificationType: type } : {}) };
    }
    case "stop":
      return { event: "stop", ...path };
    case "session-end": {
      const reason = text("reason");
      return { event: "session-end", ...path, ...(reason !== undefined ? { message: reason } : {}) };
    }
    default:
      return undefined;
  }
}

/**
 * Records one activity hook for the Klyro session in `env`. Never fails and
 * prints nothing: a hook must not break the session.
 */
export async function runActivityHook(hook: string, env: Env, stdin: string, stateDir: string, now: number): Promise<void> {
  const session = env.KLYRO_SESSION;
  if (session === undefined || session === "") return;
  let input: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(stdin);
    if (typeof value === "object" && value !== null) input = value as Record<string, unknown>;
  } catch {
    // unreadable input still records the event
  }
  const activity = hookActivity(hook, input);
  if (activity === undefined) return;
  try {
    await recordActivity(stateDir, session, activity, now);
  } catch {
    // The portal then shows the transcript's age alone.
  }
}
