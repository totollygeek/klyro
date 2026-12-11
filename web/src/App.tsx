import { type MouseEvent, useEffect, useState, useSyncExternalStore } from "react";
import type { AwayView } from "../../src/web/shared-actions";
import { ActionHost, useActions } from "./action-dialog";
import { api } from "./api";
import { liveState, onLiveState } from "./live";
import { usePoll } from "./usePoll";
import { Decisions } from "./views/Decisions";
import { Health } from "./views/Health";
import { Improve } from "./views/Improve";
import { Now } from "./views/Now";
import { Settings } from "./views/Settings";
import { Shipped } from "./views/Shipped";
import { Updates } from "./views/Updates";
import { SessionsWorkspace } from "./views/terminal/SessionsWorkspace";

export const VIEWS = [
  { path: "/now", label: "Now" },
  { path: "/decisions", label: "Decisions" },
  { path: "/sessions", label: "Sessions" },
  { path: "/shipped", label: "Shipped" },
  { path: "/settings", label: "Settings" },
  { path: "/updates", label: "Updates" },
  { path: "/health", label: "Health" },
  { path: "/improve", label: "Improve" },
] as const;

/** Over Tailscale only the inbox and the session list are served. */
export const REMOTE_VIEWS = [
  { path: "/decisions", label: "Decisions" },
  { path: "/sessions", label: "Sessions" },
] as const;
type ViewPath = (typeof VIEWS)[number]["path"] | (typeof REMOTE_VIEWS)[number]["path"];

/** The page is remote when it is not reached as this machine's loopback. */
export function isRemote(hostname: string): boolean {
  return hostname !== "localhost" && hostname !== "127.0.0.1" && hostname !== "[::1]";
}

/** "/inbox" is the address sessions and older messages give for the decisions view. */
export function viewFor(pathname: string, remote = false): ViewPath {
  if (pathname === "/inbox") return "/decisions";
  const views: ReadonlyArray<{ path: ViewPath }> = remote ? REMOTE_VIEWS : VIEWS;
  return views.find((v) => v.path === pathname)?.path ?? (remote ? "/decisions" : "/now");
}

export function App({ remote = isRemote(location.hostname) }: { remote?: boolean }) {
  const views: ReadonlyArray<{ path: ViewPath; label: string }> = remote ? REMOTE_VIEWS : VIEWS;
  const [path, setPath] = useState<ViewPath>(() => viewFor(location.pathname, remote));

  useEffect(() => {
    const onPop = () => setPath(viewFor(location.pathname, remote));
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, [remote]);

  useEffect(() => {
    const label = views.find((v) => v.path === path)?.label ?? "";
    document.title = `${label} · Klyro`;
  }, [path, views]);

  const go = (event: MouseEvent<HTMLAnchorElement>, to: ViewPath) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    // On the localhost page, only /sessions is served with the policy its terminal needs: load it, and leave it, as a page.
    if (!remote && (to === "/sessions" || path === "/sessions")) return;
    event.preventDefault();
    if (to !== path) history.pushState(null, "", to);
    setPath(to);
  };

  return (
    <ActionHost remote={remote}>
      <div className="shell">
        <header className="top">
          <span className="brand">Klyro</span>
          <nav aria-label="Views">
            {views.map((v) => (
              <a key={v.path} href={v.path} aria-current={v.path === path ? "page" : undefined} onClick={(e) => go(e, v.path)}>
                {v.label}
              </a>
            ))}
          </nav>
          <AwayChip />
          <LiveIndicator />
        </header>
        <main>
          {path === "/now" && <Now />}
          {path === "/decisions" && <Decisions />}
          {path === "/shipped" && <Shipped />}
          {path === "/settings" && <Settings />}
          {path === "/updates" && <Updates />}
          {path === "/sessions" && <SessionsWorkspace remote={remote} />}
          {path === "/health" && <Health />}
          {path === "/improve" && <Improve />}
        </main>
      </div>
    </ActionHost>
  );
}

/** Whether the page is following the server's event stream; while it is not, every view polls. */
function LiveIndicator() {
  const state = useSyncExternalStore(onLiveState, liveState);
  const label = state === "live" ? "Live" : state === "reconnecting" ? "Reconnecting…" : "Connecting…";
  const title =
    state === "live" ? "Every view updates as things change." : "The live stream is not open; every view reads again on a timer until it is back.";
  return (
    <span className={`live live-${state}`} role="status" title={title}>
      <span className="live-dot" aria-hidden="true" />
      {label}
    </span>
  );
}

/** Away mode in the header: on or off, why, the away hours, and a button to switch the owner's flag. */
function AwayChip() {
  const { ask } = useActions();
  // Away mode also turns on by the clock, which no stream event reports: keep polling.
  const polled = usePoll(() => api<AwayView>("/api/away"), 60_000, { on: ["away", "config"], always: true });
  const view = polled.data;
  // A server without the away routes shows no chip.
  if (view === undefined) return null;
  const hours = view.hours !== null ? `away hours ${view.hours.start}–${view.hours.end} ${view.timeZone}` : "no away hours";
  const state = !view.away ? "Away off" : view.why === "hours" ? "Away (away hours)" : "Away on";
  const on = !(view.away && view.why === "flag");
  // Away already, by the clock: the owner's flag keeps it on once the hours end.
  const keep = view.away && view.why === "hours";
  const label = keep ? "Keep on" : on ? "Turn on" : "Turn off";
  return (
    <span className={`away-chip${view.away ? " away-on" : ""}`}>
      <span title={hours}>{state}</span>
      <span className="muted small">{hours}</span>
      <button
        type="button"
        className="secondary small-button"
        onClick={() =>
          ask({
            title: keep ? "Keep away mode on after the away hours?" : on ? "Turn away mode on?" : "Turn away mode off?",
            text: keep
              ? "It is on now because of your away hours. This keeps it on after they end, until you type in a session or turn it off."
              : on
                ? "Sessions stop asking in chat and post to the decision inbox instead, until you type in a session or turn it off."
                : "Inside your away hours it still turns on after 30 minutes without a prompt from you.",
            build: () => ({ kind: "away", on }),
            runLabel: label,
          })
        }
      >
        {label}
      </button>
    </span>
  );
}
