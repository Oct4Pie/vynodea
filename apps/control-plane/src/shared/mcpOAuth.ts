// SPDX-License-Identifier: Apache-2.0
import { calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK, SignJWT, type JWK } from "jose";
import { controlPlaneBrowserPaths, DEFAULT_AI_SCOPES, oauthPaths } from "@vynodea/shared";
import { z } from "zod/v4";
import { supportsGitHubAuth, supportsPasswordAuth } from "./auth.js";
import { HttpError, badRequest } from "./controlPlane.js";
import type { ControlPlaneAuthService } from "./auth.js";
import type { AuthRepository, McpOAuthRepository, RuntimeRepository } from "./repository.js";
import type { AuthenticatedUser, ControlPlaneRuntimeConfig, McpOAuthAuthorizationCode, McpOAuthClient, McpOAuthRefreshToken, RuntimeRegistration } from "./types.js";

interface SigningMaterial {
  privateKey: CryptoKey;
  publicJwk: JWK;
  kid: string;
}

interface ValidatedAuthorizationRequest {
  client: McpOAuthClient;
  runtime: RuntimeRegistration;
  clientId: string;
  redirectUri: string;
  resource: string;
  scope: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  state?: string;
}

type TokenGrant = Pick<McpOAuthAuthorizationCode | McpOAuthRefreshToken, "clientId" | "userId" | "runtimeId" | "resource" | "scope">;

const dynamicClientRegistrationSchema = z.object({
  redirect_uris: z.array(z.string().max(2048)).min(1).max(10),
  client_name: z.string().max(200).optional()
});

const redirectUrisJsonSchema = z.array(z.string());

const jwkSchema: z.ZodType<JWK> = z.object({
  kty: z.string(),
  kid: z.string().optional(),
  alg: z.string().optional(),
  use: z.string().optional(),
  key_ops: z.array(z.string()).optional(),
  ext: z.boolean().optional(),
  crv: z.string().optional(),
  x: z.string().optional(),
  y: z.string().optional(),
  n: z.string().optional(),
  e: z.string().optional(),
  d: z.string().optional(),
  p: z.string().optional(),
  q: z.string().optional(),
  dp: z.string().optional(),
  dq: z.string().optional(),
  qi: z.string().optional()
});

const privateJwkFields: Array<keyof JWK> = ["d", "p", "q", "dp", "dq", "qi"];

export class ControlPlaneMcpOAuthService {
  private signingMaterial?: Promise<SigningMaterial>;

  constructor(
    private readonly config: ControlPlaneRuntimeConfig,
    private readonly auth: ControlPlaneAuthService,
    private readonly repository: RuntimeRepository & McpOAuthRepository & Pick<AuthRepository, "findUserById">
  ) {}

