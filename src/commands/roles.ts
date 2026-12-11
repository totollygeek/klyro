import { readFile } from "node:fs/promises";
import type { Command } from "commander";
import { loadConfig } from "../config.js";
import { type ContextDeps, settingsService } from "../context.js";
import { pluginDir } from "../plugin/hooks.js";
import { checkRole, effectivePrompt, readAdditions, RoleError, rolesView, shippedPrompt } from "../roles.js";
import type { CommandIo } from "./tracks.js";

/** `klyro role …`: each role's model, effort and the owner's prompt additions (SPEC "Roles"). */
export function registerRoleCommands(program: Command, deps: ContextDeps, io: CommandIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const plugin = deps.pluginDir ?? pluginDir();
  const role = program.command("role").description("Tune each role: its model, effort and your prompt additions; changes apply to sessions started after them");

  role
    .command("list")
    .description("List the roles with their model, effort and how long your additions are")
    .action(async () => {
      const { config } = await loadConfig(deps.paths.configFile);
      const view = await rolesView({ pluginDir: plugin, configDir: deps.paths.configDir, config, passkey: false });
      for (const r of view.roles) {
        const model = r.model ?? (r.kind === "agent" ? `${r.shippedModel ?? "default"} (shipped)` : "default");
        const effort = r.kind === "session" ? `  effort ${r.effort ?? "default"}` : "";
        const additions = r.additions === "" ? "no additions" : `additions ${r.additions.length} characters`;
        print(`${r.name}  ${r.kind}  model ${model}${effort}  ${additions}`);
      }
    });

  role
    .command("show <role>")
    .description("Print a role's effective prompt: what Klyro ships, then your additions")
    .action(async (name: string) => {
      await checkRole(plugin, name);
      print(effectivePrompt(await shippedPrompt(plugin, name), name, await readAdditions(deps.paths.configDir, name)));
    });

  role
    .command("set <role> <key> <value>")
    .description("Set a role's model or effort (sessions), or a helper agent's model (haiku, sonnet, opus, fable); `default` unsets it")
    .action(async (name: string, key: string, value: string) => {
      const result = await settingsService({ ...deps, pluginDir: plugin }).setRole(name, key, value, "cli");
      print(`Ran: ${result.command}. It applies to sessions started from now on.`);
    });

  role
    .command("prompt <role>")
    .description("Set your additions to a role's prompt from a file, or clear them")
    .option("--file <file>", "a markdown file with the additions")
    .option("--clear", "remove the additions")
    .action(async (name: string, options: { file?: string; clear?: boolean }) => {
      if ((options.file === undefined) === (options.clear !== true)) throw new RoleError("give either --file <file> or --clear");
      const text = options.file !== undefined ? await readFile(options.file, "utf8") : "";
      const result = await settingsService({ ...deps, pluginDir: plugin }).setPrompt(name, text, "cli");
      print(`Ran: ${result.command} (+${result.added}/-${result.removed} characters). It applies to sessions started from now on.`);
    });
}
