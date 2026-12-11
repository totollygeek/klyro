import type { Command } from "commander";
import { systemClock } from "../clock.js";
import { loadConfig } from "../config.js";
import { type ContextDeps, enrollmentStore, remoteKeyStore, serveRecordStore, settingsService } from "../context.js";
import { backendUrl, checkServe, isKlyroRoute, planRemoval, planServe, PREFERRED_HTTPS_PORT, serveOrigin } from "../remote/serve.js";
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

  remote
    .command("setup")
    .description("Add Klyro's HTTPS route to tailscale serve (without touching yours), record your Tailscale login, and turn remote access on")
    .option("--https-port <port>", "use this HTTPS port; by default 443, or remote.httpsPort (8443) when 443 is taken")
    .action(async (options: { httpsPort?: string }) => {
      const ts = tailscale();
      const self = await ts.self();
      if (self.login === "") throw new Error("Tailscale did not say which login this machine uses; run `tailscale status` and sign in");
      if (self.dnsName === "") throw new Error("this machine has no MagicDNS name; turn on MagicDNS and HTTPS certificates for your tailnet, then run this again");
      const { config } = await loadConfig(deps.paths.configFile);
      let ports: number[];
      if (options.httpsPort !== undefined) {
        const port = Number(options.httpsPort);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("--https-port must be a port number");
        ports = [port];
      } else {
        ports = [...new Set([PREFERRED_HTTPS_PORT, config.remote.httpsPort])];
      }
      const backend = backendUrl(config.remote.port);
      const before = await ts.serveStatus();
      const record = await records.read();
      const plan = planServe(before, { host: self.dnsName, backend, ports, ...(record !== undefined ? { record } : {}) });
      if (plan.action === "refuse") throw new Error(plan.reason);
      const addedAt = new Date((deps.clock ?? systemClock).now()).toISOString();
      if (plan.action === "add") {
        await ts.serveAdd(plan.port, backend);
        // Recorded before the check, so `klyro remote off` can still take the route away if the check fails.
        await records.save({ host: self.dnsName, port: plan.port, backend, adopted: false, addedAt });
        const after = await ts.serveStatus();
        if (!isKlyroRoute(after, plan.port, self.dnsName, backend)) {
          throw new Error(`tailscale serve did not show Klyro's route on port ${plan.port} as expected; check \`tailscale serve status\`. Nothing else was changed.`);
        }
      }
      // Moving to another port: the old route goes only when it is still exactly Klyro's own.
      if (record !== undefined && (record.port !== plan.port || record.host !== self.dnsName || record.backend !== backend)) {
        const old = planRemoval(await ts.serveStatus(), record);
        // The new route is recorded already when it was added; the old one is checked against the record it had.
        if (old.action === "remove") await ts.serveRemove(old.port);
        else if (old.action === "leave") print(`The old route: ${old.reason}.`);
      }
      await records.save({ host: self.dnsName, port: plan.port, backend, adopted: plan.action === "keep" ? plan.adopted : false, addedAt });
      const settings = settingsService(deps);
      await settings.setConfig("remote.login", self.login, "cli");
      await settings.setConfig("remote.enabled", "true", "cli");
      const origin = serveOrigin(self.dnsName, plan.port);
      print(
        plan.action === "add"
          ? `Added one route to tailscale serve: ${origin} → ${backend}. Nothing else in your serve config changed; funnel stays off.`
          : `Klyro's route is already in tailscale serve: ${origin} → ${backend}.`,
      );
      print(`Remote access is on for ${self.login}. Within 30 seconds the running inbox serves it; open ${origin}/decisions on a device signed in to Tailscale as ${self.login}.`);
      print("To sign answers, settings and updates from that device, run `klyro remote enroll` here and register a passkey on its page.");
    });

  remote
    .command("off")
    .description("Turn remote access off and remove the route Klyro added to tailscale serve (and nothing else)")
    .action(async () => {
      await settingsService(deps).setConfig("remote.enabled", "false", "cli");
      print("Remote access is off; the running inbox stops serving it within 30 seconds.");
      const record = await records.read();
      if (record === undefined) return;
      let status;
      try {
        status = await tailscale().serveStatus();
      } catch (error) {
        print(`Could not read tailscale serve (${(error as Error).message}); Klyro's route on port ${record.port} was left. Run \`klyro remote off\` again once Tailscale runs.`);
        return;
      }
      const plan = planRemoval(status, record);
      if (plan.action === "remove") {
        await tailscale().serveRemove(plan.port);
        print(`Removed Klyro's route ${serveOrigin(record.host, record.port)} from tailscale serve; the rest of your serve config is unchanged.`);
      } else {
        print(`${plan.reason[0]?.toUpperCase() ?? ""}${plan.reason.slice(1)}.`);
      }
      await records.remove();
    });

  remote
    .command("status")
    .description("Say whether remote access is on, for whom, where, and whether Klyro's route is in place")
    .action(async () => {
      const { remote: r } = (await loadConfig(deps.paths.configFile)).config;
      const record = await records.read();
      const keys = await remoteKeyStore(deps).list();
      if (!r.enabled || r.login === null) return print("Remote access is off. `klyro remote setup` turns it on.");
      if (record === undefined) return print(`Remote access is on for ${r.login}, but has no HTTPS route yet; run \`klyro remote setup\`.`);
      print(`Remote access is on for ${r.login} at ${serveOrigin(record.host, record.port)}, served from ${record.backend}.`);
      try {
        const health = checkServe(await tailscale().serveStatus(), record, record.host, backendUrl(r.port));
        print(health.ok ? "The route is in place." : `Problem: ${health.detail}`);
      } catch (error) {
        print(`Could not read tailscale serve: ${(error as Error).message}`);
      }
      print(keys.length === 0 ? "No remote passkey yet: `klyro remote enroll` lets a device register one." : `${keys.length} remote passkey${keys.length === 1 ? "" : "s"}; \`klyro remote keys\` lists them.`);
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
