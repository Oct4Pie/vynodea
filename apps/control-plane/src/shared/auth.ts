// SPDX-License-Identifier: Apache-2.0
import { accountPageUrl, controlPlaneBrowserPaths, TERMS_VERSION } from "@vynodea/shared";
import { z } from "zod/v4";
import { HttpError, badRequest } from "./controlPlane.js";
import { passwordResetEmail, verificationEmail, type Mailer, type OutgoingEmail } from "./email.js";
import type { AuthRepository, ServiceRepository } from "./repository.js";
import type {
  AuthenticatedSession,
  AuthenticatedUser,
  AuthStatus,
  ControlPlaneAuthMethods,
  ControlPlaneAuthMode,
  ControlPlaneRuntimeConfig,
  ControlPlaneSession,
  ControlPlaneUser,
  EmailTokenPurpose,
  OAuthState,
  PasswordCredential
} from "./types.js";

export interface AuthServiceOptions {
  mailer?: Mailer;
  // ctx.waitUntil on Workers; awaited inline when absent.
  defer?(task: Promise<unknown>): void;
}

const PASSWORD_RESET_TTL_MS = 30 * 60_000;
const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60_000;
const EMAIL_COOLDOWN_MS = 60_000;
const SUSPENDED_MESSAGE = "This account is suspended. Contact contact@oct4pie.me.";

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

const gitHubTokenResponseSchema: z.ZodType<GitHubTokenResponse> = z.object({
  access_token: z.string().optional(),
  error: z.string().optional(),
  error_description: z.string().optional()
});

const gitHubUserResponseSchema: z.ZodType<GitHubUserResponse> = z.object({
  id: z.number(),
  login: z.string(),
  name: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  avatar_url: z.string().nullable().optional()
});

const gitHubEmailResponseSchema: z.ZodType<GitHubEmailResponse> = z.object({
  email: z.string(),
  primary: z.boolean(),
  verified: z.boolean()
});

const gitHubEmailsResponseSchema = z.array(gitHubEmailResponseSchema);

export class ControlPlaneAuthService {
  constructor(
    private readonly config: ControlPlaneRuntimeConfig,
    private readonly repository: AuthRepository & Pick<ServiceRepository, "getServiceSettings">,
    private readonly options: AuthServiceOptions = {}
  ) {}

  async status(request: Request): Promise<AuthStatus> {
    const session = await this.authenticate(request);
    const user = session ? await this.repository.findUserById(session.user.id) : undefined;
    const credential = user ? await this.repository.findPasswordCredentialByUserId(user.id) : undefined;
    return {
      authenticated: Boolean(session),
      authMode: this.config.auth.mode,
      authMethods: authMethodsForConfig(this.config),
      emailEnabled: Boolean(this.options.mailer),
      user:
        session && user
          ? {
              ...session.user,
              emailVerified: !credential || Boolean(credential.emailVerifiedAt),
              termsAccepted: user.termsVersion === TERMS_VERSION,
              admin: await this.isAdmin(user)
            }
          : undefined
    };
  }

  // Admins are listed in VYNODEA_ADMIN_EMAILS and must have a verified email.
  async isAdmin(user: ControlPlaneUser): Promise<boolean> {
    const email = user.email?.toLowerCase();
    if (!email || !this.config.adminEmails?.includes(email)) return false;
    const credential = await this.repository.findPasswordCredentialByUserId(user.id);
    if (credential) return Boolean(credential.emailVerifiedAt) && credential.email === email;
    return user.provider !== "password";
  }

  // Answers 404 so the admin API looks absent to everyone else.
  async requireAdmin(request: Request): Promise<ControlPlaneUser> {
    const session = await this.authenticate(request);
    const user = session ? await this.repository.findUserById(session.user.id) : undefined;
    if (!user || !(await this.isAdmin(user))) throw new HttpError(404, "Not found.");
    return user;
  }

  async acceptTerms(userId: string): Promise<void> {
    await this.repository.recordTermsAcceptance(userId, TERMS_VERSION, new Date().toISOString());
  }

  // Unverified password accounts can sign in but not reserve runtimes or mint connector tokens.
  async requireVerifiedUser(request: Request): Promise<AuthenticatedUser> {
    const user = await this.requireUser(request);
    if (!this.options.mailer) return user;
    const credential = await this.repository.findPasswordCredentialByUserId(user.id);
    if (credential && !credential.emailVerifiedAt) throw new HttpError(403, "Verify your email address first. You can resend the link from Account.");
    return user;
  }

