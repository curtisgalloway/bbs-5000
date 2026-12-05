// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useRef, useState } from "react";
import { readError, SignedOut } from "./api.ts";
import type { ReadError } from "./api.ts";
import { useEnv } from "./env.tsx";

/** How often the view on screen is re-read. */
export const REFRESH_MS = 5000;

export interface Polled<T> {
  /** The last good read, or null before the first. */
  data: T | null;
  /** Set while the latest read failed (the data stays); cleared by the next good one. */
  error: ReadError | null;
  /** Read now, outside the schedule. */
  reload: () => Promise<void>;
  /** Replace the last good read, for a change this page just made itself. */
  patch: (change: (data: T) => T) => void;
}

/** Whether the tab is showing, kept current as it changes. */
export function useTabVisible(): boolean {
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const onChange = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);
  return visible;
}

/**
 * Read with `fetcher` now and every few seconds, for as long as the component
 * is mounted. A new `key` starts over with no data. The first read and the
 * schedule skip their turn while the tab is hidden (a post in flight skips the
 * schedule too), and the tab coming into view reads at once. A failed read
 * keeps the last good data.
 */
export function usePoll<T>(fetcher: () => Promise<T>, key: string): Polled<T> {
  const env = useEnv();
  const [state, setState] = useState<{ key: string; data: T | null; error: ReadError | null }>({ key, data: null, error: null });
  const latest = useRef(fetcher);
  latest.current = fetcher;
  const reloadRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    let live = true;
    let inflight = false;
    let again = false;
    const run = async (force: boolean): Promise<void> => {
      if (!live) return;
      if (!force && (document.hidden || env.busy.current)) return;
      if (inflight) {
        again = true;
        return;
      }
      inflight = true;
      try {
        const data = await latest.current();
        if (live) setState({ key, data, error: null });
      } catch (err) {
        // A 401 has already sent the page to sign-in; anything else keeps the last good data.
        if (live && !(err instanceof SignedOut)) setState((s) => ({ key, data: s.key === key ? s.data : null, error: readError(err) }));
      } finally {
        inflight = false;
      }
      if (again && live) {
        again = false;
        await run(true);
      }
    };
    reloadRef.current = () => run(true);
    if (!document.hidden) void run(true);
    const timer = setInterval(() => void run(false), REFRESH_MS);
    const onVisible = () => {
      if (!document.hidden) void run(false);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [key, env]);

  const patch = useCallback(
    (change: (data: T) => T) => setState((s) => (s.data === null ? s : { ...s, data: change(s.data) })),
    [],
  );
  const current = state.key === key;
  return {
    data: current ? state.data : null,
    error: current ? state.error : null,
    reload: useCallback(() => reloadRef.current(), []),
    patch,
  };
}
