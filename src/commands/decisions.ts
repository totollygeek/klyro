import { readFile } from "node:fs/promises";
import type { Command } from "commander";
import { RemoteAccess, REBIND_EVERY_MS } from "../remote/access.js";
import { Tailscale } from "../remote/tailscale.js";
import { startRemoteServer } from "../web/remote.js";
import { systemClock } from "../clock.js";
import { loadConfig } from "../config.js";
import { type ContextDeps, createInbox, createWebViews, enrollmentStore, eventBus, feedWatch, rolesSource, serveRecordStore, sessionTerminals, settingsService, trackRegistry, updatesService } from "../context.js";
import { LiveFeed } from "../web/feed.js";
import type { DecisionView } from "../decisions/inbox.js";
import { optionLabel } from "../decisions/model.js";
import { startInboxServer } from "../web/server.js";
import { awayControl, portalActions } from "../web/actions.js";
import type { BriefIo } from "./briefs.js";
import { createAdminService } from "./admin.js";

export interface DecisionIo extends BriefIo {
  /** Keeps `klyro inbox serve` running until the process is stopped; tests resolve it at once. */
  readonly untilStopped?: () => Promise<void>;
}

/** `klyro decision …`, `klyro inbox …` and `klyro passkey …`. */
export function registerDecisionCommands(program: Command, deps: ContextDeps, io: DecisionIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const inbox = async () => (await createInbox(deps)).inbox;

  const decision = program.command("decision").description("Ask the owner in the decision inbox, and read the answers");

  decision
    .command("post")
    .description("Post a decision from a JSON file (see the klyro:decision-brief skill); prints its id")
    .requiredOption("--file <path>", "the decision as JSON; - reads standard input")
    .action(async (options: { file: string }) => {
      const text = options.file === "-" ? await io.stdin() : await readFile(options.file, "utf8");
      let input: unknown;
      try {
        input = JSON.parse(text);
      } catch (error) {
        throw new Error(`the decision is not JSON: ${(error as Error).message}`);
      }
      const { inbox: box, config } = await createInbox(deps);
      const { decision: posted, created } = await box.post(input);
      print(posted.posted.id);
      print(created ? `Posted. The owner answers at http://localhost:${config.inbox.port}/inbox` : "Already posted with this content; nothing changed.");
      const pick = posted.blindPick;
      if (pick?.state === "done") {
        print(`Second, blind pick: ${pick.picked} (${pick.picked === posted.posted.recommended ? "agrees" : "disagrees"}): ${pick.reason}`);
      } else if (pick?.state === "failed") {
        print(`The second, blind pick failed: ${pick.error}`);
      }
      print(`Wait for the answer in the background with \`klyro decision wait ${posted.posted.id}\`.`);
    });

  decision
    .command("show <id>")
    .description("Print a decision and its answer")
    .option("--json", "print it as JSON")
    .action(async (id: string, options: { json?: boolean }) => {
      const view = await (await inbox()).view(id);
      print(options.json ? JSON.stringify(view, null, 2) : formatDecision(view));
    });

  decision
    .command("list")
    .description("List open decisions and answers not acted on yet")
    .option("--all", "include acted-on and withdrawn ones")
    .option("--track <track>", "only this track's")
    .action(async (options: { all?: boolean; track?: string }) => {
      const box = await inbox();
      const all = await box.store.list(options.track !== undefined ? { track: options.track } : {});
      const shown = options.all ? all : all.filter((d) => d.status === "open" || (d.status === "answered" && d.acted === undefined));
      if (shown.length === 0) return print("No decisions.");
      for (const d of shown) {
        const state = d.status === "answered" ? `answered ${d.answer?.chosen ?? ""}${d.acted ? ", acted on" : ""}` : d.status;
        print(`${d.posted.id}  [${state}]  ${d.posted.question}`);
      }
    });

  decision
    .command("wait <id>")
    .description("Block until the owner answers; exits 1 if the time runs out or the decision was withdrawn")
    .option("--timeout-minutes <n>", "give up after this long", "720")
    .action(async (id: string, options: { timeoutMinutes: string }) => {
      const minutes = Number(options.timeoutMinutes);
      if (!Number.isFinite(minutes) || minutes <= 0) throw new Error("--timeout-minutes must be a positive number");
      const box = await inbox();
      const waited = await box.store.wait(id, minutes * 60_000);
      const view = await box.viewOf(waited);
      print(formatDecision(view));
      if (!view.settled) io.fail();
    });

  decision
    .command("answer <id> <option>")
    .description("Answer from the terminal (owner only); an answer that needs a passkey is refused here")
    .option("--note <text>", "a note for the asker")
    .action(async (id: string, option: string, options: { note?: string }) => {
      const { view, told } = await (await inbox()).answer(id, { chosen: option, ...(options.note !== undefined ? { note: options.note } : {}), by: "cli" });
      print(`Answered ${id}: ${option} (${optionLabel(view.decision, option)}).${told ? "" : " The track's manager could not be told."}`);
    });

  decision
    .command("acted <id> <option>")
    .description("Record that you acted on the answer; refused if the answer is no longer <option>")
    .action(async (id: string, option: string) => {
      const box = await inbox();
      const view = await box.view(id);
      if (!view.settled) throw new Error(`${id} has no answer you may act on: ${formatState(view)}`);
      await box.store.acted(id, option);
      print(`Recorded: ${id} acted on with ${option}.`);
    });

  decision
    .command("withdraw <id>")
    .description("Take a decision back, so a late answer is refused")
    .requiredOption("--reason <text>", "why it is no longer needed")
    .action(async (id: string, options: { reason: string }) => {
      await (await inbox()).store.withdraw(id, options.reason);
      print(`Withdrew ${id}.`);
    });

  decision
    .command("verify <id>")
    .description("Check a decision's answer and signature from the files; exits 0 only when it may be acted on")
    .action(async (id: string) => {
      const view = await (await inbox()).view(id);
      print(formatState(view));
      if (!view.settled) io.fail();
    });

  const server = program.command("inbox").description("The decision inbox page");

  server
    .command("serve")
    .description("Serve the web app (Now, Decisions, Shipped, Settings) on http://localhost:<port>; the scheduled job runs this")
    .option("--port <port>", "override inbox.port")
    .action(async (options: { port?: string }) => {
      const { inbox: box, passkeys, remoteKeys, config } = await createInbox(deps);
      const port = options.port !== undefined ? Number(options.port) : config.inbox.port;
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port must be a port number");
      const clock = deps.clock ?? systemClock;
      const views = createWebViews(deps, box.store);
      const updates = updatesService(deps);
      const settings = settingsService(deps);
      // One feed for both pages: it reads the files only while a client listens.
      const feed = new LiveFeed({ store: box.store, registry: trackRegistry(deps.paths), events: eventBus(deps), clock, watch: feedWatch(deps), log: print });
      const terminal = sessionTerminals(deps, print);
      const away = awayControl(deps);
      const admin = createAdminService(deps, views, passkeys);
      const running = await startInboxServer({ inbox: box, passkeys, clock, port, views, settings, updates, roles: rolesSource(deps, passkeys), feed, actions: portalActions(deps), away, terminal, admin });
      print(`Serving Klyro's web app at ${running.url}`);
      // The remote settings and the serve record are read again on every tick, so
      // `klyro remote setup` and `klyro remote off` take effect within REBIND_EVERY_MS, with no restart.
      const tailscale = new Tailscale(deps.run);
      const records = serveRecordStore(deps);
      const remote = new RemoteAccess({
        settings: async () => (await loadConfig(deps.paths.configFile)).config.remote,
        record: () => records.read(),
        log: print,
        start: (record, login) =>
          startRemoteServer({
            inbox: box,
            views,
            settings,
            updates,
            remoteKeys,
            enrollment: enrollmentStore(deps),
            feed,
            terminal,
            away,
            clock,
            port: Number(new URL(record.backend).port),
            host: record.host,
            httpsPort: record.port,
            login,
            whois: (ip) => tailscale.whois(ip),
            log: print,
          }),
      });
      let ticking = Promise.resolve();
      const tick = () => {
        ticking = ticking.then(() => remote.tick()).catch((error: unknown) => print(`remote access check failed: ${(error as Error).message}`));
      };
      tick();
      const timer = setInterval(tick, REBIND_EVERY_MS);
      timer.unref();
      await (io.untilStopped ?? untilSignal)();
      clearInterval(timer);
      await ticking;
      await remote.stop();
      feed.close();
      await running.close();
    });

  server
    .command("url")
    .description("Print the inbox page's address")
    .action(async () => print((await createInbox(deps)).inbox.url));

  const passkey = program.command("passkey").description("The owner's passkey for signing risky answers");

  passkey
    .command("status")
    .description("Say whether a passkey is registered")
    .action(async () => {
      const { passkeys, inbox: box } = await createInbox(deps);
      const key = await passkeys.read();
      print(key === undefined ? `No passkey is registered. Register one on the inbox page: ${box.url}` : `A passkey is registered (since ${key.registeredAt}).`);
    });

  passkey
    .command("remove")
    .description("Forget the registered passkey, to register another on the inbox page; signed answers it made stop verifying")
    .action(async () => {
      const removed = await (await createInbox(deps)).passkeys.remove();
      print(removed ? "Removed the passkey. Register a new one on the inbox page." : "No passkey was registered.");
    });
}

