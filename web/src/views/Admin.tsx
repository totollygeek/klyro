import { useCallback, useEffect, useState } from "react";
import type { AdminAction, ConfigField, ConfigView, RemoteView } from "../../../src/web/shared-admin";
import { adminCommand, configCommand } from "../../../src/web/shared-admin";
import { ago, api } from "../api";
import { createPasskey, signWithPasskey } from "../passkey";
import { useDraft } from "./Settings";

interface Result {
  readonly text: string;
  readonly error: boolean;
}

/** What the local page asks the passkey to sign. */
export type SignRequest =
  | { readonly kind: "admin"; readonly action: AdminAction }
  | { readonly kind: "config"; readonly key: string; readonly value: string }
  | { readonly kind: "switch"; readonly track: string; readonly name: string; readonly value: string };

/** Signs one change with the passkey (Touch ID on a Mac); the server checks the signature covers exactly it. */
export async function signChange(request: SignRequest): Promise<unknown> {
  return signWithPasskey(await api("/api/admin/sign", { action: request }));
}

/** Loads the remote access view, which also says whether a passkey is registered. */
export function useRemote(): [RemoteView | undefined, (view: RemoteView) => void, () => Promise<void>] {
  const [view, setView] = useState<RemoteView>();
  const load = useCallback(async () => {
    try {
      setView(await api<RemoteView>("/api/admin/remote"));
    } catch {
      // The sections say so when they have nothing to show.
    }
  }, []);
  useEffect(() => void load(), [load]);
  return [view, setView, load];
}

/**
 * The Settings page's admin sections: every config key, the passkey, and
 * remote access. Each change shows the `klyro` command it runs; a change
 * that weakens a safety check is signed with the passkey once one exists.
 */
export function AdminSections({ remote, setRemote, reload }: { remote: RemoteView | undefined; setRemote: (view: RemoteView) => void; reload: () => Promise<void> }) {
  const passkey = remote?.passkey.registered === true;
  return (
    <>
      <AllSettings passkey={passkey} />
      <PasskeySection remote={remote} reload={reload} />
      <RemoteSection remote={remote} setRemote={setRemote} />
    </>
  );
}

function AllSettings({ passkey }: { passkey: boolean }) {
  const [view, setView] = useState<ConfigView>();
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<Result>();
  const load = useCallback(async () => {
    try {
      setView(await api<ConfigView>("/api/admin/config"));
      setError(undefined);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => void load(), [load, passkey]);

  const save = async (field: ConfigField, value: string) => {
    const command = configCommand(field.key, value);
    if (field.signed && !(view?.passkey ?? passkey) && !confirm(`${field.key} guards how far sessions reach. Run ${command}?`)) return;
    try {
      const assertion = field.signed && (view?.passkey ?? passkey) ? await signChange({ kind: "config", key: field.key, value }) : undefined;
      const answer = await api<{ command: string; config: ConfigView }>("/api/admin/config", { key: field.key, value, ...(assertion !== undefined ? { assertion } : {}) });
      setView(answer.config);
      setResult({ text: `Ran: ${answer.command}`, error: false });
    } catch (e) {
      setResult({ text: `Not changed: ${(e as Error).message}`, error: true });
    }
  };

  const groups = new Map<string, ConfigField[]>();
  for (const f of view?.fields ?? []) groups.set(f.group, [...(groups.get(f.group) ?? []), f]);
  return (
    <section aria-labelledby="all-settings">
      <h2 id="all-settings">All settings</h2>
      <p className="muted small">
        Every key in the config file, as <code>klyro config set</code> changes it. Keys marked "passkey" weaken a safety check, so they need your passkey once one is registered.
      </p>
      {view !== undefined && (
        <div className="card">
          <div className="row">
            <span>Config file</span>
            <code>{view.configFile}</code>
          </div>
          <div className="row">
            <span>State folder</span>
            <code>{view.stateDir}</code>
          </div>
          <p className="muted small">
            The same as <code>klyro config path</code>.
          </p>
        </div>
      )}
      <p className={result?.error ? "status error" : "status"} role="status" aria-live="polite">
        {result?.text ?? ""}
      </p>
      {error !== undefined && <p className="status error">Could not load the settings: {error}</p>}
      {[...groups].map(([group, fields]) => (
        <details className="card" key={group}>
          <summary>{group}</summary>
          <div className="form">
            {fields.map((f) => (
              <Field key={f.key} field={f} save={save} />
            ))}
          </div>
        </details>
      ))}
    </section>
  );
}

/** The text a field's input holds for a value, given as JSON. */
function draftOf(field: ConfigField, json: string): string {
  const value = JSON.parse(json) as unknown;
  if (field.type === "list") return Array.isArray(value) ? value.map(String).join("\n") : "";
  if (field.type === "object") return json;
  if (value === null) return field.type === "enum" ? "null" : "";
  return String(value);
}

/** The value `klyro config set` gets for a draft: JSON for every type but plain text. */
function submitted(field: ConfigField, draft: string): string {
  const text = draft.trim();
  if (field.type === "list") return JSON.stringify(text.split("\n").map((l) => l.trim()).filter((l) => l !== ""));
  if ((field.type === "string" || field.type === "integer" || field.type === "number") && field.nullable && text === "") return "null";
  if (field.type === "string") {
    // A text that reads as JSON (a number, true, null) is sent quoted, so it stays text.
    try {
      if (typeof JSON.parse(text) !== "string") return JSON.stringify(text);
    } catch {
      // plain text
    }
  }
  return text;
}

/** A submitted value as JSON, to compare with the one in use. */
function asJson(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value));
  } catch {
    return JSON.stringify(value);
  }
}

