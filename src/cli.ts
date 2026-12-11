import { writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Command, Option } from "commander";
import { getConfigValue, loadConfig, parseConfig, saveConfig, setConfigValue } from "./config.js";
import { formatReport, runDoctor } from "./doctor.js";
import { registerBriefCommands } from "./commands/briefs.js";
import { registerCheckCommands } from "./commands/checks.js";
import { registerDecisionCommands } from "./commands/decisions.js";
import { registerPipelineCommands } from "./commands/pipeline.js";
import { registerSessionCommands, registerWorkerCommands } from "./commands/sessions.js";
import { registerTrackCommands } from "./commands/tracks.js";
import { type ContextDeps, settingsService } from "./context.js";
import { registerExtraCommands } from "./commands/extras.js";
import { registerJanitorCommands } from "./commands/janitor.js";
import { registerRoleCommands } from "./commands/roles.js";
import { registerRemoteCommands } from "./commands/remote.js";
import { openApiText } from "./web/api.js";
import { runProcess } from "./exec.js";
import { resolvePaths } from "./paths.js";
import { detectPlatform } from "./platform/index.js";
import { type InstallDeps, JOBS } from "./install.js";
import { LockTimeoutError, withLock } from "./lock.js";
import { systemClock } from "./clock.js";
import { runUpdate, short, UpdateError, type UpdateResult } from "./update.js";
import { UpdateRecorder } from "./updates.js";
import { CLONE_ROOT } from "./root.js";

function packageVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  return pkg.version;
}

export interface ProgramDeps extends ContextDeps {
  readonly out: (text: string) => void;
  /** Marks the run as failed (exit code 1) without stopping it. */
  readonly fail: () => void;
  /** Runs a program attached to this terminal and resolves with its exit code. */
  readonly interactive: (argv: readonly string[]) => Promise<number>;
  /** What `klyro install` schedules with; tests pass a fake scheduler. */
  readonly install?: InstallDeps;
  /** Reads standard input; tests pass the text. */
  readonly stdin?: () => Promise<string>;
  /** Keeps `klyro inbox serve` running; tests resolve it at once. */
  readonly untilStopped?: () => Promise<void>;
}

function defaultDeps(): ProgramDeps {
  return {
    env: process.env,
    paths: resolvePaths(),
    run: runProcess,
    out: (text) => process.stdout.write(text),
    fail: () => {
      process.exitCode = 1;
    },
    interactive: ([program = "", ...args]) =>
      new Promise((resolve) => {
        // Without TMUX, attaching from inside the owner's own tmux is not refused as nesting.
        const env = { ...process.env };
        delete env.TMUX;
        const child = spawn(program, args, { stdio: "inherit", env });
        child.on("error", () => resolve(127));
        child.on("exit", (code) => resolve(code ?? 1));
      }),
  };
}


