// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useRef, useState } from "react";
import type { Route } from "./types";
import { parseRoute } from "./utils";

export function useActionTracker() {
  const pendingActions = useRef(new Set<string>());
  const [, touch] = useState(0);

  const isActionPending = useCallback((key: string) => pendingActions.current.has(key), []);

  const runAction = useCallback(async <T>(key: string, handler: () => Promise<T>): Promise<T | undefined> => {
    if (pendingActions.current.has(key)) return;
    pendingActions.current.add(key);
    touch((v) => v + 1);
    try {
      return await handler();
    } finally {
      pendingActions.current.delete(key);
      touch((v) => v + 1);
    }
  }, []);

  return { isActionPending, runAction };
}

export function useRouter() {
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.hash));

  useEffect(() => {
    function handleHashChange() {
      setRoute(parseRoute(window.location.hash));
      window.scrollTo(0, 0);
    }
    window.addEventListener("hashchange", handleHashChange);
    return () => window.removeEventListener("hashchange", handleHashChange);
  }, []);

  return route;
}

export function useDebounce<T>(value: T, delay: number): T {
  const [debounced, setDebounced] = useState(value);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);

  return debounced;
}

// Re-renders every few seconds so "12s ago" labels stay current.
export function useTick(intervalMs: number) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((v) => v + 1), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
}

export function useInterval(callback: () => void, intervalMs: number | null) {
  const saved = useRef(callback);
  useEffect(() => {
    saved.current = callback;
  }, [callback]);
  useEffect(() => {
    if (intervalMs === null) return;
    const timer = setInterval(() => {
      if (!document.hidden) saved.current();
    }, intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
}