  authorizationServerMetadata() {
    return {
      issuer: this.config.mcpOAuth.issuer,
      authorization_endpoint: `${this.config.mcpOAuth.issuer}${oauthPaths.authorize}`,
      token_endpoint: `${this.config.mcpOAuth.issuer}${oauthPaths.token}`,
      registration_endpoint: `${this.config.mcpOAuth.issuer}${oauthPaths.register}`,
      jwks_uri: `${this.config.mcpOAuth.issuer}${oauthPaths.jwks}`,
      revocation_endpoint: `${this.config.mcpOAuth.issuer}${oauthPaths.revoke}`,
      code_challenge_methods_supported: ["S256"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      response_types_supported: ["code"],
      scopes_supported: ["openid", "offline_access", "profile", ...DEFAULT_AI_SCOPES],
      token_endpoint_auth_methods_supported: ["none"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"]
    };
  }

  async jwks() {
    const material = await this.signing();
    return { keys: [material.publicJwk] };
  }

  async register(request: Request): Promise<Response> {
    const body = await jsonBody(request, dynamicClientRegistrationSchema, "Dynamic client registration requires a JSON body.");
    const redirectUris = body.redirect_uris;
    for (const uri of redirectUris) validateRedirectUri(uri);
    const now = Math.floor(Date.now() / 1000);
    const clientId = randomId("client");
    await this.repository.createMcpOAuthClient({
      id: randomId("mcp_client"),
      clientId,
        clientName: body.client_name?.trim() ? body.client_name.trim().slice(0, 120) : "MCP client",
      redirectUrisJson: JSON.stringify(redirectUris),
      createdAt: new Date(now * 1000).toISOString()
    });
    return json(
      {
        client_id: clientId,
        client_id_issued_at: now,
        client_name: body.client_name ?? "MCP client",
        redirect_uris: redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none"
      },
      201
    );
  }

  async authorize(request: Request): Promise<Response> {
    const user = await this.requireInteractiveUser(request);
    const url = new URL(request.url);
    const authorization = await this.validateAuthorizationRequest(user, url.searchParams);
    return html(renderConsentPage(user, authorization));
  }

  async approve(request: Request): Promise<Response> {
    const user = await this.requireInteractiveUser(request);
    const form = await request.formData();
    const authorization = await this.validateAuthorizationRequest(user, authorizationParamsFromForm(form));
    const decision = stringForm(form, "decision");
    if (decision !== "approve") return authorizationErrorRedirect(authorization.redirectUri, authorization.state, "access_denied");
    return this.issueAuthorizationRedirect(user, authorization);
  }

  private async issueAuthorizationRedirect(user: AuthenticatedUser, authorization: ValidatedAuthorizationRequest): Promise<Response> {
    const code = randomToken();
    const now = new Date();
    const authCode: McpOAuthAuthorizationCode = {
      codeHash: await sha256(code),
      clientId: authorization.clientId,
      userId: user.id,
      runtimeId: authorization.runtime.id,
      resource: authorization.resource,
      redirectUri: authorization.redirectUri,
      scope: authorization.scope,
      codeChallenge: authorization.codeChallenge,
      codeChallengeMethod: authorization.codeChallengeMethod,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 10 * 60_000).toISOString()
    };
    await this.repository.createMcpOAuthAuthorizationCode(authCode);
    const redirect = new URL(authorization.redirectUri);
    redirect.searchParams.set("code", code);
    if (authorization.state) redirect.searchParams.set("state", authorization.state);
    return Response.redirect(redirect.href, 302);
  }

  async token(request: Request): Promise<Response> {
    const form = await request.formData();
    const grantType = stringForm(form, "grant_type");
    if (grantType === "authorization_code") return this.exchangeAuthorizationCode(form);
    if (grantType === "refresh_token") return this.exchangeRefreshToken(form);
    throw badRequest("Unsupported grant_type.");
  }

  async revoke(request: Request): Promise<Response> {
    const form = await request.formData();
    const token = stringForm(form, "token");
    if (token) {
      const record = await this.repository.findMcpOAuthRefreshTokenByHash(await sha256(token));
      if (record) await this.repository.revokeMcpOAuthRefreshTokenFamily(record.familyId, new Date().toISOString());
    }
    return json({ ok: true });
  }

  async listClientsForUser(userId: string): Promise<Array<{ clientId: string; clientName: string; createdAt: string }>> {
    const now = new Date().toISOString();
    const clients = await this.repository.listMcpOAuthClientsForUser(userId, now);
    return clients.map(c => ({ clientId: c.clientId, clientName: c.clientName, createdAt: c.createdAt }));
  }

  async revokeClientForUser(userId: string, clientId: string): Promise<void> {
    const now = new Date().toISOString();
    const clients = await this.repository.listMcpOAuthClientsForUser(userId, now);
    if (!clients.some((client) => client.clientId === clientId)) throw new HttpError(404, "OAuth client not found.");
    await this.repository.revokeMcpOAuthRefreshTokensForClient(clientId, userId, now);
  }

  private async exchangeAuthorizationCode(form: FormData): Promise<Response> {
    const clientId = requiredForm(form, "client_id");
    const code = requiredForm(form, "code");
    const redirectUri = requiredForm(form, "redirect_uri");
    const verifier = requiredForm(form, "code_verifier");
    const authCode = await this.repository.consumeMcpOAuthAuthorizationCode(await sha256(code), new Date().toISOString());
    if (!authCode || authCode.clientId !== clientId || authCode.redirectUri !== redirectUri) throw badRequest("Authorization code is invalid or expired.");
    if ((await pkceChallenge(verifier)) !== authCode.codeChallenge) throw badRequest("PKCE verification failed.");
    await this.assertGrantRuntime(authCode);
    const refreshToken = await this.createRefreshToken(authCode, randomId("rtf"));
    return this.tokenResponse(authCode, refreshToken);
  }

  private async exchangeRefreshToken(form: FormData): Promise<Response> {
    const clientId = requiredForm(form, "client_id");
    const presented = requiredForm(form, "refresh_token");
    const now = new Date().toISOString();
    const token = await this.repository.findMcpOAuthRefreshTokenByHash(await sha256(presented));
    if (!token || token.clientId !== clientId) throw invalidRefreshToken();
    if (token.revokedAt) {
      await this.repository.revokeMcpOAuthRefreshTokenFamily(token.familyId, now);
      throw invalidRefreshToken();
    }
    if (token.expiresAt <= now) throw invalidRefreshToken();
    await this.assertGrantRuntime(token);
    // Store the new token first so a concurrent replay revokes it with the family.
    const refreshToken = await this.createRefreshToken(token, token.familyId);
    if (!(await this.repository.rotateMcpOAuthRefreshToken(token.tokenHash, now))) {
      await this.repository.revokeMcpOAuthRefreshTokenFamily(token.familyId, now);
      throw invalidRefreshToken();
    }
    return this.tokenResponse(token, refreshToken);
  }

  private async assertGrantRuntime(grant: Pick<McpOAuthRefreshToken, "userId" | "runtimeId" | "resource">): Promise<void> {
    const runtime = await this.repository.findRuntimeForUser(grant.userId, grant.runtimeId);
    if (!runtime || runtime.id !== grant.runtimeId || runtime.status === "revoked" || `${runtime.publicUrl}/mcp` !== grant.resource) {
      throw badRequest("The runtime for this grant is no longer available.");
    }
    const user = await this.repository.findUserById(grant.userId);
    if (user?.suspendedAt) throw badRequest("This account is suspended.");
  }

  private async createRefreshToken(grant: TokenGrant, familyId: string): Promise<string> {
    const refreshToken = randomToken();
    const now = new Date();
    await this.repository.createMcpOAuthRefreshToken({
      tokenHash: await sha256(refreshToken),
      clientId: grant.clientId,
      userId: grant.userId,
      runtimeId: grant.runtimeId,
      resource: grant.resource,
      scope: grant.scope,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.config.mcpOAuth.refreshTokenTtlSeconds * 1000).toISOString(),
      revokedAt: null,
      familyId
    });
    return refreshToken;
  }

