// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useRef, useState } from "react";
import { api, UNAUTHORIZED_EVENT } from "./api";
import type { AuthStatus } from "./types";
import { readResponse } from "./utils";

const CHANNEL = "vynodea-session";

// Tracks who is signed in. The session is checked again when any API call
// returns 401, when the tab gets focus, and when another tab signs in or out.
// Only a "changed" ping crosses tabs; no user data is shared.
export function useSession() {
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [signedOutElsewhere, setSignedOutElsewhere] = useState(false);
  const channel = useRef<BroadcastChannel | null>(null);
  const userId = useRef<string | undefined>(undefined);

  const refresh = useCallback(async () => {
    try {
      const next = await readResponse(await api.api.auth.me.$get());
      const nextId = next.authenticated ? next.user?.id : undefined;
      if (userId.current && !nextId) setSignedOutElsewhere(true);
      if (nextId) setSignedOutElsewhere(false);
      userId.current = nextId;
      setAuth(next);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  const announce = useCallback(() => channel.current?.postMessage("changed"), []);

  useEffect(() => {
    void refresh();
    if (typeof BroadcastChannel !== "undefined") {
      channel.current = new BroadcastChannel(CHANNEL);
      channel.current.onmessage = () => void refresh();
    }
    const onVisible = () => {
      if (!document.hidden) void refresh();
    };
    const onUnauthorized = () => void refresh();
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      channel.current?.close();
      window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  const signedOut = useCallback(() => {
    userId.current = undefined;
    setSignedOutElsewhere(false);
  }, []);

  return { auth, loading, error, refresh, announce, signedOutElsewhere, signedOut };
}
