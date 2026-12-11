import { createContext, type ReactNode, useContext, useEffect, useId, useRef, useState } from "react";
import { type ActionRequest, type ActionResult, type AwayResult, type OwnerAction, actionCommand, terminalLink } from "../../src/web/shared-actions";
import { TICKET_STATUSES } from "../../src/web/shared";
import { api } from "./api";
import { changed } from "./live";
import { signWithPasskey } from "./passkey";

/** The route and body each action sends; the server answers with the command it ran. */
export async function runAction(request: ActionRequest, remote = false): Promise<ActionResult> {
  switch (request.kind) {
    case "track-add":
      return api("/api/tracks/add", { issue: request.issue });
    case "track-remove":
      return api("/api/tracks/remove", { issue: request.issue });
    case "session-start":
      return api("/api/sessions/start", { role: request.role, issue: request.issue, ...(request.track !== undefined ? { track: request.track } : {}) });
    case "ticket-claim":
      return api("/api/tickets/claim", { issue: request.issue });
    case "session-stop":
      return api("/api/sessions/stop", { session: request.session, keepWorktree: request.keepWorktree, force: request.force });
    case "session-send":
      return api("/api/sessions/send", { session: request.session, text: request.text });
    case "session-choose":
      return api("/api/sessions/choose", { session: request.session, option: request.option });
    case "session-peek":
      return api("/api/sessions/peek", { session: request.session, lines: request.lines });
    case "ticket-status":
      return api("/api/tickets/status", { issue: request.issue, status: request.status });
    case "approve-merge":
      return api("/api/tickets/approve-merge", { issue: request.issue });
    case "decision-withdraw":
      return api(`/api/decisions/${encodeURIComponent(request.id)}/withdraw`, { reason: request.reason });
    case "runner":
      return api("/api/jobs/runner", { peek: request.peek });
    case "clerk":
      return api("/api/jobs/clerk", { dryRun: request.dryRun });
    case "track-pause": {
      const change = { kind: "switch", track: request.issue, name: "paused", value: String(request.paused) } as const;
      const assertion = remote ? await signWithPasskey(await api("/api/sign/challenge", { action: { kind: "settings", change } })) : undefined;
      const result = await api<{ command: string }>("/api/settings", { ...change, ...(assertion !== undefined ? { assertion } : {}) });
      return { command: result.command, text: request.paused ? `${request.issue} is paused: the runner claims none of its tickets.` : `${request.issue} runs again.` };
    }
    case "session-attach":
      throw new Error("attaching runs in a terminal; use Open terminal on this page");
    case "away": {
      // Over Tailscale, away mode changes only with a remote passkey's signature over exactly this change.
      const assertion = remote ? await signWithPasskey(await api("/api/sign/challenge", { action: { kind: "away", on: request.on } })) : undefined;
      const result = await api<AwayResult>("/api/away", { on: request.on, ...(assertion !== undefined ? { assertion } : {}) });
      return { command: result.command, text: result.away.away ? "Away mode is on." : "Away mode is off." };
    }
  }
}

/** One input of an action's dialog. */
export type Field =
  | { readonly name: string; readonly label: string; readonly type: "text" | "textarea"; readonly initial?: string; readonly placeholder?: string }
  | { readonly name: string; readonly label: string; readonly type: "number"; readonly initial: number; readonly min: number; readonly max: number }
  | { readonly name: string; readonly label: string; readonly type: "checkbox"; readonly initial?: boolean }
  | { readonly name: string; readonly label: string; readonly type: "select"; readonly options: readonly string[]; readonly initial: string };

type Values = Readonly<Record<string, string | number | boolean>>;

/** What a dialog asks before an action runs, and what it shows first. */
export interface ActionSpec {
  readonly title: string;
  readonly text?: string;
  readonly fields?: readonly Field[];
  /** The request for the values typed; undefined while they are not complete. */
  readonly build: (values: Values) => ActionRequest | undefined;
  readonly runLabel: string;
  /** Run at once when the dialog opens, such as a peek before a choice, or a dry run before the real one. */
  readonly preview?: ActionRequest;
  /** Shown after it ran, with the session a start made. */
  readonly after?: (result: ActionResult) => ReactNode;
  /** Nothing to confirm: the dialog runs it as it opens (a peek). */
  readonly auto?: boolean;
}

