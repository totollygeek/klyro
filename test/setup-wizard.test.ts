import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Child, findOnPath, ownerPath, type Prompt, StoppedError, Terminal } from "../src/setup/terminal.js";
import { type Captured, runWizard, type StepResult, summary, type WizardDeps, type WizardState } from "../src/setup/wizard.js";

const BIN = "/clone/dist/bin.js";

interface Script {
  /** Answers to ask(), in order; a missing one fails the test. */
  readonly asks?: string[];
  /** Answers to confirm(), in order; undefined takes the question's default. */
  readonly confirms?: Array<boolean | undefined>;
  readonly platform?: NodeJS.Platform;
  /** Programs that are not installed. */
  readonly missing?: string[];
  readonly state?: Partial<WizardState>;
  /** Exit codes of interactive programs, by "program arg0". */
  readonly exits?: Record<string, number>;
  readonly ghSignedIn?: boolean;
  readonly dirty?: boolean;
  readonly node?: string;
}

function harness(script: Script = {}) {
  const asks = [...(script.asks ?? [])];
  const confirms = [...(script.confirms ?? [])];
  const said: string[] = [];
  const ran: string[] = [];
  const interactive: string[] = [];
  const configSet: string[] = [];
  /** Questions the script did not expect; the wizard turns a throwing step into "attention", so these are kept here. */
  const unexpected: string[] = [];
  const missing = new Set(script.missing ?? []);

  const captured = (code: number, stdout = "", stderr = ""): Captured => ({ code, stdout, stderr });
  // By default the machine is already set up: linked, installed, a passkey, no Tailscale.
  const state: WizardState = {
    settings: async () => ({ timeZone: "Europe/Sofia", maxWorkingSessions: 3, inboxPort: 6767, remoteEnabled: false }),
    passkeyRegistered: async () => true,
    jobsInstalled: async () => true,
    tracks: async () => [],
    klyroOnPath: async () => BIN,
    portFree: async () => true,
    tailscale: async () => undefined,
    ...script.state,
  };
  const deps: WizardDeps = {
    platform: script.platform ?? "darwin",
    cloneDir: "/clone",
    klyroBin: BIN,
    node: "/usr/local/bin/node",
    io: {
      say: (text) => said.push(text),
      ask: async (question, fallback) => {
        if (asks.length === 0) {
          unexpected.push(question);
          throw new Error(`unexpected question: ${question}`);
        }
        const answer = asks.shift() as string;
        return answer === "" ? (fallback ?? "") : answer;
      },
      confirm: async (question, fallback) => {
        if (confirms.length === 0) {
          unexpected.push(question);
          throw new Error(`unexpected confirm: ${question}`);
        }
        return confirms.shift() ?? fallback;
      },
    },
    run: async (program, args) => {
      ran.push([program, ...args].join(" "));
      if (missing.has(program)) return captured(127);
      if (program === "gh" && args[0] === "auth") return captured(script.ghSignedIn === false ? 1 : 0);
      if (program === "node") return captured(0, `${script.node ?? "v26.1.0"}\n`);
      if (program === "git" && args.includes("status")) return captured(0, script.dirty === true ? " M src/a.ts\n" : "");
      return captured(0);
    },
    interactive: async (program, args) => {
      interactive.push([program, ...args].join(" "));
      if (program === "brew") for (const name of args.slice(1)) missing.delete(name);
      return script.exits?.[`${program} ${args[0] ?? ""}`] ?? 0;
    },
    klyro: async (args) => {
      if (args[0] === "config" && args[1] === "set") configSet.push(`${args[2]}=${args[3]}`);
      if (args[0] === "inbox" && args[1] === "url") return captured(0, "http://localhost:6767/decisions\n");
      return captured(0);
    },
    klyroInteractive: async (args) => {
      interactive.push(["klyro", ...args].join(" "));
      return script.exits?.[`klyro ${args[0] ?? ""}`] ?? 0;
    },
    state,
  };
  const outcome = (results: StepResult[], step: string) => results.find((r) => r.step === step)?.outcome;
  /** Runs the wizard and checks every scripted answer was asked for. */
  const go = async () => {
    const results = await runWizard(deps);
    expect(unexpected).toEqual([]);
    expect({ asks: asks.length, confirms: confirms.length }).toEqual({ asks: 0, confirms: 0 });
    return results;
  };
  return { deps, said, ran, interactive, configSet, outcome, go };
}

/** Settings kept (three asks), and the track skipped (one ask). */
const KEEP_ALL = ["", "", "", ""];

