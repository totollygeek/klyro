import { useCallback, useEffect, useRef, useState } from "react";
import { onChange, streaming } from "./live";

/** Whether the owner is typing in a field that holds text. */
function typingText(): boolean {
  const active = document.activeElement;
  const field = active instanceof HTMLTextAreaElement || (active instanceof HTMLInputElement && active.type === "text") ? active : undefined;
  return field !== undefined && field.value !== "";
}

export interface Polled<T> {
  readonly data: T | undefined;
  readonly error: string | undefined;
  readonly loading: boolean;
  reload(): Promise<void>;
}

/**
 * Loads `load` now, again whenever the server's event stream or an action on
 * the page reports a change, and every `everyMs` while the stream is down
 * (polling is the fallback). A reload the stream or the timer asks for is
 * skipped while the owner has text in the field they are typing in, so a
 * note is never lost; one after the owner's own action always runs.
 *
 * @param always keeps the timer running while the stream is open too, for data no stream event reports.
 */
export function usePoll<T>(load: () => Promise<T>, everyMs: number, key = "", always = false): Polled<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const loader = useRef(load);
  loader.current = load;
  // Only the newest request may set state: an older poll that lands after a save must not undo it.
  const latest = useRef(0);

  const reload = useCallback(async () => {
    const request = ++latest.current;
    setLoading(true);
    try {
      const value = await loader.current();
      if (request === latest.current) {
        setData(value);
        setError(undefined);
      }
    } catch (e) {
      if (request === latest.current) setError((e as Error).message);
    } finally {
      if (request === latest.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
    const visible = () => document.visibilityState === "visible";
    const timer = setInterval(() => {
      if (visible() && (always || !streaming()) && !typingText()) void reload();
    }, everyMs);
    const unsubscribe = onChange((local) => {
      if (local || (visible() && !typingText())) void reload();
    });
    return () => {
      clearInterval(timer);
      unsubscribe();
    };
  }, [reload, everyMs, key, always]);

  return { data, error, loading, reload };
}
