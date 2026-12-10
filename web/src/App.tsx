import { type MouseEvent, useEffect, useState } from "react";
import { Decisions } from "./views/Decisions";
import { Now } from "./views/Now";
import { Settings } from "./views/Settings";
import { Shipped } from "./views/Shipped";

export const VIEWS = [
  { path: "/now", label: "Now" },
  { path: "/decisions", label: "Decisions" },
  { path: "/shipped", label: "Shipped" },
  { path: "/settings", label: "Settings" },
] as const;
type ViewPath = (typeof VIEWS)[number]["path"];

/** "/inbox" is the address sessions and older messages give for the decisions view. */
export function viewFor(pathname: string): ViewPath {
  if (pathname === "/inbox") return "/decisions";
  return VIEWS.find((v) => v.path === pathname)?.path ?? "/now";
}

export function App() {
  const [path, setPath] = useState<ViewPath>(() => viewFor(location.pathname));

  useEffect(() => {
    const onPop = () => setPath(viewFor(location.pathname));
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    const label = VIEWS.find((v) => v.path === path)?.label ?? "";
    document.title = `${label} · Klyro`;
  }, [path]);

  const go = (event: MouseEvent<HTMLAnchorElement>, to: ViewPath) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    if (to !== path) history.pushState(null, "", to);
    setPath(to);
  };

  return (
    <div className="shell">
      <header className="top">
        <span className="brand">Klyro</span>
        <nav aria-label="Views">
          {VIEWS.map((v) => (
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
      </main>
    </div>
  );
}
