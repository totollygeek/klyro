import { spawn } from "node:child_process";
import { TMUX_SOCKET } from "./tmux.js";

/**
 * tmux control mode (`tmux -C`), which lets the web terminal follow a
 * session's pane and type into it without a pseudo-terminal of its own: tmux
 * writes one line per event on the client's stdout and reads one command per
 * line on its stdin.
 *
 * - `%output %<pane> <data>`: what the pane's program wrote, with every byte
 *   below 32 and the backslash written as a three-digit octal escape (`\015`).
 * - `%begin <time> <number> <flags>` … `%end` (or `%error`) with the same
 *   time and number: a command's output, one line each. Flags 1 marks a
 *   command this client sent; the block for the attach itself has 0.
 * - `%exit [reason]`: the client is detached; tmux exits after it.
 * - Any other `%` line is a notification (layout, window and session changes).
 */
export type ControlEvent =
  | { readonly kind: "output"; readonly pane: string; readonly data: Buffer }
  | { readonly kind: "block"; readonly fromClient: boolean; readonly error: boolean; readonly lines: readonly Buffer[] }
  | { readonly kind: "exit"; readonly reason?: string }
  | { readonly kind: "notification"; readonly line: string };

const NEWLINE = 0x0a;
const BACKSLASH = 0x5c;

/** Turns `%output` data back into the bytes the program wrote. */
export function unescapeOutput(data: Buffer): Buffer {
  if (!data.includes(BACKSLASH)) return data;
  const out = Buffer.alloc(data.length);
  let n = 0;
  for (let i = 0; i < data.length; i++) {
    const byte = data[i] ?? 0;
    if (byte === BACKSLASH && i + 3 < data.length && isOctal(data[i + 1]) && isOctal(data[i + 2]) && isOctal(data[i + 3])) {
      out[n++] = (((data[i + 1] ?? 0) - 48) * 64 + ((data[i + 2] ?? 0) - 48) * 8 + ((data[i + 3] ?? 0) - 48)) & 0xff;
      i += 3;
    } else {
      out[n++] = byte;
    }
  }
  return out.subarray(0, n);
}

function isOctal(byte: number | undefined): boolean {
  return byte !== undefined && byte >= 0x30 && byte <= 0x37;
}

/**
 * Splits a control client's stdout into events. Lines are bytes, not text: a
 * program's output may hold any bytes, and a chunk may end inside a line or a
 * multi-byte character.
 */
export class ControlParser {
  private rest: Buffer = Buffer.alloc(0);
  private block: { readonly id: string; readonly fromClient: boolean; readonly lines: Buffer[] } | undefined;

  push(chunk: Buffer): ControlEvent[] {
    const data = this.rest.length === 0 ? chunk : Buffer.concat([this.rest, chunk]);
    const events: ControlEvent[] = [];
    let start = 0;
    for (let end = data.indexOf(NEWLINE, start); end !== -1; end = data.indexOf(NEWLINE, start)) {
      const event = this.line(data.subarray(start, end));
      if (event !== undefined) events.push(event);
      start = end + 1;
    }
    this.rest = Buffer.from(data.subarray(start));
    return events;
  }

  private line(raw: Buffer): ControlEvent | undefined {
    const line = raw.length > 0 && raw[raw.length - 1] === 0x0d ? raw.subarray(0, -1) : raw;
    if (this.block !== undefined) {
      const text = line.toString("latin1");
      const close = /^%(end|error) (\d+ \d+) \d+$/.exec(text);
      if (close !== null && close[2] === this.block.id) {
        const done = this.block;
        this.block = undefined;
        return { kind: "block", fromClient: done.fromClient, error: close[1] === "error", lines: done.lines };
      }
      this.block.lines.push(Buffer.from(line));
      return undefined;
    }
    const head = line.subarray(0, Math.min(line.length, 64)).toString("latin1");
    const begin = /^%begin (\d+ \d+) (\d+)$/.exec(head);
    if (begin !== null) {
      this.block = { id: begin[1] ?? "", fromClient: ((Number(begin[2]) || 0) & 1) === 1, lines: [] };
      return undefined;
    }
    if (head.startsWith("%output ")) {
      const space = line.indexOf(0x20, 8);
      if (space === -1) return undefined;
      return { kind: "output", pane: line.subarray(8, space).toString("latin1"), data: unescapeOutput(line.subarray(space + 1)) };
    }
    if (head.startsWith("%extended-output ")) {
      // %extended-output %<pane> <age> ... : <data>
      const marker = line.indexOf(" : ");
      const space = line.indexOf(0x20, 17);
      if (marker === -1 || space === -1) return undefined;
      return { kind: "output", pane: line.subarray(17, space).toString("latin1"), data: unescapeOutput(line.subarray(marker + 3)) };
    }
    if (head === "%exit" || head.startsWith("%exit ")) {
      const reason = line.subarray(6).toString("utf8");
      return reason === "" ? { kind: "exit" } : { kind: "exit", reason };
    }
    if (head.startsWith("%")) return { kind: "notification", line: line.toString("utf8") };
    return undefined;
  }
}

