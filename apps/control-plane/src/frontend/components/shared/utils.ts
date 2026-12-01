// SPDX-License-Identifier: Apache-2.0
import type { AuthStatus, ConnectionState, GitHubStatus, LocalSetupRequest, PendingOAuthRequest, RuntimeListItem, Route } from "./types";
import { accountPagePaths, apiErrorSchema, errorMessage, friendlyErrorMessage, relativeTime } from "@vynodea/shared";
import { api } from "./api";
export { errorMessage, friendlyErrorMessage, relativeTime };

// ─── API helpers ─────────────────────────────────────────────────────────────

export async function readResponse<T>(response: { ok: boolean; status: number; text(): Promise<string>; json(): Promise<T> }): Promise<T> {
  if (!response.ok) {
    const text = await response.text();
    // 403s carry an actionable reason (e.g. unverified email); keep it instead of the generic permission text.
    const reason = response.status === 403 ? apiErrorSchema.safeParse(parseJson(text)) : undefined;
    if (reason?.success) throw new Error(reason.data.error);
    throw new Error(`HTTP ${response.status}: ${text}`);
  }
  return response.json();
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function shellQuote(value: string): string {
  if (/^[a-zA-Z0-9_./:=@-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}


// ─── Auth helpers ────────────────────────────────────────────────────────────

export function authMethodsForStatus(auth: AuthStatus | null): AuthStatus["authMethods"] {
  if (auth?.authMethods) return auth.authMethods;
  return {
    password: auth?.authMode === "password" || auth?.authMode === "password+github",
    github: auth?.authMode === "github" || auth?.authMode === "password+github",
    mock: auth?.authMode === "mock",
  };
}

export function getInitialTheme(): boolean {
  const stored = localStorage.getItem("vynodea-theme");
  if (stored === "dark") return true;
  if (stored === "light") return false;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

// ─── URL / routing helpers ───────────────────────────────────────────────────

export function safeReturnTo(): string | null {
  const value = new URLSearchParams(window.location.search).get("returnTo");
  if (!value || !value.startsWith("/") || value.startsWith("//")) return null;
  return value;
}

export function redirectToReturnTo(): boolean {
  const returnTo = safeReturnTo();
  if (!returnTo) return false;
  window.location.assign(returnTo);
  return true;
}

export function isLoopbackSetupUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" && ["127.0.0.1", "localhost", "::1"].includes(url.hostname);
  } catch {
    return false;
  }
}

export function safeRuntimeSlug(value: string | null): string | undefined {
  return value && /^[a-z0-9-]{3,63}$/u.test(value) ? value : undefined;
}

// ─── Hash-based routing ──────────────────────────────────────────────────────

export function parseRoute(hash: string): Route {
  const [path = "/", query = ""] = (hash.replace(/^#/, "") || "/").split("?");
  const token = new URLSearchParams(query).get("token") ?? "";
  if (path === accountPagePaths.resetPassword) return { page: "reset-password", token };
  if (path === accountPagePaths.verifyEmail) return { page: "verify-email", token };
  if (path === "/" || path === "") return { page: "home" };
  if (path === "/runtimes") return { page: "runtimes" };
  if (path === "/runtimes/new") return { page: "runtime-create" };
  if (path.startsWith("/runtimes/")) {
    const id = path.replace("/runtimes/", "");
    if (id) return { page: "runtime-detail", id };
  }
  if (path === "/github") return { page: "github" };
  if (path === "/account") return { page: "account" };
  if (path === "/settings") return { page: "settings" };
  return { page: "home" };
}

export function routeToHash(route: Route): string {
  switch (route.page) {
    case "home": return "#/";
    case "runtimes": return "#/runtimes";
    case "runtime-detail": return `#/runtimes/${route.id}`;
    case "runtime-create": return "#/runtimes/new";
    case "github": return "#/github";
    case "account": return "#/account";
    case "settings": return "#/settings";
    case "reset-password": return `#${accountPagePaths.resetPassword}?${new URLSearchParams({ token: route.token }).toString()}`;
    case "verify-email": return `#${accountPagePaths.verifyEmail}?${new URLSearchParams({ token: route.token }).toString()}`;
  }
}

export function navigate(route: Route) {
  window.location.hash = routeToHash(route);
}

// ─── Runtime state helpers ───────────────────────────────────────────────────

export function runtimeConnectionState(runtime: RuntimeListItem): ConnectionState {
  if (runtime.status === "error") return "error";
  if (runtime.status !== "connected" || !runtime.targetUrl || !runtime.targetUpdatedAt) return "not-connected";
  const updatedAt = Date.parse(runtime.targetUpdatedAt);
  if (!Number.isFinite(updatedAt)) return "stale";
  return Date.now() - updatedAt < 90_000 ? "connected" : "stale";
}

export function connectionLabel(state: ConnectionState): string {
  if (state === "connected") return "connected now";
  if (state === "stale") return "stale";
  if (state === "not-connected") return "disconnected";
  if (state === "error") return "error";
  return "not started";
}

export function connectorDetail(runtime: RuntimeListItem | undefined): string {
  if (!runtime) return "Create a runtime URL first.";
  const state = runtimeConnectionState(runtime);
  if (state === "connected") return `Connected ${relativeTime(runtime.targetUpdatedAt)}.`;
  if (state === "stale") return `Connector went offline ${relativeTime(runtime.targetUpdatedAt)}. Run vynodea remote connect to reconnect.`;
  return "Run vynodea remote connect and keep it running.";
}

export function localSetupDetail(localSetup: LocalSetupRequest, configured: boolean, runtime: RuntimeListItem | undefined, runtimeCount: number): string {
  if (!localSetup) return "Open this dashboard on your local machine to finish setup.";
  if (configured) return "Local CLI profile is configured.";
  if (!runtime) return "Reserve a runtime URL to connect automatically.";
  if (runtimeCount > 1 && !localSetup.runtimeSlug)
    return "Pick the runtime for this machine and click Configure this machine.";
  return "Configuring the local CLI profile...";
}

export function pickLocalSetupRuntime(runtimes: RuntimeListItem[], localSetup: LocalSetupRequest): RuntimeListItem | undefined {
  if (!localSetup) return undefined;
  if (localSetup.runtimeSlug) return runtimes.find((r) => r.slug === localSetup.runtimeSlug);
  return runtimes.length === 1 ? runtimes[0] : undefined;
}

// ─── GitHub helpers ──────────────────────────────────────────────────────────

export function githubConnectionLabel(status: GitHubStatus | null): string {
  if (!status) return "checking";
  if (status.connections.length) return `${status.connections.length} connected`;
  if (status.central.configured) return "ready";
  if (status.custom.enabled) return "custom only";
  return "not configured";
}

export function githubConnectionDetail(connection: GitHubStatus["connections"][number]): string {
  const checked = connection.lastSyncedAt ? `checked ${relativeTime(connection.lastSyncedAt)}` : "repository check pending";
  return `${connection.mode} app / installation ${connection.installationId} / ${checked}`;
}

// ─── OAuth helpers ───────────────────────────────────────────────────────────

export function pendingOAuthFromReturnTo(): PendingOAuthRequest | null {
  const returnTo = safeReturnTo();
  if (!returnTo || !isOAuthAuthorizeReturnTo(returnTo)) return null;
  try {
    const url = new URL(returnTo, window.location.origin);
    const redirectUri = url.searchParams.get("redirect_uri");
    const resource = url.searchParams.get("resource");
    if (!redirectUri || !resource) return null;
    const redirect = new URL(redirectUri);
    const resourceUrl = new URL(resource);
    return {
      returnTo,
      clientLabel: friendlyClientLabel(redirect.hostname),
      redirectHost: redirect.hostname,
      redirectUri,
      resourceLabel: `${resourceUrl.hostname}${resourceUrl.pathname}`,
      state: url.searchParams.get("state") ?? undefined,
    };
  } catch {
    return null;
  }
}

function isOAuthAuthorizeReturnTo(returnTo: string): boolean {
  try {
    return new URL(returnTo, window.location.origin).pathname === api.oauth.authorize.$path();
  } catch {
    return false;
  }
}

function friendlyClientLabel(hostname: string): string {
  if (hostname === "claude.ai" || hostname.endsWith(".claude.ai")) return "Claude";
  return hostname;
}

export function cancelPendingOAuth(pending: PendingOAuthRequest): void {
  const redirect = new URL(pending.redirectUri);
  redirect.searchParams.set("error", "access_denied");
  if (pending.state) redirect.searchParams.set("state", pending.state);
  window.location.assign(redirect.href);
}

// ─── Time helpers ────────────────────────────────────────────────────────────
