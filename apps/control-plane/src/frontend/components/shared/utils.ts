// SPDX-License-Identifier: Apache-2.0
import type { AuthStatus, LocalSetupRequest, PendingOAuthRequest, RuntimeListItem, RuntimeState, Route } from "./types";
import { accountPagePaths, apiErrorSchema, errorMessage, friendlyErrorMessage, relativeTime, type LocalSetupBody } from "@vynodea/shared";
import { api } from "./api";
export { errorMessage, friendlyErrorMessage, relativeTime };

export async function readResponse<T>(response: { ok: boolean; status: number; text(): Promise<string>; json(): Promise<T> }): Promise<T> {
  if (!response.ok) {
    const text = await response.text();
    const reason = apiErrorSchema.safeParse(parseJson(text));
    if (reason.success) throw new Error(reason.data.error);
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

export function authMethodsForStatus(auth: AuthStatus | null): AuthStatus["authMethods"] {
  if (auth?.authMethods) return auth.authMethods;
  return {
    password: auth?.authMode === "password" || auth?.authMode === "password+github",
    github: auth?.authMode === "github" || auth?.authMode === "password+github",
    mock: auth?.authMode === "mock",
  };
}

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

// Kept across the email verification link, which opens in a new tab without the query string.
const RETURN_TO_KEY = "vynodea-return-to";

export function rememberReturnTo() {
  const returnTo = safeReturnTo();
  if (returnTo) localStorage.setItem(RETURN_TO_KEY, returnTo);
}

function rememberedReturnTo(): string | null {
  const value = localStorage.getItem(RETURN_TO_KEY);
  return value?.startsWith("/") && !value.startsWith("//") ? value : null;
}

export function takeRememberedReturnTo(): string | null {
  const value = rememberedReturnTo();
  localStorage.removeItem(RETURN_TO_KEY);
  return value;
}

export function isLoopbackSetupUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      ["/callback", "/configure"].includes(url.pathname)
    );
  } catch {
    return false;
  }
}

export function safeRuntimeSlug(value: string | null): string | undefined {
  return value && /^[a-z0-9-]{3,63}$/u.test(value) ? value : undefined;
}

export function readLocalSetup(): LocalSetupRequest {
  const params = new URLSearchParams(window.location.search);
  const setupUrl = params.get("localSetup");
  const nonce = params.get("nonce");
  if (!setupUrl || !nonce || !isLoopbackSetupUrl(setupUrl)) return null;
  const challenge = params.get("challenge") ?? undefined;
  return {
    setupUrl,
    nonce,
    challenge: challenge && /^[A-Za-z0-9_-]{43}$/.test(challenge) ? challenge : undefined,
    profileName: params.get("profile") ?? "default",
    runtimeSlug: safeRuntimeSlug(params.get("runtime"))
  };
}

export function parseRoute(hash: string): Route {
  const [path = "/", query = ""] = (hash.replace(/^#/, "") || "/").split("?");
  const token = new URLSearchParams(query).get("token") ?? "";
  if (path === accountPagePaths.resetPassword) return { page: "reset-password", token };
  if (path === accountPagePaths.verifyEmail) return { page: "verify-email", token };
  if (path === "/runtimes/new") return { page: "runtime-create" };
  if (path.startsWith("/runtimes/")) {
    const id = path.slice("/runtimes/".length);
    if (id) return { page: "runtime-detail", id };
  }
  switch (path) {
    case "/clients":
      return { page: "clients" };
    case "/github":
      return { page: "github" };
    case "/account":
      return { page: "account" };
    case "/admin":
      return { page: "admin" };
    case "/signin":
      return { page: "signin" };
    case "/signup":
      return { page: "signup" };
    case "/forgot":
      return { page: "forgot" };
    default:
      return { page: "home" };
  }
}

export function routeToHash(route: Route): string {
  switch (route.page) {
    case "home":
      return "#/";
    case "runtime-detail":
      return `#/runtimes/${route.id}`;
    case "runtime-create":
      return "#/runtimes/new";
    case "reset-password":
      return `#${accountPagePaths.resetPassword}?${new URLSearchParams({ token: route.token })}`;
    case "verify-email":
      return `#${accountPagePaths.verifyEmail}?${new URLSearchParams({ token: route.token })}`;
    default:
      return `#/${route.page}`;
  }
}

export function navigate(route: Route) {
  window.location.hash = routeToHash(route);
}

export function hrefFor(route: Route): string {
  return `${window.location.pathname}${window.location.search}${routeToHash(route)}`;
}

// The relay marks a runtime "error" once its heartbeat is older than 90 seconds.
export function runtimeState(runtime: RuntimeListItem): RuntimeState {
  if (runtime.status === "connected") return "connected";
  if (!runtime.targetUpdatedAt) return "waiting";
  return "offline";
}

export function activeRuntimes(runtimes: RuntimeListItem[]): RuntimeListItem[] {
  return runtimes.filter((runtime) => runtime.status !== "revoked");
}

export function mcpUrlFor(runtime: Pick<RuntimeListItem, "publicUrl">): string {
  return `${runtime.publicUrl}/mcp`;
}

export function pickLocalSetupRuntime(runtimes: RuntimeListItem[], localSetup: LocalSetupRequest): RuntimeListItem | undefined {
  if (!localSetup) return undefined;
  if (localSetup.runtimeSlug) return runtimes.find((r) => r.slug === localSetup.runtimeSlug);
  return runtimes.length === 1 ? runtimes[0] : undefined;
}

export function setupCode(body: LocalSetupBody): string {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function pendingOAuthFromReturnTo(): PendingOAuthRequest | null {
  const returnTo = safeReturnTo() ?? rememberedReturnTo();
  if (!returnTo) return null;
  try {
    const url = new URL(returnTo, window.location.origin);
    if (url.pathname !== api.oauth.authorize.$path()) return null;
    const redirectUri = url.searchParams.get("redirect_uri");
    if (!redirectUri) return null;
    return {
      returnTo,
      clientLabel: clientLabel(new URL(redirectUri).hostname),
      redirectUri,
      state: url.searchParams.get("state") ?? undefined,
    };
  } catch {
    return null;
  }
}

function clientLabel(hostname: string): string {
  if (hostname === "claude.ai" || hostname.endsWith(".claude.ai")) return "Claude";
  if (hostname === "chatgpt.com" || hostname.endsWith(".chatgpt.com") || hostname.endsWith(".openai.com")) return "ChatGPT";
  if (hostname.endsWith("antigravity.google")) return "Antigravity";
  if (["127.0.0.1", "localhost", "[::1]"].includes(hostname)) return "your MCP client";
  return hostname;
}

export function cancelPendingOAuth(pending: PendingOAuthRequest): void {
  const redirect = new URL(pending.redirectUri);
  redirect.searchParams.set("error", "access_denied");
  if (pending.state) redirect.searchParams.set("state", pending.state);
  window.location.assign(redirect.href);
}
