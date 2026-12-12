import { useState } from "react";
import type { DecisionsResponse, DecisionViewJson } from "../../../src/web/shared";
import { useActions } from "../action-dialog";
import { api } from "../api";
import { createPasskey, signWithPasskey } from "../passkey";
import { usePoll } from "../usePoll";

interface Status {
  readonly text: string;
  readonly error: boolean;
}

export function Decisions() {
  const [all, setAll] = useState(false);
  const [status, setStatus] = useState<Status>();
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState("");
  const polled = usePoll(() => api<DecisionsResponse>(`/api/decisions${all ? "?all=1" : ""}`), 15_000, { key: String(all), on: ["decision"] });

  const registerPasskey = async () => {
    try {
      // Over Tailscale a passkey is registered with a one-time code from the local Settings page.
      const options = await api("/api/passkey/options", data?.remote === true ? { code } : {});
      await api("/api/passkey/register", { response: await createPasskey(options) });
      setStatus({ text: "Passkey registered.", error: false });
      await polled.reload();
    } catch (e) {
      setStatus({ text: `The passkey was not registered: ${(e as Error).message}`, error: true });
    }
  };

  const answer = async (view: DecisionViewJson, chosen: string, note: string) => {
    if (busy) return;
    setBusy(true);
    const id = view.decision.posted.id;
    try {
      let assertion: unknown;
      if (view.needsSignature) {
        const options = await api(`/api/decisions/${encodeURIComponent(id)}/challenge`, { chosen, note });
        assertion = await signWithPasskey(options);
      }
      const result = await api<{ told: boolean }>(`/api/decisions/${encodeURIComponent(id)}/answer`, {
        chosen,
        note,
        digest: view.decision.digest,
        ...(assertion !== undefined ? { assertion } : {}),
      });
      setStatus({
        text: result.told ? `Answered ${id}.` : `Answered ${id}; the track's manager could not be told and finds the answer when it next looks.`,
        error: false,
      });
      await polled.reload();
    } catch (e) {
      setStatus({ text: `Not answered: ${(e as Error).message}`, error: true });
    } finally {
      setBusy(false);
    }
  };

  const data = polled.data;
  return (
    <section className="view">
      <div className="view-head">
        <h1>Decisions</h1>
        <label className="toggle">
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Show past decisions
        </label>
      </div>
      <p className={status?.error ? "status error" : "status"} role="status" aria-live="polite">
        {status?.text ?? ""}
      </p>
      {data !== undefined && !data.passkey && data.remote !== true && (
        <div className="notice">
          No passkey yet. Answers to risky decisions need one.{" "}
          <button type="button" onClick={() => void registerPasskey()}>
            Register a passkey
          </button>
        </div>
      )}
      {data !== undefined && !data.passkey && data.remote === true && (
        <div className="notice">
          To sign answers from this device, generate a code on Klyro's local Settings page and enter it here.{" "}
          <input aria-label="Enrollment code" value={code} onChange={(e) => setCode(e.target.value)} placeholder="ABCDE-FGHJK" />{" "}
          <button type="button" disabled={code.trim() === ""} onClick={() => void registerPasskey()}>
            Register a passkey
          </button>
        </div>
      )}
      {polled.error !== undefined && <p className="status error">Could not load decisions: {polled.error}</p>}
      {data === undefined && polled.error === undefined && <p className="muted">Loading…</p>}
      {data !== undefined && data.decisions.length === 0 && <p className="empty">Nothing waits for you.</p>}
      {data?.decisions.map((view) => (
        <DecisionCard
          key={view.decision.posted.id}
          view={view}
          busy={busy}
          remote={data.remote === true}
          passkey={data.passkey}
          onAnswer={(chosen, note) => void answer(view, chosen, note)}
        />
      ))}
    </section>
  );
}

