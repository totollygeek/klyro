import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Command } from "commander";
import { systemClock } from "../clock.js";
import { loadConfig } from "../config.js";
import { awayMode, type ContextDeps, createSessionService, decisionStore, eventBus, settingsService, trackRegistry, updatesService } from "../context.js";
import { FRICTION_STATUSES, type FrictionStatus, FrictionLog, OUTCOMES, type Outcome } from "../friction.js";
import { writeScorecard } from "../scorecard.js";
import { TRIAGE_SESSION } from "../sessions/service.js";
import { claudeProjectsDir, readResumedAt, readTriageRuns, recordTriageStart, resumeTriage, triagePause } from "../triage-cost.js";
import { localDate, takeSnapshot } from "../snapshot.js";
import { pluginDir } from "../plugin/hooks.js";
import { Tailscale } from "../remote/tailscale.js";
import type { CommandIo } from "./tracks.js";

function friction(deps: ContextDeps): FrictionLog {
  return new FrictionLog({ stateDir: deps.paths.stateDir, clock: deps.clock ?? systemClock });
}

/** Takes today's snapshot unless one exists; returns what it did, for the log. */
/** Fetches the clone's branch, so the Updates page lists what an update brings. Code only: no model runs. */
export async function checkForUpdates(deps: ContextDeps): Promise<string> {
  const view = await updatesService(deps).check();
  if (view.upstream === undefined) return `updates: not checked (${view.blocked ?? "no tracked branch"})`;
  if (view.fetchFailed === true) return `updates: could not fetch ${view.upstream}; ${view.behind} change${view.behind === 1 ? "" : "s"} as last fetched`;
  if (view.behind === 0) return `updates: up to date with ${view.upstream}`;
  return `updates: ${view.behind} change${view.behind === 1 ? "" : "s"} on ${view.upstream}; see the Updates page`;
}

export async function snapshotIfDue(deps: ContextDeps, ifDue: boolean): Promise<string> {
  const { config } = await loadConfig(deps.paths.configFile);
  const result = await takeSnapshot(
    { paths: deps.paths, config, run: deps.run, clock: deps.clock ?? systemClock, installDir: join(pluginDir(), "..") },
    { ifDue },
  );
  const removed = result.removed.length > 0 ? `; removed ${result.removed.join(", ")}` : "";
  return `${result.file !== undefined ? `snapshot: wrote ${result.file}` : `snapshot: ${result.skipped ?? "skipped"}`}${removed}`;
}

/** The stop rule's state, from the recorded runs and the friction log. */
export async function triageState(deps: ContextDeps, stopAfter: number, options: { usageSince?: number } = {}) {
  const runs = await readTriageRuns({
    stateDir: deps.paths.stateDir,
    friction: await friction(deps).read(),
    projectsDir: claudeProjectsDir(deps.env),
    usage: options.usageSince !== undefined,
    ...(options.usageSince !== undefined ? { usageSince: options.usageSince } : {}),
  });
  const sessions = await createSessionService(deps);
  const inFlight = (await sessions.list()).some((v) => v.record.name === TRIAGE_SESSION && v.state !== "exited" && v.state !== "gone");
  return { runs, ...triagePause(runs, stopAfter, await readResumedAt(deps.paths.stateDir), inFlight) };
}

/** Starts the triage session when entries wait, it has not run today, and its stop rule has not paused it. */
export async function triageIfDue(deps: ContextDeps, ifDue: boolean): Promise<string> {
  const { config } = await loadConfig(deps.paths.configFile);
  if (!config.selfImprovement.enabled) return "triage: selfImprovement.enabled is off";
  const pending = await friction(deps).pending();
  if (pending.length === 0) return "triage: nothing waits in the friction log";
  const clock = deps.clock ?? systemClock;
  const today = localDate(clock.now(), config.timeZone);
  const stamp = join(deps.paths.stateDir, "triage.last");
  if (ifDue && (await readFile(stamp, "utf8").catch(() => "")).trim() === today) return "triage: already ran today";
  const sessions = await createSessionService(deps);
  const running = (await sessions.list()).find((v) => v.record.name === TRIAGE_SESSION && v.state !== "exited" && v.state !== "gone");
  if (running !== undefined) return `triage: ${TRIAGE_SESSION} is still ${running.state}`;
  const state = await triageState(deps, config.selfImprovement.triageStopAfter);
  if (state.paused) return `triage: ${PAUSED(state.idleRuns)}`;
  const started = await sessions.startTriage(
    `You are the Klyro triage session. Load the klyro:triage skill and follow it. ${pending.length} friction entr${pending.length === 1 ? "y waits" : "ies wait"}. Fixes to Klyro itself go to ${config.selfImprovement.repo}.`,
  );
  await writeFile(stamp, `${today}\n`, { mode: 0o600 });
  await recordTriageStart(deps.paths.stateDir, clock.now(), pending.length);
  return `triage: started ${started.record.name} for ${pending.length} entr${pending.length === 1 ? "y" : "ies"}`;
}