  private async tokenResponse(grant: TokenGrant, refreshToken: string): Promise<Response> {
    return json({
      access_token: await this.signAccessToken(grant),
      token_type: "Bearer",
      expires_in: this.config.mcpOAuth.accessTokenTtlSeconds,
      refresh_token: refreshToken,
      scope: grant.scope
    });
  }

  private async signAccessToken(input: TokenGrant): Promise<string> {
    const material = await this.signing();
    return new SignJWT({
      client_id: input.clientId,
      runtime_id: input.runtimeId,
      resource: input.resource,
      scope: input.scope
    })
      .setProtectedHeader({ alg: "RS256", kid: material.kid })
      .setIssuer(this.config.mcpOAuth.issuer)
      .setSubject(input.userId)
      .setAudience(input.resource)
      .setIssuedAt()
      .setExpirationTime(`${this.config.mcpOAuth.accessTokenTtlSeconds}s`)
      .sign(material.privateKey);
  }

  private async authorizedRuntime(user: AuthenticatedUser, resource: string): Promise<RuntimeRegistration> {
    const runtime = await this.repository.findRuntimeByResourceForUser(user.id, resource);
    if (runtime) return runtime;
    throw new HttpError(403, "You do not have access to this MCP runtime resource.");
  }

  private async validateAuthorizationRequest(user: AuthenticatedUser, params: URLSearchParams): Promise<ValidatedAuthorizationRequest> {
    const clientId = requiredParam(params, "client_id");
    const redirectUri = requiredParam(params, "redirect_uri");
    const responseType = requiredParam(params, "response_type");
    const resource = requiredParam(params, "resource");
    const codeChallenge = requiredParam(params, "code_challenge");
    const codeChallengeMethod = params.get("code_challenge_method") ?? "plain";
    if (responseType !== "code") throw badRequest("Only response_type=code is supported.");
    if (codeChallengeMethod !== "S256") throw badRequest("PKCE S256 is required.");
    const client = await this.repository.findMcpOAuthClient(clientId);
    if (!client) throw badRequest("Unknown OAuth client.");
    const redirectUris = redirectUrisJsonSchema.parse(JSON.parse(client.redirectUrisJson));
    if (!redirectUris.includes(redirectUri)) throw badRequest("redirect_uri is not registered for this client.");
    const runtime = await this.authorizedRuntime(user, resource);
    return {
      client,
      runtime,
      clientId,
      redirectUri,
      resource,
      scope: normalizeScope(params.get("scope")),
      codeChallenge,
      codeChallengeMethod,
      state: params.get("state") ?? undefined
    };
  }

