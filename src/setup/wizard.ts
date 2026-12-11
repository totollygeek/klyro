import { IssueRefError, formatIssueRef, parseIssueRef } from "../tickets/ref.js";

/**
 * The setup wizard `./zuke setup` runs: it walks a new owner through
 * installing Klyro on this machine, one step at a time. Every step looks at
 * what is already in place first, so running the wizard again only does what
 * is missing. Each change goes through the `klyro` CLI, so the wizard does
 * exactly what the README's manual steps do, and its output is the same.
 */

/** How the wizard talks to the owner. */
export interface WizardIo {
  say(text: string): void;
  /** Asks for a line of text; an empty answer gives `fallback` (or ""). */
  ask(question: string, fallback?: string): Promise<string>;
  /** Asks yes or no; an empty answer gives `fallback`. */
  confirm(question: string, fallback: boolean): Promise<boolean>;
}

export interface Captured {
  /** Exit code; 127 when the program was not found. */
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** What the wizard reads about this machine; each reader is cheap and makes no change. */
export interface WizardState {
  settings(): Promise<{ readonly timeZone: string; readonly maxWorkingSessions: number; readonly inboxPort: number; readonly remoteEnabled: boolean }>;
  passkeyRegistered(): Promise<boolean>;
  /** Whether every scheduled job is installed. */
  jobsInstalled(): Promise<boolean>;
  /** The tracks this machine runs, as owner/repo#n. */
  tracks(): Promise<string[]>;
  /** The real path of the `klyro` on PATH, if there is one. */
  klyroOnPath(): Promise<string | undefined>;
  /** Whether nothing listens on this loopback port. */
  portFree(port: number): Promise<boolean>;
  /** The Tailscale CLI, on PATH or inside the Mac app; undefined when there is none. */
  tailscale(): Promise<string | undefined>;
}

export interface WizardDeps {
  readonly io: WizardIo;
  readonly platform: NodeJS.Platform;
  /** The clone the wizard runs from. */
  readonly cloneDir: string;
  /** The real path of this clone's dist/bin.js. */
  readonly klyroBin: string;
  /** The Node running the wizard, 26 or newer. */
  readonly node: string;
  /** Runs a program with its output captured. */
  run(program: string, args: readonly string[], options?: { readonly cwd?: string }): Promise<Captured>;
  /** Runs a program on the owner's terminal and returns its exit code; 127 when it was not found. */
  interactive(program: string, args: readonly string[], options?: { readonly cwd?: string }): Promise<number>;
  /** Runs this clone's `klyro` with its output captured. */
  klyro(args: readonly string[]): Promise<Captured>;
  /** Runs this clone's `klyro` on the owner's terminal. */
  klyroInteractive(args: readonly string[]): Promise<number>;
  readonly state: WizardState;
}

export type Outcome = "done" | "skipped" | "attention";

export interface StepResult {
  readonly step: string;
  readonly outcome: Outcome;
  readonly detail: string;
}

/** The lowest Node major the scheduled jobs and a linked `klyro` run on (package.json engines). */
export const MIN_NODE_MAJOR = 26;

interface Tool {
  readonly name: string;
  readonly probe: readonly string[];
  /** The Homebrew formula, when Homebrew has one. */
  readonly brew?: string;
  /** Where to get it when no package manager step installs it. */
  readonly hint: string;
}

export const TOOLS: readonly Tool[] = [
  { name: "git", probe: ["--version"], brew: "git", hint: "install git with your package manager" },
  { name: "gh", probe: ["--version"], brew: "gh", hint: "install the GitHub CLI: https://cli.github.com" },
  { name: "tmux", probe: ["-V"], brew: "tmux", hint: "install tmux with your package manager" },
  { name: "claude", probe: ["--version"], hint: "install Claude Code: https://docs.claude.com/en/docs/claude-code/setup" },
  { name: "gitleaks", probe: ["version"], brew: "gitleaks", hint: "install gitleaks, which the quality gate runs: https://github.com/gitleaks/gitleaks" },
];

/** What one step tells the steps after it. */
interface Progress {
  /** The inbox port changed, so a running inbox job needs a reinstall to move to it. */
  portChanged: boolean;
}

type Step = (deps: WizardDeps, progress: Progress) => Promise<Omit<StepResult, "step">>;

export async function runWizard(deps: WizardDeps): Promise<StepResult[]> {
  const { io } = deps;
  io.say("Klyro setup. Each step checks what is in place first; press Enter to take the answer in [brackets].");
  const results: StepResult[] = [];
  const progress: Progress = { portChanged: false };
  const steps: ReadonlyArray<readonly [string, Step]> = [
    ["Tools", toolsStep],
    ["Clone", cloneStep],
    ["klyro on PATH", pathStep],
    ["Settings", settingsStep],
    ["Scheduled jobs", jobsStep],
    ["Doctor", doctorStep],
    ["Passkey", passkeyStep],
    ["Track", trackStep],
    ["Phone over Tailscale", remoteStep],
  ];
  for (const [index, [step, run]] of steps.entries()) {
    io.say(`\n[${index + 1}/${steps.length}] ${step}`);
    let result: StepResult;
    try {
      result = { step, ...(await run(deps, progress)) };
    } catch (error) {
      // The owner stopping the wizard ends it; anything else (a broken config file, say) is this step's problem.
      if (error instanceof Error && error.name === "StoppedError") throw error;
      result = { step, outcome: "attention", detail: error instanceof Error ? error.message : String(error) };
      io.say(`This step failed: ${result.detail}`);
    }
    results.push(result);
    if (step === "Doctor" && result.outcome === "attention" && !(await io.confirm("Doctor found a failure. Continue with the remaining steps anyway?", false))) break;
  }
  io.say(`\n${summary(results)}`);
  const url = (await deps.klyro(["inbox", "url"])).stdout.trim();
  if (url !== "") io.say(`\nThe inbox: ${url}`);
  return results;
}

export function summary(results: readonly StepResult[]): string {
  const mark: Record<Outcome, string> = { done: "ok  ", skipped: "skip", attention: "TODO" };
  return ["Summary:", ...results.map((r) => `  ${mark[r.outcome]}  ${r.step}: ${r.detail}`)].join("\n");
}

async function missingTools(deps: WizardDeps): Promise<Tool[]> {
  const missing: Tool[] = [];
  for (const tool of TOOLS) if ((await deps.run(tool.name, tool.probe)).code === 127) missing.push(tool);
  return missing;
}

async function toolsStep(deps: WizardDeps): Promise<Omit<StepResult, "step">> {
  const { io } = deps;
  let missing = await missingTools(deps);
  const brewable = missing.filter((tool) => tool.brew !== undefined);
  if (brewable.length > 0 && deps.platform === "darwin" && (await deps.run("brew", ["--version"])).code !== 127) {
    const formulas = brewable.map((tool) => tool.brew as string);
    if (await io.confirm(`Missing: ${brewable.map((t) => t.name).join(", ")}. Install with \`brew install ${formulas.join(" ")}\`?`, true)) {
      await deps.interactive("brew", ["install", ...formulas]);
      missing = await missingTools(deps);
    }
  }
  for (const tool of missing) io.say(`missing: ${tool.name} (${tool.hint})`);
  const problems = missing.map((tool) => tool.name);

  if (!missing.some((tool) => tool.name === "gh") && (await deps.run("gh", ["auth", "status"])).code !== 0) {
    if (await io.confirm("The GitHub CLI is not signed in. Run `gh auth login` now?", true)) await deps.interactive("gh", ["auth", "login"]);
    if ((await deps.run("gh", ["auth", "status"])).code !== 0) problems.push("gh is not signed in");
  }

  const node = await deps.run("node", ["--version"]);
  const major = Number(/^v(\d+)\./.exec(node.stdout.trim())?.[1] ?? Number.NaN);
  if (node.code === 127) {
    io.say(`No \`node\` on PATH: a linked \`klyro\` needs Node ${MIN_NODE_MAJOR} or newer there.`);
    problems.push(`no node ${MIN_NODE_MAJOR}+ on PATH`);
  } else if (!(major >= MIN_NODE_MAJOR)) {
    io.say(`The \`node\` on PATH is ${node.stdout.trim() || "of unknown version"}; a linked \`klyro\` needs ${MIN_NODE_MAJOR} or newer.`);
    problems.push(`node on PATH is older than ${MIN_NODE_MAJOR}`);
  }

  if (problems.length > 0) return { outcome: "attention", detail: problems.join("; ") };
  io.say("Every tool Klyro needs is here.");
  return { outcome: "done", detail: "all tools found" };
}

async function cloneStep(deps: WizardDeps): Promise<Omit<StepResult, "step">> {
  const status = await deps.run("git", ["-C", deps.cloneDir, "status", "--porcelain"]);
  if (status.code !== 0) return { outcome: "attention", detail: `could not read the clone's git status: ${status.stderr.trim()}` };
  deps.io.say(`Klyro runs from ${deps.cloneDir}; the scheduled jobs use this folder, so keep it where it is.`);
  if (status.stdout.trim() !== "") {
    deps.io.say("This clone has local changes; `klyro update` refuses to update a clone with local changes.");
    return { outcome: "attention", detail: "the clone has local changes, which `klyro update` refuses" };
  }
  return { outcome: "done", detail: deps.cloneDir };
}

async function pathStep(deps: WizardDeps): Promise<Omit<StepResult, "step">> {
  const { io } = deps;
  const found = await deps.state.klyroOnPath();
  if (found === deps.klyroBin) {
    io.say("`klyro` on PATH runs this clone.");
    return { outcome: "done", detail: "runs this clone" };
  }
  io.say(found === undefined ? "`klyro` is not on PATH yet." : `\`klyro\` on PATH runs ${found}, not this clone.`);
  if ((await deps.run("npm", ["--version"])).code === 127) {
    io.say(`No \`npm\` on PATH to link it; add an alias instead: alias klyro='${deps.node} ${deps.klyroBin}'`);
    return { outcome: "attention", detail: "no npm to run `npm link`" };
  }
  if (!(await io.confirm("Run `npm link` in this clone to put it on PATH?", true))) return { outcome: "skipped", detail: "not linked" };
  const code = await deps.interactive("npm", ["link"], { cwd: deps.cloneDir });
  if (code !== 0) return { outcome: "attention", detail: `\`npm link\` exited with ${code}` };
  return (await deps.state.klyroOnPath()) === deps.klyroBin
    ? { outcome: "done", detail: "linked with npm link" }
    : { outcome: "attention", detail: "`npm link` ran, but another klyro comes first on PATH" };
}

async function settingsStep(deps: WizardDeps, progress: Progress): Promise<Omit<StepResult, "step">> {
  const { io } = deps;
  const current = await deps.state.settings();
  const jobs = await deps.state.jobsInstalled();
  const changes: Array<[string, string]> = [];

  const zone = await askUntil(io, "Time zone (IANA, such as Europe/Sofia)", current.timeZone, (value) =>
    validTimeZone(value) ? undefined : `"${value}" is not an IANA time zone`,
  );
  if (zone !== current.timeZone) changes.push(["timeZone", zone]);

  const sessions = await askUntil(io, "Most worker sessions at once (1-20)", String(current.maxWorkingSessions), (value) =>
    /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 20 ? undefined : "use a whole number from 1 to 20",
  );
  if (Number(sessions) !== current.maxWorkingSessions) changes.push(["maxWorkingSessions", sessions]);

  // While the inbox job runs, the port in use is the inbox's own.
  const portCheck = async (value: string): Promise<string | undefined> => {
    if (!/^\d+$/.test(value) || Number(value) < 1024 || Number(value) > 65535) return "use a port from 1024 to 65535";
    const port = Number(value);
    if (jobs && port === current.inboxPort) return undefined;
    return (await deps.state.portFree(port)) ? undefined : `port ${port} is in use; free it or pick another, such as ${await nextFreePort(deps, port)}`;
  };
  let suggested = current.inboxPort;
  if ((await portCheck(String(suggested))) !== undefined) suggested = await nextFreePort(deps, suggested);
  const port = await askUntil(io, "Port for the inbox page", String(suggested), portCheck);
  if (Number(port) !== current.inboxPort) changes.push(["inbox.port", port]);

  for (const [key, value] of changes) {
    const result = await deps.klyro(["config", "set", key, value]);
    if (result.code !== 0) return { outcome: "attention", detail: `\`klyro config set ${key}\` failed: ${result.stderr.trim()}` };
    io.say(`set ${key} to ${value}`);
    if (key === "inbox.port") progress.portChanged = true;
  }
  return { outcome: "done", detail: changes.length === 0 ? "kept as they were" : `changed ${changes.map(([key]) => key).join(", ")}` };
}

async function nextFreePort(deps: WizardDeps, from: number): Promise<number> {
  for (let port = from + 1; port <= Math.min(from + 50, 65535); port++) if (await deps.state.portFree(port)) return port;
  return from;
}

async function jobsStep(deps: WizardDeps, progress: Progress): Promise<Omit<StepResult, "step">> {
  const { io } = deps;
  const installed = await deps.state.jobsInstalled();
  const question = !installed
    ? "Schedule the runner, clerk, inbox and daily jobs with `klyro install`?"
    : progress.portChanged
      ? "The inbox port changed; the running inbox moves to it only after a reinstall. Install the jobs again?"
      : "The jobs are installed. Install them again (to pick up this shell's PATH, say)?";
  if (!(await io.confirm(question, !installed || progress.portChanged))) {
    if (installed && progress.portChanged) return { outcome: "attention", detail: "the inbox still serves the old port until `klyro install`" };
    return installed ? { outcome: "done", detail: "already installed" } : { outcome: "skipped", detail: "not installed; nothing runs until `klyro install`" };
  }
  const code = await deps.klyroInteractive(["install"]);
  return code === 0 ? { outcome: "done", detail: "installed" } : { outcome: "attention", detail: `\`klyro install\` exited with ${code}` };
}

async function doctorStep(deps: WizardDeps): Promise<Omit<StepResult, "step">> {
  const code = await deps.klyroInteractive(["doctor"]);
  return code === 0 ? { outcome: "done", detail: "no failures" } : { outcome: "attention", detail: "`klyro doctor` found a failure; see its output" };
}

async function passkeyStep(deps: WizardDeps): Promise<Omit<StepResult, "step">> {
  const { io } = deps;
  if (await deps.state.passkeyRegistered()) {
    io.say("A passkey is registered.");
    return { outcome: "done", detail: "registered" };
  }
  const url = (await deps.klyro(["inbox", "url"])).stdout.trim();
  io.say(`Risky answers (a merge, say) are signed with your passkey. Register one on the inbox page: ${url}`);
  if (!(await deps.state.jobsInstalled())) io.say("The page is served by the inbox job; install the jobs first, or run `klyro inbox serve` in another terminal.");
  const opener = deps.platform === "darwin" ? "open" : "xdg-open";
  if (url !== "" && (await io.confirm("Open the page in your browser?", true))) await deps.run(opener, [url]);
  for (;;) {
    const answer = (await io.ask("Press Enter once the passkey is registered, or type skip")).toLowerCase();
    if (await deps.state.passkeyRegistered()) return { outcome: "done", detail: "registered" };
    if (answer === "skip") return { outcome: "skipped", detail: "none yet; register one on the inbox page" };
    io.say("No passkey is registered yet.");
  }
}

async function trackStep(deps: WizardDeps): Promise<Omit<StepResult, "step">> {
  const { io } = deps;
  const tracks = await deps.state.tracks();
  if (tracks.length > 0) io.say(`Tracks here: ${tracks.join(", ")}`);
  io.say("A track is a GitHub issue whose sub-issues are its tickets.");
  const text = await askUntil(io, "Track to add (owner/repo#123 or an issue link; Enter skips)", "", (value) => {
    if (value === "") return undefined;
    try {
      parseIssueRef(value);
      return undefined;
    } catch (error) {
      if (error instanceof IssueRefError) return error.message;
      throw error;
    }
  });
  if (text === "") return tracks.length > 0 ? { outcome: "done", detail: `${tracks.length} already` } : { outcome: "skipped", detail: "no track yet; `klyro track add owner/repo#n`" };
  const ref = formatIssueRef(parseIssueRef(text));
  if ((await deps.klyroInteractive(["track", "add", ref])) !== 0) return { outcome: "attention", detail: `\`klyro track add ${ref}\` failed` };
  if (!(await io.confirm(`Start the track's manager session now (\`klyro session start manager ${ref}\`)?`, true))) {
    return { outcome: "done", detail: `added ${ref}; manager not started` };
  }
  const code = await deps.klyroInteractive(["session", "start", "manager", ref]);
  if (code !== 0) return { outcome: "attention", detail: `added ${ref}; the manager did not start` };
  io.say("Watch it with `klyro session list` and `klyro session attach <name>` (detach with Ctrl-b d).");
  return { outcome: "done", detail: `added ${ref}; manager started` };
}

async function remoteStep(deps: WizardDeps): Promise<Omit<StepResult, "step">> {
  const { io } = deps;
  if ((await deps.state.tailscale()) === undefined) {
    io.say("Tailscale is not installed; to reach Klyro from your phone later, install it (https://tailscale.com/download) and run `klyro remote setup`.");
    return { outcome: "skipped", detail: "no Tailscale on this machine" };
  }
  if ((await deps.state.settings()).remoteEnabled) {
    const code = await deps.klyroInteractive(["remote", "status"]);
    return code === 0 ? { outcome: "done", detail: "already on" } : { outcome: "attention", detail: "`klyro remote status` failed" };
  }
  if (!(await io.confirm("Reach Klyro from your phone over Tailscale? It adds one HTTPS route to `tailscale serve` and leaves yours alone", false))) {
    return { outcome: "skipped", detail: "off; `klyro remote setup` turns it on" };
  }
  if ((await deps.klyroInteractive(["remote", "setup"])) !== 0) return { outcome: "attention", detail: "`klyro remote setup` failed" };
  if (await io.confirm("Print a one-time code to register your phone's passkey (`klyro remote enroll`)?", true)) {
    if ((await deps.klyroInteractive(["remote", "enroll"])) !== 0) return { outcome: "attention", detail: "on, but `klyro remote enroll` failed" };
    io.say("Open the address above on your phone within 10 minutes and enter the code.");
  }
  return { outcome: "done", detail: "on" };
}

/** Asks until `check` passes; it returns the problem, or undefined. */
async function askUntil(io: WizardIo, question: string, fallback: string, check: (value: string) => string | undefined | Promise<string | undefined>): Promise<string> {
  for (;;) {
    const value = (await io.ask(question, fallback)).trim();
    const problem = await check(value);
    if (problem === undefined) return value;
    io.say(problem);
  }
}

function validTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return zone !== "";
  } catch {
    return false;
  }
}
