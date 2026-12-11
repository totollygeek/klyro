import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import type { Clock } from "../clock.js";
import type { Runner } from "../exec.js";
import type { Env } from "../paths.js";
import type { SessionRecord } from "../sessions/registry.js";
import { ControlAttachment, type ControlSpawn, spawnControl } from "../sessions/tmux-control.js";
import { sessionEnv, TMUX_SOCKET } from "../sessions/tmux.js";
import { apiPath, matchRoute } from "./api.js";
import { terminalSizeMessage } from "./schemas-terminal.js";
import { HttpError, refuseUpgrade } from "./server.js";
import type { SessionScreen } from "./shared.js";

/** A binary message (keys typed in the browser) larger than this closes the socket; the page sends at most 64 KiB at once. */
export const MAX_INPUT_BYTES = 1024 * 1024;
/** The first message, the terminal's size, must come within this. */
export const HELLO_TIMEOUT_MS = 10_000;
/** Terminal sockets open at once, across every session. */
export const MAX_TERMINALS = 16;
/** Output waiting for a browser that does not read it; past this the socket is closed. */
export const MAX_BUFFERED = 16 * 1024 * 1024;

/**
 * Close codes: GONE says the session is not Klyro's (the page stops trying),
 * 1008 a message the protocol does not allow (the page stops too), and 1011
 * a terminal that could not attach or ended (the page tries again).
 */
export const CLOSE_GONE = 4404;
export const CLOSE_REFUSED = 1008;
export const CLOSE_FAILED = 1011;

export interface SessionTerminalsDeps {
  /** Klyro's session registry: only a session in it is ever shown or attached. */
  readonly registry: { get(name: string): Promise<SessionRecord | undefined> };
  readonly run: Runner;
  readonly env: Env;
  readonly clock: Clock;
  /** Starts the tmux control client; tests pass a fake. */
  readonly spawn?: ControlSpawn;
  /** Runs `fn` after `ms` and returns a cancel; tests pass their own timers. */
  readonly after?: (ms: number, fn: () => void) => () => void;
  readonly log?: (line: string) => void;
  /** Tests lower the output a slow page may leave unread. */
  readonly maxBuffered?: number;
}

