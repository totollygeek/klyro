import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { getConfigValue, loadConfig, parseConfig, saveConfig, setConfigValue } from "./config.js";
import { formatReport, runDoctor } from "./doctor.js";
import { registerBriefCommands } from "./commands/briefs.js";
import { registerDecisionCommands } from "./commands/decisions.js";
import { registerPipelineCommands } from "./commands/pipeline.js";
import { registerSessionCommands } from "./commands/sessions.js";
import { registerTrackCommands } from "./commands/tracks.js";
import { type ContextDeps, settingsService } from "./context.js";
import { registerExtraCommands } from "./commands/extras.js";
import { runProcess } from "./exec.js";
import type { InstallDeps } from "./install.js";
import { resolvePaths } from "./paths.js";
import { detectPlatform } from "./platform/index.js";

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
  const install: InstallDeps = deps.install ?? {
    scheduler: () => detectPlatform({ platform: process.platform, run: deps.run, paths, env: deps.env }).scheduler,
    env: deps.env,
    paths,
    node: process.execPath,
    bin: fileURLToPath(new URL("./bin.js", import.meta.url)),
  };
  registerPipelineCommands(program, deps, { out: deps.out, fail: deps.fail, install });
  registerBriefCommands(program, deps, { out: deps.out, fail: deps.fail, stdin: deps.stdin ?? readStdin });
  registerExtraCommands(program, deps, { out: deps.out, fail: deps.fail });
  registerDecisionCommands(program, deps, {
    out: deps.out,
    fail: deps.fail,
    stdin: deps.stdin ?? readStdin,
    ...(deps.untilStopped !== undefined ? { untilStopped: deps.untilStopped } : {}),
  });

  return program;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}