describe("setup wizard", () => {
  it("changes nothing on a machine that is already set up", async () => {
    // The one confirm: reinstall the jobs, default no.
    const h = harness({ asks: KEEP_ALL, confirms: [undefined] });
    const results = await h.go();
    expect(h.configSet).toEqual([]);
    expect(h.interactive).toEqual(["klyro doctor"]);
    expect(h.outcome(results, "Scheduled jobs")).toBe("done");
    expect(h.outcome(results, "Passkey")).toBe("done");
    expect(h.outcome(results, "Phone over Tailscale")).toBe("skipped");
  });

  it("offers brew for missing tools only on macOS", async () => {
    const mac = harness({ missing: ["tmux", "gitleaks"], asks: KEEP_ALL, confirms: [true, undefined] });
    const results = await mac.go();
    expect(mac.interactive).toContain("brew install tmux gitleaks");
    expect(mac.outcome(results, "Tools")).toBe("done");

    const linux = harness({ platform: "linux", missing: ["tmux"], asks: KEEP_ALL, confirms: [undefined] });
    const linuxResults = await linux.go();
    expect(linux.interactive.some((line) => line.startsWith("brew"))).toBe(false);
    expect(linux.said).toContain("missing: tmux (install tmux with your package manager)");
    expect(linux.outcome(linuxResults, "Tools")).toBe("attention");
  });

  it("never offers brew for claude, which has no formula here", async () => {
    const h = harness({ missing: ["claude"], asks: KEEP_ALL, confirms: [undefined] });
    const results = await h.go();
    expect(h.interactive.some((line) => line.startsWith("brew"))).toBe(false);
    expect(results[0]).toMatchObject({ outcome: "attention", detail: "claude" });
  });

  it("offers gh auth login when gh is not signed in", async () => {
    const h = harness({ ghSignedIn: false, asks: KEEP_ALL, confirms: [true, undefined] });
    const results = await h.go();
    expect(h.interactive).toContain("gh auth login");
    expect(results[0]?.detail).toContain("gh is not signed in");
  });

  it("flags a node on PATH older than 26", async () => {
    const h = harness({ node: "v22.11.0", asks: KEEP_ALL, confirms: [undefined] });
    const results = await h.go();
    expect(results[0]).toMatchObject({ outcome: "attention" });
    expect(results[0]?.detail).toContain("older than 26");
  });

  it("warns about a clone with local changes", async () => {
    const h = harness({ dirty: true, asks: KEEP_ALL, confirms: [undefined] });
    expect(h.outcome(await h.go(), "Clone")).toBe("attention");
  });

  it("runs npm link only when klyro on PATH is not this clone", async () => {
    let linked = false;
    const h = harness({ asks: KEEP_ALL, confirms: [true, undefined], state: { klyroOnPath: async () => (linked ? BIN : "/old/klyro/dist/bin.js") } });
    const interactive = h.deps.interactive;
    h.deps.interactive = async (program, args, options) => {
      if (program === "npm") linked = true;
      return interactive(program, args, options);
    };
    const results = await h.go();
    expect(h.interactive).toContain("npm link");
    expect(h.outcome(results, "klyro on PATH")).toBe("done");
  });

  it("reports a failed npm link with its exit code", async () => {
    const h = harness({ asks: KEEP_ALL, confirms: [true, undefined], exits: { "npm link": 243 }, state: { klyroOnPath: async () => undefined } });
    const results = await h.go();
    expect(results.find((r) => r.step === "klyro on PATH")).toMatchObject({ outcome: "attention", detail: "`npm link` exited with 243" });
  });

  it("writes only the settings the owner changed, and re-asks a bad value", async () => {
    const h = harness({ asks: ["Mars/Base", "America/New_York", "40", "5", "", ""], confirms: [undefined] });
    await h.go();
    expect(h.configSet).toEqual(["timeZone=America/New_York", "maxWorkingSessions=5"]);
    expect(h.said).toContain('"Mars/Base" is not an IANA time zone');
    expect(h.said).toContain("use a whole number from 1 to 20");
  });

  it("suggests the next free port when the inbox port is taken and the inbox is not installed", async () => {
    const h = harness({ asks: KEEP_ALL, confirms: [false], state: { jobsInstalled: async () => false, portFree: async (port) => port !== 6767 } });
    await h.go();
    expect(h.configSet).toEqual(["inbox.port=6768"]);
  });

  it("keeps the inbox port the installed inbox itself listens on", async () => {
    const h = harness({ asks: KEEP_ALL, confirms: [undefined], state: { portFree: async () => false } });
    await h.go();
    expect(h.configSet).toEqual([]);
  });

  it("reinstalls the jobs by default after the inbox port changed", async () => {
    const h = harness({ asks: ["", "", "6800", ""], confirms: [undefined] });
    const results = await h.go();
    expect(h.configSet).toEqual(["inbox.port=6800"]);
    expect(h.interactive).toContain("klyro install");
    expect(h.outcome(results, "Scheduled jobs")).toBe("done");

    const declined = harness({ asks: ["", "", "6800", ""], confirms: [false] });
    expect(declined.outcome(await declined.go(), "Scheduled jobs")).toBe("attention");
  });

  it("installs the jobs on a fresh machine by default", async () => {
    const h = harness({ asks: KEEP_ALL, confirms: [undefined], state: { jobsInstalled: async () => false } });
    const results = await h.go();
    expect(h.interactive).toContain("klyro install");
    expect(h.outcome(results, "Scheduled jobs")).toBe("done");
  });

  it("stops after a failing doctor when the owner says so", async () => {
    const h = harness({ asks: ["", "", ""], confirms: [undefined, false], exits: { "klyro doctor": 1 } });
    const results = await h.go();
    expect(results.map((r) => r.step)).toEqual(["Tools", "Clone", "klyro on PATH", "Settings", "Scheduled jobs", "Doctor"]);
  });

  it("turns a step that throws into a step that needs attention and goes on", async () => {
    const h = harness({
      asks: [""],
      confirms: [undefined],
      state: {
        settings: async () => {
          throw new Error("config.json: not valid JSON");
        },
      },
    });
    const results = await h.go();
    expect(results.find((r) => r.step === "Settings")).toMatchObject({ outcome: "attention", detail: "config.json: not valid JSON" });
    expect(results).toHaveLength(9);
  });

  it("lets the owner stopping the wizard end it", async () => {
    const h = harness();
    h.deps.io.ask = async () => {
      const error = new Error("setup stopped");
      error.name = "StoppedError";
      throw error;
    };
    await expect(runWizard(h.deps)).rejects.toThrow("setup stopped");
  });

  it("waits for the passkey and lets the owner skip it", async () => {
    const h = harness({ asks: ["", "", "", "", "skip", ""], confirms: [undefined, true], state: { passkeyRegistered: async () => false } });
    const results = await h.go();
    expect(h.ran).toContain("open http://localhost:6767/decisions");
    expect(h.said).toContain("No passkey is registered yet.");
    expect(h.outcome(results, "Passkey")).toBe("skipped");
  });

  it("refuses a track that is not an issue, then adds one and starts its manager", async () => {
    const h = harness({ asks: ["", "", "", "not-an-issue", "https://github.com/acme/app/issues/7"], confirms: [undefined, true] });
    const results = await h.go();
    expect(h.said.some((line) => line.includes('"not-an-issue" is not an issue'))).toBe(true);
    expect(h.interactive).toContain("klyro track add acme/app#7");
    expect(h.interactive).toContain("klyro session start manager acme/app#7");
    expect(h.outcome(results, "Track")).toBe("done");
  });

  it("sets up Tailscale only when asked, then offers enrollment", async () => {
    const tailscale = async () => "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
    const h = harness({ asks: KEEP_ALL, confirms: [undefined, true, true], state: { tailscale } });
    const results = await h.go();
    expect(h.interactive).toContain("klyro remote setup");
    expect(h.interactive).toContain("klyro remote enroll");
    expect(h.outcome(results, "Phone over Tailscale")).toBe("done");

    const off = harness({ asks: KEEP_ALL, confirms: [undefined, undefined], state: { tailscale } });
    const offResults = await off.go();
    expect(off.interactive.some((line) => line.startsWith("klyro remote"))).toBe(false);
    expect(off.outcome(offResults, "Phone over Tailscale")).toBe("skipped");

    const failed = harness({ asks: KEEP_ALL, confirms: [undefined, true], exits: { "klyro remote": 1 }, state: { tailscale } });
    expect(failed.outcome(await failed.go(), "Phone over Tailscale")).toBe("attention");
  });

  it("shows the remote status when remote access is already on", async () => {
    const h = harness({
      asks: KEEP_ALL,
      confirms: [undefined],
      state: {
        tailscale: async () => "tailscale",
        settings: async () => ({ timeZone: "Europe/Sofia", maxWorkingSessions: 3, inboxPort: 6767, remoteEnabled: true }),
      },
    });
    const results = await h.go();
    expect(h.interactive).toContain("klyro remote status");
    expect(h.outcome(results, "Phone over Tailscale")).toBe("done");
  });

  it("summarises each step", () => {
    expect(summary([{ step: "Tools", outcome: "done", detail: "all tools found" }, { step: "Passkey", outcome: "attention", detail: "none" }])).toBe(
      "Summary:\n  ok    Tools: all tools found\n  TODO  Passkey: none",
    );
  });
});

