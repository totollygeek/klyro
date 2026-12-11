import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { type FormEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";
import { FINAL_TERMINAL_CLOSE, type SessionScreen } from "../../../../src/web/shared";
import { api } from "../../api";
import { backoff, chunks, forwardable, openLink, SCREEN_POLL_MS, screenPath, serverError, terminalUrl } from "./protocol";

type Link =
  | { readonly kind: "live" }
  | { readonly kind: "connecting" }
  | { readonly kind: "retrying"; readonly inSeconds: number; readonly why?: string }
  | { readonly kind: "stopped"; readonly why: string }
  | { readonly kind: "read-only"; readonly why?: string };

/** A screen as the terminal draws it: from the top left, lines ended with CR LF. */
function drawn(screen: string): string {
  return `\x1b[H\x1b[2J${screen.replace(/\n$/, "").replace(/\r?\n/g, "\r\n")}`;
}

/**
 * One session's terminal. On the localhost page it streams the session over
 * a WebSocket and types into it while it has focus; until the stream comes,
 * and while it is away, it shows the screen read every second. Over
 * Tailscale it only shows the screen, read every second.
 */
export function LiveTerminal({ name, remote }: { name: string; remote: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | undefined>(undefined);
  const search = useRef<SearchAddon | undefined>(undefined);
  const findInput = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);
  const [link, setLink] = useState<Link>(remote ? { kind: "read-only" } : { kind: "connecting" });
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState("");

  useEffect(() => {
    const element = box.current;
    if (element === null) return;
    const term = new Terminal({
      scrollback: 5000,
      cursorBlink: !remote,
      disableStdin: remote,
      fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
      fontSize: 13,
      theme: themeColours(element),
      // OSC 8 links from the session's output: http(s) only, never a confirm or a same-tab fallback.
      linkHandler: { activate: (_event, text) => void openLink(text), allowNonHttpProtocols: false },
    });
    const fit = new FitAddon();
    const finder = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(finder);
    term.loadAddon(new WebLinksAddon((_event, uri) => void openLink(uri)));
    term.open(element);
    terminal.current = term;
    search.current = finder;
    term.attachCustomKeyEventHandler((event) => {
      const mod = event.metaKey || event.ctrlKey;
      if (mod && event.key === "Escape") {
        if (event.type === "keydown") term.blur();
        return false;
      }
      if (mod && event.key.toLowerCase() === "f") {
        if (event.type === "keydown") {
          event.preventDefault();
          setFinding(true);
        }
        return false;
      }
      return true;
    });
    const area = term.textarea;
    // Keys go to the session only in typing mode, while the terminal has focus.
    let hasFocus = false;
    const onFocus = () => {
      hasFocus = true;
      setFocused(true);
    };
    const onBlur = () => {
      hasFocus = false;
      setFocused(false);
    };
    area?.addEventListener("focus", onFocus);
    area?.addEventListener("blur", onBlur);
    const fitNow = () => {
      try {
        fit.fit();
      } catch {
        // Not laid out yet.
      }
    };
    fitNow();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(fitNow);
    observer?.observe(element);

    let stopped = false;
    let streamed = false;
    let socket: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    let attempt = 0;
    const encoder = new TextEncoder();

    const readScreen = async () => {
      try {
        const shot = await api<SessionScreen>(screenPath(name, true));
        if (!stopped && !streamed) term.write(drawn(shot.screen));
      } catch {
        // The status line already says the terminal is away.
      }
    };
    const pollScreen = () => {
      if (poll !== undefined) return;
      void readScreen();
      poll = setInterval(() => void readScreen(), SCREEN_POLL_MS);
    };
    const stopPolling = () => {
      if (poll !== undefined) clearInterval(poll);
      poll = undefined;
    };
    const send = (bytes: Uint8Array) => {
      if (socket?.readyState !== WebSocket.OPEN || !streamed) return;
      for (const piece of chunks(bytes)) socket.send(piece);
    };
    const dataSub = term.onData((data) => {
      if (forwardable(data, hasFocus)) send(encoder.encode(data));
    });
    const binarySub = term.onBinary((data) => {
      if (forwardable(data, hasFocus)) send(Uint8Array.from(data, (c) => c.charCodeAt(0) & 0xff));
    });
    const resizeSub = term.onResize(({ cols, rows }) => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ cols, rows }));
    });

    const connect = () => {
      if (stopped) return;
      let why: string | undefined;
      const ws = new WebSocket(terminalUrl(location, name));
      ws.binaryType = "arraybuffer";
      socket = ws;
      ws.onopen = () => ws.send(JSON.stringify({ cols: term.cols, rows: term.rows }));
      ws.onmessage = (event: MessageEvent<ArrayBuffer | string>) => {
        if (typeof event.data === "string") {
          why = serverError(event.data) ?? why;
          return;
        }
        if (!streamed) {
          // The first message is the pane's history and screen.
          streamed = true;
          attempt = 0;
          stopPolling();
          term.reset();
          setLink({ kind: "live" });
        }
        term.write(new Uint8Array(event.data));
      };
      ws.onclose = (event: CloseEvent) => {
        if (stopped) return;
        streamed = false;
        if (FINAL_TERMINAL_CLOSE.has(event.code)) {
          // Trying again cannot help: say why and show nothing more.
          stopped = true;
          stopPolling();
          setLink({ kind: "stopped", why: why ?? `the server closed the terminal (${event.code})` });
          return;
        }
        const wait = backoff(attempt++);
        setLink({ kind: "retrying", inSeconds: wait / 1000, ...(why !== undefined ? { why } : {}) });
        pollScreen();
        retry = setTimeout(connect, wait);
      };
    };

    if (remote) {
      pollScreen();
    } else {
      void readScreen();
      connect();
    }

    return () => {
      stopped = true;
      if (retry !== undefined) clearTimeout(retry);
      stopPolling();
      socket?.close();
      observer?.disconnect();
      area?.removeEventListener("focus", onFocus);
      area?.removeEventListener("blur", onBlur);
      dataSub.dispose();
      binarySub.dispose();
      resizeSub.dispose();
      term.dispose();
      terminal.current = undefined;
      search.current = undefined;
    };
  }, [name, remote]);

  useEffect(() => {
    if (finding) findInput.current?.focus();
  }, [finding]);

  const find = (event: FormEvent) => {
    event.preventDefault();
    if (query !== "") search.current?.findNext(query);
  };
  const findKeys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && event.shiftKey) {
      event.preventDefault();
      if (query !== "") search.current?.findPrevious(query);
    } else if (event.key === "Escape") {
      setFinding(false);
      search.current?.clearDecorations();
      terminal.current?.focus();
    }
  };

  return (
    <div className="terminal">
      {finding && (
        <form className="terminal-find" onSubmit={find} role="search">
          <input ref={findInput} type="search" aria-label="Find in the terminal" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={findKeys} placeholder="Find" />
          <button type="submit" className="secondary">
            Next
          </button>
          <button type="button" className="secondary" onClick={() => query !== "" && search.current?.findPrevious(query)}>
            Previous
          </button>
          <button type="button" className="secondary" onClick={() => setFinding(false)}>
            Close
          </button>
        </form>
      )}
      <div className="terminal-screen" ref={box} />
      <p className={`terminal-status${focused && !remote ? " typing" : ""}`} role="status">
        {statusText(name, remote, focused, link)}
      </p>
    </div>
  );
}

/** The terminal's colours from the page's --term-bg and --term-fg, which follow light and dark mode. */
function themeColours(element: HTMLElement): { background: string; foreground: string } {
  const style = getComputedStyle(element);
  return { background: style.getPropertyValue("--term-bg").trim() || "#12151b", foreground: style.getPropertyValue("--term-fg").trim() || "#e6e9ef" };
}

export function statusText(name: string, remote: boolean, focused: boolean, link: Link): string {
  if (remote) return "Read-only over Tailscale: typing into a session works only on the localhost page of Klyro's machine.";
  if (link.kind === "retrying") return `Not connected${link.why !== undefined ? ` (${link.why})` : ""}; showing the screen every second and trying again in ${link.inSeconds} s.`;
  if (link.kind === "stopped") return `Not connected: ${link.why}. Reload the page to try again.`;
  if (link.kind === "connecting") return `Connecting to ${name}…`;
  if (focused) return `Typing into ${name}: every key goes to it. Cmd/Ctrl+Escape or a click outside stops.`;
  return `Click the terminal to type into ${name}. Cmd/Ctrl+F finds text.`;
}