  private async requireInteractiveUser(request: Request): Promise<AuthenticatedUser> {
    const session = await this.auth.authenticate(request);
    if (session) return session.user;
    const returnTo = new URL(request.url).pathname + new URL(request.url).search;
    if (supportsGitHubAuth(this.config.auth.mode) && Boolean(this.config.auth.githubClientId) && !supportsPasswordAuth(this.config.auth.mode)) {
      throw new RedirectError(`${controlPlaneBrowserPaths.githubLoginStart}?returnTo=${encodeURIComponent(returnTo)}`);
    }
    throw new RedirectError(`/?returnTo=${encodeURIComponent(returnTo)}`);
  }

  private signing(): Promise<SigningMaterial> {
    this.signingMaterial ??= loadSigningMaterial(this.config);
    return this.signingMaterial;
  }
}

export class RedirectError extends Error {
  constructor(readonly location: string) {
    super(`Redirect to ${location}`);
  }
}

async function loadSigningMaterial(config: ControlPlaneRuntimeConfig): Promise<SigningMaterial> {
  if (!config.mcpOAuth.privateJwk && config.cloudflare.mode === "live") {
    throw new HttpError(500, "CENTRAL_OAUTH_PRIVATE_JWK is required for central OAuth signing.");
  }
  const jwk = config.mcpOAuth.privateJwk ? jwkSchema.parse(JSON.parse(config.mcpOAuth.privateJwk)) : await generatedPrivateJwk();
  jwk.alg ??= "RS256";
  jwk.use ??= "sig";
  const publicKey = publicJwk(jwk);
  jwk.kid = await stableKeyId(publicKey, jwk.kid);
  publicKey.kid = jwk.kid;
  publicKey.alg = jwk.alg;
  publicKey.use = jwk.use;
  const privateKey = await importJWK(jwk, "RS256");
  if (!(privateKey instanceof CryptoKey)) throw new HttpError(500, "MCP OAuth signing key must import as a CryptoKey.");
  return {
    privateKey,
    publicJwk: publicKey,
    kid: String(jwk.kid)
  };
}

async function stableKeyId(jwk: JWK, existingKid: unknown): Promise<string> {
  if (typeof existingKid === "string" && existingKid.trim()) return existingKid;
  return `jwk_${await calculateJwkThumbprint(jwk)}`;
}

async function generatedPrivateJwk(): Promise<JWK> {
  const { privateKey } = await generateKeyPair("RS256", { extractable: true });
  return exportJWK(privateKey);
}

function publicJwk(jwk: JWK): JWK {
  const out = { ...jwk };
  for (const key of privateJwkFields) delete out[key];
  return out;
}

function normalizeScope(input: string | null): string {
  const allowed = new Set(["openid", "offline_access", "profile", ...DEFAULT_AI_SCOPES]);
  const requested = (input ? input.split(/\s+/) : DEFAULT_AI_SCOPES).filter(Boolean);
  const denied = requested.find((scope) => !allowed.has(scope));
  if (denied) throw badRequest(`Unsupported scope: ${denied}`);
  return requested.join(" ");
}

function validateRedirectUri(input: string): void {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw badRequest("redirect_uris must be absolute URLs.");
  }
  if (url.hash || url.username || url.password) throw badRequest("redirect_uris must not contain fragments or credentials.");
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol === "https:") return;
  if (url.protocol === "http:" && loopback) return;
  throw badRequest("redirect_uris must use https, or http on a loopback host.");
}

function authorizationParamsFromForm(form: FormData): URLSearchParams {
  const params = new URLSearchParams();
  for (const name of ["response_type", "client_id", "redirect_uri", "resource", "scope", "code_challenge", "code_challenge_method", "state"]) {
    const value = stringForm(form, name);
    if (value) params.set(name, value);
  }
  return params;
}

function authorizationErrorRedirect(redirectUri: string, state: string | undefined, error: string): Response {
  const redirect = new URL(redirectUri);
  redirect.searchParams.set("error", error);
  if (state) redirect.searchParams.set("state", state);
  return Response.redirect(redirect.href, 302);
}