interface Host {
  readonly remote: boolean;
  /** Opens the dialog: the command, any inputs, Run and Cancel; then what it did. */
  ask(spec: ActionSpec): void;
}

const HostContext = createContext<Host>({ remote: false, ask: () => {} });

export function useActions(): Host {
  return useContext(HostContext);
}

/** Holds the one action dialog of the page. */
export function ActionHost({ remote, children }: { remote: boolean; children: ReactNode }) {
  const [spec, setSpec] = useState<ActionSpec>();
  const [opened, setOpened] = useState(0);
  const host: Host = {
    remote,
    ask: (next) => {
      setSpec(next);
      setOpened((n) => n + 1);
    },
  };
  return (
    <HostContext.Provider value={host}>
      {children}
      {spec !== undefined && <ActionDialog key={opened} spec={spec} remote={remote} onClose={() => setSpec(undefined)} />}
    </HostContext.Provider>
  );
}

interface Outcome {
  readonly result?: ActionResult;
  readonly error?: string;
}

function ActionDialog({ spec, remote, onClose }: { spec: ActionSpec; remote: boolean; onClose: () => void }) {
  const id = useId();
  const [values, setValues] = useState<Values>(() => Object.fromEntries((spec.fields ?? []).map((f) => [f.name, f.initial ?? (f.type === "checkbox" ? false : "")])));
  const [preview, setPreview] = useState<Outcome>();
  const [outcome, setOutcome] = useState<Outcome>();
  const [busy, setBusy] = useState(false);
  const request = spec.build(values);

  const run = async (what: ActionRequest, done: (o: Outcome) => void) => {
    setBusy(true);
    try {
      done({ result: await runAction(what, remote) });
    } catch (e) {
      done({ error: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  // A modal <dialog>: the browser keeps focus inside it, and Escape cancels it.
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    if (dialog !== null) {
      if (typeof dialog.showModal === "function" && !dialog.open) dialog.showModal();
      else dialog.setAttribute("open", "");
      dialog.querySelector<HTMLElement>("input, textarea, select, button")?.focus();
    }
    return () => before?.focus();
  }, []);

  useEffect(() => {
    if (spec.preview !== undefined) void run(spec.preview, setPreview);
    else if (spec.auto === true && request !== undefined) void run(request, setOutcome);
    // Once, as the dialog opens.
  }, []);

  const go = async () => {
    if (request === undefined) return;
    await run(request, (o) => {
      setOutcome(o);
      if (o.result !== undefined && request.kind !== "session-peek") changed();
    });
  };

  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-labelledby={`${id}-title`}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onClose();
        }
      }}
    >
        <h2 id={`${id}-title`}>{spec.title}</h2>
        {spec.text !== undefined && <p>{spec.text}</p>}
        {preview !== undefined && <Shown outcome={preview} label="Preview" />}
        {outcome === undefined && (spec.auto !== true || request === undefined) && (
          <>
            {(spec.fields ?? []).map((field) => (
              <FieldInput key={field.name} id={`${id}-${field.name}`} field={field} value={values[field.name]} onChange={(v) => setValues({ ...values, [field.name]: v })} />
            ))}
            <p className="small">
              Runs: <code>{request !== undefined ? actionCommand(request) : "…"}</code>
            </p>
          </>
        )}
        {outcome !== undefined && <Shown outcome={outcome} label="Result" />}
        {outcome?.result !== undefined && spec.after?.(outcome.result)}
        <div className="dialog-buttons">
          {(outcome === undefined || request?.kind === "session-peek") && (
            <button type="button" disabled={busy || request === undefined} onClick={() => void go()}>
              {busy ? "Running…" : outcome === undefined ? spec.runLabel : "Again"}
            </button>
          )}
          <button type="button" className="secondary" onClick={onClose}>
            {outcome === undefined ? "Cancel" : "Close"}
          </button>
        </div>
    </dialog>
  );
}

