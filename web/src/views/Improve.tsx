import { type ReactNode, useState } from "react";
import type { ActionResult, FrictionRow, ImproveView, TriageRunRow } from "../../../src/web/shared-admin";
import { HEALTH_COMMANDS } from "../../../src/web/shared-admin";
import { api } from "../api";
import { usePoll } from "../usePoll";

/**
 * The self-improvement loop: what slowed sessions down (the friction log),
 * what the daily triage did with it and what that cost, and the weekly
 * scorecard.
 */
export function Improve() {
  // Reading what the triage spent walks its transcripts, so this view is read again when its files change, and polled only while the stream is down.
  const polled = usePoll(() => api<ImproveView>("/api/improve"), 300_000, { on: ["improve", "config"] });
  const [result, setResult] = useState<ActionResult>();
  const [busy, setBusy] = useState(false);
  const [showHandled, setShowHandled] = useState(false);

  const run = async (action: "scorecard" | "triage" | "triage-resume") => {
    setBusy(true);
    try {
      setResult(await api<ActionResult>("/api/health/run", { action }));
      await polled.reload();
    } catch (e) {
      setResult({ command: HEALTH_COMMANDS[action], ok: false, lines: [(e as Error).message] });
    } finally {
      setBusy(false);
    }
  };

  const data = polled.data;
  const rows = data?.friction.filter((f) => showHandled || f.handled === undefined) ?? [];
  return (
    <section className="view">
      <div className="view-head">
        <h1>Improve</h1>
      </div>
      {result !== undefined && (
        <div className="card" role="status" aria-live="polite">
          <p className={result.ok ? undefined : "status error"}>
            {result.ok ? "Ran" : "Failed"}: <code>{result.command}</code>
          </p>
          {result.lines.length > 0 && <pre className="log">{result.lines.join("\n")}</pre>}
        </div>
      )}
      {polled.error !== undefined && data === undefined && <p className="status error">Could not load: {polled.error}</p>}
      {data === undefined && polled.error === undefined && <p className="muted">Loading…</p>}
      {data !== undefined && (
        <>
          {!data.enabled && <p className="notice">The triage and the scorecard are off (selfImprovement.enabled). Turn them on in Settings, All settings.</p>}
          <section aria-labelledby="triage">
            <h2 id="triage">Triage</h2>
            <div className="card">
              <p>
                {data.pending} friction entr{data.pending === 1 ? "y waits" : "ies wait"}.{" "}
                {data.triage.paused
                  ? `Paused by its stop rule: the last ${data.triage.idleRuns} runs fixed nothing and opened no PR or issue.`
                  : data.triage.stopAfter === 0
                    ? "Its stop rule is off."
                    : `It pauses after ${data.triage.stopAfter} runs in a row that act on nothing (${data.triage.idleRuns} so far).`}
              </p>
              <p className="inline">
                {data.triage.paused ? (
                  <Action label="Resume the triage" action="triage-resume" busy={busy} run={run} />
                ) : (
                  <Action label="Start the triage now" action="triage" busy={busy} run={run} />
                )}
              </p>
            </div>
            <Runs runs={data.runs} />
          </section>

          <section aria-labelledby="friction">
            <h2 id="friction">Friction log</h2>
            <label className="toggle">
              <input type="checkbox" checked={showHandled} onChange={(e) => setShowHandled(e.target.checked)} /> Show handled entries
            </label>
            {rows.length === 0 ? (
              <p className="empty">{showHandled ? "The friction log is empty." : "Nothing waits for triage."}</p>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>Entry</th>
                    <th>What failed</th>
                    <th>Workaround and cause</th>
                    <th>Outcome</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((f) => (
                    <Friction key={f.id} row={f} />
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <section aria-labelledby="scorecard">
            <h2 id="scorecard">Scorecard</h2>
            <p className="inline">
              <Action label="Write the scorecard now" action="scorecard" busy={busy} run={run} />
            </p>
            {data.scorecard === undefined ? (
              <p className="empty">No scorecard yet; the daily job writes one each week.</p>
            ) : (
              <article className="card" aria-label="Latest scorecard">
                <p className="muted small">{data.scorecard.file}</p>
                <Markdown text={data.scorecard.text} />
              </article>
            )}
          </section>
        </>
      )}
    </section>
  );
}

function Action({ label, action, busy, run }: { label: string; action: "scorecard" | "triage" | "triage-resume"; busy: boolean; run: (a: "scorecard" | "triage" | "triage-resume") => Promise<void> }) {
  return (
    <>
      <button type="button" disabled={busy} onClick={() => void run(action)}>
        {label}
      </button>
      <code className="command">{HEALTH_COMMANDS[action]}</code>
    </>
  );
}

function Runs({ runs }: { runs: readonly TriageRunRow[] }) {
  if (runs.length === 0) return <p className="empty">No triage runs yet.</p>;
  return (
    <table className="table" aria-label="Triage runs">
      <thead>
        <tr>
          <th>Started</th>
          <th>Waited</th>
          <th>Handled</th>
          <th>Spent</th>
        </tr>
      </thead>
      <tbody>
        {runs.map((r) => {
          const handled = Object.entries(r.handled)
            .filter(([, n]) => n > 0)
            .map(([outcome, n]) => `${n} ${outcome}`);
          return (
            <tr key={r.startedAt}>
              <td>{new Date(r.startedAt).toLocaleString()}</td>
              <td>{r.pending}</td>
              <td>{handled.length === 0 ? "none" : handled.join(", ")}</td>
              <td>
                {r.usage === undefined
                  ? "unknown"
                  : `${r.usage.requests} requests, ${r.usage.inputTokens.toLocaleString()} in, ${r.usage.outputTokens.toLocaleString()} out`}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function Friction({ row }: { row: FrictionRow }) {
  const shown = (text: string) => (text === "-" ? "" : text);
  return (
    <tr>
      <td>
        <code>{row.id}</code>
        <div className="muted small">
          {row.at} · {row.session}
        </div>
      </td>
      <td>{row.what}</td>
      <td>
        {shown(row.workaround)}
        {shown(row.cause) !== "" && <div className="muted small">cause: {row.cause}</div>}
      </td>
      <td>
        {row.handled !== undefined ? (
          <>
            <span className="badge agree">{row.handled.outcome}</span> {row.handled.detail}
          </>
        ) : (
          <span className="badge">{row.status}</span>
        )}
      </td>
    </tr>
  );
}

/** The scorecard's markdown as headings, lists and paragraphs; no HTML from the file is ever used. */
/** `**bold**` spans as React nodes; the rest stays text. */
function inline(text: string): ReactNode[] {
  return text.split(/\*\*(.+?)\*\*/).map((part, i) => (i % 2 === 1 ? <strong key={i}>{part}</strong> : part));
}

/** The cells of a `| a | b |` row. */
function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

export function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  let list: string[] = [];
  let rows: string[] = [];
  const flush = () => {
    if (list.length > 0) {
      const items = list;
      list = [];
      blocks.push(
        <ul key={blocks.length}>
          {items.map((item, i) => (
            <li key={i}>{inline(item)}</li>
          ))}
        </ul>,
      );
    }
    if (rows.length > 0) {
      const [head = [], ...body] = rows.filter((r) => !/^\|?\s*:?-{2,}/.test(r.trim())).map(cells);
      rows = [];
      blocks.push(
        <table key={blocks.length}>
          <thead>
            <tr>
              {head.map((c, i) => (
                <th key={i}>{inline(c)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {body.map((row, r) => (
              <tr key={r}>
                {row.map((c, i) => (
                  <td key={i}>{inline(c)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>,
      );
    }
  };
  for (const line of text.split("\n")) {
    if (line.trim().startsWith("|")) {
      if (list.length > 0) flush();
      rows.push(line);
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    const item = /^\s*[-*]\s+(.*)$/.exec(line);
    if (item !== null) {
      if (rows.length > 0) flush();
      list.push(item[1] ?? "");
      continue;
    }
    flush();
    if (heading !== null) blocks.push(<h3 key={blocks.length}>{inline(heading[2] ?? "")}</h3>);
    else if (line.trim() !== "") blocks.push(<p key={blocks.length}>{inline(line)}</p>);
  }
  flush();
  return <>{blocks}</>;
}
