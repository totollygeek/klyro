import { useEffect, useState } from "react";
import type { ChangeEntry, UpdatesView } from "../../../src/web/shared";
import { ago, api } from "../api";
import { usePoll } from "../usePoll";

const TYPE_LABEL: Record<ChangeEntry["type"], string> = { feature: "New", fix: "Fix", change: "Change" };

export function Updates() {
  const [busy, setBusy] = useState<"check" | "run">();
  const [error, setError] = useState<string>();
  // Kept apart from the polled view: the reload after a check carries no fetch result.
  const [offline, setOffline] = useState(false);
  // While an update runs, poll often: the server restarts near the end and the page picks it up again.
  const [fast, setFast] = useState(false);
  const polled = usePoll(() => api<UpdatesView>("/api/updates"), fast ? 3_000 : 60_000, { key: fast ? "fast" : "slow", on: ["updates"], always: fast });
  const [shown, setShown] = useState<UpdatesView>();
  const data = polled.data ?? shown;
  const running = data?.update?.state === "running";
  useEffect(() => {
    if (data !== undefined) setFast(running);
  }, [data, running]);

  const act = async (kind: "check" | "run") => {
    if (kind === "run" && !confirm("Update Klyro now? The page and the jobs restart near the end; sessions keep running.")) return;
    setBusy(kind);
    setError(undefined);
    try {
      const view = await api<UpdatesView>(kind === "check" ? "/api/updates/check" : "/api/updates/run", {});
      setShown(view);
      if (kind === "check") setOffline(view.fetchFailed === true);
      if (kind === "run") setFast(true);
      await polled.reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <section className="view">
      <div className="view-head">
        <h1>Updates</h1>
        {data !== undefined && (
          <span className="head-tools">
            <span className="muted small">{data.fetchedAt !== undefined ? `checked ${ago(data.fetchedAt)}` : "not checked yet"}</span>
            <button type="button" disabled={busy !== undefined || running} onClick={() => void act("check")}>
              {busy === "check" ? "Checking…" : "Check now"}
            </button>
          </span>
        )}
      </div>
      <p className={error !== undefined ? "status error" : "status"} role="status" aria-live="polite">
        {error ?? ""}
      </p>
      {polled.error !== undefined && data === undefined && <p className="status error">Could not load: {polled.error}</p>}
      {data === undefined && polled.error === undefined && <p className="muted">Loading…</p>}
      {data !== undefined && (
        <>
          {offline && <p className="status error">Could not reach {data.upstream ?? "the remote"}; this list is from the last check that worked.</p>}
          <Summary data={data} busy={busy} onUpdate={() => void act("run")} />
          {data.update !== undefined && <LastRun data={data} />}
          <section aria-labelledby="available">
            <h2 id="available">What an update brings</h2>
            {data.available.length === 0 && data.unlisted === 0 ? (
              <p className="empty">Nothing new{data.upstream !== undefined ? ` on ${data.upstream}` : ""}.</p>
            ) : (
              <Changes items={data.available} repoUrl={data.repoUrl} />
            )}
            {data.unlisted > 0 && (
              <p className="muted small">
                {data.unlisted} more change{data.unlisted === 1 ? "" : "s"} without a changelog entry.
              </p>
            )}
          </section>
          <section aria-labelledby="installed">
            <h2 id="installed">Already installed</h2>
            {data.installed.length === 0 ? <p className="empty">No changelog entries yet.</p> : <Changes items={data.installed} repoUrl={data.repoUrl} />}
          </section>
        </>
      )}
    </section>
  );
}

function Summary({ data, busy, onUpdate }: { data: UpdatesView; busy: "check" | "run" | undefined; onUpdate: () => void }) {
  const running = data.update?.state === "running";
  const stale = data.built !== undefined && data.commit !== undefined && data.built !== data.commit;
  const due = data.behind > 0 || stale;
  return (
    <div className="card">
      <p>
        Running <code>{short(data.built ?? data.commit)}</code>
        {data.upstream !== undefined && <span className="muted"> from {data.upstream}</span>}
        {stale && <span className="muted"> (the checkout is at {short(data.commit)}; it was not rebuilt)</span>}
      </p>
      {data.blocked !== undefined ? (
        <p className="status error">Cannot update from here: {data.blocked}.</p>
      ) : running ? (
        <p>Updating… this takes a few minutes.</p>
      ) : due ? (
        <p>
          <button type="button" disabled={busy !== undefined} onClick={onUpdate}>
            {busy === "run" ? "Starting…" : data.behind > 0 ? `Update (${data.behind} change${data.behind === 1 ? "" : "s"})` : "Rebuild"}
          </button>
        </p>
      ) : (
        <p className="muted">Up to date.</p>
      )}
    </div>
  );
}

function LastRun({ data }: { data: UpdatesView }) {
  const run = data.update;
  if (run === undefined) return null;
  const label = { running: "Running", succeeded: "Finished", failed: "Failed", interrupted: "Stopped" }[run.state];
  return (
    <details className="card" open={run.state !== "succeeded"}>
      <summary>
        Last update: {label} {ago(run.finishedAt ?? run.startedAt)}
        {run.by === "page" ? " (from this page)" : " (from the terminal)"}
        {run.message !== undefined && <span className={run.state === "failed" || run.state === "interrupted" ? "status error" : "muted"}> · {run.message}</span>}
      </summary>
      {data.log.length > 0 && <pre className="log">{data.log.join("\n")}</pre>}
    </details>
  );
}

function Changes({ items, repoUrl }: { items: readonly ChangeEntry[]; repoUrl: string | undefined }) {
  return (
    <ul className="shipped changes">
      {items.map((item) => (
        <li key={`${item.commit}${item.file}`}>
          <span className={`badge change-${item.type}`}>{TYPE_LABEL[item.type]}</span>
          <span>{item.text}</span>
          <span className="muted small">
            {item.pr !== undefined && repoUrl !== undefined ? (
              <a href={`${repoUrl}/pull/${item.pr}`} target="_blank" rel="noreferrer">
                PR {item.pr}
              </a>
            ) : item.pr !== undefined ? (
              `PR ${item.pr}`
            ) : (
              short(item.commit)
            )}{" "}
            · {new Date(item.date).toLocaleDateString()}
          </span>
        </li>
      ))}
    </ul>
  );
}

function short(commit: string | undefined): string {
  return commit === undefined ? "unknown" : commit.slice(0, 7);
}