  async requestPasswordReset(input: { email: string }): Promise<void> {
    const mailer = this.requireMailer();
    if (!supportsPasswordAuth(this.config.auth.mode)) throw new HttpError(404, "Password login is not enabled.");
    const email = normalizeEmail(input.email);
    await this.runDeferred(async () => {
      const credential = await this.repository.findPasswordCredentialByEmail(email);
      if (!credential || (await this.inCooldown(credential.userId, "password_reset"))) return;
      const token = await this.createEmailToken(credential, "password_reset", PASSWORD_RESET_TTL_MS);
      await sendEmail(mailer, passwordResetEmail(credential.email, accountPageUrl(this.config.publicBaseUrl, "resetPassword", token)));
    });
  }

  async completePasswordReset(input: { token: string; password: string }): Promise<void> {
    this.requireMailer();
    const invalid = () => badRequest("This reset link is invalid or has expired.");
    const now = new Date().toISOString();
    const tokenHash = await sha256(input.token);
    const pending = await this.repository.findEmailToken(tokenHash);
    if (!pending || pending.purpose !== "password_reset" || pending.usedAt || pending.expiresAt <= now) throw invalid();
    const credential = await this.repository.findPasswordCredentialByUserId(pending.userId);
    if (!credential || credential.email !== pending.email) throw invalid();
    const passwordCheck = validatePassword({ password: input.password, email: credential.email, serviceName: "vynodea" });
    if (!passwordCheck.ok) throw badRequest(passwordCheck.reason);
    const passwordHash = await hashPassword(input.password);
    if (!(await this.repository.consumeEmailToken(tokenHash, "password_reset", now))) throw invalid();
    await this.repository.updatePasswordCredential({
      ...credential,
      passwordHash,
      failedAttempts: "0",
      lockedUntil: null,
      passwordChangedAt: now,
      emailVerifiedAt: credential.emailVerifiedAt ?? now,
      updatedAt: now
    });
    await this.repository.invalidateEmailTokens(credential.userId, "password_reset", now);
    await this.repository.deleteSessionsForUser(credential.userId);
  }

  async verifyEmail(input: { token: string }): Promise<void> {
    this.requireMailer();
    const now = new Date().toISOString();
    const token = await this.repository.consumeEmailToken(await sha256(input.token), "email_verification", now);
    const credential = token ? await this.repository.findPasswordCredentialByUserId(token.userId) : undefined;
    if (!token || !credential || credential.email !== token.email) throw badRequest("This verification link is invalid or has expired.");
    if (!credential.emailVerifiedAt) await this.repository.updatePasswordCredential({ ...credential, emailVerifiedAt: now, updatedAt: now });
    await this.repository.invalidateEmailTokens(credential.userId, "email_verification", now);
  }

  async resendVerification(userId: string): Promise<void> {
    const mailer = this.requireMailer();
    const credential = await this.repository.findPasswordCredentialByUserId(userId);
    if (!credential || credential.emailVerifiedAt) throw badRequest("Your email address is already verified.");
    if (await this.inCooldown(userId, "email_verification")) throw new HttpError(429, "Wait a minute before requesting another email.");
    await this.sendVerification(mailer, credential);
  }

  expiredSessionCookie(): string {
    return expiredCookie(this.config.auth.sessionCookieName, this.config.auth.sessionCookieDomain);
  }

  private requireMailer(): Mailer {
    if (!this.options.mailer) throw new HttpError(503, "Email is not configured on this server.");
    return this.options.mailer;
  }

  private async runDeferred(task: () => Promise<void>): Promise<void> {
    const work = task().catch((error: unknown) => {
      console.warn("[control-plane] email_task_failed", error instanceof Error ? error.message : String(error));
    });
    if (this.options.defer) this.options.defer(work);
    else await work;
  }

  private async inCooldown(userId: string, purpose: EmailTokenPurpose): Promise<boolean> {
    const latest = await this.repository.findLatestEmailToken(userId, purpose);
    return Boolean(latest && Date.now() - Date.parse(latest.createdAt) < EMAIL_COOLDOWN_MS);
  }

  private async createEmailToken(credential: PasswordCredential, purpose: EmailTokenPurpose, ttlMs: number): Promise<string> {
    const token = randomToken();
    const now = new Date();
    await this.repository.createEmailToken({
      tokenHash: await sha256(token),
      userId: credential.userId,
      purpose,
      email: credential.email,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
      usedAt: null
    });
    return token;
  }

  private async sendVerification(mailer: Mailer, credential: PasswordCredential): Promise<void> {
    const token = await this.createEmailToken(credential, "email_verification", EMAIL_VERIFICATION_TTL_MS);
    await sendEmail(mailer, verificationEmail(credential.email, accountPageUrl(this.config.publicBaseUrl, "verifyEmail", token)));
  }

