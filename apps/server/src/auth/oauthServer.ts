// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createLocalJWKSet, createRemoteJWKSet, exportJWK, generateKeyPair, jwtVerify } from "jose";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { RuntimeConfig } from "../config.js";
import { DEFAULT_AI_SCOPES } from "../policy/scopes.js";

type DatabaseSyncConstructor = typeof import("node:sqlite").DatabaseSync;

export interface OAuthRuntime {
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  protectedResourceMetadata(): Record<string, unknown>;
  authorizationServerMetadata(): Record<string, unknown>;
  verifyBearer(token: string): Promise<{ clientId?: string; scopes: string[]; subject?: string }>;
}

export async function createOAuthRuntime(config: RuntimeConfig): Promise<OAuthRuntime> {
  if (config.oauthMode === "central") {
    return createCentralOAuthRuntime(config);
  }
  return createLocalOAuthRuntime(config);
}

async function createCentralOAuthRuntime(config: RuntimeConfig): Promise<OAuthRuntime> {
  const jwks = createRemoteJWKSet(new URL(config.oauthJwksUri));
  return {
    async handle(req, res) {
      const url = new URL(req.url ?? "/", config.publicUrl);
      const target = new URL(url.pathname + url.search, config.oauthIssuer);
      res.writeHead(307, { location: target.href });
      res.end();
    },
    protectedResourceMetadata() {
      return {
        resource: config.mcpResource,
        authorization_servers: [config.oauthIssuer],
        scopes_supported: DEFAULT_AI_SCOPES,
        bearer_methods_supported: ["header"],
        resource_name: "Vynodea"
      };
    },
    authorizationServerMetadata() {
      return {
        issuer: config.oauthIssuer,
        authorization_endpoint: `${config.oauthIssuer}/oauth/authorize`,
        token_endpoint: `${config.oauthIssuer}/oauth/token`,
        registration_endpoint: `${config.oauthIssuer}/oauth/register`,
        jwks_uri: config.oauthJwksUri,
        revocation_endpoint: `${config.oauthIssuer}/oauth/revoke`,
        code_challenge_methods_supported: ["S256"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        response_types_supported: ["code"],
        scopes_supported: ["openid", "offline_access", ...DEFAULT_AI_SCOPES, "profile"],
        token_endpoint_auth_methods_supported: ["none"]
      };
    },
    async verifyBearer(token: string) {
      const { payload } = await jwtVerify(token, jwks, {
        issuer: config.oauthIssuer,
        audience: config.mcpResource
      });
      const scope = typeof payload.scope === "string" ? payload.scope : "";
      return {
        clientId: typeof payload.client_id === "string" ? payload.client_id : undefined,
        scopes: scope.split(" ").filter(Boolean),
        subject: typeof payload.sub === "string" ? payload.sub : undefined
      };
    }
  };
}

async function createLocalOAuthRuntime(config: RuntimeConfig): Promise<OAuthRuntime> {
  const { default: Provider } = (await import("oidc-provider")) as { default: any };
  const { DatabaseSync } = await import("node:sqlite");
  const jwks = await loadOrCreateJwks(config.dataDir);
  if (!process.env.VYNODEA_OAUTH_COOKIE_KEY) {
    console.warn("[security] VYNODEA_OAUTH_COOKIE_KEY is not set — using insecure default. Set a random key for production.");
  }
  const provider = new Provider(config.oauthIssuer, {
    proxy: true,
    jwks,
    adapter: createSqliteOidcAdapter(config.dbPath, DatabaseSync),
    routes: {
      authorization: "/oauth/authorize",
      token: "/oauth/token",
      jwks: "/oauth/jwks",
      registration: "/oauth/register",
      introspection: "/oauth/introspect",
      revocation: "/oauth/revoke",
      userinfo: "/oauth/me"
    },
    clientDefaults: {
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none"
    },
    features: {
      devInteractions: { enabled: false },
      registration: {
        enabled: true,
        initialAccessToken: false,
        issueRegistrationAccessToken: false
      },
      introspection: { enabled: true },
      revocation: { enabled: true },
      resourceIndicators: {
        enabled: true,
        defaultResource: async () => config.mcpResource,
        useGrantedResource: async () => true,
        getResourceServerInfo: async (_ctx: unknown, resource: string) => {
          if (resource !== config.mcpResource) return undefined;
          return {
            scope: DEFAULT_AI_SCOPES.join(" "),
            audience: config.mcpResource,
            accessTokenTTL: 60 * 60,
            accessTokenFormat: "jwt",
            jwt: {
              sign: { alg: "RS256" }
            }
          };
        }
      }
    },
    pkce: {
      methods: ["S256"],
      required: () => true
    },
    scopes: ["openid", "offline_access", ...DEFAULT_AI_SCOPES],
    ttl: {
      AccessToken: 60 * 60,
      AuthorizationCode: 10 * 60,
      Grant: 7 * 24 * 60 * 60,
      IdToken: 10 * 60,
      Interaction: 10 * 60,
      RefreshToken: 7 * 24 * 60 * 60,
      Session: 24 * 60 * 60
    },
    findAccount: async (_ctx: unknown, sub: string) => ({
      accountId: sub,
      async claims() {
        return { sub, name: sub };
      }
    }),
    interactions: {
      url: (_ctx: unknown, interaction: { uid: string }) => `/interaction/${interaction.uid}`
    },
    cookies: {
      keys: [process.env.VYNODEA_OAUTH_COOKIE_KEY ?? "vynodea-local-cookie-key-change-me"]
    },
    claims: {
      openid: ["sub"],
      profile: ["name"]
    }
  });

  const callback = provider.callback();
  const localJwks = createLocalJWKSet(toPublicJwks(jwks));

  return {
    async handle(req, res) {
      if (isInteractionRequest(req)) {
        await handleInteraction({ provider, config, req, res });
        return;
      }
      await callback(req, res);
    },
    protectedResourceMetadata() {
      return {
        resource: config.mcpResource,
        authorization_servers: [config.oauthIssuer],
        scopes_supported: DEFAULT_AI_SCOPES,
        bearer_methods_supported: ["header"],
        resource_name: "Vynodea"
      };
    },
    authorizationServerMetadata() {
      return {
        issuer: config.oauthIssuer,
        authorization_endpoint: `${config.publicUrl}/oauth/authorize`,
        token_endpoint: `${config.publicUrl}/oauth/token`,
        registration_endpoint: `${config.publicUrl}/oauth/register`,
        jwks_uri: `${config.publicUrl}/oauth/jwks`,
        userinfo_endpoint: `${config.publicUrl}/oauth/me`,
        introspection_endpoint: `${config.publicUrl}/oauth/introspect`,
        revocation_endpoint: `${config.publicUrl}/oauth/revoke`,
        end_session_endpoint: `${config.publicUrl}/session/end`,
        pushed_authorization_request_endpoint: `${config.publicUrl}/request`,
        authorization_response_iss_parameter_supported: true,
        code_challenge_methods_supported: ["S256"],
        grant_types_supported: ["implicit", "authorization_code", "refresh_token"],
        response_modes_supported: ["form_post", "fragment", "query"],
        response_types_supported: ["code id_token", "code", "id_token", "none"],
        scopes_supported: ["openid", "offline_access", ...DEFAULT_AI_SCOPES, "profile"],
        subject_types_supported: ["public"],
        token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_jwt", "client_secret_post", "private_key_jwt", "none"],
        token_endpoint_auth_signing_alg_values_supported: ["HS256", "RS256", "PS256", "ES256", "Ed25519", "EdDSA"],
        id_token_signing_alg_values_supported: ["RS256"],
        claims_supported: ["sub", "name", "sid", "auth_time", "iss"],
        claim_types_supported: ["normal"],
        claims_parameter_supported: false,
        request_uri_parameter_supported: false,
        dpop_signing_alg_values_supported: ["ES256", "Ed25519", "EdDSA"]
      };
    },
    async verifyBearer(token: string) {
      const { payload } = await jwtVerify(token, localJwks, {
        issuer: config.oauthIssuer,
        audience: config.mcpResource
      });
      const scope = typeof payload.scope === "string" ? payload.scope : "";
      return {
        clientId: typeof payload.client_id === "string" ? payload.client_id : undefined,
        scopes: scope.split(" ").filter(Boolean),
        subject: typeof payload.sub === "string" ? payload.sub : undefined
      };
    }
  };
}

function toPublicJwks(jwks: { keys: Array<Record<string, unknown>> }): { keys: Array<Record<string, unknown>> } {
  return {
    keys: jwks.keys.map((key) => {
      const publicKey = { ...key };
      delete (publicKey as { d?: unknown }).d;
      delete (publicKey as { p?: unknown }).p;
      delete (publicKey as { q?: unknown }).q;
      delete (publicKey as { dp?: unknown }).dp;
      delete (publicKey as { dq?: unknown }).dq;
      delete (publicKey as { qi?: unknown }).qi;
      delete (publicKey as { oth?: unknown }).oth;
      return publicKey;
    })
  };
}

async function loadOrCreateJwks(dataDir: string): Promise<{ keys: Array<Record<string, unknown>> }> {
  const authDir = path.join(dataDir, "auth");
  const jwksPath = path.join(authDir, "oauth-jwks.json");
  try {
    return JSON.parse(await fs.readFile(jwksPath, "utf8")) as { keys: Array<Record<string, unknown>> };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  await fs.mkdir(authDir, { recursive: true, mode: 0o700 });
  const { privateKey } = await generateKeyPair("RS256", { extractable: true });
  const key = await exportJWK(privateKey);
  key.kid = randomUUID();
  key.use = "sig";
  key.alg = "RS256";
  const jwks = { keys: [key as Record<string, unknown>] };
  await fs.writeFile(jwksPath, `${JSON.stringify(jwks, null, 2)}\n`, { mode: 0o600 });
  return jwks;
}

function isInteractionRequest(req: IncomingMessage): boolean {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
  return url.pathname.startsWith("/interaction/");
}

async function handleInteraction(input: {
  provider: any;
  config: RuntimeConfig;
  req: IncomingMessage;
  res: ServerResponse;
}): Promise<void> {
  if (input.req.method === "GET") {
    const details = await input.provider.interactionDetails(input.req, input.res);
    const client = await input.provider.Client.find(details.params.client_id);
    sendHtml(input.res, renderInteractionForm({ details, clientName: client?.clientName ?? details.params.client_id, hasBootstrapSecret: Boolean(input.config.oauthBootstrapSecret) }));
    return;
  }

  if (input.req.method !== "POST") {
    sendText(input.res, 405, "Method not allowed");
    return;
  }

  const body = new URLSearchParams(await readBody(input.req));
  const details = await input.provider.interactionDetails(input.req, input.res);
  const promptName = details.prompt?.name;
  if (promptName === "login") {
    const expectedSecret = input.config.oauthBootstrapSecret;
    if (expectedSecret && body.get("bootstrap_secret") !== expectedSecret) {
      sendText(input.res, 403, "Invalid bootstrap secret");
      return;
    }
    await input.provider.interactionFinished(
      input.req,
      input.res,
      { login: { accountId: "owner" } },
      { mergeWithLastSubmission: false }
    );
    return;
  }

  if (promptName === "consent") {
    let grant;
    if (details.grantId) {
      grant = await input.provider.Grant.find(details.grantId);
    } else {
      grant = new input.provider.Grant({
        accountId: details.session.accountId,
        clientId: details.params.client_id
      });
    }
    if (details.prompt.details.missingOIDCScope) {
      grant.addOIDCScope(details.prompt.details.missingOIDCScope.join(" "));
    }
    if (details.prompt.details.missingOIDCClaims) {
      grant.addOIDCClaims(details.prompt.details.missingOIDCClaims);
    }
    if (details.prompt.details.missingResourceScopes) {
      for (const [resource, scopes] of Object.entries(details.prompt.details.missingResourceScopes)) {
        grant.addResourceScope(resource, (scopes as string[]).join(" "));
      }
    }
    await input.provider.interactionFinished(input.req, input.res, { consent: { grantId: await grant.save() } });
    return;
  }

  sendText(input.res, 501, "Unsupported authorization interaction");
}

function renderInteractionForm(input: { details: Record<string, any>; clientName: string; hasBootstrapSecret: boolean }): string {
  const prompt = input.details.prompt?.name;
  if (prompt === "login") {
    return page(
      "Connect client",
      `<p>${escapeHtml(input.clientName)} is requesting access to this runtime.</p>
      <form method="post">
        ${input.hasBootstrapSecret ? '<label>Bootstrap secret <input required type="password" name="bootstrap_secret" autocomplete="current-password"></label>' : ""}
        <button type="submit">Continue</button>
      </form>`
    );
  }
  if (prompt === "consent") {
    const details = input.details.prompt.details ?? {};
    const scopes = [
      ...(details.missingOIDCScope ?? []),
      ...Object.values(details.missingResourceScopes ?? {}).flat()
    ];
    const scopeList = scopes.length ? `<ul>${scopes.map((scope) => `<li>${escapeHtml(String(scope))}</li>`).join("")}</ul>` : "<p>No additional scopes requested.</p>";
    return page(
      "Authorize client",
      `<p>${escapeHtml(input.clientName)} is requesting these permissions.</p>
      ${scopeList}
      <form method="post"><button type="submit">Authorize</button></form>`
    );
  }
  return page("Authorization", "<p>Unsupported authorization interaction.</p>");
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 42rem; margin: 4rem auto; padding: 0 1rem; line-height: 1.5; }
    label { display: grid; gap: 0.35rem; margin: 1rem 0; }
    input { font: inherit; padding: 0.55rem; }
    button { font: inherit; padding: 0.6rem 0.9rem; }
  </style>
</head>
<body>
  <h1>${escapeHtml(title)}</h1>
  ${body}
</body>
</html>`;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 100_000) throw new Error("Request body too large.");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendHtml(res: ServerResponse, body: string): void {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(body);
}

function sendText(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  res.end(body);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

function createSqliteOidcAdapter(dbPath: string, DatabaseSync: DatabaseSyncConstructor) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    create table if not exists oauth_models (
      model text not null,
      id text not null,
      payload_json text not null,
      expires_at integer,
      primary key (model, id)
    );
    create table if not exists oauth_model_indexes (
      kind text not null,
      value text not null,
      model text not null,
      id text not null,
      expires_at integer,
      primary key (kind, value, model, id)
    );
  `);
  const grantable = new Set(["AccessToken", "AuthorizationCode", "RefreshToken", "DeviceCode", "BackchannelAuthenticationRequest"]);

  return class SqliteOidcAdapter {
    constructor(private readonly model: string) {}

    async upsert(id: string, payload: Record<string, any>, expiresIn?: number): Promise<void> {
      const expiresAt = expiresIn ? Math.floor(Date.now() / 1000) + expiresIn : null;
      db.prepare(
        "insert or replace into oauth_models (model, id, payload_json, expires_at) values (?, ?, ?, ?)"
      ).run(this.model, id, JSON.stringify(payload), expiresAt);

      if (this.model === "Session" && payload.uid) {
        upsertIndex("sessionUid", payload.uid, this.model, id, expiresAt);
      }
      if (payload.userCode) {
        upsertIndex("userCode", payload.userCode, this.model, id, expiresAt);
      }
      if (grantable.has(this.model) && payload.grantId) {
        upsertIndex("grant", payload.grantId, this.model, id, expiresAt);
      }
    }

    async find(id: string): Promise<Record<string, any> | undefined> {
      const row = db.prepare("select payload_json, expires_at from oauth_models where model = ? and id = ?").get(this.model, id) as
        | { payload_json: string; expires_at: number | null }
        | undefined;
      if (!row || isExpired(row.expires_at)) return undefined;
      return JSON.parse(row.payload_json) as Record<string, any>;
    }

    async findByUid(uid: string): Promise<Record<string, any> | undefined> {
      return this.findByIndex("sessionUid", uid);
    }

    async findByUserCode(userCode: string): Promise<Record<string, any> | undefined> {
      return this.findByIndex("userCode", userCode);
    }

    async consume(id: string): Promise<void> {
      const payload = await this.find(id);
      if (!payload) return;
      payload.consumed = Math.floor(Date.now() / 1000);
      const row = db.prepare("select expires_at from oauth_models where model = ? and id = ?").get(this.model, id) as { expires_at: number | null };
      db.prepare("update oauth_models set payload_json = ? where model = ? and id = ?").run(JSON.stringify(payload), this.model, id);
      if (row?.expires_at && row.expires_at < Math.floor(Date.now() / 1000)) await this.destroy(id);
    }

    async destroy(id: string): Promise<void> {
      db.prepare("delete from oauth_models where model = ? and id = ?").run(this.model, id);
      db.prepare("delete from oauth_model_indexes where model = ? and id = ?").run(this.model, id);
    }

    async revokeByGrantId(grantId: string): Promise<void> {
      const rows = db.prepare("select model, id from oauth_model_indexes where kind = 'grant' and value = ?").all(grantId) as Array<{
        model: string;
        id: string;
      }>;
      for (const row of rows) {
        db.prepare("delete from oauth_models where model = ? and id = ?").run(row.model, row.id);
      }
      db.prepare("delete from oauth_model_indexes where kind = 'grant' and value = ?").run(grantId);
    }

    private async findByIndex(kind: string, value: string): Promise<Record<string, any> | undefined> {
      const row = db.prepare("select id, expires_at from oauth_model_indexes where kind = ? and value = ? and model = ? limit 1").get(kind, value, this.model) as
        | { id: string; expires_at: number | null }
        | undefined;
      if (!row || isExpired(row.expires_at)) return undefined;
      return this.find(row.id);
    }
  };

  function upsertIndex(kind: string, value: string, model: string, id: string, expiresAt: number | null): void {
    db.prepare(
      "insert or replace into oauth_model_indexes (kind, value, model, id, expires_at) values (?, ?, ?, ?, ?)"
    ).run(kind, value, model, id, expiresAt);
  }
}

function isExpired(expiresAt: number | null): boolean {
  return typeof expiresAt === "number" && expiresAt <= Math.floor(Date.now() / 1000);
}