const realAfter = (ms: number, fn: () => void): (() => void) => {
  const timer = setTimeout(fn, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

/**
 * The web terminal (SPEC "Web UI", "API"): each session's screen, and a
 * WebSocket that streams a session's pane to the localhost page and types
 * the page's keys into it, through tmux control mode (no pseudo-terminal).
 */
export class SessionTerminals {
  private readonly sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_INPUT_BYTES, perMessageDeflate: false });
  private readonly env: NodeJS.ProcessEnv;
  /** Terminal sockets open or being opened; taken before any await, so upgrades at once cannot pass the cap together. */
  private open = 0;

  constructor(private readonly deps: SessionTerminalsDeps) {
    this.env = sessionEnv(deps.env);
  }

  /** The session's visible screen; with `ansi`, colours and styles stay as escape sequences. */
  async screen(name: string, ansi: boolean): Promise<SessionScreen> {
    const record = await this.deps.registry.get(name);
    if (record === undefined) throw new HttpError(404, `no Klyro session named ${name}`);
    const result = await this.deps.run("tmux", ["-L", TMUX_SOCKET, "capture-pane", "-p", ...(ansi ? ["-e"] : []), "-t", `=${record.name}:`], {
      timeoutMs: 5_000,
      env: this.env,
    });
    if (result.code !== 0) throw new HttpError(404, `${record.name} has no screen to read: ${result.stderr.trim() || "tmux gave no reason"}`);
    return { name: record.name, screen: result.stdout, ansi, at: new Date(this.deps.clock.now()).toISOString() };
  }

  /**
   * An HTTP upgrade on the localhost listener. Only a WebSocket to
   * /api[/v1]/sessions/<name>/terminal is taken, from the loopback, with the
   * Host localhost or 127.0.0.1 on Klyro's port and the Origin of that same
   * page; anything else is refused before the upgrade.
   */
  async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, port: number): Promise<void> {
    const remote = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
    if (remote !== "127.0.0.1" && remote !== "::1") return refuseUpgrade(socket, 403, "only this machine may open a terminal");
    const host = (req.headers.host ?? "").toLowerCase();
    if (host !== `localhost:${port}` && host !== `127.0.0.1:${port}`) return refuseUpgrade(socket, 421, "this server answers only as localhost");
    if (req.headers.origin !== `http://${host}`) return refuseUpgrade(socket, 403, "a terminal opens only from Klyro's own page");
    const url = new URL(req.url ?? "/", `http://${host}`);
    const path = apiPath(url.pathname);
    const match = path === undefined ? undefined : matchRoute("GET", path);
    if (match?.route === undefined || match.route.id !== "getSessionTerminal" || (req.headers.upgrade ?? "").toLowerCase() !== "websocket") {
      return refuseUpgrade(socket, 404, "not found");
    }
    const name = match.params.name ?? "";
    if (this.open >= MAX_TERMINALS) return refuseUpgrade(socket, 503, "too many terminals are open");
    this.open++;
    let released = false;
    // The upgraded WebSocket uses this same connection, so its end frees the slot whatever happened.
    socket.once("close", () => {
      if (released) return;
      released = true;
      this.open--;
    });
    const record = await this.deps.registry.get(name).catch(() => undefined);
    if (socket.destroyed) return;
    this.sockets.handleUpgrade(req, socket, head, (ws) => {
      if (record === undefined) return refuse(ws, `no Klyro session named ${name}`, CLOSE_GONE);
      this.serve(ws, record);
    });
  }

  /** Closes every terminal socket, which detaches its tmux client. */
  close(): void {
    for (const ws of this.sockets.clients) ws.terminate();
    this.sockets.close();
  }

  private serve(ws: WebSocket, record: SessionRecord): void {
    let attachment: ControlAttachment | undefined;
    let closed = false;
    const cancelHello = (this.deps.after ?? realAfter)(HELLO_TIMEOUT_MS, () => {
      if (attachment === undefined) refuse(ws, "the terminal's size did not come within 10 seconds", CLOSE_FAILED);
    });
    ws.on("close", () => {
      closed = true;
      cancelHello();
      attachment?.close();
    });
    ws.on("error", () => {});
    ws.on("message", (data: RawData, isBinary: boolean) => {
      const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      if (isBinary) {
        attachment?.input(bytes);
        return;
      }
      const size = parseSize(bytes.toString("utf8"));
      if (size === undefined) return refuse(ws, "a text message must be the terminal's size: {cols, rows}, each 1 to 1000");
      if (attachment !== undefined) return attachment.resize(size.cols, size.rows);
      cancelHello();
      let opened: ControlAttachment;
      try {
        opened = new ControlAttachment({
          spawn: this.deps.spawn ?? spawnControl,
          env: this.env,
          session: record.name,
          cols: size.cols,
          rows: size.rows,
          ...(this.deps.after !== undefined ? { after: this.deps.after } : {}),
        });
      } catch (error) {
        this.deps.log?.(`terminal for ${record.name} could not start: ${(error as Error).message}`);
        return refuse(ws, `could not attach to ${record.name}: ${(error as Error).message}`, CLOSE_FAILED);
      }
      attachment = opened;
      opened.onExit((reason) => {
        if (!closed) refuse(ws, `the terminal closed: ${reason}`, CLOSE_FAILED);
      });
      opened.ready.then(
        (snapshot) => {
          if (closed) return;
          ws.send(snapshot, { binary: true });
          opened.onOutput((chunk) => {
            if (ws.bufferedAmount > (this.deps.maxBuffered ?? MAX_BUFFERED)) return refuse(ws, "the page does not keep up with the session's output; reload it", CLOSE_FAILED);
            ws.send(chunk, { binary: true });
          });
        },
        (error: unknown) => {
          this.deps.log?.(`terminal for ${record.name} failed: ${(error as Error).message}`);
          refuse(ws, `could not attach to ${record.name}: ${(error as Error).message}`, CLOSE_FAILED);
        },
      );
    });
  }
}

function parseSize(text: string): { cols: number; rows: number } | undefined {
  try {
    const parsed = terminalSizeMessage.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Says why in one text message, then closes. */
function refuse(ws: WebSocket, error: string, code = CLOSE_REFUSED): void {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify({ error }));
  ws.close(code, "refused");
}