function renderConsentPage(user: AuthenticatedUser, authorization: ValidatedAuthorizationRequest): string {
  const redirect = new URL(authorization.redirectUri);
  const resource = new URL(authorization.resource);
  const scopes = authorization.scope.split(/\s+/u).filter(Boolean);
  const scopePreview = scopes.slice(0, 12);
  const remainingScopes = Math.max(0, scopes.length - scopePreview.length);
  const hiddenInputs = [
    ["response_type", "code"],
    ["client_id", authorization.clientId],
    ["redirect_uri", authorization.redirectUri],
    ["resource", authorization.resource],
    ["scope", authorization.scope],
    ["code_challenge", authorization.codeChallenge],
    ["code_challenge_method", authorization.codeChallengeMethod],
    ["state", authorization.state ?? ""]
  ]
    .filter(([, value]) => value)
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Authorize MCP Client · Vynodea</title>
  <style>
    :root { color-scheme: light; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #17201c; background: #f7f8f5; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 32px 16px; }
    main { width: min(720px, 100%); }
    .eyebrow { margin: 0 0 8px; color: #5a6b61; font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: .08em; }
    .panel { background: #ffffff; border: 1px solid #dce3dd; border-radius: 8px; padding: 28px; box-shadow: 0 18px 60px rgba(31, 43, 36, .10); }
    h1 { margin: 0; font-size: 30px; line-height: 1.15; letter-spacing: 0; }
    p { color: #4c5c53; line-height: 1.55; }
    dl { display: grid; grid-template-columns: 150px 1fr; gap: 12px 18px; margin: 24px 0; padding: 18px; border: 1px solid #e4e9e5; border-radius: 8px; background: #fbfcfa; }
    dt { color: #637269; font-size: 13px; font-weight: 700; }
    dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
    .scopes { display: flex; flex-wrap: wrap; gap: 8px; margin: 18px 0 24px; }
    .scope { border: 1px solid #dbe4dc; border-radius: 999px; padding: 6px 10px; background: #f4f7f4; font-size: 13px; color: #25342c; }
    form { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 24px; }
    button, a.button { border: 0; border-radius: 6px; padding: 11px 16px; font: inherit; font-weight: 700; cursor: pointer; text-decoration: none; }
    button[name="decision"][value="approve"] { background: #193f2b; color: #ffffff; }
    button[name="decision"][value="cancel"] { background: #e7ece8; color: #213027; }
    .meta { font-size: 13px; color: #637269; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace; font-size: .95em; }
    @media (max-width: 620px) { .panel { padding: 22px; } dl { grid-template-columns: 1fr; } h1 { font-size: 25px; } form { flex-direction: column; } button { width: 100%; } }
  </style>
</head>
<body>
  <main>
    <section class="panel">
      <p class="eyebrow">Vynodea Remote</p>
      <h1>Authorize ${escapeHtml(authorization.client.clientName)}</h1>
      <p>${escapeHtml(authorization.client.clientName)} is asking to connect to your Vynodea MCP runtime.</p>
      <dl>
        <dt>Signed in as</dt>
        <dd>${escapeHtml(user.email ?? user.name)}</dd>
        <dt>Runtime</dt>
        <dd><code>${escapeHtml(authorization.runtime.publicUrl)}</code></dd>
        <dt>Client callback</dt>
        <dd><code>${escapeHtml(redirect.hostname)}</code></dd>
        <dt>Resource</dt>
        <dd><code>${escapeHtml(resource.hostname + resource.pathname)}</code></dd>
      </dl>
      <p class="meta">Requested access</p>
      <div class="scopes">
        ${scopePreview.map((scope) => `<span class="scope">${escapeHtml(scope)}</span>`).join("")}
        ${remainingScopes ? `<span class="scope">+${remainingScopes} more</span>` : ""}
      </div>
      <form method="post" action="${escapeHtml(oauthPaths.authorize)}">
        ${hiddenInputs}
        <button type="submit" name="decision" value="approve">Approve</button>
        <button type="submit" name="decision" value="cancel">Cancel</button>
      </form>
      <p class="meta">You will return to <code>${escapeHtml(redirect.hostname)}</code> after approving.</p>
    </section>
  </main>
</body>
</html>`;
}

async function jsonBody<T>(request: Request, schema: z.ZodType<T>, emptyBodyMessage: string): Promise<T> {
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    throw badRequest(emptyBodyMessage);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw badRequest(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join(", "));
  return parsed.data;
}

function invalidRefreshToken(): HttpError {
  return badRequest("Refresh token is invalid or expired.");
}

function requiredParam(params: URLSearchParams, name: string): string {
  const value = params.get(name);
  if (!value) throw badRequest(`${name} is required.`);
  return value;
}

function requiredForm(form: FormData, name: string): string {
  const value = stringForm(form, name);
  if (!value) throw badRequest(`${name} is required.`);
  return value;
}

function stringForm(form: FormData, name: string): string | undefined {
  const value = form.get(name);
  return typeof value === "string" && value ? value : undefined;
}

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

async function sha256(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function randomId(prefix: string): string {
  return `${prefix}_${randomToken(16)}`;
}

function randomToken(bytes = 32): string {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  return base64url(data);
}

function base64url(data: Uint8Array): string {
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer"
    }
  });
}

function escapeHtml(input: string): string {
  return input.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