  async passwordSignup(input: { email: string; password: string; name?: string }): Promise<Response> {
    if (!supportsPasswordAuth(this.config.auth.mode)) throw new HttpError(404, "Password signup is not enabled.");
    await this.assertSignupsOpen();
    const email = normalizeEmail(input.email);
    const passwordCheck = validatePassword({ password: input.password, email, serviceName: "vynodea" });
    if (!passwordCheck.ok) throw badRequest(passwordCheck.reason);
    const existing = await this.repository.findPasswordCredentialByEmail(email);
    if (existing) throw badRequest("An account already exists for that email.");
    const now = new Date().toISOString();
    const user: ControlPlaneUser = {
      id: randomId("user"),
      provider: "password",
      providerUserId: email,
      email,
      name: input.name?.trim() || email,
      createdAt: now,
      updatedAt: now,
      termsAcceptedAt: now,
      termsVersion: TERMS_VERSION
    };
    const credential: PasswordCredential = {
      userId: user.id,
      email,
      passwordHash: await hashPassword(input.password),
      failedAttempts: "0",
      lockedUntil: null,
      passwordChangedAt: now,
      createdAt: now,
      updatedAt: now,
      emailVerifiedAt: null
    };
    await this.repository.createPasswordCredential(user, credential);
    const mailer = this.options.mailer;
    if (mailer) await this.runDeferred(() => this.sendVerification(mailer, credential));
    return new Response(JSON.stringify({ user: publicUser(user) }), {
      headers: {
        "content-type": "application/json",
        "set-cookie": await this.createSessionCookie(user)
      }
    });
  }

  async passwordLogin(input: { email: string; password: string }): Promise<Response> {
    if (!supportsPasswordAuth(this.config.auth.mode)) throw new HttpError(404, "Password login is not enabled.");
    const email = normalizeEmail(input.email);
    const genericError = "Email or password is incorrect.";
    const credential = await this.repository.findPasswordCredentialByEmail(email);
    if (!credential) {
      await slowHashForUnknownAccount(input.password);
      throw badRequest(genericError);
    }
    const now = new Date();
    if (credential.lockedUntil && credential.lockedUntil > now.toISOString()) {
      throw new HttpError(429, "Too many failed attempts. Try again later.");
    }
    const valid = await verifyPassword(input.password, credential.passwordHash);
    if (!valid) {
      await this.recordFailedPasswordAttempt(credential);
      throw badRequest(genericError);
    }
    const user = await this.repository.findUserById(credential.userId);
    if (!user) throw badRequest(genericError);
    if (user.suspendedAt) throw new HttpError(403, SUSPENDED_MESSAGE);
    await this.repository.updatePasswordCredential({
      ...credential,
      failedAttempts: "0",
      lockedUntil: null,
      updatedAt: now.toISOString()
    });
    return new Response(JSON.stringify({ user: publicUser(user) }), {
      headers: {
        "content-type": "application/json",
        "set-cookie": await this.createSessionCookie(user)
      }
    });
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
    if (!supportsGitHubAuth(this.config.auth.mode)) throw new HttpError(404, "GitHub login is not enabled.");
    if (!this.config.auth.githubClientId) throw new HttpError(404, "GitHub login is not configured.");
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
    url.searchParams.set("redirect_uri", `${origin}${controlPlaneBrowserPaths.githubLoginCallback}`);
    url.searchParams.set("scope", "read:user user:email");
    url.searchParams.set("state", state);
    return Response.redirect(url.href, 302);
  }

