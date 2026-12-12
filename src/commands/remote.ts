import type { Command } from "commander";
import { systemClock } from "../clock.js";
import { loadConfig } from "../config.js";
import { type ContextDeps, enrollmentStore, remoteKeyStore, serveRecordStore, settingsService } from "../context.js";
import { type RemoteAdminDeps, remoteOff, remoteSetup, remoteState, remoteStatusLines } from "../remote/admin.js";
import { serveOrigin } from "../remote/serve.js";
import { Tailscale } from "../remote/tailscale.js";
import type { CommandIo } from "./tracks.js";

/**
 * `klyro remote …`: Klyro over Tailscale, through `tailscale serve` (SPEC
 * "Remote access"). Setup reads the node's serve config before it changes
 * anything, and `off` removes only the route setup recorded.
 */
export function registerRemoteCommands(program: Command, deps: ContextDeps, io: CommandIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const tailscale = () => new Tailscale(deps.run);
  const records = serveRecordStore(deps);

  const remote = program.command("remote").description("Reach Klyro from your other devices over Tailscale, on HTTPS through tailscale serve");

  const admin = (): RemoteAdminDeps => ({
    tailscale: tailscale(),
    records,
    settings: settingsService(deps),
    config: async () => (await loadConfig(deps.paths.configFile)).config,
    clock: deps.clock ?? systemClock,
  });

  remote
    .command("setup")
    .description("Add Klyro's HTTPS route to tailscale serve (without touching yours), record your Tailscale login, and turn remote access on")
    .option("--https-port <port>", "use this HTTPS port; by default 443, or remote.httpsPort (8443) when 443 is taken")
    .action(async (options: { httpsPort?: string }) => {
      const lines = await remoteSetup(admin(), options.httpsPort !== undefined ? { httpsPort: Number(options.httpsPort) } : {}, "cli");
      for (const line of lines) print(line);
    });

  remote
    .command("off")
    .description("Turn remote access off and remove the route Klyro added to tailscale serve (and nothing else)")
    .action(async () => {
      for (const line of await remoteOff(admin(), "cli")) print(line);
    });

  remote
    .command("status")
    .description("Say whether remote access is on, for whom, where, and whether Klyro's route is in place")
    .action(async () => {
      const state = await remoteState(admin());
      for (const line of remoteStatusLines(state, state.origin !== undefined ? await remoteKeyStore(deps).list() : [])) print(line);
    });

  remote
    .command("enroll")
    .description("Print a one-time code (10 minutes) that lets one of your devices register a passkey on the Tailscale page")
    .action(async () => {
      // Only the owner, typing in a terminal: never a Klyro session, never a script.
      if (deps.env.KLYRO_SESSION !== undefined || !(deps.isTerminal ?? (() => process.stdin.isTTY === true && process.stdout.isTTY === true))()) {
        throw new Error("run `klyro remote enroll` yourself, in a terminal on Klyro's machine");
      }
      const record = await records.read();
      const { remote: r } = (await loadConfig(deps.paths.configFile)).config;
      if (!r.enabled || record === undefined) throw new Error("remote access is off; run `klyro remote setup` first");
      const { code } = await enrollmentStore(deps).issue();
      print(`Code: ${code}`);
      print(`Open ${serveOrigin(record.host, record.port)}/decisions on your device within 10 minutes and register a passkey with this code. It works once; a new code replaces it.`);
    });

  const keys = remote.command("keys").description("Passkeys registered from your devices over Tailscale");
  keys
    .command("list", { isDefault: true })
    .description("List them")
    .action(async () => {
      const list = await remoteKeyStore(deps).list();
      if (list.length === 0) return print("No remote passkeys.");
      for (const k of list) print(`${k.id.slice(0, 12)}  ${k.label}  ${k.origin}  registered ${k.registeredAt}`);
    });
  keys
    .command("remove <id>")
    .description("Remove one (by id, or its first 6 or more characters); answers it signed stop counting as signed")
    .action(async (id: string) => {
      const removed = await remoteKeyStore(deps).remove(id);
      print(removed === undefined ? `No remote passkey matches ${id}.` : `Removed ${removed.label} (${removed.id.slice(0, 12)}).`);
    });
}
