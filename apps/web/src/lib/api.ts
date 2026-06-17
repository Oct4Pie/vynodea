// SPDX-License-Identifier: Apache-2.0
import { hc } from "hono/client";
import type { DashboardApi } from "@vynodea/server/admin-api";

type DashboardClient = {
  // Hono's generated type collapses for the server's mutable route builder.
  // Keep the escape hatch isolated at the API boundary.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any;
};

function getAuthToken(): string | null {
  try { return localStorage.getItem("vynodea-auth-token"); } catch { return null; }
}

function authHeaders(): Record<string, string> {
  const token = getAuthToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// Create the built-in fetch wrapper that adds auth
const patchedFetch: typeof fetch = (input, init) => {
  if (typeof input === "string" && input.startsWith("/api/")) {
    const initHeaders = init?.headers instanceof Headers
      ? Object.fromEntries(init.headers.entries())
      : Array.isArray(init?.headers)
        ? Object.fromEntries(init.headers)
        : init?.headers ?? {};
    return fetch(input, {
      ...init,
      headers: { ...initHeaders, ...authHeaders() }
    });
  }
  return fetch(input, init);
};

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
export const api = hc<DashboardApi>("/", { fetch: patchedFetch }) as unknown as DashboardClient;

// Typed helper — response type flows from Hono client inference
export async function apiJson<T>(
  promise: Promise<{ json: () => Promise<T>; ok: boolean; status: number }>
): Promise<T> {
  const res = await promise;
  if (!res.ok) {
    let errorMessage = `HTTP ${res.status}`;
    try {
      const body: unknown = await res.json();
      if (typeof body === "object" && body !== null && "error" in body && typeof (body as Record<string, unknown>).error === "string") {
        errorMessage = (body as Record<string, unknown>).error as string;
      }
    } catch { /* ignore parse error */ }
    throw new Error(errorMessage);
  }
  return res.json();
}

export async function apiText(
  promise: Promise<{ text: () => Promise<string>; ok: boolean; status: number }>
): Promise<string> {
  const res = await promise;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}
