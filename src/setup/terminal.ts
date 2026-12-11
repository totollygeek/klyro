import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { createServer } from "node:net";
import { delimiter, dirname, join, sep } from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import type { WizardIo } from "./wizard.js";

/**
 * The PATH the owner's own shell has. The ./zuke launcher puts the Node it
 * downloaded (under ~/.zuke) first on PATH when the owner's is missing or
 * too old; the wizard checks and links against the owner's PATH, not that
 * one, so `npm link` lands where their shell finds it and the jobs keep
 * their shell's PATH.
 */
export function ownerPath(path: string, execPath: string, home: string, zukeNodeHome?: string): string {
  // The launcher keeps its Node under ZUKE_NODE_HOME, by default ~/.zuke/node.
  const zukeDirs = [join(home, ".zuke"), ...(zukeNodeHome !== undefined && zukeNodeHome !== "" ? [zukeNodeHome] : [])].map((dir) => dir.replace(/\/+$/, "") + sep);
  const nodeDir = dirname(execPath);
  if (!zukeDirs.some((dir) => (nodeDir + sep).startsWith(dir))) return path;
  const entries = path.split(delimiter);
  const index = entries.indexOf(nodeDir);
  if (index !== -1) entries.splice(index, 1);
  return entries.join(delimiter);
}

/** The real path of the first executable `name` on `path`. */
export async function findOnPath(name: string, path: string): Promise<string | undefined> {
  for (const dir of path.split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, name);
    try {
      await access(candidate, constants.X_OK);
      return await realpath(candidate);
    } catch {
      // Not here; try the next folder.
    }
  }
  return undefined;
}

export function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

/** Ctrl-C or Ctrl-D at a question: the owner stopped the wizard. */
export class StoppedError extends Error {
  constructor() {
    super("setup stopped");
    this.name = "StoppedError";
  }
}

/** The parts of a readline interface the terminal uses. */
export interface Prompt {
  question(text: string): Promise<string>;
  close(): void;
  on(event: "SIGINT" | "close", listener: () => void): unknown;
}

/** The parts of a child process the terminal uses. */
export interface Child {
  on(event: "error", listener: (error: NodeJS.ErrnoException) => void): unknown;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

export interface TerminalOptions {
  readonly input: NodeJS.ReadStream;
  readonly output: Pick<NodeJS.WriteStream, "write">;
  readonly env: NodeJS.ProcessEnv;
  /** For tests; readline's createInterface on input and output by default. */
  readonly prompt?: () => Prompt;
  /** For tests; child_process.spawn with stdio inherited by default. */
  readonly spawn?: (program: string, args: string[], options: { readonly env: NodeJS.ProcessEnv; readonly cwd?: string }) => Child;
}

/**
 * The wizard's questions, and the hand-over of the terminal to a program it
 * runs. Readline keeps a TTY in raw mode (no echo, no Ctrl-C signal, Enter
 * as \r), so it is closed while a child runs, which puts the terminal back
 * in cooked mode, and opened again afterwards. While a child runs, Ctrl-C
 * goes to the child; the wizard waits for it and goes on.
 */
export class Terminal {
  private rl: Prompt | undefined;
  /** Ctrl-C while no program ran: the next question stops the wizard. */
  private stopped = false;

  constructor(private readonly options: TerminalOptions) {}

  private open(): Prompt {
    if (this.rl !== undefined) return this.rl;
    const rl: Prompt = this.options.prompt?.() ?? (createInterface({ input: this.options.input, output: this.options.output as NodeJS.WriteStream }) as Interface);
    // Readline turns Ctrl-C into this event, and Ctrl-D closes it; both stop the wizard,
    // also when Ctrl-C comes between questions, while the wizard checks something.
    rl.on("SIGINT", () => {
      this.stopped = true;
      rl.close();
    });
    rl.on("close", () => {
      if (this.rl === rl) this.rl = undefined;
    });
    this.rl = rl;
    return rl;
  }

  private async question(text: string): Promise<string> {
    if (this.stopped) throw new StoppedError();
    // A pending question rejects with an AbortError when the interface closes.
    return this.open()
      .question(text)
      .catch((error: unknown) => {
        if (error instanceof Error && (error.name === "AbortError" || (error as NodeJS.ErrnoException).code === "ABORT_ERR")) throw new StoppedError();
        throw error;
      });
  }

  readonly io: WizardIo = {
    say: (text) => this.options.output.write(`${text}\n`),
    ask: async (question, fallback) => {
      const answer = (await this.question(`${question}${fallback !== undefined && fallback !== "" ? ` [${fallback}]` : ""}: `)).trim();
      return answer === "" ? (fallback ?? "") : answer;
    },
    confirm: async (question, fallback) => {
      for (;;) {
        const answer = (await this.question(`${question} ${fallback ? "[Y/n]" : "[y/N]"} `)).trim().toLowerCase();
        if (answer === "") return fallback;
        if (answer === "y" || answer === "yes") return true;
        if (answer === "n" || answer === "no") return false;
      }
    },
  };

  /** Runs a program on the terminal and returns its exit code; 127 when it was not found. */
  interactive(program: string, args: readonly string[], options: { readonly cwd?: string } = {}): Promise<number> {
    this.close();
    const ignore = (): void => {};
    process.on("SIGINT", ignore);
    return new Promise<number>((resolve) => {
      const where = { env: this.options.env, ...(options.cwd !== undefined ? { cwd: options.cwd } : {}) };
      const child: Child = this.options.spawn?.(program, [...args], where) ?? spawn(program, [...args], { stdio: "inherit", ...where });
      child.on("error", (error: NodeJS.ErrnoException) => {
        this.options.output.write(`${program}: ${error.code === "ENOENT" ? "not found" : error.message}\n`);
        resolve(error.code === "ENOENT" ? 127 : 1);
      });
      child.on("exit", (code, signal) => resolve(code ?? (signal !== null ? 130 : 1)));
    }).finally(() => process.off("SIGINT", ignore));
  }

  close(): void {
    const rl = this.rl;
    this.rl = undefined;
    rl?.close();
  }
}