describe("setup terminal helpers", () => {
  it("drops the Node the ./zuke launcher put on PATH, and keeps the owner's own", () => {
    const zukeNode = "/home/o/.zuke/node/v26.13.1/bin";
    expect(ownerPath(`${zukeNode}:/usr/local/bin:/usr/bin`, `${zukeNode}/node`, "/home/o")).toBe("/usr/local/bin:/usr/bin");
    expect(ownerPath("/opt/node/bin:/usr/bin", "/opt/node/bin/node", "/home/o")).toBe("/opt/node/bin:/usr/bin");
    // The launcher's ZUKE_NODE_HOME moves its Node elsewhere.
    expect(ownerPath("/cache/node/v26/bin:/usr/bin", "/cache/node/v26/bin/node", "/home/o", "/cache/node/")).toBe("/usr/bin");
  });

  let dir = "";
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "klyro-setup-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("finds klyro through an npm link symlink, and skips files that are not executable", async () => {
    const clone = join(dir, "clone", "dist");
    await mkdir(clone, { recursive: true });
    await writeFile(join(clone, "bin.js"), "#!/usr/bin/env node\n");
    await chmod(join(clone, "bin.js"), 0o755);
    const plain = join(dir, "plain");
    const linked = join(dir, "linked");
    await mkdir(plain);
    await mkdir(linked);
    await writeFile(join(plain, "klyro"), "not executable");
    await symlink(join(clone, "bin.js"), join(linked, "klyro"));
    expect(await findOnPath("klyro", `${plain}:${linked}`)).toBe(await import("node:fs/promises").then((fs) => fs.realpath(join(clone, "bin.js"))));
    expect(await findOnPath("klyro", plain)).toBeUndefined();
  });
});

