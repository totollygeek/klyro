import { useCallback, useEffect, useRef, useState } from "react";
import { onChange } from "./live";

export interface Polled<T> {
  readonly data: T | undefined;
  readonly error: string | undefined;
  readonly loading: boolean;
  reload(): Promise<void>;
}

/**
 * Loads `load` now, again whenever the server's event stream or an action on
 * the page reports a change, and every `everyMs` while the page is visible
 * (the fallback when the stream is down). A refresh is skipped while the
 * owner types in a text box, so a note is never lost.
 */
export function usePoll<T>(load: () => Promise<T>, everyMs: number, key = ""): Polled<T> {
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
    const quietly = () => {
      const active = document.activeElement;
      const typing = active instanceof HTMLTextAreaElement || (active instanceof HTMLInputElement && active.type === "text");
      if (document.visibilityState === "visible" && !typing) void reload();
    };
    const timer = setInterval(quietly, everyMs);
    const unsubscribe = onChange(quietly);
    return () => {
      clearInterval(timer);
      unsubscribe();
    };
  }, [reload, everyMs, key]);

  return { data, error, loading, reload };
}