export function buildProgram(deps: ProgramDeps = defaultDeps()): Command {
  const { paths } = deps;
  const root = deps.root ?? CLONE_ROOT;
  const program = new Command()
    .name("klyro")
    .description("Takes GitHub issues from a brief to a merged pull request with Claude Code sessions.")
    .version(packageVersion());

  program
    .command("doctor")
    .description("Check that Klyro's tools, config, state and GitHub access are in place")
    .option("--json", "print the results as JSON")
    .action(async (options: { json?: boolean }) => {
      const results = await runDoctor({
        env: deps.env,
        paths,
        run: deps.run,
        platform: process.platform,
        nodeVersion: process.version,
        root,
      });
      deps.out(`${options.json ? JSON.stringify(results, null, 2) : formatReport(results)}\n`);
      if (results.some((r) => r.status === "fail")) deps.fail();
    });

  const config = program.command("config").description("Read and change Klyro's settings");

  config
    .command("path")
    .description("Print where the config file and state live")
    .action(() => {
      deps.out(`config  ${paths.configFile}\nstate   ${paths.stateDir}\n`);
    });

  config
    .command("show")
    .description("Print the settings in use, defaults included")
    .action(async () => {
      const { config: current } = await loadConfig(paths.configFile);
      deps.out(`${JSON.stringify(current, null, 2)}\n`);
    });

  config
    .command("get <key>")
    .description("Print one setting, such as maxWorkingSessions or github.searchSpacingMs")
    .action(async (key: string) => {
      const { config: current } = await loadConfig(paths.configFile);
      deps.out(`${JSON.stringify(getConfigValue(current, key))}\n`);
    });

  config
    .command("set <key> <value>")
    .description("Change one setting; the value is read as JSON when it parses, else as text")
    .action(async (key: string, value: string) => {
      const result = await settingsService(deps).setConfig(key, value, "cli");
      deps.out(`${key} = ${JSON.stringify(result.value)}\n`);
    });

  registerTrackCommands(program, deps, { out: deps.out, fail: deps.fail });
  registerSessionCommands(program, deps, { out: deps.out, fail: deps.fail, interactive: deps.interactive });
  registerWorkerCommands(program, deps, { out: deps.out, fail: deps.fail });
  const install: InstallDeps = deps.install ?? {
    scheduler: () => detectPlatform({ platform: process.platform, run: deps.run, paths, env: deps.env }).scheduler,
    env: deps.env,
    paths,
    node: process.execPath,
    bin: fileURLToPath(new URL("./bin.js", import.meta.url)),
  };
  registerPipelineCommands(program, deps, { out: deps.out, fail: deps.fail, install });
  registerJanitorCommands(program, deps, { out: deps.out, fail: deps.fail });

  program
    .command("update")
    .description("Pull the branch this clone tracks, build it, swap it in and re-install the jobs")
    .option("--force", "rebuild even when the clone and its build are current")
    .addOption(new Option("--from-page", "started by the web page's Update button").hideHelp())
    .action(async (options: { force?: boolean; fromPage?: boolean }) => {
      const klyro = (args: readonly string[]) => deps.run(install.node, [join(root, "dist", "bin.js"), ...args], { timeoutMs: 120_000 });
      const clock = deps.clock ?? systemClock;
      try {
        const result = await withLock(join(paths.stateDir, "update.lock"), { clock: systemClock, waitMs: 0 }, async () => {
          // Recorded only once the lock is held, so a refused second run never overwrites the running one's status.
          const record = await UpdateRecorder.start(paths.stateDir, options.fromPage === true ? "page" : "cli", clock);
          const updated = await runUpdate({
            root,
            run: deps.run,
            out: (line) => {
              deps.out(`${line}\n`);
              void record.line(line);
            },
            build: (dir) => deps.run(join(dir, "zuke"), ["smoke"], { cwd: dir, timeoutMs: 30 * 60_000 }),
            klyro,
            // The runner and clerk skip a run while these are held, and an update waits for a run in progress.
            quiet: (fn) =>
              withLock(join(paths.stateDir, "runner.lock"), { clock: systemClock }, () =>
                withLock(join(paths.stateDir, "clerk.lock"), { clock: systemClock }, fn),
              ),
            jobsInstalled: async () => {
              const scheduler = install.scheduler();
              const statuses = await Promise.all(JOBS.map((job) => scheduler.status(job.name)));
              return statuses.some((status) => status.installed);
            },
            ...(options.force === true ? { force: true } : {}),
          }).catch(async (error: unknown) => {
            // Recorded while the lock is held, so a run that starts next never has its status overwritten.
            await record.finish("failed", { message: (error as Error).message });
            throw error;
          });
          await record.finish("succeeded", { ...pick(updated), message: describeUpdate(updated) });
          return updated;
        });
        if (result.doctorFailed) deps.fail();
      } catch (error) {
        if (!(error instanceof UpdateError) && !(error instanceof LockTimeoutError)) throw error;
        deps.out(`klyro update: ${error.message}\n`);
        deps.fail();
      }
    });
  registerBriefCommands(program, deps, { out: deps.out, fail: deps.fail, stdin: deps.stdin ?? readStdin });
  registerExtraCommands(program, deps, { out: deps.out, fail: deps.fail });
  registerRemoteCommands(program, deps, { out: deps.out, fail: deps.fail });
  program
    .command("api")
    .description("Klyro's HTTP API")
    .command("openapi")
    .description("Print the API's OpenAPI 3.1 document (also served at /api/v1/openapi.json), or write it to a file")
    .option("--out <file>", "write it here instead")
    .action(async (options: { out?: string }) => {
      if (options.out === undefined) return deps.out(openApiText());
      await writeFile(options.out, openApiText());
    });
  registerCheckCommands(program, deps, { out: deps.out, fail: deps.fail });
  registerRoleCommands(program, deps, { out: deps.out, fail: deps.fail });
  registerDecisionCommands(program, deps, {
    out: deps.out,
    fail: deps.fail,
    stdin: deps.stdin ?? readStdin,
    ...(deps.untilStopped !== undefined ? { untilStopped: deps.untilStopped } : {}),
  });

  return program;
}

function pick(result: UpdateResult): { from?: string; to?: string } {
  return { ...(result.from !== undefined ? { from: result.from } : {}), ...(result.to !== undefined ? { to: result.to } : {}) };
}

function describeUpdate(result: UpdateResult): string {
  if (result.doctorFailed) return "done, but `klyro doctor` found a failure afterwards; see the output";
  if (!result.updated) return "already up to date";
  return result.from !== result.to ? `updated ${short(result.from ?? "")} to ${short(result.to ?? "")}` : `rebuilt ${short(result.to ?? "")}`;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}