describe("setup terminal hand-over", () => {
  function fakes() {
    const log: string[] = [];
    let sigint: (() => void) | undefined;
    let pending: { reject: (error: Error) => void } | undefined;
    let answers: string[] = [];
    const prompt = (): Prompt => {
      log.push("open");
      const closeListeners: Array<() => void> = [];
      return {
        question: (text) =>
          new Promise((resolve, reject) => {
            log.push(`ask ${text.trim()}`);
            const answer = answers.shift();
            if (answer !== undefined) resolve(answer);
            else pending = { reject };
          }),
        close: () => {
          log.push("close");
          if (pending !== undefined) {
            const error = new Error("The operation was aborted");
            error.name = "AbortError";
            pending.reject(error);
            pending = undefined;
          }
          for (const listener of closeListeners) listener();
        },
        on: (event, listener) => {
          if (event === "SIGINT") sigint = listener;
          else closeListeners.push(listener);
        },
      };
    };
    let exit: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
    const spawn = (program: string): Child => {
      log.push(`spawn ${program} sigint-listeners=${process.listenerCount("SIGINT")}`);
      return {
        on: (event: string, listener: (...args: never[]) => void) => {
          if (event === "exit") exit = listener as typeof exit;
        },
      } as Child;
    };
    const terminal = new Terminal({ input: process.stdin, output: { write: () => true }, env: {}, prompt, spawn });
    return {
      terminal,
      log,
      setAnswers: (list: string[]) => {
        answers = list;
      },
      pressCtrlC: () => sigint?.(),
      childExits: (code: number | null, signal: NodeJS.Signals | null = null) => exit?.(code, signal),
    };
  }

  it("closes the prompt before a program runs, ignores Ctrl-C only while it runs, and opens a new prompt after", async () => {
    const f = fakes();
    f.setAnswers(["one", "two"]);
    expect(await f.terminal.io.ask("first")).toBe("one");
    const before = process.listenerCount("SIGINT");
    const running = f.terminal.interactive("brew", ["install", "tmux"]);
    expect(f.log).toEqual(["open", "ask first:", "close", `spawn brew sigint-listeners=${before + 1}`]);
    f.childExits(null, "SIGINT");
    expect(await running).toBe(130);
    expect(process.listenerCount("SIGINT")).toBe(before);
    expect(await f.terminal.io.ask("second")).toBe("two");
    expect(f.log.slice(4)).toEqual(["open", "ask second:"]);
  });

  it("turns Ctrl-D at a question into a stop", async () => {
    const f = fakes();
    const asking = f.terminal.io.ask("first");
    f.terminal.close();
    await expect(asking).rejects.toBeInstanceOf(StoppedError);
  });

  it("stops at the next question after Ctrl-C between questions", async () => {
    const f = fakes();
    f.setAnswers(["one"]);
    await f.terminal.io.ask("first");
    f.pressCtrlC();
    await expect(f.terminal.io.ask("second")).rejects.toBeInstanceOf(StoppedError);
  });
});
