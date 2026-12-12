import type { ActionRequest, ActionResult, AwayResult } from "../../src/web/shared-actions";
import { api } from "./api";
import { signWithPasskey } from "./passkey";

/** The route and body each action sends; the server answers with the command it ran. */
export async function runAction(request: ActionRequest, remote = false): Promise<ActionResult> {
  switch (request.kind) {
    case "track-add":
      return api("/api/tracks/add", { issue: request.issue });
    case "track-remove":
      return api("/api/tracks/remove", { issue: request.issue });
    case "session-start":
      return api("/api/sessions/start", { role: request.role, issue: request.issue, ...(request.track !== undefined ? { track: request.track } : {}) });
    case "ticket-claim":
      return api("/api/tickets/claim", { issue: request.issue });
    case "session-stop":
      return api("/api/sessions/stop", { session: request.session, keepWorktree: request.keepWorktree, force: request.force });
    case "session-send":
      return api("/api/sessions/send", { session: request.session, text: request.text });
    case "session-choose":
      return api("/api/sessions/choose", { session: request.session, option: request.option });
    case "session-peek":
      return api("/api/sessions/peek", { session: request.session, lines: request.lines });
    case "ticket-status":
      return api("/api/tickets/status", { issue: request.issue, status: request.status });
    case "approve-merge":
      return api("/api/tickets/approve-merge", { issue: request.issue });
    case "decision-withdraw":
      return api(`/api/decisions/${encodeURIComponent(request.id)}/withdraw`, { reason: request.reason });
    case "runner":
      return api("/api/jobs/runner", { peek: request.peek });
    case "clerk":
      return api("/api/jobs/clerk", { dryRun: request.dryRun });
    case "track-pause": {
      const change = { kind: "switch", track: request.issue, name: "paused", value: String(request.paused) } as const;
      const assertion = remote ? await signWithPasskey(await api("/api/sign/challenge", { action: { kind: "settings", change } })) : undefined;
      const result = await api<{ command: string }>("/api/settings", { ...change, ...(assertion !== undefined ? { assertion } : {}) });
      return { command: result.command, text: request.paused ? `${request.issue} is paused: the runner claims none of its tickets.` : `${request.issue} runs again.` };
    }
    case "session-attach":
      throw new Error("attaching runs in a terminal; use Open terminal on this page");
    case "away": {
      // Over Tailscale, away mode changes only with a remote passkey's signature over exactly this change.
      const assertion = remote ? await signWithPasskey(await api("/api/sign/challenge", { action: { kind: "away", on: request.on } })) : undefined;
      const result = await api<AwayResult>("/api/away", { on: request.on, ...(assertion !== undefined ? { assertion } : {}) });
      return { command: result.command, text: result.away.away ? "Away mode is on." : "Away mode is off." };
    }
  }
}