/** A running control client: its stdin, stdout and end. */
export interface ControlProcess {
  write(line: string): void;
  /** Closes stdin; tmux detaches the client and exits. */
  end(): void;
  kill(): void;
  onData(listener: (chunk: Buffer) => void): void;
  onExit(listener: (code: number | null, stderr: string) => void): void;
}

/** Starts a program with piped stdio and no shell; tests pass a fake. */
export type ControlSpawn = (program: string, args: readonly string[], options: { readonly env: NodeJS.ProcessEnv }) => ControlProcess;

export const spawnControl: ControlSpawn = (program, args, options) => {
  const child = spawn(program, [...args], { env: options.env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < 4096) stderr += chunk.toString("utf8");
  });
  // A write after tmux exited fails with EPIPE; the exit handler reports it.
  child.stdin.on("error", () => {});
  return {
    write: (line) => {
      if (child.stdin.writable) child.stdin.write(`${line}\n`);
    },
    end: () => child.stdin.end(),
    kill: () => child.kill(),
    onData: (listener) => child.stdout.on("data", listener),
    onExit: (listener) => {
      child.on("error", (error) => listener(null, error.message));
      child.on("close", (code) => listener(code, stderr));
    },
  };
};

/** A session name as the route allows it; nothing else is ever put in a tmux command. */
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const PANE_ID = /^%\d+$/;
/** Input goes in as `send-keys -H` with this many bytes per command. */
const KEYS_PER_COMMAND = 256;
const HISTORY_LINES = 2000;
/** tmux must answer the attach and the captures within this, or the attach fails. */
export const ATTACH_TIMEOUT_MS = 10_000;
/** After a detach, tmux is killed if it has not exited within this. */
export const KILL_AFTER_MS = 2_000;

type Block = { readonly error: boolean; readonly lines: readonly Buffer[] };

const realAfter = (ms: number, fn: () => void): (() => void) => {
  const timer = setTimeout(fn, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

export interface AttachOptions {
  readonly spawn: ControlSpawn;
  readonly env: NodeJS.ProcessEnv;
  /** The tmux session name, from Klyro's registry. */
  readonly session: string;
  readonly cols: number;
  readonly rows: number;
  /** Runs `fn` after `ms` and returns a cancel; tests pass their own timers. */
  readonly after?: (ms: number, fn: () => void) => () => void;
}

export class ControlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ControlError";
  }
}

/**
 * One browser's view of one session. It attaches a control client, sizes it
 * to the browser, and answers `ready` with the pane's history and screen; it
 * then hands on what the pane's program writes. Closing it detaches the
 * client; the session keeps running.
 */
export class ControlAttachment {
  private readonly process: ControlProcess;
  private readonly parser = new ControlParser();
  /** Called in order, one per command block, synchronously as the block's %end is read. */
  private readonly pending: Array<(block: Block) => void> = [];
  private readonly after: (ms: number, fn: () => void) => () => void;
  private pane: string | undefined;
  private streaming = false;
  private exited = false;
  private ending = false;
  private outputListener: ((data: Buffer) => void) | undefined;
  /** Output that came after the capture, before anyone listened. */
  private queued: Buffer[] = [];
  private exitListener: (reason: string) => void = () => {};
  /** The pane's history and screen as one stream of bytes, then the cursor; rejects when the attach fails. */
  readonly ready: Promise<Buffer>;

  constructor(private readonly options: AttachOptions) {
    if (!SAFE_NAME.test(options.session)) throw new ControlError(`not a session name: ${options.session}`);
    this.after = options.after ?? realAfter;
    this.process = options.spawn("tmux", ["-L", TMUX_SOCKET, "-C", "attach-session", "-t", `=${options.session}`], { env: options.env });
    let failed: (error: Error) => void = () => {};
    this.ready = new Promise<Buffer>((resolve, reject) => {
      failed = reject;
      const cancel = this.after(ATTACH_TIMEOUT_MS, () => {
        reject(new ControlError(`tmux did not answer within ${ATTACH_TIMEOUT_MS / 1000} seconds`));
        this.close();
      });
      this.start().then(
        (snapshot) => {
          cancel();
          resolve(snapshot);
        },
        (error: unknown) => {
          cancel();
          reject(error);
        },
      );
    });
    // Nobody may be waiting yet; the caller's own await reports it.
    this.ready.catch(() => {});
    this.process.onData((chunk) => {
      for (const event of this.parser.push(chunk)) this.event(event);
    });
    this.process.onExit((code, stderr) => {
      this.exited = true;
      const reason = stderr.trim() || (code === 0 ? "the session ended or was detached" : `tmux exited with ${code ?? "a signal"}`);
      failed(new ControlError(reason));
      for (const waiting of this.pending.splice(0)) waiting({ error: true, lines: [Buffer.from(reason)] });
      this.exitListener(reason);
    });
  }

