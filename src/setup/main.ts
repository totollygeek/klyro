import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.js";
import { PasskeyStore } from "../decisions/passkey.js";
import { runProcess } from "../exec.js";
import { JOBS } from "../install.js";
import { resolvePaths } from "../paths.js";
import { detectPlatform } from "../platform/index.js";
import { TAILSCALE_CANDIDATES } from "../remote/tailscale.js";
import { CLONE_ROOT } from "../root.js";
import { formatIssueRef } from "../tickets/ref.js";
import { TrackRegistry } from "../tracks/registry.js";
import { findOnPath, ownerPath, portFree, StoppedError, Terminal } from "./terminal.js";
import { type Captured, runWizard } from "./wizard.js";

/**
 * Entry point of `./zuke setup`, outside the `klyro` CLI on purpose: the
 * wizard is for a person at a terminal, once, and the CLI stays a list of
 * commands that scripts and sessions call.
 */
if (!process.stdin.isTTY || !process.stdout.isTTY) {
  process.stderr.write("./zuke setup needs a terminal: run it in one, or follow the manual steps in the README.\n");
  process.exit(1);
}

const STOPPED = "\nSetup stopped. Run ./zuke setup again to go on; finished steps are skipped.\n";

const paths = resolvePaths();
const bin = await realpath(join(CLONE_ROOT, "dist", "bin.js"));
const PATH = ownerPath(process.env.PATH ?? "", process.execPath, homedir(), process.env.ZUKE_NODE_HOME);
const env: NodeJS.ProcessEnv = { ...process.env, PATH };
const terminal = new Terminal({ input: process.stdin, output: process.stdout, env });

const run = async (program: string, args: readonly string[], options: { readonly cwd?: string } = {}): Promise<Captured> =>
  runProcess(program, args, { timeoutMs: 60_000, env, ...(options.cwd !== undefined ? { cwd: options.cwd } : {}) });

const scheduler = detectPlatform({ platform: process.platform, run: runProcess, paths }).scheduler;

try {
  await runWizard({
    io: terminal.io,
    platform: process.platform,
    cloneDir: CLONE_ROOT,
    klyroBin: bin,
    node: process.execPath,
    run,
    interactive: (program, args, options) => terminal.interactive(program, args, options),
    // klyro itself runs on the Node running this wizard, which is 26 or newer.
    klyro: (args) => run(process.execPath, [bin, ...args]),
    klyroInteractive: (args) => terminal.interactive(process.execPath, [bin, ...args]),
    state: {
      settings: async () => {
        const { config } = await loadConfig(paths.configFile);
        return { timeZone: config.timeZone, maxWorkingSessions: config.maxWorkingSessions, inboxPort: config.inbox.port, remoteEnabled: config.remote.enabled };
      },
      passkeyRegistered: async () => (await new PasskeyStore(join(paths.stateDir, "passkey.json")).read()) !== undefined,
      jobsInstalled: async () => (await Promise.all(JOBS.map((job) => scheduler.status(job.name)))).every((status) => status.installed),
      tracks: async () => (await new TrackRegistry(join(paths.configDir, "tracks.json")).list()).map((entry) => formatIssueRef(entry.ref)),
      klyroOnPath: () => findOnPath("klyro", PATH),
      portFree,
      tailscale: async () => {
        for (const candidate of TAILSCALE_CANDIDATES) if ((await run(candidate, ["version"])).code !== 127) return candidate;
        return undefined;
      },
    },
  });
} catch (error) {
  if (!(error instanceof StoppedError)) throw error;
  process.stdout.write(STOPPED);
  process.exitCode = 130;
} finally {
  terminal.close();
}