function Field({ field, save }: { field: ConfigField; save: (field: ConfigField, value: string) => Promise<void> }) {
  const [draft, setDraft] = useDraft(draftOf(field, field.value));
  const id = `config-${field.key}`;
  const value = submitted(field, draft);
  const changed = asJson(value) !== field.value;
  const label = (
    <>
      {field.key}
      {field.signed && <span className="badge ask">passkey</span>}
      {!field.set && <span className="muted small"> default</span>}
    </>
  );
  if (field.readOnly !== undefined) {
    return (
      <div className="row">
        <span>{label}</span>
        <div className="control">
          <code>{field.value}</code>
          <span className="muted small">{field.readOnly}</span>
        </div>
      </div>
    );
  }
  let input;
  if (field.type === "boolean") {
    input = <input id={id} type="checkbox" checked={draft === "true"} onChange={(e) => setDraft(String(e.target.checked))} />;
  } else if (field.type === "enum") {
    input = (
      <select id={id} value={draft} onChange={(e) => setDraft(e.target.value)}>
        {field.nullable && <option value="null">unset</option>}
        {(field.choices ?? []).map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </select>
    );
  } else if (field.type === "integer" || field.type === "number") {
    input = (
      <input
        id={id}
        type="number"
        className="narrow"
        step={field.type === "integer" ? 1 : "any"}
        {...(field.min !== undefined ? { min: field.min } : {})}
        {...(field.max !== undefined ? { max: field.max } : {})}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
      />
    );
  } else if (field.type === "list") {
    input = <textarea id={id} rows={Math.min(8, Math.max(2, draft.split("\n").length))} value={draft} onChange={(e) => setDraft(e.target.value)} />;
  } else {
    input = <input id={id} type="text" placeholder={field.nullable ? "unset" : ""} value={draft} onChange={(e) => setDraft(e.target.value)} />;
  }
  const hints = [
    field.type === "list" ? `one per line${field.choices !== undefined ? `; any of ${field.choices.join(", ")}` : ""}` : "",
    field.type === "object" ? "JSON" : "",
    field.min !== undefined || field.max !== undefined ? `${field.min ?? ""}–${field.max ?? ""}` : "",
    field.default !== undefined ? `default ${field.default}` : "",
  ].filter((h) => h !== "");
  return (
    <div className="row">
      <label htmlFor={id}>{label}</label>
      <div className="control">
        {input}
        {hints.length > 0 && <span className="muted small">{hints.join("; ")}</span>}
        {changed && (
          <div className="pending">
            <code>{configCommand(field.key, value)}</code>
            <button type="button" onClick={() => void save(field, value)}>
              Save
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function PasskeySection({ remote, reload }: { remote: RemoteView | undefined; reload: () => Promise<void> }) {
  const [result, setResult] = useState<Result>();
  const status = remote?.passkey;

  const register = async () => {
    try {
      await api("/api/passkey/register", { response: await createPasskey(await api("/api/passkey/options", {})) });
      setResult({ text: "Passkey registered.", error: false });
    } catch (e) {
      setResult({ text: `The passkey was not registered: ${(e as Error).message}`, error: true });
    }
    await reload();
  };

  const replace = async () => {
    if (!confirm("Replace your passkey? You sign once with the current one, then register the new one. Answers signed with the old one stop counting as signed.")) return;
    try {
      const assertion = await signChange({ kind: "admin", action: { id: "passkey-replace" } });
      const answer = await api<{ command: string; options: unknown }>("/api/admin/passkey/replace", { assertion });
      await api("/api/passkey/register", { response: await createPasskey(answer.options) });
      setResult({ text: "Replaced the passkey.", error: false });
    } catch (e) {
      setResult({ text: `Not replaced: ${(e as Error).message}`, error: true });
    }
    await reload();
  };

  const remove = async () => {
    if (!confirm("Remove your passkey? Answers it signed stop counting as signed, and risky answers cannot be signed until you register another.")) return;
    try {
      const assertion = await signChange({ kind: "admin", action: { id: "passkey-remove" } });
      const answer = await api<{ command: string; lines: string[] }>("/api/admin/action", { action: { id: "passkey-remove" }, assertion });
      setResult({ text: `Ran: ${answer.command}. ${answer.lines.join(" ")}`, error: false });
    } catch (e) {
      setResult({ text: `Not removed: ${(e as Error).message}`, error: true });
    }
    await reload();
  };

  return (
    <section aria-labelledby="passkey">
      <h2 id="passkey">Passkey</h2>
      <p className={result?.error ? "status error" : "status"} role="status" aria-live="polite">
        {result?.text ?? ""}
      </p>
      <div className="card">
        {status === undefined ? (
          <p className="muted">Loading…</p>
        ) : status.registered ? (
          <>
            <p>A passkey is registered{status.registeredAt !== undefined ? `, since ${new Date(status.registeredAt).toLocaleString()}` : ""}. It signs risky answers and the changes on this page that weaken a safety check.</p>
            <p className="inline">
              <button type="button" onClick={() => void replace()}>
                Replace
              </button>
              <button type="button" className="secondary" onClick={() => void remove()}>
                Remove
              </button>
              <code className="command">{adminCommand({ id: "passkey-remove" })}</code>
            </p>
          </>
        ) : (
          <>
            <p>No passkey yet. Answers to risky decisions, and changes that weaken a safety check, need one.</p>
            <p>
              <button type="button" onClick={() => void register()}>
                Register a passkey
              </button>
            </p>
          </>
        )}
      </div>
    </section>
  );
}

function RemoteSection({ remote, setRemote }: { remote: RemoteView | undefined; setRemote: (view: RemoteView) => void }) {
  const [result, setResult] = useState<Result & { lines?: readonly string[] }>();
  const [port, setPort] = useState("");
  const [code, setCode] = useState<{ code: string; expires: string; url: string }>();
  const passkey = remote?.passkey.registered === true;

  const act = async (action: AdminAction, ask?: string) => {
    if (ask !== undefined && !confirm(ask)) return;
    try {
      const assertion = passkey ? await signChange({ kind: "admin", action }) : undefined;
      const answer = await api<{ command: string; lines: string[]; remote: RemoteView }>("/api/admin/action", { action, ...(assertion !== undefined ? { assertion } : {}) });
      setRemote(answer.remote);
      setResult({ text: `Ran: ${answer.command}`, error: false, lines: answer.lines });
    } catch (e) {
      setResult({ text: `Not done: ${(e as Error).message}`, error: true });
    }
  };

  const enroll = async () => {
    try {
      const assertion = await signChange({ kind: "admin", action: { id: "remote-enroll" } });
      const answer = await api<{ command: string; code: string; expires: string; url: string; remote: RemoteView }>("/api/admin/remote/enroll", { assertion });
      setRemote(answer.remote);
      setCode({ code: answer.code, expires: answer.expires, url: answer.url });
      setResult({ text: `Ran: ${answer.command}`, error: false });
    } catch (e) {
      setResult({ text: `No code: ${(e as Error).message}`, error: true });
    }
  };

  const setupPort = port.trim() === "" ? undefined : Number(port);
  const setup: AdminAction = { id: "remote-setup", ...(setupPort !== undefined ? { httpsPort: setupPort } : {}) };
  return (
    <section aria-labelledby="remote">
      <h2 id="remote">Remote access</h2>
      <p className={result?.error ? "status error" : "status"} role="status" aria-live="polite">
        {result?.text ?? ""}
      </p>
      {result?.lines !== undefined && result.lines.length > 0 && <pre className="log">{result.lines.join("\n")}</pre>}
      {remote === undefined ? (
        <p className="muted">Loading…</p>
      ) : (
        <>
          <div className="card">
            <div className="row">
              <span>This page</span>
              <a href={remote.localUrl}>{remote.localUrl}</a>
            </div>
            {remote.remoteUrl !== undefined && (
              <div className="row">
                <span>Over Tailscale</span>
                <a href={remote.remoteUrl}>{remote.remoteUrl}</a>
              </div>
            )}
            <div className="row">
              <span>Status</span>
              <span>
                {remote.enabled ? `On for ${remote.login ?? ""}` : "Off"}
                {remote.route !== undefined && <span className={remote.route.ok ? "muted small" : "status error"}> · {remote.route.detail}</span>}
              </span>
            </div>
          </div>
          <div className="card">
            {remote.enabled ? (
              <p className="inline">
                <button type="button" className="secondary" onClick={() => void act({ id: "remote-off" }, "Turn remote access off? Your devices stop reaching Klyro over Tailscale; Klyro removes only the route it added.")}>
                  Turn off
                </button>
                <code className="command">{adminCommand({ id: "remote-off" })}</code>
              </p>
            ) : (
              <p className="muted small">Your phone and other devices on your tailnet reach Klyro over HTTPS through tailscale serve. Klyro adds one route and leaves the rest of your serve config alone.</p>
            )}
            <p className="inline">
              <label htmlFor="remote-port">HTTPS port</label>
              <input id="remote-port" type="number" className="narrow" min={1} max={65535} placeholder={`443 or ${remote.httpsPort}`} value={port} onChange={(e) => setPort(e.target.value)} />
              <button type="button" onClick={() => void act(setup, remote.enabled ? undefined : "Turn remote access on? Devices signed in to your Tailscale login can then read Klyro and answer decisions.")}>
                {remote.enabled ? "Set up again" : "Set up"}
              </button>
              <code className="command">{adminCommand(setup)}</code>
            </p>
          </div>
          {remote.enabled && (
            <div className="card">
              <h3>Devices</h3>
              <p className="muted small">
                A device registers its own passkey on the Tailscale page with a one-time code from here. The code works once, for ten minutes, and needs your passkey.
              </p>
              <p className="inline">
                <button type="button" disabled={!passkey} onClick={() => void enroll()}>
                  Generate a code
                </button>
                <code className="command">{adminCommand({ id: "remote-enroll" })}</code>
                {!passkey && <span className="muted small">Register this page's passkey first.</span>}
              </p>
              {code !== undefined && (
                <p className="notice">
                  Code <strong>{code.code}</strong>: open <a href={code.url}>{code.url}</a> on your device before {new Date(code.expires).toLocaleTimeString()} and enter it there. It is shown only now.
                </p>
              )}
              {remote.keys.length === 0 ? (
                <p className="empty">No remote passkeys.</p>
              ) : (
                <table className="table">
                  <thead>
                    <tr>
                      <th>Device</th>
                      <th>Page</th>
                      <th>Registered</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {remote.keys.map((k) => {
                      const action: AdminAction = { id: "remote-key-remove", key: k.id };
                      return (
                        <tr key={k.id}>
                          <td>
                            {k.label} <code className="command">{k.id.slice(0, 12)}</code>
                          </td>
                          <td>{k.origin}</td>
                          <td>{ago(k.registeredAt)}</td>
                          <td>
                            <button
                              type="button"
                              className="secondary"
                              title={adminCommand({ id: "remote-key-remove", key: k.id.slice(0, 12) })}
                              onClick={() => void act(action, `Remove ${k.label}? Answers it signed stop counting as signed.`)}
                            >
                              Remove
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
