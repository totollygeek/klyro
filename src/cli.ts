import { readFileSync } from "node:fs";
import { Command } from "commander";
import { getConfigValue, loadConfig, parseConfig, saveConfig, setConfigValue } from "./config.js";
import { formatReport, runDoctor } from "./doctor.js";
import { runProcess } from "./exec.js";
import { resolvePaths } from "./paths.js";

function packageVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  return pkg.version;
}

export function buildProgram(): Command {
  const paths = resolvePaths();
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
        env: process.env,
        paths,
        run: runProcess,
        platform: process.platform,
        nodeVersion: process.version,
      });
      process.stdout.write(`${options.json ? JSON.stringify(results, null, 2) : formatReport(results)}\n`);
      if (results.some((r) => r.status === "fail")) process.exitCode = 1;
    });

  const config = program.command("config").description("Read and change Klyro's settings");

  config
    .command("path")
    .description("Print where the config file and state live")
    .action(() => {
      process.stdout.write(`config  ${paths.configFile}\nstate   ${paths.stateDir}\n`);
    });

  config
    .command("show")
    .description("Print the settings in use, defaults included")
    .action(async () => {
      const { config: current } = await loadConfig(paths.configFile);
      process.stdout.write(`${JSON.stringify(current, null, 2)}\n`);
    });

  config
    .command("get <key>")
    .description("Print one setting, such as maxWorkingSessions or github.searchSpacingMs")
    .action(async (key: string) => {
      const { config: current } = await loadConfig(paths.configFile);
      process.stdout.write(`${JSON.stringify(getConfigValue(current, key))}\n`);
    });

  config
    .command("set <key> <value>")
    .description("Change one setting; the value is read as JSON when it parses, else as text")
    .action(async (key: string, value: string) => {
      const { raw } = await loadConfig(paths.configFile);
      const next = setConfigValue(raw, key, value);
      await saveConfig(paths.configFile, next);
      process.stdout.write(`${key} = ${JSON.stringify(getConfigValue(parseConfig(next), key))}\n`);
    });

  return program;
}