  /** What the pane's program writes after the snapshot `ready` gave, starting with anything already waiting. */
  onOutput(listener: (data: Buffer) => void): void {
    this.outputListener = listener;
    for (const data of this.queued.splice(0)) listener(data);
  }

  onExit(listener: (reason: string) => void): void {
    this.exitListener = listener;
  }

  /** The bytes a key press in the browser makes, typed into the pane as they are. */
  input(bytes: Uint8Array): void {
    if (this.pane === undefined || this.exited) return;
    for (let i = 0; i < bytes.length; i += KEYS_PER_COMMAND) {
      const hex = [...bytes.subarray(i, i + KEYS_PER_COMMAND)].map((b) => b.toString(16).padStart(2, "0")).join(" ");
      this.command(`send-keys -t ${this.pane} -H ${hex}`);
    }
  }

  /** The browser's size; with several viewers, tmux sizes the window to the one most recently active (`window-size latest`). */
  resize(cols: number, rows: number): void {
    if (this.exited) return;
    this.command(`refresh-client -C ${cols}x${rows}`);
  }

  /** Detaches; the session keeps running. A client that does not exit soon after is killed. */
  close(): void {
    if (this.exited || this.ending) return;
    this.ending = true;
    this.process.end();
    this.after(KILL_AFTER_MS, () => {
      if (!this.exited) this.process.kill();
    });
  }

  private async start(): Promise<Buffer> {
    const target = `'=${this.options.session}:'`;
    this.resize(this.options.cols, this.options.rows);
    const info = await this.run(`display-message -p -t ${target} '#{pane_id} #{history_size}'`);
    const [pane = "", history = "0"] = (info[0] ?? Buffer.alloc(0)).toString("latin1").trim().split(" ");
    if (!PANE_ID.test(pane)) throw new ControlError(`tmux named no pane for ${this.options.session}`);
    this.pane = pane;
    // Sent together, so tmux runs them back to back: the history (joined as the lines were written,
    // so the browser wraps them to its own width), the screen as it is, and the cursor right after it.
    // Streaming starts as the last block's %end is read, before any %output that follows it in the
    // same chunk: that output is newer than the screen captured.
    const past = Number(history) > 0 ? this.run(`capture-pane -p -e -J -S -${HISTORY_LINES} -E -1 -t ${pane}`) : Promise.resolve([]);
    const screen = this.run(`capture-pane -p -e -t ${pane}`);
    const cursor = this.run(`display-message -p -t ${pane} '#{cursor_x} #{cursor_y} #{pane_height}'`, () => {
      this.streaming = true;
    });
    const [pastLines, screenLines, cursorLine] = await Promise.all([past, screen, cursor]);
    const [x = "0", y = "0", height = "0"] = (cursorLine[0] ?? Buffer.alloc(0)).toString("latin1").trim().split(" ");
    const lines = [...pastLines, ...screenLines.slice(0, Number(height) || screenLines.length)];
    const text = Buffer.concat(lines.flatMap((line, i) => (i === 0 ? [line] : [Buffer.from("\r\n"), line])));
    const at = Buffer.from(`\x1b[${(Number(y) || 0) + 1};${(Number(x) || 0) + 1}H`);
    return Buffer.concat([Buffer.from("\x1b[H\x1b[2J"), text, at]);
  }

  /**
   * Sends a command and waits for its output block; rejects on %error.
   * `onBlock` runs synchronously when the block ends, before any later line is read.
   */
  private async run(command: string, onBlock?: () => void): Promise<readonly Buffer[]> {
    const block = await new Promise<Block>((resolve) => {
      if (this.exited) {
        resolve({ error: true, lines: [Buffer.from("tmux has exited")] });
        return;
      }
      this.pending.push((done) => {
        if (!done.error) onBlock?.();
        resolve(done);
      });
      this.process.write(command);
    });
    if (block.error) throw new ControlError(block.lines.map((l) => l.toString("utf8")).join(" ").trim() || `tmux refused: ${command.split(" ")[0]}`);
    return block.lines;
  }

  /** A command whose answer nobody waits for; its block is still taken off the queue. */
  private command(command: string): void {
    this.pending.push(() => {});
    this.process.write(command);
  }

  private event(event: ControlEvent): void {
    if (event.kind === "block") {
      // The attach's own block (flags 0) and any other client's are not ours.
      if (event.fromClient) this.pending.shift()?.(event);
      return;
    }
    if (event.kind === "output") {
      if (!this.streaming || event.pane !== this.pane) return;
      if (this.outputListener !== undefined) this.outputListener(event.data);
      else this.queued.push(event.data);
      return;
    }
    if (event.kind === "exit") this.close();
  }
}