  async completeGitHubLogin(origin: string, code: string, state: string): Promise<Response> {
    if (!supportsGitHubAuth(this.config.auth.mode)) throw new HttpError(404, "GitHub login is not enabled.");
    const oauthState = await this.repository.consumeOAuthState(state, "github", new Date().toISOString());
    if (!oauthState) throw badRequest("OAuth state is invalid or expired.");
    const token = await this.exchangeGitHubCode(origin, code);
    const profile = await this.fetchGitHubUser(token);
    await this.assertCanSignIn("github", String(profile.id));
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
    if (!supportsMockAuth(this.config.auth.mode)) throw new HttpError(404, "Mock login is not enabled.");
    const cleanName = name.trim() || "Mock User";
    const providerUserId = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    await this.assertCanSignIn("mock", providerUserId);
    const user = await this.repository.upsertOAuthUser({
      provider: "mock",
      providerUserId,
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

  private async assertSignupsOpen(): Promise<void> {
    const settings = await this.repository.getServiceSettings();
    if (!settings.signupsOpen) throw new HttpError(403, "New sign-ups are closed right now.");
  }

  private async assertCanSignIn(provider: string, providerUserId: string): Promise<void> {
    const existing = await this.repository.findUserByProvider(provider, providerUserId);
    if (!existing) await this.assertSignupsOpen();
    else if (existing.suspendedAt) throw new HttpError(403, SUSPENDED_MESSAGE);
  }

  private async recordFailedPasswordAttempt(credential: PasswordCredential): Promise<void> {
    const now = new Date();
    const failedAttempts = Number(credential.failedAttempts || "0") + 1;
    const lockedUntil = failedAttempts >= 10 ? new Date(now.getTime() + 15 * 60_000).toISOString() : null;
    await this.repository.updatePasswordCredential({
      ...credential,
      failedAttempts: String(failedAttempts),
      lockedUntil,
      updatedAt: now.toISOString()
    });
  }

  async logout(request: Request): Promise<Response> {
    const token = this.sessionTokenFromRequest(request);
    if (token) await this.repository.deleteSessionByTokenHash(await sha256(token));
    return new Response(JSON.stringify({ ok: true }), {
      headers: {
        "content-type": "application/json",
        "set-cookie": expiredCookie(this.config.auth.sessionCookieName, this.config.auth.sessionCookieDomain)
      }
    });
  }

  async listSessions(userId: string): Promise<Array<{ id: string; createdAt: string; expiresAt: string; lastSeenAt: string; current: boolean }>> {
    const now = new Date().toISOString();
    const sessions = await this.repository.listSessionsForUser(userId, now);
    return sessions.map(s => ({
      id: s.id,
      createdAt: s.createdAt,
      expiresAt: s.expiresAt,
      lastSeenAt: s.lastSeenAt,
      current: false // will be marked by the API layer
    }));
  }

  async revokeSession(userId: string, sessionId: string): Promise<void> {
    const now = new Date().toISOString();
    const sessions = await this.repository.listSessionsForUser(userId, now);
    const session = sessions.find(s => s.id === sessionId);
    if (!session) throw new HttpError(404, "Session not found.");
    if (session.userId !== userId) throw new HttpError(403, "Cannot revoke another user's session.");
    await this.repository.deleteSessionById(sessionId);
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
    return sessionCookie(this.config.auth.sessionCookieName, token, this.config.auth.sessionTtlSeconds, this.config.auth.sessionCookieDomain);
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
        redirect_uri: `${origin}${controlPlaneBrowserPaths.githubLoginCallback}`
      })
    });
    const parsed = gitHubTokenResponseSchema.parse(await response.json());
    if (!response.ok || !parsed.access_token) throw new HttpError(502, parsed.error_description || parsed.error || "GitHub token exchange failed.");
    return parsed.access_token;
  }

  private async fetchGitHubUser(accessToken: string): Promise<GitHubUserResponse> {
    const response = await githubFetch("https://api.github.com/user", accessToken, gitHubUserResponseSchema);
    if (response.email) return response;
    const emails = await githubFetch("https://api.github.com/user/emails", accessToken, gitHubEmailsResponseSchema);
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

async function sendEmail(mailer: Mailer, message: OutgoingEmail): Promise<void> {
  try {
    await mailer.send(message);
  } catch (error) {
    const code = typeof error === "object" && error && "code" in error ? String(error.code) : undefined;
    console.warn("[control-plane] email_send_failed", JSON.stringify({ code, message: error instanceof Error ? error.message : String(error) }));
    throw new HttpError(502, "Could not send email. Try again later.");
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

export function authMethodsForMode(mode: ControlPlaneAuthMode): ControlPlaneAuthMethods {
  return {
    password: supportsPasswordAuth(mode),
    github: supportsGitHubAuth(mode),
    mock: supportsMockAuth(mode)
  };
}

export function authMethodsForConfig(config: ControlPlaneRuntimeConfig): ControlPlaneAuthMethods {
  return {
    password: supportsPasswordAuth(config.auth.mode),
    github: supportsGitHubAuth(config.auth.mode) && Boolean(config.auth.githubClientId),
    mock: supportsMockAuth(config.auth.mode)
  };
}

export function supportsPasswordAuth(mode: ControlPlaneAuthMode): boolean {
  return mode === "password" || mode === "password+github";
}

export function supportsGitHubAuth(mode: ControlPlaneAuthMode): boolean {
  return mode === "github" || mode === "password+github";
}

export function supportsMockAuth(mode: ControlPlaneAuthMode): boolean {
  return mode === "mock";
}

async function githubFetch<T>(url: string, accessToken: string, schema: z.ZodType<T>): Promise<T> {
  const response = await fetch(url, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${accessToken}`,
      "user-agent": "vynodea-control-plane"
    }
  });
  if (!response.ok) throw new HttpError(502, `GitHub API request failed: HTTP ${response.status}`);
  return schema.parse(await response.json());
}

function sanitizeReturnTo(input: string): string {
  if (!input || !input.startsWith("/") || input.startsWith("//")) return "/";
  return input;
}

function sessionCookie(name: string, value: string, ttlSeconds: number, domain?: string): string {
  const domainPart = domain ? `; Domain=${domain}` : "";
  return `${name}=${value}; Path=/; Max-Age=${ttlSeconds}${domainPart}; HttpOnly; Secure; SameSite=Lax`;
}

function expiredCookie(name: string, domain?: string): string {
  const domainPart = domain ? `; Domain=${domain}` : "";
  return `${name}=; Path=/; Max-Age=0${domainPart}; HttpOnly; Secure; SameSite=Lax`;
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

const PASSWORD_MIN_LENGTH = 15;
const PASSWORD_MAX_LENGTH = 256;
const PASSWORD_HASH_ITERATIONS = 100_000;
const COMMON_PASSWORDS = new Set([
  "password",
  "password1",
  "password123",
  "12345678",
  "123456789",
  "1234567890",
  "qwerty123",
  "qwertyuiop",
  "letmein123",
  "welcome123",
  "iloveyou",
  "adminadmin",
  "vynodea",
  "devruntime"
]);

function validatePassword(input: { password: string; email: string; serviceName: string }): { ok: true } | { ok: false; reason: string } {
  const password = input.password.normalize("NFKC");
  const normalizedPassword = password.trim();
  if (password.length < PASSWORD_MIN_LENGTH) return { ok: false, reason: `Password must be at least ${PASSWORD_MIN_LENGTH} characters.` };
  if (password.length > PASSWORD_MAX_LENGTH) return { ok: false, reason: `Password must be ${PASSWORD_MAX_LENGTH} characters or fewer.` };
  const lower = normalizedPassword.toLowerCase();
  const localPart = input.email.split("@")[0]?.toLowerCase() ?? "";
  if (COMMON_PASSWORDS.has(lower) || lower === input.serviceName || lower === input.email || (localPart.length >= 4 && lower === localPart)) {
    return { ok: false, reason: "Password is too easy to guess. Use a longer unique passphrase." };
  }
  if (/^(.)\1+$/u.test(password)) {
    return { ok: false, reason: "Password contains a common repeated or sequential pattern." };
  }
  return { ok: true };
}

function normalizeEmail(input: string): string {
  const email = input.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/u.test(email)) throw badRequest("Enter a valid email address.");
  if (email.length > 254) throw badRequest("Email address is too long.");
  return email;
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await pbkdf2(password.normalize("NFKC"), salt, PASSWORD_HASH_ITERATIONS);
  return `pbkdf2-sha256$${PASSWORD_HASH_ITERATIONS}$${base64url(salt)}$${base64url(hash)}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algorithm, iterationsText, saltText, hashText] = stored.split("$");
  if (algorithm !== "pbkdf2-sha256") return false;
  const iterations = Number(iterationsText);
  if (!Number.isSafeInteger(iterations) || iterations < PASSWORD_HASH_ITERATIONS) return false;
  const salt = base64urlDecode(saltText);
  const expected = base64urlDecode(hashText);
  const actual = await pbkdf2(password.normalize("NFKC"), salt, iterations);
  return constantTimeEqual(actual, expected);
}

async function slowHashForUnknownAccount(password: string): Promise<void> {
  await pbkdf2(password.normalize("NFKC"), new Uint8Array(16), PASSWORD_HASH_ITERATIONS);
}

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: arrayBufferFromBytes(salt),
      iterations
    },
    key,
    256
  );
  return new Uint8Array(bits);
}

function arrayBufferFromBytes(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) diff |= (a[index] ?? 0) ^ (b[index] ?? 0);
  return diff === 0;
}

function randomId(prefix: string): string {
  return `${prefix}_${randomToken(16)}`;
}

function randomToken(bytes = 32): string {
  return base64url(randomBytes(bytes));
}

function randomBytes(bytes: number): Uint8Array {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  return data;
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

function base64urlDecode(input: string): Uint8Array {
  const padded = input.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(input.length / 4) * 4, "=");
  const binary = atob(padded);
  const output = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) output[index] = binary.charCodeAt(index);
  return output;
}