function DecisionCard({
  view,
  busy,
  remote,
  passkey,
  onAnswer,
}: {
  view: DecisionViewJson;
  busy: boolean;
  /** The page is open over Tailscale. */
  remote: boolean;
  /** A passkey is registered for this page. */
  passkey: boolean;
  onAnswer: (chosen: string, note: string) => void;
}) {
  const d = view.decision;
  const p = d.posted;
  const [note, setNote] = useState(d.answer?.note ?? "");
  const open = d.status !== "withdrawn" && d.acted === undefined;
  // Over Tailscale with no passkey registered for this page, signed answers are given on the localhost page.
  const localhostOnly = remote && !passkey && view.needsSignature;
  // Over Tailscale the server refuses to withdraw a decision whose answer needs a passkey.
  const localhostWithdraw = remote && view.needsSignature;
  const chosen = d.answer?.chosen;
  const blind = d.blindPick;
  const ordered = [...p.options].sort((a, b) => (a.id === p.recommended ? -1 : b.id === p.recommended ? 1 : 0));
  const signed = view.signature.state === "signed";

  return (
    <article className={open ? "card" : "card done"} aria-label={p.question}>
      <h2>{p.question}</h2>
      <p className="meta">
        {p.track}
        {p.ticket !== undefined && ` · ${p.ticket}`}
        {p.pr !== undefined && ` · PR ${p.pr}`} · asked by {p.session} · {new Date(d.postedAt).toLocaleString()}
      </p>
      <div className="badges">
        {p.askFirst !== undefined && (
          <span className="badge ask">
            asks first: {p.askFirst}
            {view.needsSignature && " (passkey)"}
          </span>
        )}
        {p.important && <span className="badge">important</span>}
        {blind?.state === "done" && (
          <span className={blind.picked === p.recommended ? "badge agree" : "badge disagree"}>
            {blind.picked === p.recommended ? "second pick agrees" : "second pick disagrees"}
          </span>
        )}
        {d.status === "withdrawn" && <span className="badge">withdrawn</span>}
        {d.acted !== undefined && <span className="badge">acted on</span>}
        {d.answer !== undefined && view.needsSignature && <span className={signed ? "badge agree" : "badge disagree"}>{signed ? "signed" : "not signed"}</span>}
      </div>
      <h3>Why you</h3>
      <p>{p.why}</p>
      <h3>What was checked</h3>
      <ul className="evidence">
        {p.evidence.map((e, i) => (
          <li key={i}>
            {e.fact} <span className="source">({e.source})</span>
          </li>
        ))}
      </ul>
      <h3>Recommendation</h3>
      <p>{p.recommendedBecause}</p>
      {blind?.state === "done" && (
        <>
          <h3>Second, blind pick</h3>
          <p>
            {blind.picked}: {blind.reason}
          </p>
        </>
      )}
      {blind?.state === "pending" && <p className="meta">The second, blind pick is still running.</p>}
      {blind?.state === "failed" && <p className="meta">The second pick failed: {blind.error}</p>}
      <h3>Options</h3>
      {ordered.map((o) => (
        <div key={o.id} className={["option", o.id === p.recommended ? "recommended" : "", o.id === chosen ? "chosen" : ""].join(" ").trim()}>
          <p className="label">
            {o.label}
            {o.id === p.recommended && " (recommended)"}
            {o.id === chosen && " (your answer)"}
          </p>
          <p>{o.effect}</p>
          <p className="example">Example: {o.example}</p>
          {open && !localhostOnly && (
            <button type="button" className={o.id === p.recommended ? "" : "secondary"} disabled={busy} onClick={() => onAnswer(o.id, note)}>
              {view.needsSignature ? "Sign: " : "Choose: "}
              {o.label}
            </button>
          )}
        </div>
      ))}
      {open && localhostOnly && <p className="notice">This answer needs your passkey. Register one for this page (above), or give it on the localhost page of the machine Klyro runs on.</p>}
      {open && !localhostOnly ? (
        <textarea aria-label="Note for the session" placeholder="Note for the session (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
      ) : (
        d.answer?.note && <p className="meta">Note: {d.answer.note}</p>
      )}
      <p className="meta">Meanwhile: {p.meanwhile}</p>
      {d.status === "open" && (localhostWithdraw ? <p className="meta">A decision that needs your passkey is withdrawn only on the localhost page of the machine Klyro runs on.</p> : <Withdraw id={p.id} />)}
      {d.withdrawn !== undefined && <p className="meta">Withdrawn: {d.withdrawn.reason}</p>}
    </article>
  );
}

/** Takes an open decision back, as `klyro decision withdraw` does; a late answer is then refused. */
function Withdraw({ id }: { id: string }) {
  const { ask } = useActions();
  return (
    <button
      type="button"
      className="secondary small-button"
      onClick={() =>
        ask({
          title: `Withdraw ${id}?`,
          text: "The session that asked finds it withdrawn, and an answer given later is refused.",
          fields: [{ name: "reason", label: "Why it is no longer needed", type: "text" }],
          build: (v) => (typeof v.reason === "string" && v.reason.trim() !== "" ? { kind: "decision-withdraw", id, reason: v.reason.trim() } : undefined),
          runLabel: "Withdraw",
        })
      }
    >
      Withdraw
    </button>
  );
}
