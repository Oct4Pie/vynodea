// SPDX-License-Identifier: Apache-2.0
import { useCallback, useRef } from "react";
import { lockKey } from "@vynodea/shared";

/**
 * DIP: Action lock hook prevents double-submits. Uses the shared lockKey()
 * utility for consistent colon-delimited key formatting across all dashboards.
 *
 * Usage:
 *   const { withLock } = useActionLock();
 *   await withLock("workspace:start", "abc123", async () => { ... });
 */
export function useActionLock() {
  const inFlight = useRef(new Set<string>());

  const withLock = useCallback(async <T>(key: string, ...rest: unknown[]): Promise<T | undefined> => {
    // Pop the function from rest BEFORE computing the lock key so the
    // function body is never stringified into the key.
    const fn = rest.pop() as (() => Promise<T>) | undefined;
    if (!fn) return undefined;
    const fullKey = rest.length ? lockKey(key, ...rest) : key;
    if (inFlight.current.has(fullKey)) return undefined;
    inFlight.current.add(fullKey);
    try {
      return await fn();
    } finally {
      inFlight.current.delete(fullKey);
    }
  }, []);

  const isPending = useCallback((key: string, ...rest: unknown[]): boolean => {
    const fullKey = rest.length ? lockKey(key, ...rest) : key;
    return inFlight.current.has(fullKey);
  }, []);

  return { withLock, isPending };
}