export const PAUSED = (runs: number) =>
  `paused: the last ${runs} runs fixed nothing and opened no PR or issue. Run \`klyro triage --resume\` to turn it back on.`;

export async function scorecardIfDue(deps: ContextDeps, ifDue: boolean, days = 7): Promise<{ line: string; text?: string }> {
  const { config } = await loadConfig(deps.paths.configFile);
  if (ifDue && !config.selfImprovement.enabled) return { line: "scorecard: selfImprovement.enabled is off" };
  const result = await writeScorecard(
    {
      registry: trackRegistry(deps.paths),
      events: eventBus(deps),
      decisions: decisionStore(deps),
      friction: friction(deps),
      clock: deps.clock ?? systemClock,
      stateDir: deps.paths.stateDir,
      timeZone: config.timeZone,
      triage: await triageState(deps, config.selfImprovement.triageStopAfter, { usageSince: (deps.clock ?? systemClock).now() - days * 24 * 60 * 60_000 }),
    },
    { days, ifDue },
  );
  return { line: result.file !== undefined ? `scorecard: wrote ${result.file}` : `scorecard: ${result.skipped ?? "skipped"}`, ...(result.text !== undefined ? { text: result.text } : {}) };
}

/** Away mode, snapshots, the friction log, triage, the scorecard and remote access. */
export function registerExtraCommands(program: Command, deps: ContextDeps, io: CommandIo): void {
  const print = (text: string) => io.out(`${text}\n`);

  const away = program.command("away").description("Away mode: sessions never ask in chat, and post to the decision inbox instead");
  away
    .command("on")
    .description("Turn away mode on until you type in a session or run `klyro away off`")
    .action(async () => {
      await awayMode(deps).set(true);
      print("Away mode is on. Sessions decide what the evidence decides and post the rest to the decision inbox.");
    });
  away
    .command("off")
    .description("Turn away mode off")
    .action(async () => {
      await awayMode(deps).set(false);
      print("Away mode is off. Inside your away hours it still turns on after 30 minutes without a prompt from you.");
    });
  away
    .command("status")
    .description("Say whether away mode is on, and why")
    .action(async () => {
      const state = await awayMode(deps).state();
      print(!state.away ? "Away mode is off." : state.why === "flag" ? `Away mode is on, since ${state.since ?? "earlier"}.` : "Away mode is on: inside your away hours, with no prompt from you in 30 minutes.");
    });

  program
    .command("snapshot")
    .description("Write today's snapshot of Klyro's state and settings, and remove ones past snapshots.keepDays")
    .option("--if-due", "do nothing when today's snapshot exists")
    .action(async (options: { ifDue?: boolean }) => print(await snapshotIfDue(deps, options.ifDue === true)));

  const log = program.command("friction").description("The friction log: what failed or slowed a session down");
  log
    .command("add")
    .description("Append what failed, so the daily triage can fix its cause")
    .requiredOption("--what <text>", "what failed or was slow (start a slowdown with `slow: `)")
    .option("--workaround <text>", "what you did instead")
    .option("--cause <text>", "the root cause, when known")
    .option("--status <status>", `one of ${FRICTION_STATUSES.join(", ")}`, "open")
    .option("--detail <text>", "a link, an error line, or the fix")
    .action(async (options: { what: string; workaround?: string; cause?: string; status: string; detail?: string }) => {
      if (!(FRICTION_STATUSES as readonly string[]).includes(options.status)) throw new Error(`--status must be one of ${FRICTION_STATUSES.join(", ")}`);
      const id = await friction(deps).add({
        session: deps.env.KLYRO_SESSION ?? "owner",
        what: options.what,
        status: options.status as FrictionStatus,
        ...(options.workaround !== undefined ? { workaround: options.workaround } : {}),
        ...(options.cause !== undefined ? { cause: options.cause } : {}),
        ...(options.detail !== undefined ? { detail: options.detail } : {}),
      });
      print(id);
    });
  log
    .command("list")
    .description("Print friction entries")
    .option("--pending", "only entries the triage has not handled")
    .action(async (options: { pending?: boolean }) => {
      const entries = options.pending === true ? await friction(deps).pending() : await friction(deps).read();
      if (entries.length === 0) return print(options.pending === true ? "Nothing waits for triage." : "The friction log is empty.");
      for (const e of entries) print(`${e.id}  ${e.at}  ${e.session}  ${e.what}  [${e.status}${e.detail !== "" && e.detail !== "-" ? `: ${e.detail}` : ""}]`);
    });
  log
    .command("handle <id>")
    .description("Mark an entry handled (the triage runs this)")
    .requiredOption("--outcome <outcome>", `one of ${OUTCOMES.join(", ")}`)
    .requiredOption("--detail <text>", "the PR or issue link, or why")
    .action(async (id: string, options: { outcome: string; detail: string }) => {
      if (!(OUTCOMES as readonly string[]).includes(options.outcome)) throw new Error(`--outcome must be one of ${OUTCOMES.join(", ")}`);
      print(await friction(deps).handle(id, options.outcome as Outcome, options.detail, deps.env.KLYRO_SESSION ?? "owner"));
    });

  program
    .command("triage")
    .description("Start the triage session for the friction log entries that wait")
    .option("--if-due", "only once a day")
    .option("--resume", "turn the triage back on after its stop rule paused it, then start it now (with --if-due, only if it has not run today)")
    .action(async (options: { ifDue?: boolean; resume?: boolean }) => {
      if (options.resume === true) {
        await resumeTriage(deps.paths.stateDir, (deps.clock ?? systemClock).now());
        print("triage: resumed; the stop rule counts runs from now");
      }
      print(await triageIfDue(deps, options.ifDue === true));
    });

  program
    .command("scorecard")
    .description("Write the scorecard: throughput, time per stage, decisions, and fixes that did not hold")
    .option("--days <n>", "the period, in days", "7")
    .option("--if-due", "only when no scorecard from the last 7 days exists")
    .action(async (options: { days: string; ifDue?: boolean }) => {
      const days = Number(options.days);
      if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error("--days must be a whole number from 1 to 90");
      const result = await scorecardIfDue(deps, options.ifDue === true, days);
      print(result.text ?? result.line);
      if (result.text !== undefined) print(result.line);
    });

  program
    .command("daily")
    .description("What the hourly job runs: today's snapshot, the triage and the weekly scorecard, each only when due")
    .action(async () => {
      let failed = false;
      for (const step of [() => snapshotIfDue(deps, true), () => triageIfDue(deps, true), async () => (await scorecardIfDue(deps, true)).line, () => checkForUpdates(deps)]) {
        try {
          print(await step());
        } catch (error) {
          failed = true;
          print(`failed: ${(error as Error).message}`);
        }
      }
      if (failed) io.fail();
    });

  const remote = program.command("remote").description("Reach the decision inbox and session list from your other devices over Tailscale");
  remote
    .command("setup")
    .description("Record this machine's Tailscale login as the only one let in, and turn remote access on")
    .action(async () => {
      const self = await new Tailscale(deps.run).self();
      if (self.login === "") throw new Error("Tailscale did not say which login this machine uses; run `tailscale status` and sign in");
      const settings = settingsService(deps);
      await settings.setConfig("remote.login", self.login, "cli");
      await settings.setConfig("remote.enabled", "true", "cli");
      const { config } = await loadConfig(deps.paths.configFile);
      const host = self.dnsName !== "" ? self.dnsName : self.ipv4;
      print(`Remote access is on for ${self.login}. Within 30 seconds the running inbox serves it; open http://${host}:${config.remote.port}/decisions on a device signed in to Tailscale as ${self.login}.`);
      print("Only that login gets in, only over Tailscale. Answers that need your passkey are given on this machine's localhost page.");
    });
  remote
    .command("off")
    .description("Turn remote access off")
    .action(async () => {
      await settingsService(deps).setConfig("remote.enabled", "false", "cli");
      print("Remote access is off; the running inbox stops serving it within 30 seconds.");
    });
  remote
    .command("status")
    .description("Say whether remote access is on, and for whom")
    .action(async () => {
      const { remote: r } = (await loadConfig(deps.paths.configFile)).config;
      if (!r.enabled || r.login === null) return print("Remote access is off. `klyro remote setup` turns it on.");
      print(`Remote access is on for ${r.login}, on port ${r.port} of this machine's Tailscale address.`);
    });
}
