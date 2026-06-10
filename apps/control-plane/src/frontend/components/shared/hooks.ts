// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useRef, useState } from "react";
import type { Route, ToastMessage } from "./types";
import { parseRoute } from "./utils";

let toastId = 0;

// ─── Toast hook ──────────────────────────────────────────────────────────────

export function useToasts() {
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const addToast = useCallback((message: string, type: ToastMessage["type"] = "info") => {
    const id = ++toastId;
    setToasts((prev) => [...prev, { id, message, type }]);
    const duration = type === "error" ? 6000 : 3200;
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, duration);
  }, []);

  return { toasts, addToast };
}

// ─── Action pending tracker ──────────────────────────────────────────────────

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

// ─── Hash-based router ───────────────────────────────────────────────────────

export function useRouter() {
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.hash));

  useEffect(() => {
    function handleHashChange() {
      setRoute(parseRoute(window.location.hash));
    }
    window.addEventListener("hashchange", handleHashChange);
    return () => window.removeEventListener("hashchange", handleHashChange);
  }, []);

  return route;
}

// ─── Online status ───────────────────────────────────────────────────────────

export function useOnlineStatus() {
  const [isOnline, setIsOnline] = useState(navigator.onLine);

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  return isOnline;
}

// ─── Live relative time ──────────────────────────────────────────────────────

export function useLiveTime(intervalMs = 10_000) {
  const [, setTick] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => setTick((v) => v + 1), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
}

// ─── Debounce hook ───────────────────────────────────────────────────────────

export function useDebounce<T>(value: T, delay: number): T {
  const [debounced, setDebounced] = useState(value);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);

  return debounced;
}
