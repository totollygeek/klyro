import { type ReactNode, useEffect, useState } from "react";
import type { SettingsChange, SettingsView, SwitchKey, SwitchValues, WebConfigKey, WebSettings } from "../../../src/web/shared";
import { EFFORTS, changeCommand } from "../../../src/web/shared";
import { switchChangeSigned } from "../../../src/web/shared-admin";
import { ago, api } from "../api";
import { usePoll } from "../usePoll";
import { AdminSections, signChange, useRemote } from "./Admin";
import { Roles } from "./Roles";

interface Result {
  readonly text: string;
  readonly error: boolean;
}

/** Changes that loosen a safety check ask once more before they run. */
const CONFIRM: Partial<Record<SwitchKey, { value: string; text: string }>> = {
  requireSignature: { value: "false", text: "Answers to ask-first decisions on this track, merges included, will no longer need your passkey. Turn it off?" },
  autoMerge: { value: "true", text: "The clerk will merge this track's approved PRs without asking you. Turn it on?" },
  requireBriefReview: { value: "false", text: "The runner will start workers on ready tickets whose brief was never checked and reviewed, or changed after its review. Turn it off?" },
  qualityGate: { value: "false", text: "The clerk will merge this track's PRs without Klyro's security and code review statuses. Turn the quality gate off?" },
  holdNewDependencies: { value: "false", text: "PRs that add or change a dependency will merge without asking you. Turn it off?" },
};