function Shown({ outcome, label }: { outcome: Outcome; label: string }) {
  if (outcome.error !== undefined) return <p className="status error">{`${label}: ${outcome.error}`}</p>;
  const r = outcome.result;
  if (r === undefined) return null;
  return (
    <div className="result" aria-label={label}>
      <p className="small">
        Ran: <code>{r.command}</code>
      </p>
      <p>{r.text}</p>
      {r.lines !== undefined && r.lines.length > 0 && <pre className="screen">{r.lines.join("\n")}</pre>}
      {r.screen !== undefined && <pre className="screen">{r.screen}</pre>}
    </div>
  );
}

function FieldInput({ id, field, value, onChange }: { id: string; field: Field; value: string | number | boolean | undefined; onChange: (v: string | number | boolean) => void }) {
  switch (field.type) {
    case "checkbox":
      return (
        <label className="toggle" htmlFor={id}>
          <input id={id} type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} /> {field.label}
        </label>
      );
    case "select":
      return (
        <p>
          <label htmlFor={id}>{field.label}</label>{" "}
          <select id={id} value={String(value)} onChange={(e) => onChange(e.target.value)}>
            {field.options.map((o) => (
              <option key={o} value={o}>
                {o === "" ? "Choose…" : o}
              </option>
            ))}
          </select>
        </p>
      );
    case "number":
      return (
        <p>
          <label htmlFor={id}>{field.label}</label>{" "}
          <input id={id} className="narrow" type="number" min={field.min} max={field.max} value={String(value)} onChange={(e) => onChange(e.target.value === "" ? "" : Number(e.target.value))} />
        </p>
      );
    case "textarea":
      return (
        <p>
          <label htmlFor={id}>{field.label}</label>
          <textarea id={id} value={String(value ?? "")} placeholder={field.placeholder} onChange={(e) => onChange(e.target.value)} />
        </p>
      );
    case "text":
      return (
        <p>
          <label htmlFor={id}>{field.label}</label> <input id={id} type="text" value={String(value ?? "")} placeholder={field.placeholder} onChange={(e) => onChange(e.target.value)} />
        </p>
      );
  }
}

/** Says how to answer a first start's trust prompt, with the way there. */
export function TrustNote({ session }: { session: string }) {
  return (
    <div className="notice">
      <p>
        If this is the first session in its folder, Claude Code asks whether to trust the folder before it starts work.{" "}
        <a href={terminalLink(session)}>Open the terminal</a> to answer it.
      </p>
      <AttachLine session={session} />
    </div>
  );
}

