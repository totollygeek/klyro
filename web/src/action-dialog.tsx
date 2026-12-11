import { createContext, type ReactNode, useContext, useEffect, useId, useRef, useState } from "react";
import { type ActionRequest, type ActionResult, actionCommand } from "../../src/web/shared-actions";
import { changed } from "./live";
import { runAction } from "./run-action";
import { released } from "./usePoll";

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
  // A view that put off a reload while the dialog was open shows the newest data once it is gone.
  useEffect(() => {
    if (spec === undefined) released();
  }, [spec]);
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