function untilSignal(): Promise<void> {
  return new Promise((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
}

function formatState(view: DecisionView): string {
  const d = view.decision;
  if (d.status === "withdrawn") return `WITHDRAWN: ${d.withdrawn?.reason ?? ""}`;
  if (d.status === "open" || d.answer === undefined) return "OPEN: no answer yet";
  const answer = `"${d.answer.chosen}" (${optionLabel(d, d.answer.chosen)})${d.answer.note !== "" ? `, note: ${d.answer.note}` : ""}`;
  if (!view.needsSignature) return `ANSWERED ${answer}${d.acted ? "; acted on" : ""}`;
  if (view.signature.state === "signed") return `SIGNED ${answer}${d.acted ? "; acted on" : ""}`;
  return `NOT SIGNED ${answer}: ${view.signature.state === "invalid" ? view.signature.why : "it needs the owner's passkey"}; do not act on it`;
}

export function formatDecision(view: DecisionView): string {
  const p = view.decision.posted;
  const lines = [
    `${p.id}: ${p.question}`,
    formatState(view),
    `Track ${p.track}${p.ticket !== undefined ? `, ticket ${p.ticket}` : ""}${p.pr !== undefined ? `, PR ${p.pr}` : ""}; asked by ${p.session}.`,
    ...p.options.map((o) => `- ${o.id}: ${o.label}${o.id === p.recommended ? " (recommended)" : ""}`),
  ];
  const pick = view.decision.blindPick;
  if (pick?.state === "done") lines.push(`Second, blind pick: ${pick.picked}: ${pick.reason}`);
  return lines.join("\n");
}