/** The terminal command that reaches a session, to copy, for when the page's terminal is not at hand. */
export function AttachLine({ session }: { session: string }) {
  const command = actionCommand({ kind: "session-attach", session });
  const [copied, setCopied] = useState(false);
  return (
    <p className="small attach">
      Or in a terminal: <code>{command}</code>{" "}
      {typeof navigator !== "undefined" && navigator.clipboard !== undefined && (
        <button
          type="button"
          className="secondary small-button"
          onClick={() =>
            void navigator.clipboard.writeText(command).then(
              () => setCopied(true),
              () => setCopied(false),
            )
          }
        >
          {copied ? "Copied" : "Copy"}
        </button>
      )}
    </p>
  );
}

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** The dialogs behind each kind of button. */
export const specs = {
  peek: (session: string): ActionSpec => ({
    title: `Peek at ${session}`,
    fields: [{ name: "lines", label: "Lines", type: "number", initial: 40, min: 1, max: 500 }],
    build: (v) => (typeof v.lines === "number" ? { kind: "session-peek", session, lines: v.lines } : undefined),
    runLabel: "Peek",
    auto: true,
  }),
  send: (session: string): ActionSpec => ({
    title: `Send a message to ${session}`,
    text: "It is typed into the session and submitted, as if you typed it there.",
    fields: [{ name: "text", label: "Message", type: "textarea" }],
    build: (v) => (text(v.text) !== "" ? { kind: "session-send", session, text: text(v.text) } : undefined),
    runLabel: "Send",
  }),
  choose: (session: string): ActionSpec => ({
    title: `Choose an option in ${session}`,
    text: "Its screen now is below; pick the number its menu shows.",
    preview: { kind: "session-peek", session, lines: 30 },
    fields: [{ name: "option", label: "Option", type: "number", initial: 1, min: 1, max: 9 }],
    build: (v) => (typeof v.option === "number" && v.option >= 1 && v.option <= 9 ? { kind: "session-choose", session, option: v.option } : undefined),
    runLabel: "Choose",
  }),
  stop: (session: string, worker: boolean): ActionSpec => ({
    title: `Stop ${session}?`,
    text: worker
      ? "Ends the session. Its worktree is removed unless you keep it, or it has changes that are not committed."
      : "Ends the session.",
    fields: worker
      ? [
          { name: "keep", label: "Keep the worktree and branch for a later start", type: "checkbox" },
          { name: "force", label: "Remove the worktree even with uncommitted changes (they are lost)", type: "checkbox" },
        ]
      : [],
    build: (v) => ({ kind: "session-stop", session, keepWorktree: v.keep === true, force: v.keep !== true && v.force === true }),
    runLabel: "Stop",
  }),
  start: (role: "manager" | "worker", issue: string, track?: string): ActionSpec => ({
    title: `Start the ${role} for ${issue}`,
    build: () => ({ kind: "session-start", role, issue, ...(track !== undefined ? { track } : {}) }),
    runLabel: `Start ${role}`,
    after: (r) => (r.session !== undefined ? <TrustNote session={r.session} /> : null),
  }),
  claim: (issue: string): ActionSpec => ({
    title: `Claim ${issue} and start its worker`,
    text: "The runner claims this one ticket now, with every check a run makes: a free working slot, the track not paused, the ticket startable and its brief reviewed.",
    build: () => ({ kind: "ticket-claim", issue }),
    runLabel: "Claim and start",
    after: (r) => (r.session !== undefined ? <TrustNote session={r.session} /> : null),
  }),
  approveMerge: (issue: string): ActionSpec => ({
    title: `Approve the merge of ${issue}?`,
    text: "The clerk merges its open PR at the current head on its next run, once it is green.",
    build: () => ({ kind: "approve-merge", issue }),
    runLabel: "Approve merge",
  }),
  setStatus: (issue: string, current?: string): ActionSpec => ({
    title: `Set the status of ${issue}`,
    text: "Ready needs a reviewed brief, as in the terminal.",
    // With no known status, nothing is picked: Run waits for a choice.
    fields: [{ name: "status", label: "Status", type: "select", options: current !== undefined ? TICKET_STATUSES : ["", ...TICKET_STATUSES], initial: current ?? "" }],
    build: (v) => (text(v.status) !== "" ? { kind: "ticket-status", issue, status: text(v.status) } : undefined),
    runLabel: "Set status",
  }),
};

/** One button the server offered; open-terminal is a link to the Sessions page's terminal. */
export function ActionButton({ action }: { action: OwnerAction }) {
  const { ask, remote } = useActions();
  const session = action.session ?? "";
  const issue = action.issue ?? "";
  if (action.id === "open-terminal") {
    return (
      <a className="button-link" href={terminalLink(session)}>
        {action.label}
      </a>
    );
  }
  // Over Tailscale these routes are refused: they are run on the localhost page.
  if (remote) return null;
  const spec = (): ActionSpec => {
    switch (action.id) {
      case "open-terminal":
      case "peek":
        return specs.peek(session);
      case "send":
        return specs.send(session);
      case "choose":
        return specs.choose(session);
      case "stop":
        return specs.stop(session, session.startsWith("klyro-worker-"));
      case "start-worker":
        return specs.start("worker", issue, action.track);
      case "start-manager":
        return specs.start("manager", issue);
      case "approve-merge":
        return specs.approveMerge(issue);
      case "set-status":
        return specs.setStatus(issue, action.status);
    }
  };
  return (
    <button type="button" className="secondary small-button" onClick={() => ask(spec())}>
      {action.label}
    </button>
  );
}
