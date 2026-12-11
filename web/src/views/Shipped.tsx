import type { ShippedView } from "../../../src/web/shared";
import { api } from "../api";
import { usePoll } from "../usePoll";

export function Shipped() {
  const polled = usePoll(() => api<ShippedView>("/api/shipped"), 60_000, { on: ["merged"] });
  const data = polled.data;
  return (
    <section className="view">
      <div className="view-head">
        <h1>Shipped</h1>
        {data !== undefined && (
          <span className="muted">
            {data.total} merged in the last 7 days ({data.timeZone})
          </span>
        )}
      </div>
      {polled.error !== undefined && <p className="status error">Could not load: {polled.error}</p>}
      {data === undefined && polled.error === undefined && <p className="muted">Loading…</p>}
      {data?.unread !== undefined && <p className="status error">Could not read the events of {data.unread.join(", ")}.</p>}
      {data !== undefined && data.days.length === 0 && <p className="empty">Nothing merged in the last 7 days.</p>}
      {data?.days.map((day) => (
        <section key={day.date} className="day" aria-label={day.date}>
          <h2>{formatDay(day.date)}</h2>
          <ul className="shipped">
            {day.items.map((item) => (
              <li key={`${item.pr ?? ""}${item.at}`}>
                <span className="time">{new Date(item.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone: data.timeZone })}</span>
                <span>
                  {item.ticket !== undefined && <strong>{item.ticket}</strong>} {item.title ?? item.detail}
                  {item.pr !== undefined && <span className="muted"> · PR {item.pr}</span>}
                </span>
                <span className="muted small">{item.track}</span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </section>
  );
}

/** "Wednesday, 10 December" for a YYYY-MM-DD day. */
function formatDay(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1)).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
}
