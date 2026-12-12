import { useEffect, useState } from "react";
import type { RoleChange, RoleView, RolesView, WebSettings } from "../../../src/web/shared";
import { AGENT_MODEL_CHOICES, effectivePrompt, roleCommand } from "../../../src/web/shared";
import { api } from "../api";
import { signWithPasskey } from "../passkey";
import { usePoll } from "../usePoll";
import { type Apply, RoleSettings, Row, useDraft } from "./Settings";

interface Result {
  readonly text: string;
  readonly error: boolean;
}

/**
 * The Roles section: one card per role with its parameters, its effective
 * prompt (read-only) and the owner's additions. The shipped prompts live in
 * the repo and never change here; only the additions do.
 */
export function Roles({ settings, apply }: { settings: WebSettings; apply: Apply }) {
  // Read again when the config or a prompt file changes.
  const polled = usePoll(() => api<RolesView>("/api/roles"), 60_000, { on: ["config"] });
  const [view, setView] = useState<RolesView>();
  const error = polled.error;
  const [result, setResult] = useState<Result>();
  // A failed reload keeps the last view, as the other Settings sections do.
  useEffect(() => {
    if (polled.data !== undefined) setView(polled.data);
  }, [polled.data]);

  const setModel = async (change: Extract<RoleChange, { kind: "set" }>) => {
    try {
      const response = await api<{ command: string; roles: RolesView }>("/api/roles", change);
      setView(response.roles);
      setResult({ text: `Ran: ${response.command}`, error: false });
    } catch (e) {
      setResult({ text: `Not changed: ${(e as Error).message}`, error: true });
    }
  };

  const savePrompt = async (role: string, text: string) => {
    const what = text.trim() === "" ? `Remove your additions to the ${role} prompt?` : `Every ${role} started from now on will read these instructions. Save them?`;
    if (!confirm(what)) return;
    try {
      let assertion: unknown;
      if (view?.passkey === true) assertion = await signWithPasskey(await api("/api/roles/prompt/challenge", { role, text }));
      const response = await api<{ command: string; added: number; removed: number; roles: RolesView }>("/api/roles/prompt", {
        role,
        text,
        ...(assertion !== undefined ? { assertion } : {}),
      });
      setView(response.roles);
      setResult({ text: `Ran: ${response.command} (+${response.added}/-${response.removed} characters)`, error: false });
    } catch (e) {
      setResult({ text: `Not changed: ${(e as Error).message}`, error: true });
    }
  };

  const sessionValues = { manager: settings.manager, worker: settings.worker, triage: settings.triage } as const;
  const byName = new Map((view?.roles ?? []).map((r) => [r.name, r]));
  return (
    <section aria-labelledby="roles">
      <h2 id="roles">Roles</h2>
      <p className="muted small">
        Changes apply to sessions started after them; running sessions keep what they started with. Your additions never override Klyro's rules or its guard.
        {view?.passkey === true && " Changing a prompt needs your passkey."}
      </p>
      <p className={result?.error ? "status error" : "status"} role="status" aria-live="polite">
        {result?.text ?? ""}
      </p>
      {error !== undefined && <p className="status error">Could not load the prompts: {error}</p>}
      {(["manager", "worker", "triage"] as const).map((name) => {
        const role = byName.get(name);
        return (
          <div className="card role" key={name}>
            <h3>{name}</h3>
            <div className="form">
              <RoleSettings role={name} values={sessionValues[name]} apply={apply} />
            </div>
            {role !== undefined && view !== undefined && <Prompt role={role} max={view.maxAdditions} save={savePrompt} />}
          </div>
        );
      })}
      {(view?.roles ?? [])
        .filter((r) => r.kind === "agent")
        .map((role) => (
          <div className="card role" key={role.name}>
            <h3>{role.name}</h3>
            <div className="form">
              <AgentModel role={role} save={setModel} />
              <div className="row">
                <span>Tools</span>
                <code>{role.tools ?? "all"}</code>
              </div>
            </div>
            <Prompt role={role} max={view?.maxAdditions ?? 0} save={savePrompt} />
          </div>
        ))}
    </section>
  );
}

function AgentModel({ role, save }: { role: RoleView; save: (change: Extract<RoleChange, { kind: "set" }>) => Promise<void> }) {
  const [model, setModel] = useDraft(role.model ?? "default");
  const change: Extract<RoleChange, { kind: "set" }> | undefined =
    model !== (role.model ?? "default") ? { kind: "set", role: role.name, key: "model", value: model } : undefined;
  const id = `role-${role.name}-model`;
  return (
    <div className="row">
      <label htmlFor={id}>{`${role.name} model`}</label>
      <div className="control">
        <select id={id} value={model} onChange={(e) => setModel(e.target.value)}>
          <option value="default">{`As shipped (${role.shippedModel ?? "default"})`}</option>
          {AGENT_MODEL_CHOICES.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
        {change !== undefined && (
          <div className="pending">
            <code>{roleCommand(change)}</code>
            <button type="button" onClick={() => void save(change)}>
              Save
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function Prompt({ role, max, save }: { role: RoleView; max: number; save: (role: string, text: string) => Promise<void> }) {
  const [draft, setDraft] = useDraft(role.additions);
  const id = `role-${role.name}-additions`;
  const changed = draft.trim() !== role.additions;
  const change: RoleChange = { kind: "prompt", role: role.name, clear: draft.trim() === "" };
  return (
    <>
      <details>
        <summary>Effective prompt</summary>
        <pre className="prompt">{effectivePrompt(role.shipped, role.name, role.additions)}</pre>
      </details>
      <Row label="Your additions" htmlFor={id} onSave={() => undefined}>
        <textarea id={id} aria-label={`${role.name} additions`} value={draft} maxLength={max} onChange={(e) => setDraft(e.target.value)} />
        <span className="muted small">
          {draft.trim().length} / {max} characters
        </span>
        <div className="pending">
          {changed && <code>{roleCommand(change)}</code>}
          <button type="button" disabled={!changed} onClick={() => void save(role.name, draft)}>
            Save additions
          </button>
          <button type="button" className="secondary" disabled={role.additions === ""} onClick={() => void save(role.name, "")}>
            Clear
          </button>
        </div>
      </Row>
    </>
  );
}