export function Settings() {
  const polled = usePoll(() => api<SettingsView>("/api/settings"), 60_000, { on: ["config", "switches", "away"] });
  const [result, setResult] = useState<Result>();
  const [view, setView] = useState<SettingsView>();
  useEffect(() => setView(polled.data), [polled.data]);
  const [remote, setRemote, reloadRemote] = useRemote();

  const apply = async (change: SettingsChange) => {
    try {
      // A track switch set to a value that loosens a safety check is signed once a passkey is registered.
      const sign = change.kind === "switch" && switchChangeSigned(change.name, change.value) && remote?.passkey.registered === true;
      const assertion = sign ? await signChange(change) : undefined;
      const response = await api<{ command: string; settings: SettingsView }>("/api/settings", { ...change, ...(assertion !== undefined ? { assertion } : {}) });
      setView(response.settings);
      setResult({ text: `Ran: ${response.command}`, error: false });
    } catch (e) {
      setResult({ text: `Not changed: ${(e as Error).message}`, error: true });
    }
  };

  return (
    <section className="view">
      <div className="view-head">
        <h1>Settings</h1>
      </div>
      <p className={result?.error ? "status error" : "status"} role="status" aria-live="polite">
        {result?.text ?? ""}
      </p>
      {polled.error !== undefined && <p className="status error">Could not load: {polled.error}</p>}
      {view === undefined && polled.error === undefined && <p className="muted">Loading…</p>}
      {view !== undefined && (
        <>
          <General settings={view.settings} apply={apply} />
          <Roles settings={view.settings} apply={apply} />
          <section aria-labelledby="track-switches">
            <h2 id="track-switches">Track switches</h2>
            {view.tracks.length === 0 ? (
              <p className="empty">No tracks yet.</p>
            ) : (
              <table className="table switches">
                <thead>
                  <tr>
                    <th>Track</th>
                    <th>Paused</th>
                    <th>Merge without asking</th>
                    <th>Passkey for ask-first</th>
                    <th>Scenario before merge</th>
                    <th>Brief review before claim</th>
                    <th>Quality gate</th>
                    <th>Ask before new dependencies</th>
                    <th>Ready floor</th>
                  </tr>
                </thead>
                <tbody>
                  {view.tracks.map((t) => (
                    <TrackRow key={t.ref} track={t.ref} switches={t.switches} apply={apply} />
                  ))}
                </tbody>
              </table>
            )}
          </section>
          <AdminSections remote={remote} setRemote={setRemote} reload={reloadRemote} />
          <section aria-labelledby="changes">
            <h2 id="changes">Recent changes</h2>
            {view.log.length === 0 ? (
              <p className="empty">No changes yet.</p>
            ) : (
              <ul className="log">
                {view.log.map((entry, i) => (
                  <li key={i}>
                    <code>{entry.command}</code>
                    {entry.note !== undefined && <span className="small">{entry.note}</span>}
                    <span className="muted small">
                      {entry.by === "page" ? "from this page" : entry.by === "remote" ? "over Tailscale" : "from the terminal"}, {ago(entry.at)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </section>
  );
}

export type Apply = (change: SettingsChange) => Promise<void>;

function General({ settings, apply }: { settings: WebSettings; apply: Apply }) {
  const away = settings.awayHours;
  return (
    <section aria-labelledby="general">
      <h2 id="general">General</h2>
      <div className="form">
        <TextSetting label="Most working sessions" configKey="maxWorkingSessions" current={String(settings.maxWorkingSessions)} type="number" apply={apply} />
        <TextSetting label="Time zone" configKey="timeZone" current={settings.timeZone} apply={apply} />
        <AwayHours current={away} apply={apply} />
      </div>
    </section>
  );
}

/** One row: the control, then the command it will run and a Save button once changed. */
export function Row({ label, htmlFor, change, onSave, children }: { label: string; htmlFor: string; change?: SettingsChange; onSave: () => void; children: ReactNode }) {
  return (
    <div className="row">
      <label htmlFor={htmlFor}>{label}</label>
      <div className="control">
        {children}
        {change !== undefined && (
          <div className="pending">
            <code>{changeCommand(change)}</code>
            <button type="button" onClick={onSave}>
              Save
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * A field's draft, reset to the saved value only when that value changes.
 * The reset happens during render, not in an effect: an effect can run after the
 * owner has already typed, and would wipe the draft back to the saved value.
 */
export function useDraft(current: string): [string, (value: string) => void] {
  const [draft, setDraft] = useState(current);
  const [seen, setSeen] = useState(current);
  if (seen !== current) {
    setSeen(current);
    setDraft(current);
  }
  return [draft, setDraft];
}

function TextSetting({ label, configKey, current, type = "text", apply }: { label: string; configKey: WebConfigKey; current: string; type?: string; apply: Apply }) {
  const [draft, setDraft] = useDraft(current);
  const id = `setting-${configKey}`;
  const change: SettingsChange | undefined = draft !== current ? { kind: "config", key: configKey, value: draft.trim() } : undefined;
  return (
    <Row label={label} htmlFor={id} {...(change ? { change } : {})} onSave={() => change && void apply(change)}>
      <input id={id} type={type} value={draft} onChange={(e) => setDraft(e.target.value)} />
    </Row>
  );
}

function AwayHours({ current, apply }: { current: WebSettings["awayHours"]; apply: Apply }) {
  const [on, setOn] = useState(current !== null);
  const [start, setStart] = useState(current?.start ?? "23:00");
  const [end, setEnd] = useState(current?.end ?? "07:00");
  // Plain values, not the object: a poll brings a new object with the same hours, which must not wipe a draft.
  const saved = current === null ? "null" : `${current.start}-${current.end}`;
  const [seen, setSeen] = useState(saved);
  if (seen !== saved) {
    setSeen(saved);
    setOn(current !== null);
    if (current !== null) {
      setStart(current.start);
      setEnd(current.end);
    }
  }
  const value = on ? JSON.stringify({ start, end }) : "null";
  const currentValue = current === null ? "null" : JSON.stringify(current);
  const change: SettingsChange | undefined = value !== currentValue ? { kind: "config", key: "awayHours", value } : undefined;
  return (
    <Row label="Away hours" htmlFor="setting-away" {...(change ? { change } : {})} onSave={() => change && void apply(change)}>
      <span className="inline">
        <input id="setting-away" type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} aria-label="Away hours on" />
        <input type="time" aria-label="Away from" value={start} disabled={!on} onChange={(e) => setStart(e.target.value)} />
        <span>to</span>
        <input type="time" aria-label="Away until" value={end} disabled={!on} onChange={(e) => setEnd(e.target.value)} />
      </span>
    </Row>
  );
}

export function RoleSettings({ role, values, apply }: { role: "manager" | "worker" | "triage"; values: WebSettings["manager"]; apply: Apply }) {
  const [model, setModel] = useDraft(values.model ?? "");
  const [effort, setEffort] = useDraft(values.effort ?? "");
  const modelChange: SettingsChange | undefined =
    model.trim() !== (values.model ?? "") ? { kind: "config", key: `sessions.${role}.model`, value: model.trim() === "" ? "null" : model.trim() } : undefined;
  const effortChange: SettingsChange | undefined =
    effort !== (values.effort ?? "") ? { kind: "config", key: `sessions.${role}.effort`, value: effort === "" ? "null" : effort } : undefined;
  const title = role === "manager" ? "Manager" : role === "worker" ? "Worker" : "Triage";
  const fallback = role === "triage" ? "The manager's" : "Claude Code's default";
  return (
    <>
      <Row label={`${title} model`} htmlFor={`setting-${role}-model`} {...(modelChange ? { change: modelChange } : {})} onSave={() => modelChange && void apply(modelChange)}>
        <input id={`setting-${role}-model`} type="text" placeholder={fallback} value={model} onChange={(e) => setModel(e.target.value)} />
      </Row>
      <Row label={`${title} effort`} htmlFor={`setting-${role}-effort`} {...(effortChange ? { change: effortChange } : {})} onSave={() => effortChange && void apply(effortChange)}>
        <select id={`setting-${role}-effort`} value={effort} onChange={(e) => setEffort(e.target.value)}>
          <option value="">{fallback}</option>
          {EFFORTS.map((level) => (
            <option key={level} value={level}>
              {level}
            </option>
          ))}
        </select>
      </Row>
    </>
  );
}

function TrackRow({ track, switches, apply }: { track: string; switches: SwitchValues; apply: Apply }) {
  const [floor, setFloor] = useDraft(String(switches.readyFloor));
  const toggle = (name: Exclude<SwitchKey, "readyFloor">, checked: boolean) => {
    const value = String(checked);
    const ask = CONFIRM[name];
    if (ask?.value === value && !confirm(`${track}: ${ask.text}`)) return;
    void apply({ kind: "switch", track, name, value });
  };
  const floorChange: SettingsChange | undefined = floor !== String(switches.readyFloor) ? { kind: "switch", track, name: "readyFloor", value: floor } : undefined;
  const box = (name: Exclude<SwitchKey, "readyFloor">, label: string) => (
    <td>
      <input type="checkbox" aria-label={`${track} ${label}`} title={changeCommand({ kind: "switch", track, name, value: String(!switches[name]) })} checked={switches[name]} onChange={(e) => toggle(name, e.target.checked)} />
    </td>
  );
  return (
    <tr>
      <th scope="row">{track}</th>
      {box("paused", "paused")}
      {box("autoMerge", "merge without asking")}
      {box("requireSignature", "passkey for ask-first")}
      {box("scenarioBeforeMerge", "scenario before merge")}
      {box("requireBriefReview", "brief review before claim")}
      {box("qualityGate", "quality gate")}
      {box("holdNewDependencies", "ask before new dependencies")}
      <td>
        <span className="inline">
          <input type="number" min={0} max={50} className="narrow" aria-label={`${track} ready floor`} value={floor} onChange={(e) => setFloor(e.target.value)} />
          {floorChange !== undefined && (
            <button type="button" title={changeCommand(floorChange)} onClick={() => void apply(floorChange)}>
              Save
            </button>
          )}
        </span>
      </td>
    </tr>
  );
}
