import { HttpError, badRequest } from "./controlPlane.js";
import type { AuthRepository } from "./repository.js";
import type { AuthenticatedSession, AuthenticatedUser, ControlPlaneRuntimeConfig, ControlPlaneSession, ControlPlaneUser, OAuthState } from "./types.js";

interface GitHubTokenResponse {
  access_token?: string;
  error?: string;
  error_description?: string;
}

interface GitHubUserResponse {
  id: number;
  login: string;
  name?: string | null;
  email?: string | null;
  avatar_url?: string | null;
}

interface GitHubEmailResponse {
  email: string;
  primary: boolean;
  verified: boolean;
}

export class ControlPlaneAuthService {
  constructor(
    private readonly config: ControlPlaneRuntimeConfig,
    private readonly repository: AuthRepository
  ) {}

  async status(request: Request): Promise<{ authenticated: boolean; authMode: ControlPlaneRuntimeConfig["auth"]["mode"]; user?: AuthenticatedUser }> {
    const session = await this.authenticate(request);
    return {
      authenticated: Boolean(session),
      authMode: this.config.auth.mode,
      user: session?.user
    };
  }

  async authenticate(request: Request): Promise<AuthenticatedSession | undefined> {
    const token = this.sessionTokenFromRequest(request);
    if (!token) return undefined;
    return this.repository.findSessionByTokenHash(await sha256(token), new Date().toISOString());
  }

  async requireUser(request: Request): Promise<AuthenticatedUser> {
    const session = await this.authenticate(request);
    if (!session) throw new HttpError(401, "Authentication required.");
    return session.user;
  }

  async startGitHubLogin(origin: string, returnTo: string): Promise<Response> {
    if (this.config.auth.mode !== "github") throw new HttpError(404, "GitHub login is not enabled.");
    const clientId = required(this.config.auth.githubClientId, "GITHUB_OAUTH_CLIENT_ID");
    const state = randomId("oauth");
    const now = new Date();
    const oauthState: OAuthState = {
      state,
      provider: "github",
      returnTo: sanitizeReturnTo(returnTo),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 10 * 60_000).toISOString()
    };
    await this.repository.createOAuthState(oauthState);
    const url = new URL("https://github.com/login/oauth/authorize");
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", `${origin}/api/auth/github/callback`);
    url.searchParams.set("scope", "read:user user:email");
    url.searchParams.set("state", state);
    return Response.redirect(url.href, 302);
  }

  async completeGitHubLogin(origin: string, code: string, state: string): Promise<Response> {
    if (this.config.auth.mode !== "github") throw new HttpError(404, "GitHub login is not enabled.");
    const oauthState = await this.repository.consumeOAuthState(state, "github", new Date().toISOString());
    if (!oauthState) throw badRequest("OAuth state is invalid or expired.");
    const token = await this.exchangeGitHubCode(origin, code);
    const profile = await this.fetchGitHubUser(token);
    const user = await this.repository.upsertOAuthUser({
      provider: "github",
      providerUserId: String(profile.id),
      email: profile.email ?? undefined,
      name: profile.name || profile.login,
      avatarUrl: profile.avatar_url ?? undefined
    });
    const sessionCookie = await this.createSessionCookie(user);
    return redirectWithCookie(oauthState.returnTo, sessionCookie);
  }

  async mockLogin(name: string): Promise<Response> {
    if (this.config.auth.mode !== "mock") throw new HttpError(404, "Mock login is not enabled.");
    const cleanName = name.trim() || "Mock User";
    const user = await this.repository.upsertOAuthUser({
      provider: "mock",
      providerUserId: cleanName.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      email: `${cleanName.toLowerCase().replace(/[^a-z0-9]+/g, ".")}@example.test`,
      name: cleanName
    });
    return new Response(JSON.stringify({ user: publicUser(user) }), {
      headers: {
        "content-type": "application/json",
        "set-cookie": await this.createSessionCookie(user)
      }
    });
  }

  async logout(request: Request): Promise<Response> {
    const token = this.sessionTokenFromRequest(request);
    if (token) await this.repository.deleteSessionByTokenHash(await sha256(token));
    return new Response(JSON.stringify({ ok: true }), {
      headers: {
        "content-type": "application/json",
        "set-cookie": expiredCookie(this.config.auth.sessionCookieName)
      }
    });
  }

  private async createSessionCookie(user: ControlPlaneUser): Promise<string> {
    const token = randomToken();
    const now = new Date();
    const session: ControlPlaneSession = {
      id: randomId("sess"),
      userId: user.id,
      tokenHash: await sha256(token),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.config.auth.sessionTtlSeconds * 1000).toISOString(),
      lastSeenAt: now.toISOString()
    };
    await this.repository.createSession(session);
    return sessionCookie(this.config.auth.sessionCookieName, token, this.config.auth.sessionTtlSeconds);
  }

  private async exchangeGitHubCode(origin: string, code: string): Promise<string> {
    const clientId = required(this.config.auth.githubClientId, "GITHUB_OAUTH_CLIENT_ID");
    const clientSecret = required(this.config.auth.githubClientSecret, "GITHUB_OAUTH_CLIENT_SECRET");
    const response = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: `${origin}/api/auth/github/callback`
      })
    });
    const parsed = (await response.json()) as GitHubTokenResponse;
    if (!response.ok || !parsed.access_token) throw new HttpError(502, parsed.error_description || parsed.error || "GitHub token exchange failed.");
    return parsed.access_token;
  }

  private async fetchGitHubUser(accessToken: string): Promise<GitHubUserResponse> {
    const response = await githubFetch<GitHubUserResponse>("https://api.github.com/user", accessToken);
    if (response.email) return response;
    const emails = await githubFetch<GitHubEmailResponse[]>("https://api.github.com/user/emails", accessToken);
    const primary = emails.find((email) => email.primary && email.verified) ?? emails.find((email) => email.verified);
    return {
      ...response,
      email: primary?.email ?? null
    };
  }

  private sessionTokenFromRequest(request: Request): string | undefined {
    return parseCookie(request.headers.get("cookie") ?? "")[this.config.auth.sessionCookieName];
  }
}

export function publicUser(user: ControlPlaneUser): AuthenticatedUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatarUrl
  };
}

async function githubFetch<T>(url: string, accessToken: string): Promise<T> {
  const response = await fetch(url, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${accessToken}`,
      "user-agent": "devruntime-control-plane"
    }
  });
  if (!response.ok) throw new HttpError(502, `GitHub API request failed: HTTP ${response.status}`);
  return response.json() as Promise<T>;
}

function sanitizeReturnTo(input: string): string {
  if (!input || !input.startsWith("/") || input.startsWith("//")) return "/";
  return input;
}

function sessionCookie(name: string, value: string, ttlSeconds: number): string {
  return `${name}=${value}; Path=/; Max-Age=${ttlSeconds}; HttpOnly; Secure; SameSite=Lax`;
}

function expiredCookie(name: string): string {
  return `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

function redirectWithCookie(location: string, cookie: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      location,
      "set-cookie": cookie
    }
  });
}

function parseCookie(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (!key || !value.length) continue;
    out[key] = value.join("=");
  }
  return out;
}

function required(value: string | undefined, name: string): string {
  if (!value) throw new HttpError(500, `${name} is required.`);
  return value;
}

function randomId(prefix: string): string {
  return `${prefix}_${randomToken(16)}`;
}

function randomToken(bytes = 32): string {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  return base64url(data);
}

async function sha256(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64url(data: Uint8Array): string {
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
