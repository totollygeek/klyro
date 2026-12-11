import type { SessionScreen } from "../../../../src/web/shared";
import { api } from "../../api";
import { usePoll } from "../../usePoll";
import { SCREEN_POLL_MS, screenPath } from "./protocol";

/**
 * A session's screen as plain text, read every second: the Sessions page over
 * Tailscale. It takes no keys, and needs no inline styles, so that page keeps
 * the strict Content-Security-Policy.
 */
export function ScreenView({ name }: { name: string }) {
  const polled = usePoll(() => api<SessionScreen>(screenPath(name, false)), SCREEN_POLL_MS, { key: name, on: [], always: true });
  return (
    <div className="terminal">
      <pre className="terminal-screen terminal-plain" aria-label={`Screen of ${name}`}>
        {polled.data?.screen ?? ""}
      </pre>
      <p className="terminal-status" role="status">
        {polled.error !== undefined
          ? `Could not read the screen: ${polled.error}`
          : "Read-only over Tailscale: typing into a session works only on the localhost page of Klyro's machine."}
      </p>
    </div>
  );
}
