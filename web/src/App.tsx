import { type MouseEvent, useEffect, useState } from "react";
import { Decisions } from "./views/Decisions";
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
      </header>
      <main>
        {path === "/now" && <Now />}
        {path === "/decisions" && <Decisions />}
        {path === "/shipped" && <Shipped />}
        {path === "/settings" && <Settings />}
        {path === "/updates" && <Updates />}
        {path === "/sessions" && <SessionsWorkspace remote={remote} />}
      </main>
    </div>
  );
}
