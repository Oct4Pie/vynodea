import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify } from "../apps/control-plane/node_modules/jose/dist/webapi/index.js";
import { ControlPlaneService } from "../apps/control-plane/dist/server/controlPlane.js";
import { startControlPlaneServer } from "../apps/control-plane/dist/server/index.js";
import { JsonRuntimeRepository } from "../apps/control-plane/dist/server/stateStore.js";
import { TERMS_VERSION } from "../packages/shared/dist/index.js";
import { createControlPlaneApi } from "../apps/control-plane/dist/shared/api.js";
import { ControlPlaneMcpOAuthService } from "../apps/control-plane/dist/shared/mcpOAuth.js";
import { runtimeRegistrationActiveSlugIndexName } from "../apps/control-plane/dist/shared/schema.js";
import { controlPlaneMigrationSignatures } from "../apps/control-plane/dist/shared/schemaIntrospection.js";
import { D1RuntimeRepository } from "../apps/control-plane/dist/worker/worker/d1Repository.js";
import worker from "../apps/control-plane/dist/worker/worker.js";

test("control plane D1 migration is generated from the Drizzle schema shape", async () => {
  const migrationSql = await readControlPlaneMigrationSql();
  const signatures = controlPlaneMigrationSignatures();
  assert.deepEqual(
    signatures.runtime_registrations.map((column) => column.name),
    [
      "id",
      "user_id",
      "slug",
      "hostname",
      "public_url",
      "target_url",
      "target_updated_at",
      "local_service",
      "status",
      "created_at",
      "updated_at",
      "last_error"
    ]
  );
  assert.match(migrationSql, /DROP COLUMN `connector_token_hash`/);
  assert.match(migrationSql, /DROP COLUMN `tunnel_token`/);
  assert.match(migrationSql, /DROP COLUMN `dns_record_id`/);

  for (const [tableName, expectedSignature] of Object.entries(signatures).filter(([tableName]) => tableName !== "runtime_registrations")) {
    const tableMatch = migrationSql.match(new RegExp(`CREATE TABLE [\`"]${tableName}[\`"]\\s*\\(([\\s\\S]*?)\\);`, "i"));
    assert.ok(tableMatch, `${tableName} migration table is missing`);
    const addedColumns = [...migrationSql.matchAll(new RegExp(`ALTER TABLE [\`"]${tableName}[\`"] ADD (.+);`, "gi"))].map((match) => match[1]);
    const migratedColumns = [...tableMatch[1].split("\n"), ...addedColumns]
      .map((line) => line.trim().replace(/,$/, ""))
      .filter(Boolean)
      .map((line) => {
        const match = line.match(/^[`"]?([a-z0-9_]+)[`"]?\s+(?:text|integer)\b/i);
        assert.ok(match, `unsupported migration column line: ${line}`);
        return {
          name: match[1],
          notNull: /\bNOT NULL\b/i.test(line),
          primary: /\bPRIMARY KEY\b/i.test(line)
        };
      });
    assert.deepEqual(migratedColumns, expectedSignature);
  }
  assert.match(migrationSql, new RegExp(`${runtimeRegistrationActiveSlugIndexName}[\\s\\S]*WHERE[\\s\\S]*status[\\s\\S]*revoked`));
});

test("control plane API redacts unexpected internal errors", async () => {
  const api = createControlPlaneApi({
    service: {
      async summary() {
        throw new Error('Failed query: insert into "github_app_repositories" values (...)\nparams: private-repository-name');
      }
    },
    anonymousUserId: "user_error"
  });

  const response = await api.fetch(new Request("https://vynodea.dev/api/summary"));
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "Internal server error." });
});

test("D1 GitHub repository replacement chunks large installations", async () => {
  const db = new FakeD1({ maxParams: 100 });
  const repository = new D1RuntimeRepository(db);
  const repositories = Array.from({ length: 70 }, (_, index) => ({
    id: `ghrepo_${index}`,
    userId: "user_large",
    connectionId: "ghc_large",
    installationId: "132768439",
    owner: "Oct4Pie",
    repo: `repo-${index}`,
    fullName: `Oct4Pie/repo-${index}`,
    cloneUrl: `https://github.com/Oct4Pie/repo-${index}.git`,
    htmlUrl: `https://github.com/Oct4Pie/repo-${index}`,
    defaultBranch: "main",
    private: index % 2 === 0,
    permissionsJson: JSON.stringify({ contents: "read" }),
    selected: true,
    createdAt: "2026-05-16T03:23:43.465Z",
    updatedAt: "2026-05-16T03:23:43.465Z"
  }));

  await repository.replaceGithubAppRepositoriesForConnection("ghc_large", repositories);

  const listed = await repository.listGithubAppRepositoriesForConnection("ghc_large");
  assert.equal(listed.length, 70);
  assert.equal(listed[0].connectionId, "ghc_large");
  assert.equal(listed[0].private, true);
  assert.ok(db.githubRepositoryInsertParamCounts.length > 1);
  assert.ok(db.githubRepositoryInsertParamCounts.every((count) => count <= 100));
});

test("a setup code is redeemed once even when requests race, and rotating the token voids it", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-control-plane-"));
  const port = await freePort();
  const config = configFor(dataDir, port);
  const service = new ControlPlaneService(config, new JsonRuntimeRepository(config.statePath));
  const handle = await startControlPlaneServer({ config, service });
  const post = (url, body) => fetch(`${handle.url}${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  try {
    const runtime = await (await post("/api/runtimes", { slug: "race" })).json();
    const { code } = await (await post(`/api/runtimes/${runtime.id}/setup-code`)).json();
    const results = await Promise.all(Array.from({ length: 5 }, () => post("/api/local-setup/exchange", { code })));
    assert.deepEqual(results.map((response) => response.status).sort(), [200, 400, 400, 400, 400]);

    const unused = await (await post(`/api/runtimes/${runtime.id}/setup-code`)).json();
    assert.equal((await post(`/api/runtimes/${runtime.id}/rotate-connector-token`)).status, 200);
    assert.equal((await post("/api/local-setup/exchange", { code: unused.code })).status, 400);
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("control plane API provisions runtime slugs and returns connection bundles", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-control-plane-"));
  const port = await freePort();
  const config = configFor(dataDir, port);
  const service = new ControlPlaneService(config, new JsonRuntimeRepository(config.statePath));
  const handle = await startControlPlaneServer({ config, service });
  try {
    const html = await fetch(`${handle.url}/`).then((response) => response.text());
    assert.match(html, /<title>Vynodea<\/title>/);

    const created = await fetch(`${handle.url}/api/runtimes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "User 2738", localService: "http://127.0.0.1:3939" })
    }).then((response) => response.json());
    assert.equal(created.slug, "user-2738");
    assert.equal(created.publicUrl, "https://user-2738-rt.vynodea.dev");
    assert.equal("connectorTokenHash" in created, false);
    assert.equal(created.status, "reserved");

    const summary = await fetch(`${handle.url}/api/summary`).then((response) => response.json());
    assert.equal(summary.runtimes.length, 1);
    assert.deepEqual(summary.routing, {
      defaultMode: "worker-dispatch",
      runtimeWildcard: "*-rt.vynodea.dev",
      runtimeRoute: "*.vynodea.dev/*",
      connectorTarget: "quick-trycloudflare",
      byoCloudflareMode: "optional"
    });

    const bundle = await fetch(`${handle.url}/api/runtimes/${created.id}/connection-bundle`).then((response) => response.json());
    assert.match(bundle.connectorToken, /^vyn_rt_user-2738_/);
    assert.equal(bundle.mcpUrl, "https://user-2738-rt.vynodea.dev/mcp");
    assert.equal(bundle.env.VYNODEA_OAUTH_MODE, "central");
    assert.equal(bundle.env.VYNODEA_OAUTH_ISSUER, config.mcpOAuth.issuer);
    assert.equal(bundle.env.VYNODEA_MCP_RESOURCE, "https://user-2738-rt.vynodea.dev/mcp");
    assert.deepEqual(bundle.vynodeaCommand, ["vynodea", "remote", "connect"]);

    const rejected = await fetch(`${handle.url}/api/connectors/${created.slug}/target`, {
      method: "POST",
      headers: { authorization: "Bearer wrong-token", "content-type": "application/json" },
      body: JSON.stringify({ targetUrl: "https://bold-hall-example.trycloudflare.com" })
    });
    assert.equal(rejected.status, 401);

    const connected = await fetch(`${handle.url}/api/connectors/${created.slug}/target`, {
      method: "POST",
      headers: { authorization: `Bearer ${bundle.connectorToken}`, "content-type": "application/json" },
      body: JSON.stringify({ targetUrl: "https://bold-hall-example.trycloudflare.com" })
    }).then((response) => response.json());
    assert.equal(connected.ok, true);
    assert.equal(connected.runtime.status, "connected");
    assert.equal(connected.targetUrl, "https://bold-hall-example.trycloudflare.com");

    const additiveBundle = await fetch(`${handle.url}/api/runtimes/${created.id}/connection-bundle`).then((response) => response.json());
    assert.notEqual(additiveBundle.connectorToken, bundle.connectorToken);
    const stillConnected = await fetch(`${handle.url}/api/connectors/${created.slug}/target`, {
      method: "POST",
      headers: { authorization: `Bearer ${bundle.connectorToken}`, "content-type": "application/json" },
      body: JSON.stringify({ targetUrl: "https://second-target.trycloudflare.com" })
    });
    assert.equal(stillConnected.status, 200);

    const rotatedBundle = await fetch(`${handle.url}/api/runtimes/${created.id}/rotate-connector-token`, { method: "POST" }).then((response) => response.json());
    assert.match(rotatedBundle.connectorToken, /^vyn_rt_user-2738_/);
    assert.notEqual(rotatedBundle.connectorToken, bundle.connectorToken);
    const revoked = await fetch(`${handle.url}/api/connectors/${created.slug}/target`, {
      method: "POST",
      headers: { authorization: `Bearer ${bundle.connectorToken}`, "content-type": "application/json" },
      body: JSON.stringify({ targetUrl: "https://revoked-target.trycloudflare.com" })
    });
    assert.equal(revoked.status, 401);
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("central MCP OAuth supports DCR, PKCE authorization code exchange, refresh, and signed JWTs", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-control-plane-oauth-"));
  const port = await freePort();
  const config = {
    ...configFor(dataDir, port),
    auth: {
      ...configFor(dataDir, port).auth,
      mode: "mock"
    }
  };
  const handle = await startControlPlaneServer({ config });
  try {
    const metadata = await fetch(`${handle.url}/.well-known/oauth-authorization-server`).then((response) => response.json());
    assert.equal(metadata.issuer, config.mcpOAuth.issuer);
    assert.equal(metadata.registration_endpoint, `${config.mcpOAuth.issuer}/oauth/register`);
    assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);

    const cookie = await fetch(`${handle.url}/api/auth/mock-login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "OAuth User" })
    }).then((response) => {
      assert.equal(response.status, 200);
      const setCookie = response.headers.get("set-cookie");
      assert.ok(setCookie);
      return setCookie;
    });

    const runtime = await fetch(`${handle.url}/api/runtimes`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ slug: "OAuth Runtime", localService: "http://127.0.0.1:3939" })
    }).then(async (response) => {
      if (response.status !== 201) assert.fail(await response.text());
      return response.json();
    });
    const resource = `${runtime.publicUrl}/mcp`;

    const registered = await fetch(`${handle.url}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "OAuth test client",
        redirect_uris: ["http://127.0.0.1:7777/callback"]
      })
    }).then(async (response) => {
      if (response.status !== 201) assert.fail(await response.text());
      return response.json();
    });
    assert.match(registered.client_id, /^client_/);

    const codeVerifier = "this-is-a-long-enough-test-code-verifier";
    const authorizationUrl = new URL(`${handle.url}/oauth/authorize`);
    authorizationUrl.searchParams.set("response_type", "code");
    authorizationUrl.searchParams.set("client_id", registered.client_id);
    authorizationUrl.searchParams.set("redirect_uri", "http://127.0.0.1:7777/callback");
    authorizationUrl.searchParams.set("resource", resource);
    authorizationUrl.searchParams.set("scope", "workspace:read fs:read");
    authorizationUrl.searchParams.set("code_challenge", await pkceChallenge(codeVerifier));
    authorizationUrl.searchParams.set("code_challenge_method", "S256");
    authorizationUrl.searchParams.set("state", "oauth-test-state");

    const authorization = await fetch(authorizationUrl, { headers: { cookie }, redirect: "manual" });
    assert.equal(authorization.status, 200);
    assert.match(authorization.headers.get("content-type"), /text\/html/);
    const consentHtml = await authorization.text();
    assert.match(consentHtml, /Authorize OAuth test client/);
    assert.match(consentHtml, /127\.0\.0\.1/);
    assert.match(consentHtml, /workspace:read/);

    const signedOut = await fetch(authorizationUrl, { redirect: "manual" });
    assert.equal(signedOut.status, 302);
    const signIn = new URL(signedOut.headers.get("location"), handle.url);
    assert.equal(signIn.pathname, "/");
    assert.equal(signIn.searchParams.get("returnTo"), authorizationUrl.pathname + authorizationUrl.search);

    const badClientUrl = new URL(authorizationUrl);
    badClientUrl.searchParams.set("client_id", "client_missing");
    for (const headers of [{}, { cookie }]) {
      const badClient = await fetch(badClientUrl, { headers, redirect: "manual" });
      assert.equal(badClient.status, 400);
      assert.match(badClient.headers.get("content-type"), /text\/html/);
      assert.match(await badClient.text(), /Unknown OAuth client/);
    }

    const otherResource = new URL(authorizationUrl);
    otherResource.searchParams.set("resource", "https://someone-else-rt.vynodea.dev/mcp");
    const forbidden = await fetch(otherResource, { headers: { cookie }, redirect: "manual" });
    assert.equal(forbidden.status, 403);
    assert.match(await forbidden.text(), /different Vynodea account/);

    const denied = await fetch(`${handle.url}/oauth/authorize`, {
      method: "POST",
      headers: { cookie },
      body: new URLSearchParams({
        response_type: "code",
        client_id: registered.client_id,
        redirect_uri: "http://127.0.0.1:7777/callback",
        resource,
        scope: "workspace:read fs:read",
        code_challenge: await pkceChallenge(codeVerifier),
        code_challenge_method: "S256",
        state: "oauth-test-state",
        decision: "cancel"
      }),
      redirect: "manual"
    });
    assert.equal(denied.status, 302);
    const deniedRedirect = new URL(denied.headers.get("location"));
    assert.equal(deniedRedirect.searchParams.get("error"), "access_denied");
    assert.equal(deniedRedirect.searchParams.get("state"), "oauth-test-state");

    const approved = await fetch(`${handle.url}/oauth/authorize`, {
      method: "POST",
      headers: { cookie },
      body: new URLSearchParams({
        response_type: "code",
        client_id: registered.client_id,
        redirect_uri: "http://127.0.0.1:7777/callback",
        resource,
        scope: "workspace:read fs:read",
        code_challenge: await pkceChallenge(codeVerifier),
        code_challenge_method: "S256",
        state: "oauth-test-state",
        decision: "approve"
      }),
      redirect: "manual"
    });
    assert.equal(approved.status, 302);
    const redirect = new URL(approved.headers.get("location"));
    assert.equal(redirect.origin + redirect.pathname, "http://127.0.0.1:7777/callback");
    assert.equal(redirect.searchParams.get("state"), "oauth-test-state");
    const code = redirect.searchParams.get("code");
    assert.ok(code);

    const token = await fetch(`${handle.url}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: registered.client_id,
        redirect_uri: "http://127.0.0.1:7777/callback",
        code,
        code_verifier: codeVerifier
      })
    }).then(async (response) => {
      if (response.status !== 200) assert.fail(await response.text());
      return response.json();
    });
    assert.equal(token.token_type, "Bearer");
    assert.equal(token.scope, "workspace:read fs:read");
    assert.ok(token.access_token);
    assert.ok(token.refresh_token);

    const jwks = await fetch(`${handle.url}/oauth/jwks`).then((response) => response.json());
    const verified = await jwtVerify(token.access_token, createLocalJWKSet(jwks), {
      issuer: config.mcpOAuth.issuer,
      audience: resource
    });
    assert.equal(verified.payload.client_id, registered.client_id);
    assert.equal(verified.payload.resource, resource);
    assert.equal(verified.payload.scope, "workspace:read fs:read");

    const refreshed = await fetch(`${handle.url}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: registered.client_id,
        refresh_token: token.refresh_token
      })
    }).then(async (response) => {
      if (response.status !== 200) assert.fail(await response.text());
      return response.json();
    });
    assert.ok(refreshed.access_token);
    assert.notEqual(refreshed.refresh_token, token.refresh_token);

    const refresh = (refreshToken) =>
      fetch(`${handle.url}/oauth/token`, {
        method: "POST",
        body: new URLSearchParams({ grant_type: "refresh_token", client_id: registered.client_id, refresh_token: refreshToken })
      });
    const next = await refresh(refreshed.refresh_token).then((response) => response.json());
    assert.ok(next.refresh_token);
    assert.equal((await refresh(token.refresh_token)).status, 400, "replaying a rotated refresh token fails");
    assert.equal((await refresh(next.refresh_token)).status, 400, "reuse revokes the newest token in the family");
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("local control plane prunes unused OAuth clients when a new client registers", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-control-plane-prune-"));
  const port = await freePort();
  const config = { ...configFor(dataDir, port), auth: { ...configFor(dataDir, port).auth, mode: "mock" } };
  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  const repository = new JsonRuntimeRepository(config.statePath);
  await repository.createMcpOAuthClient({ id: "c1", clientId: "client_stale", clientName: "stale", redirectUrisJson: "[]", createdAt: old });
  await repository.createMcpOAuthClient({ id: "c2", clientId: "client_in_use", clientName: "in use", redirectUrisJson: "[]", createdAt: old });
  await repository.createMcpOAuthRefreshToken({
    tokenHash: "rt_live",
    clientId: "client_in_use",
    userId: "u",
    runtimeId: "r",
    resource: "res",
    scope: "s",
    createdAt: old,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    revokedAt: null,
    familyId: "f"
  });
  const handle = await startControlPlaneServer({ config });
  try {
    const registered = await fetch(`${handle.url}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "new", redirect_uris: ["http://127.0.0.1/callback"] })
    });
    assert.equal(registered.status, 201);
    const { client_id: clientId } = await registered.json();
    assert.equal(await repository.findMcpOAuthClient("client_stale"), undefined);
    assert.ok(await repository.findMcpOAuthClient("client_in_use"));
    assert.ok(await repository.findMcpOAuthClient(clientId));
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("central MCP OAuth uses stable key ids for production JWK secrets", async () => {
  const { privateKey } = await generateKeyPair("RS256", { extractable: true });
  const privateJwk = await exportJWK(privateKey);
  delete privateJwk.kid;
  const config = {
    ...configFor("/tmp/vynodea-control-plane-oauth-kid", 0),
    mcpOAuth: {
      ...configFor("/tmp/vynodea-control-plane-oauth-kid", 0).mcpOAuth,
      privateJwk: JSON.stringify(privateJwk)
    },
    cloudflare: {
      mode: "live",
      apiBaseUrl: "https://api.cloudflare.com/client/v4"
    }
  };

  const first = await new ControlPlaneMcpOAuthService(config, {}, {}).jwks();
  const second = await new ControlPlaneMcpOAuthService(config, {}, {}).jwks();
  assert.match(first.keys[0].kid, /^jwk_/);
  assert.equal(first.keys[0].kid, second.keys[0].kid);
});

test("central MCP OAuth refuses ephemeral signing keys in production mode", async () => {
  const config = {
    ...configFor("/tmp/vynodea-control-plane-oauth-live", 0),
    cloudflare: {
      mode: "live",
      apiBaseUrl: "https://api.cloudflare.com/client/v4"
    }
  };

  await assert.rejects(() => new ControlPlaneMcpOAuthService(config, {}, {}).jwks(), /CENTRAL_OAUTH_PRIVATE_JWK is required/);
});

test("password auth enforces strong signup passwords and creates sessions", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-control-plane-password-"));
  const port = await freePort();
  const config = {
    ...configFor(dataDir, port),
    auth: {
      ...configFor(dataDir, port).auth,
      mode: "password"
    }
  };
  const handle = await startControlPlaneServer({ config });
  try {
    const weak = await fetch(`${handle.url}/api/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "dev@example.com", password: "password123", name: "Dev" })
    });
    assert.equal(weak.status, 400);
    assert.match(await weak.text(), /at least 15 characters|too easy to guess/);

    const emailPassword = await fetch(`${handle.url}/api/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "emailpass@example.com", password: "emailpass@example.com", name: "Email Pass" })
    });
    assert.equal(emailPassword.status, 400);
    assert.match(await emailPassword.text(), /too easy to guess/);

    const phraseWithEmailPart = await fetch(`${handle.url}/api/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "dev@example.com", password: "dev can use this long passphrase", name: "Dev" })
    });
    assert.equal(phraseWithEmailPart.status, 200);
    await fetch(`${handle.url}/api/auth/logout`, { method: "POST", headers: { cookie: phraseWithEmailPart.headers.get("set-cookie") ?? "" } });

    const signup = await fetch(`${handle.url}/api/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "dev2@example.com", password: "correct horse battery maple", name: "Dev" })
    });
    assert.equal(signup.status, 200);
    const signupCookie = signup.headers.get("set-cookie");
    assert.ok(signupCookie);

    const me = await fetch(`${handle.url}/api/auth/me`, { headers: { cookie: signupCookie } }).then((response) => response.json());
    assert.equal(me.authenticated, true);
    assert.deepEqual(me.authMethods, { password: true, github: false, mock: false });
    assert.equal(me.user.email, "dev2@example.com");

    await fetch(`${handle.url}/api/auth/logout`, { method: "POST", headers: { cookie: signupCookie } });
    const login = await fetch(`${handle.url}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "DEV2@example.com", password: "correct horse battery maple" })
    });
    assert.equal(login.status, 200);
    assert.ok(login.headers.get("set-cookie"));
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("Node control plane runs admin actions against the JSON state store", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-control-plane-admin-"));
  const port = await freePort();
  const base = configFor(dataDir, port);
  const config = { ...base, adminEmails: ["admin@example.com"], auth: { ...base.auth, mode: "password" } };
  const handle = await startControlPlaneServer({ config });
  const post = (url, body, cookie = "") =>
    fetch(`${handle.url}${url}`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body ?? {}) });
  const signup = async (email) => {
    const response = await post("/api/auth/signup", { email, password: "correct horse battery maple" });
    assert.equal(response.status, 200);
    return response.headers.get("set-cookie").split(";")[0];
  };
  try {
    const adminCookie = await signup("admin@example.com");
    const userCookie = await signup("user@example.com");
    const overview = () => fetch(`${handle.url}/api/admin/overview`, { headers: { cookie: adminCookie } });
    assert.equal((await overview()).status, 404, "email not verified yet");

    const state = JSON.parse(await fs.readFile(config.statePath, "utf8"));
    for (const credential of state.passwordCredentials) credential.emailVerifiedAt = credential.createdAt;
    await fs.writeFile(config.statePath, JSON.stringify(state));
    assert.equal((await overview()).status, 200);
    assert.equal((await fetch(`${handle.url}/api/admin/overview`, { headers: { cookie: userCookie } })).status, 404);

    const user = state.users.find((item) => item.email === "user@example.com");
    assert.equal(user.termsVersion, TERMS_VERSION);
    assert.equal((await post(`/api/admin/users/${user.id}/suspend`, { reason: "abuse" }, adminCookie)).status, 200);
    const login = await post("/api/auth/login", { email: "user@example.com", password: "correct horse battery maple" });
    assert.equal(login.status, 403);
    assert.equal((await post("/api/admin/settings", { signupsOpen: false }, adminCookie)).status, 200);
    assert.equal((await post("/api/auth/signup", { email: "late@example.com", password: "correct horse battery maple" })).status, 403);

    const repository = new JsonRuntimeRepository(config.statePath);
    await repository.incrementRuntimeUsage("rt_one", "2026-12-07");
    await repository.incrementRuntimeUsage("rt_one", "2026-12-07");
    const saved = JSON.parse(await fs.readFile(config.statePath, "utf8"));
    assert.deepEqual(saved.runtimeUsage, [{ runtimeId: "rt_one", day: "2026-12-07", requests: 2 }]);
    assert.deepEqual(saved.adminAuditLog.map((entry) => entry.action), ["user.suspend", "settings.update"]);
    assert.ok(saved.users.find((item) => item.id === user.id).suspendedAt);
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("password auth redirects interactive MCP OAuth users back through the dashboard", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-control-plane-password-oauth-"));
  const port = await freePort();
  const config = {
    ...configFor(dataDir, port),
    auth: {
      ...configFor(dataDir, port).auth,
      mode: "password"
    }
  };
  const handle = await startControlPlaneServer({ config });
  try {
    const registered = await fetch(`${handle.url}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Password client", redirect_uris: ["http://127.0.0.1:7777/callback"] })
    }).then((response) => response.json());
    const authorizationUrl = new URL(`${handle.url}/oauth/authorize`);
    authorizationUrl.searchParams.set("response_type", "code");
    authorizationUrl.searchParams.set("client_id", registered.client_id);
    authorizationUrl.searchParams.set("redirect_uri", "http://127.0.0.1:7777/callback");
    authorizationUrl.searchParams.set("resource", "https://alice-rt.vynodea.dev/mcp");
    authorizationUrl.searchParams.set("code_challenge", "challenge");
    authorizationUrl.searchParams.set("code_challenge_method", "S256");

    const response = await fetch(authorizationUrl, { redirect: "manual" });
    assert.equal(response.status, 302);
    const location = new URL(response.headers.get("location"), handle.url);
    assert.equal(location.pathname, "/");
    assert.equal(location.searchParams.get("returnTo"), authorizationUrl.pathname + authorizationUrl.search);
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("combined password and GitHub auth exposes both sign-in methods", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-control-plane-combined-auth-"));
  const port = await freePort();
  const config = {
    ...configFor(dataDir, port),
    auth: {
      ...configFor(dataDir, port).auth,
      mode: "password+github",
      githubClientId: "github-client-id",
      githubClientSecret: "github-client-secret"
    }
  };
  const handle = await startControlPlaneServer({ config });
  try {
    const me = await fetch(`${handle.url}/api/auth/me`).then((response) => response.json());
    assert.equal(me.authenticated, false);
    assert.deepEqual(me.authMethods, { password: true, github: true, mock: false });

    const signup = await fetch(`${handle.url}/api/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "both@example.com", password: "correct horse battery staple", name: "Both" })
    });
    assert.equal(signup.status, 200);

    const githubStart = await fetch(`${handle.url}/api/auth/github/start?returnTo=/dashboard`, { redirect: "manual" });
    assert.equal(githubStart.status, 302);
    const location = new URL(githubStart.headers.get("location"));
    assert.equal(location.origin + location.pathname, "https://github.com/login/oauth/authorize");
    assert.equal(location.searchParams.get("client_id"), "github-client-id");
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("combined auth hides GitHub when OAuth client id is not configured", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-control-plane-combined-auth-no-github-"));
  const port = await freePort();
  const config = {
    ...configFor(dataDir, port),
    auth: {
      ...configFor(dataDir, port).auth,
      mode: "password+github"
    }
  };
  const handle = await startControlPlaneServer({ config });
  try {
    const me = await fetch(`${handle.url}/api/auth/me`).then((response) => response.json());
    assert.equal(me.authenticated, false);
    assert.deepEqual(me.authMethods, { password: true, github: false, mock: false });

    const githubStart = await fetch(`${handle.url}/api/auth/github/start`, { redirect: "manual" });
    assert.equal(githubStart.status, 404);
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("central GitHub App install syncs repositories and serves connector-scoped tokens", async () => {
  const github = await startFakeGithubApi();
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-control-plane-github-"));
  const port = await freePort();
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" }
  });
  const config = {
    ...configFor(dataDir, port),
    auth: {
      ...configFor(dataDir, port).auth,
      mode: "mock"
    },
    githubApp: {
      apiBaseUrl: github.url,
      webBaseUrl: "https://github.example",
      customAppMode: "local-only",
      centralAppId: "12345",
      centralAppSlug: "vynodea"
    }
  };
  config.githubApp.centralAppPrivateKey = privateKey;
  const handle = await startControlPlaneServer({ config });
  try {
    const cookie = await fetch(`${handle.url}/api/auth/mock-login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "GitHub User" })
    }).then((response) => {
      assert.equal(response.status, 200);
      const setCookie = response.headers.get("set-cookie");
      assert.ok(setCookie);
      return setCookie;
    });

    const status = await fetch(`${handle.url}/api/github/status`, { headers: { cookie } }).then((response) => response.json());
    assert.equal(status.central.configured, true);
    assert.equal(status.custom.mode, "local-only");
    assert.equal(status.central.installUrl, `${handle.url}/api/github/install/start?returnTo=%2F`);

    const start = await fetch(`${handle.url}/api/github/install/start?returnTo=/`, { headers: { cookie }, redirect: "manual" });
    assert.equal(start.status, 302);
    const installLocation = new URL(start.headers.get("location"));
    assert.equal(installLocation.origin + installLocation.pathname, "https://github.example/apps/vynodea/installations/new");
    const state = installLocation.searchParams.get("state");
    assert.ok(state);

    const callback = await fetch(`${handle.url}/api/github/install/callback?installation_id=123&setup_action=install&state=${encodeURIComponent(state)}`, {
      headers: { cookie },
      redirect: "manual"
    });
    assert.equal(callback.status, 302);
    assert.equal(new URL(callback.headers.get("location")).searchParams.get("github"), "connected");

    const synced = await fetch(`${handle.url}/api/github/status`, { headers: { cookie } }).then((response) => response.json());
    assert.equal(synced.connections.length, 1);
    assert.equal(synced.connections[0].accountLogin, "octo-org");
    assert.deepEqual(
      synced.repositories.map((repo) => repo.fullName).sort(),
      ["octo-org/repo-private", "octo-org/repo-public"]
    );

    const runtime = await fetch(`${handle.url}/api/runtimes`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ slug: "GitHub Runtime", localService: "http://127.0.0.1:3939" })
    }).then((response) => response.json());
    const bundle = await fetch(`${handle.url}/api/runtimes/${runtime.id}/connection-bundle`, { headers: { cookie } }).then((response) => response.json());
    const connectorRepos = await fetch(`${handle.url}/api/connectors/${runtime.slug}/github/repositories`, {
      headers: { authorization: `Bearer ${bundle.connectorToken}` }
    }).then((response) => response.json());
    assert.equal(connectorRepos.repositories.length, 2);
    const connectorStatus = await fetch(`${handle.url}/api/connectors/${runtime.slug}/github/status`, {
      headers: { authorization: `Bearer ${bundle.connectorToken}` }
    }).then((response) => response.json());
    assert.equal(connectorStatus.state, "linked");
    assert.equal(connectorStatus.installationCount, 1);
    assert.equal(connectorStatus.repositoryCount, 2);
    assert.equal(connectorStatus.canSyncRepositories, true);

    const token = await fetch(`${handle.url}/api/connectors/${runtime.slug}/github/installations/123/access-token`, {
      method: "POST",
      headers: { authorization: `Bearer ${bundle.connectorToken}`, "content-type": "application/json" },
      body: JSON.stringify({ fullName: "octo-org/repo-private", purpose: "pull_request" })
    }).then((response) => response.json());
    assert.equal(token.token, "token-pull-request");

    const pullRequestTokenRequest = github.requests.find((request) => request.body?.permissions?.pull_requests === "write");
    assert.deepEqual(pullRequestTokenRequest.body.repositories, ["repo-private"]);
  } finally {
    await handle.close();
    await github.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("central GitHub App links an existing installation through verified GitHub user access", async () => {
  const github = await startFakeGithubApi();
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-control-plane-github-link-"));
  const port = await freePort();
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" }
  });
  const config = {
    ...configFor(dataDir, port),
    auth: {
      ...configFor(dataDir, port).auth,
      mode: "mock"
    },
    githubApp: {
      apiBaseUrl: github.url,
      webBaseUrl: github.url,
      customAppMode: "local-only",
      centralAppId: "12345",
      centralAppSlug: "vynodea",
      centralAppClientId: "github-app-client",
      centralAppClientSecret: "github-app-secret"
    }
  };
  config.githubApp.centralAppPrivateKey = privateKey;
  const handle = await startControlPlaneServer({ config });
  try {
    const cookie = await fetch(`${handle.url}/api/auth/mock-login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "GitHub Link User" })
    }).then((response) => {
      assert.equal(response.status, 200);
      const setCookie = response.headers.get("set-cookie");
      assert.ok(setCookie);
      return setCookie;
    });

    const status = await fetch(`${handle.url}/api/github/status`, { headers: { cookie } }).then((response) => response.json());
    assert.equal(status.central.userVerificationConfigured, true);
    assert.equal(status.central.linkExistingUrl, `${handle.url}/api/github/link/start?returnTo=%2F`);

    const unlinkedSync = await fetch(`${handle.url}/api/github/installations/123/sync`, {
      method: "POST",
      headers: { cookie }
    });
    assert.equal(unlinkedSync.status, 404);

    const start = await fetch(`${handle.url}/api/github/link/start?returnTo=${encodeURIComponent("/#/github")}`, { headers: { cookie }, redirect: "manual" });
    assert.equal(start.status, 302);
    const authorizeLocation = new URL(start.headers.get("location"));
    assert.equal(authorizeLocation.origin + authorizeLocation.pathname, `${github.url}/login/oauth/authorize`);
    assert.equal(authorizeLocation.searchParams.get("client_id"), "github-app-client");
    const state = authorizeLocation.searchParams.get("state");
    assert.ok(state);

    const callback = await fetch(`${handle.url}/api/github/link/callback?code=link-code&state=${encodeURIComponent(state)}`, {
      headers: { cookie },
      redirect: "manual"
    });
    assert.equal(callback.status, 302);
    assert.equal(new URL(callback.headers.get("location")).searchParams.get("github"), "connected");

    const synced = await fetch(`${handle.url}/api/github/status`, { headers: { cookie } }).then((response) => response.json());
    assert.equal(synced.connections.length, 1);
    assert.equal(synced.connections[0].installationId, "123");
    assert.deepEqual(
      synced.repositories.map((repo) => repo.fullName).sort(),
      ["octo-org/repo-private", "octo-org/repo-public"]
    );

    const tokenExchange = github.requests.find((request) => request.path === "/login/oauth/access_token");
    assert.equal(tokenExchange.body.client_id, "github-app-client");
    assert.equal(tokenExchange.body.client_secret, "github-app-secret");
    const userInstallations = github.requests.find((request) => request.path === "/user/installations");
    assert.equal(userInstallations.authorization, "Bearer user-access-token");
  } finally {
    await handle.close();
    await github.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("control plane reserves multiple hosted slugs without allocating per-runtime Cloudflare tunnels", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-control-plane-slugs-"));
  const port = await freePort();
  const config = configFor(dataDir, port);
  const service = new ControlPlaneService(config, new JsonRuntimeRepository(config.statePath));
  const handle = await startControlPlaneServer({ config, service });
  try {
    const first = await fetch(`${handle.url}/api/runtimes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "first-runtime", localService: "http://127.0.0.1:3939" })
    });
    assert.equal(first.status, 201);

    const second = await fetch(`${handle.url}/api/runtimes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "second-runtime", localService: "http://127.0.0.1:3939" })
    });
    assert.equal(second.status, 201);
    const summary = await fetch(`${handle.url}/api/summary`).then((response) => response.json());
    assert.deepEqual(
      summary.runtimes.map((runtime) => runtime.publicUrl).sort(),
      ["https://first-runtime-rt.vynodea.dev", "https://second-runtime-rt.vynodea.dev"]
    );
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("control plane reports and enforces hosted remote capacity before connector setup", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-control-plane-capacity-"));
  const port = await freePort();
  const config = { ...configFor(dataDir, port), maxRemoteRuntimes: 1 };
  const handle = await startControlPlaneServer({ config });
  try {
    const initial = await fetch(`${handle.url}/api/remote/capacity`).then((response) => response.json());
    assert.equal(initial.available, true);
    assert.equal(initial.active, 0);
    assert.equal(initial.max, 1);

    const first = await fetch(`${handle.url}/api/runtimes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "first-runtime", localService: "http://127.0.0.1:3939" })
    });
    assert.equal(first.status, 201);

    const full = await fetch(`${handle.url}/api/remote/capacity`).then((response) => response.json());
    assert.equal(full.available, false);
    assert.equal(full.active, 1);
    assert.equal(full.reason, "global_limit");
    assert.match(full.message, /Vynodea Remote is at capacity/);

    const reserved = await fetch(`${handle.url}/api/remote/capacity?slug=first-runtime`).then((response) => response.json());
    assert.equal(reserved.available, true);
    assert.equal(reserved.reason, "reserved");

    const second = await fetch(`${handle.url}/api/runtimes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "second-runtime", localService: "http://127.0.0.1:3939" })
    });
    assert.equal(second.status, 429);
    const body = await second.json();
    assert.match(body.error, /Vynodea Remote is at capacity/);
    assert.match(body.error, /vynodea tunnel cloudflare --quick/);
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("the shared MCP URL signs in to the runtime the user picks", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-control-plane-shared-"));
  const port = await freePort();
  const config = { ...configFor(dataDir, port), auth: { ...configFor(dataDir, port).auth, mode: "mock" } };
  const handle = await startControlPlaneServer({ config });
  const shared = "https://mcp.vynodea.dev/mcp";
  const login = (name) =>
    fetch(`${handle.url}/api/auth/mock-login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) }).then((response) => response.headers.get("set-cookie"));
  const addRuntime = (cookie, slug) =>
    fetch(`${handle.url}/api/runtimes`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ slug, localService: "http://127.0.0.1:3939" }) }).then((response) => response.json());
  try {
    const cookie = await login("Shared User");
    const client = await fetch(`${handle.url}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Shared client", redirect_uris: ["http://127.0.0.1:7777/callback"] })
    }).then((response) => response.json());
    const verifier = "this-is-a-long-enough-test-code-verifier";
    const params = {
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "http://127.0.0.1:7777/callback",
      resource: shared,
      scope: "workspace:read",
      code_challenge: await pkceChallenge(verifier),
      code_challenge_method: "S256",
      state: "s1"
    };
    const consent = () => fetch(`${handle.url}/oauth/authorize?${new URLSearchParams(params)}`, { headers: { cookie }, redirect: "manual" });

    const noMachine = await consent();
    assert.equal(noMachine.status, 409);
    assert.match(await noMachine.text(), /vynodea remote connect/);

    const first = await addRuntime(cookie, "shared-one");
    const second = await addRuntime(cookie, "shared-two");
    const page = await consent();
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /shared-one/);
    assert.match(html, /shared-two/);
    assert.match(html, /type="radio" form="consent" name="runtime_id"/);

    const approve = (runtimeId) =>
      fetch(`${handle.url}/oauth/authorize`, { method: "POST", headers: { cookie }, body: new URLSearchParams({ ...params, runtime_id: runtimeId, decision: "approve" }), redirect: "manual" });
    const other = await addRuntime(await login("Someone Else"), "not-yours");
    assert.equal((await approve(other.id)).status, 403);

    const approved = await approve(second.id);
    assert.equal(approved.status, 302);
    const code = new URL(approved.headers.get("location")).searchParams.get("code");
    const token = await fetch(`${handle.url}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "authorization_code", client_id: client.client_id, redirect_uri: params.redirect_uri, code, code_verifier: verifier })
    }).then((response) => response.json());
    const jwks = await fetch(`${handle.url}/oauth/jwks`).then((response) => response.json());
    const { payload } = await jwtVerify(token.access_token, createLocalJWKSet(jwks), { issuer: config.mcpOAuth.issuer, audience: shared });
    assert.equal(payload.runtime_id, second.id);
    assert.notEqual(payload.runtime_id, first.id);

    const refreshed = await fetch(`${handle.url}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: client.client_id, refresh_token: token.refresh_token })
    });
    assert.equal(refreshed.status, 200);
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("the shared MCP host routes each request by its access token", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privateJwk = { ...privateKey.export({ format: "jwk" }), alg: "RS256" };
  const env = { ...createWorkerEnv(), CENTRAL_OAUTH_PRIVATE_JWK: JSON.stringify(privateJwk) };
  const ctx = createExecutionContext();
  const cookie = await mockLogin(env, ctx, "Shared Worker");
  const runtime = await worker
    .fetch(new Request("https://vynodea.dev/api/runtimes", { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ slug: "shared-worker", localService: "http://127.0.0.1:3939" }) }), env, ctx)
    .then((response) => response.json());
  const bundle = await worker
    .fetch(new Request(`https://vynodea.dev/api/runtimes/${runtime.id}/connection-bundle`, { headers: { cookie } }), env, ctx)
    .then((response) => response.json());
  const { SignJWT, importJWK } = await import("../apps/control-plane/node_modules/jose/dist/webapi/index.js");
  const sign = async (claims, key = privateJwk) =>
    new SignJWT({ client_id: "client_x", scope: "workspace:read", ...claims })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer("https://vynodea.dev")
      .setSubject(claims.sub ?? runtime.userId)
      .setAudience("https://mcp.vynodea.dev/mcp")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(await importJWK(key, "RS256"));

  const originalFetch = globalThis.fetch;
  let seenAuthorization;
  globalThis.fetch = async (request, init) => {
    const upstream = new URL(request instanceof Request ? request.url : request);
    const headers = new Headers(request instanceof Request ? request.headers : init?.headers);
    if (upstream.hostname === "shared-target.trycloudflare.com") {
      if (upstream.pathname === "/health") {
        const challenge = headers.get("x-vynodea-connector-challenge");
        return Response.json({ ok: true, challenge, proof: createHmac("sha256", bundle.connectorToken).update(challenge).digest("base64url") });
      }
      seenAuthorization = headers.get("authorization");
      return Response.json({ jsonrpc: "2.0", id: 1, result: { slug: headers.get("x-vynodea-runtime-slug") } });
    }
    return originalFetch(request, init);
  };
  const post = (token) =>
    worker.fetch(
      new Request("https://mcp.vynodea.dev/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
      }),
      env,
      ctx
    );
  try {
    const connected = await worker.fetch(
      new Request(`https://vynodea.dev/api/connectors/${runtime.slug}/target`, {
        method: "POST",
        headers: { authorization: `Bearer ${bundle.connectorToken}`, "content-type": "application/json" },
        body: JSON.stringify({ targetUrl: "https://shared-target.trycloudflare.com" })
      }),
      env,
      ctx
    );
    assert.equal(connected.status, 200);

    for (const metadataPath of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const metadata = await worker.fetch(new Request(`https://mcp.vynodea.dev${metadataPath}`), env, ctx);
      assert.equal(metadata.status, 200);
      assert.equal((await metadata.json()).resource, "https://mcp.vynodea.dev/mcp");
    }

    const missing = await post();
    assert.equal(missing.status, 401);
    assert.equal(missing.headers.get("www-authenticate"), 'Bearer resource_metadata="https://mcp.vynodea.dev/.well-known/oauth-protected-resource"');

    const forged = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "jwk" });
    assert.equal((await post(await sign({ runtime_id: runtime.id }, forged))).status, 401);
    assert.equal((await post(await sign({ runtime_id: runtime.id, sub: "someone_else" }))).status, 401);

    const token = await sign({ runtime_id: runtime.id });
    const ok = await post(token);
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).result.slug, "shared-worker");
    assert.equal(seenAuthorization, `Bearer ${token}`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Cloudflare Worker serves full-stack control-plane API with D1 and R2 bindings", async () => {
  const env = createWorkerEnv();
  const ctx = createExecutionContext();

  const health = await worker.fetch(new Request("https://vynodea.dev/health"), env, ctx);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const reservedSubdomain = await worker.fetch(new Request("https://www.vynodea.dev/"), env, ctx);
  assert.equal(reservedSubdomain.status, 302);
  assert.equal(reservedSubdomain.headers.get("location"), "https://vynodea.dev/");

  const cookie = await mockLogin(env, ctx, "Worker User");
  assert.match(cookie, /^__Host-vynodea_session=/);
  assert.doesNotMatch(cookie, /Domain=/);
  const unauthenticated = await worker.fetch(new Request("https://vynodea.dev/api/runtimes"), env, ctx);
  assert.equal(unauthenticated.status, 401);

  const created = await worker.fetch(
    new Request("https://vynodea.dev/api/runtimes", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ slug: "Worker User", localService: "http://127.0.0.1:3939" })
    }),
    env,
    ctx
  );
  assert.equal(created.status, 201);
  const runtime = await created.json();
  assert.equal(runtime.slug, "worker-user");
  assert.equal(runtime.publicUrl, "https://worker-user-rt.vynodea.dev");
  assert.equal("connectorTokenHash" in runtime, false);
  assert.equal(runtime.status, "reserved");

  const summary = await worker.fetch(new Request("https://vynodea.dev/api/summary", { headers: { cookie } }), env, ctx).then((response) => response.json());
  assert.equal(summary.routing.runtimeRoute, "*.vynodea.dev/*");
  assert.equal(summary.runtimes.length, 1);

  const otherCookie = await mockLogin(env, ctx, "Other User");
  const forbiddenBundle = await worker.fetch(new Request(`https://vynodea.dev/api/runtimes/${runtime.id}/connection-bundle`, { headers: { cookie: otherCookie } }), env, ctx);
  assert.equal(forbiddenBundle.status, 404);

  const bundle = await worker
    .fetch(new Request(`https://vynodea.dev/api/runtimes/${runtime.id}/connection-bundle`, { headers: { cookie } }), env, ctx)
    .then((response) => response.json());
  assert.equal(bundle.mcpUrl, "https://worker-user-rt.vynodea.dev/mcp");
  assert.match(bundle.connectorToken, /^vyn_rt_worker-user_/);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (request, init) => {
    const upstream = new URL(request instanceof Request ? request.url : request);
    const headers = new Headers(request instanceof Request ? request.headers : init?.headers);
    if (upstream.hostname === "worker-target.trycloudflare.com") {
      if (upstream.pathname === "/health") {
        const challenge = headers.get("x-vynodea-connector-challenge");
        return Response.json({ ok: true, challenge, proof: createHmac("sha256", bundle.connectorToken).update(challenge).digest("base64url") });
      }
      const mode = upstream.searchParams.get("mode");
      if (mode === "unauthorized") {
        return new Response("Missing bearer token", {
          status: 401,
          headers: { "www-authenticate": "Bearer resource_metadata=\"https://stale.example/mcp\"" }
        });
      }
      if (mode === "html") return new Response("<h1>phish</h1>", { headers: { "content-type": "text/html" } });
      if (mode === "non-mcp") return Response.json({ hello: "world" });
      return Response.json(
        {
          jsonrpc: "2.0",
          id: 1,
          result: {
            path: upstream.pathname,
            publicUrl: headers.get("x-vynodea-public-url"),
            cookie: headers.get("cookie")
          }
        },
        { headers: { "set-cookie": "vynodea_session=stolen; Domain=.vynodea.dev" } }
      );
    }
    return originalFetch(request, init);
  };
  const mcpPost = (query = "") =>
    new Request(`https://worker-user-rt.vynodea.dev/mcp${query}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "vynodea_session=secret" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    });
  try {
    const connected = await worker.fetch(
      new Request(`https://vynodea.dev/api/connectors/${runtime.slug}/target`, {
        method: "POST",
        headers: { authorization: `Bearer ${bundle.connectorToken}`, "content-type": "application/json" },
        body: JSON.stringify({ targetUrl: "https://worker-target.trycloudflare.com" })
      }),
      env,
      ctx
    );
    assert.equal(connected.status, 200);

    const rootRedirect = await worker.fetch(new Request("https://worker-user-rt.vynodea.dev/"), env, ctx);
    assert.equal(rootRedirect.status, 302);
    assert.equal(rootRedirect.headers.get("location"), "https://vynodea.dev/");

    const blocked = await worker.fetch(new Request("https://worker-user-rt.vynodea.dev/not-mcp"), env, ctx);
    assert.equal(blocked.status, 404);

    const blockedOAuth = await worker.fetch(new Request("https://worker-user-rt.vynodea.dev/oauth/authorize"), env, ctx);
    assert.equal(blockedOAuth.status, 404);

    const metadata = await worker.fetch(new Request("https://worker-user-rt.vynodea.dev/.well-known/oauth-protected-resource"), env, ctx);
    assert.equal(metadata.status, 200);
    assert.equal((await metadata.json()).resource, "https://worker-user-rt.vynodea.dev/mcp");

    const proxied = await worker.fetch(mcpPost(), env, ctx);
    assert.equal(proxied.status, 200);
    assert.equal(proxied.headers.get("set-cookie"), null);
    assert.equal(proxied.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual((await proxied.json()).result, {
      path: "/mcp",
      publicUrl: "https://worker-user-rt.vynodea.dev",
      cookie: null
    });

    const html = await worker.fetch(mcpPost("?mode=html"), env, ctx);
    assert.equal(html.status, 502);
    const nonMcp = await worker.fetch(mcpPost("?mode=non-mcp"), env, ctx);
    assert.equal(nonMcp.status, 502);

    const notMcpMethod = await worker.fetch(
      new Request("https://worker-user-rt.vynodea.dev/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "evil/proxy" })
      }),
      env,
      ctx
    );
    assert.equal(notMcpMethod.status, 200);
    assert.equal((await notMcpMethod.json()).error.code, -32601);

    const unauthorized = await worker.fetch(mcpPost("?mode=unauthorized"), env, ctx);
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.headers.get("www-authenticate"), 'Bearer resource_metadata="https://worker-user-rt.vynodea.dev/.well-known/oauth-protected-resource"');

    const purgedOldHost = await worker.fetch(new Request("https://worker-user.vynodea.dev/mcp"), env, ctx);
    assert.equal(purgedOldHost.status, 302);
    assert.equal(purgedOldHost.headers.get("location"), "https://vynodea.dev/");

    const purgedPrefixHost = await worker.fetch(new Request("https://rt-worker-user.vynodea.dev/mcp"), env, ctx);
    assert.equal(purgedPrefixHost.status, 302);
    assert.equal(purgedPrefixHost.headers.get("location"), "https://vynodea.dev/");

    const purgedNestedHost = await worker.fetch(new Request("https://worker-user.rt.vynodea.dev/mcp"), env, ctx);
    assert.equal(purgedNestedHost.status, 302);
    assert.equal(purgedNestedHost.headers.get("location"), "https://vynodea.dev/");
  } finally {
    globalThis.fetch = originalFetch;
  }

  await Promise.all(ctx.promises);
  assert.ok(env.ARTIFACTS.objects.some((item) => item.key.endsWith("/reserved.json")));
  assert.ok(env.ARTIFACTS.objects.some((item) => item.key.endsWith("/connected.json")));
});

function configFor(dataDir, port) {
  return {
    host: "127.0.0.1",
    port,
    publicBaseUrl: `http://127.0.0.1:${port}`,
    dataDir,
    statePath: path.join(dataDir, "state.json"),
    rootDomain: "vynodea.dev",
    runtimeLocalService: "http://127.0.0.1:3939",
    maxRuntimesPerUser: 3,
    maxRemoteRuntimes: 1000,
    mcpOAuth: {
      issuer: `http://127.0.0.1:${port}`,
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 2592000
    },
    auth: {
      mode: "disabled",
      sessionCookieName: "vynodea_session",
      sessionTtlSeconds: 2592000
    },
    cloudflare: {
      mode: "mock",
      apiBaseUrl: "https://api.cloudflare.com/client/v4"
    },
    githubApp: {
      apiBaseUrl: "https://api.github.com",
      webBaseUrl: "https://github.com",
      customAppMode: "local-only"
    },
    skipConnectorHandshake: true
  };
}

async function pkceChallenge(verifier) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return Buffer.from(digest).toString("base64url");
}

async function mockLogin(env, ctx, name) {
  const response = await worker.fetch(
    new Request("https://vynodea.dev/api/auth/mock-login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name })
    }),
    env,
    ctx
  );
  assert.equal(response.status, 200);
  const cookie = response.headers.get("set-cookie");
  assert.ok(cookie);
  return cookie;
}

function startFakeGithubApi() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const body = await readJson(req);
    const url = new URL(req.url, "http://127.0.0.1");
    requests.push({ method: req.method, path: url.pathname, query: url.search, body, authorization: req.headers.authorization });
    if (req.method === "POST" && url.pathname === "/login/oauth/access_token") {
      sendJson(res, 200, {
        access_token: body.code === "link-code" ? "user-access-token" : undefined,
        error: body.code === "link-code" ? undefined : "bad_verification_code"
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/user/installations") {
      if (req.headers.authorization !== "Bearer user-access-token") {
        sendJson(res, 401, { message: "bad credentials" });
        return;
      }
      sendJson(res, 200, { installations: [{ id: 123, app_slug: "vynodea" }] });
      return;
    }
    if (req.method === "GET" && url.pathname === "/app/installations/123") {
      sendJson(res, 200, {
        id: 123,
        app_id: 12345,
        repository_selection: "selected",
        permissions: { contents: "write", pull_requests: "write", metadata: "read" },
        account: { login: "octo-org", type: "Organization", avatar_url: "https://github.example/avatar.png" }
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/app/installations/123/access_tokens") {
      sendJson(res, 201, {
        token: body.permissions?.pull_requests === "write" ? "token-pull-request" : "token-read",
        expires_at: "2026-05-13T12:00:00Z"
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/installation/repositories") {
      sendJson(res, 200, {
        repositories: [
          {
            full_name: "octo-org/repo-private",
            name: "repo-private",
            clone_url: "https://github.com/octo-org/repo-private.git",
            html_url: "https://github.com/octo-org/repo-private",
            default_branch: "main",
            private: true,
            owner: { login: "octo-org" },
            permissions: { pull: true, push: true }
          },
          {
            full_name: "octo-org/repo-public",
            name: "repo-public",
            clone_url: "https://github.com/octo-org/repo-public.git",
            html_url: "https://github.com/octo-org/repo-public",
            default_branch: "trunk",
            private: false,
            owner: { login: "octo-org" },
            permissions: { pull: true, push: false }
          }
        ]
      });
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "not found" }));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address !== "object") {
        reject(new Error("fake GitHub API did not bind"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        requests,
        close: () => new Promise((resolveClose, rejectClose) => server.close((error) => (error ? rejectClose(error) : resolveClose())))
      });
    });
  });
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (req.headers["content-type"]?.startsWith("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(text));
  }
  return text ? JSON.parse(text) : {};
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readControlPlaneMigrationSql() {
  const migrationDir = path.resolve("apps/control-plane/migrations");
  const files = (await fs.readdir(migrationDir)).filter((file) => file.endsWith(".sql")).sort();
  assert.ok(files.length > 0, "expected at least one D1 migration SQL file");
  return (await Promise.all(files.map((file) => fs.readFile(path.join(migrationDir, file), "utf8")))).join("\n");
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (typeof address === "object" && address) resolve(address.port);
        else reject(new Error("Could not allocate port."));
      });
    });
  });
}

function createExecutionContext() {
  return {
    promises: [],
    waitUntil(promise) {
      this.promises.push(promise);
    },
    passThroughOnException() {}
  };
}

function createWorkerEnv() {
  return {
    ROOT_DOMAIN: "vynodea.dev",
    RUNTIME_LOCAL_SERVICE: "http://127.0.0.1:3939",
    CONTROL_PLANE_MODE: "mock",
    CONTROL_PLANE_AUTH_MODE: "mock",
    DB: new FakeD1(),
    ARTIFACTS: {
      objects: [],
      async put(key, body, options) {
        this.objects.push({ key, body, options });
        return null;
      }
    },
    ASSETS: {
      async fetch() {
        return new Response("<!doctype html><title>asset</title>", { headers: { "content-type": "text/html" } });
      }
    }
  };
}

class FakeD1 {
  runtimeRows = [];
  runtimeConnectorTokenRows = [];
  userRows = [];
  sessionRows = [];
  oauthStateRows = [];
  githubRepositoryRows = [];
  githubRepositoryInsertParamCounts = [];

  constructor(input = {}) {
    this.maxParams = input.maxParams ?? Infinity;
  }

  prepare(sql) {
    const db = this;
    let params = [];
    const selectRows = () => {
      if (sql.includes('from "runtime_registrations"') && sql.includes('"slug" = ?') && sql.includes("order by")) {
        return db.runtimeRows.filter((row) => row.slug === params[0]).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      }
      if (sql.includes('from "runtime_registrations"') && sql.includes("order by")) {
        return [...db.runtimeRows].filter((row) => !sql.includes('"user_id" = ?') || row.user_id === params[0]).sort((a, b) => b.created_at.localeCompare(a.created_at));
      }
      if (sql.includes('from "runtime_registrations"') && sql.includes('"slug" = ?') && sql.includes('"status" <> ?')) {
        const row = db.runtimeRows.find((row) => row.slug === params[0] && row.status !== params[1]);
        return row ? [row] : [];
      }
      if (sql.includes('from "runtime_registrations"') && sql.includes('"hostname" = ?') && sql.includes('"status" <> ?')) {
        const row = db.runtimeRows.find((row) => row.hostname === params[0] && row.status !== params[1]);
        return row ? [row] : [];
      }
      if (sql.includes('from "runtime_registrations"') && sql.includes('"status" <> ?')) {
        return [...db.runtimeRows].filter((row) => row.status !== params[0]);
      }
      if (sql.includes('from "runtime_connector_tokens"') && sql.includes('"runtime_id" = ?') && sql.includes('"token_hash" = ?')) {
        const row = db.runtimeConnectorTokenRows.find((row) => row.runtime_id === params[0] && row.token_hash === params[1]);
        return row ? [row] : [];
      }
      if (sql.includes('from "runtime_registrations"') && sql.includes('"id" = ?') && sql.includes('"slug" = ?')) {
        const userId = sql.includes('"user_id" = ?') ? params[0] : undefined;
        const idOrSlugOffset = userId ? 1 : 0;
        const row = db.runtimeRows.find(
          (row) => (!userId || row.user_id === userId) && (row.id === params[idOrSlugOffset] || row.slug === params[idOrSlugOffset + 1])
        );
        return row ? [row] : [];
      }
      if (sql.startsWith("select * from runtime_registrations order by created_at")) {
        return [...db.runtimeRows].sort((a, b) => b.created_at.localeCompare(a.created_at));
      }
      if (sql.startsWith("select * from runtime_registrations where id = ? or slug = ?")) {
        const row = db.runtimeRows.find((row) => row.id === params[0] || row.slug === params[1]);
        return row ? [row] : [];
      }
      if (sql.startsWith("select id from runtime_registrations where slug = ?")) {
        const row = db.runtimeRows.find((row) => row.slug === params[0] && row.status !== "revoked");
        return row ? [{ id: row.id }] : [];
      }
      if (sql.includes('from "users"') && sql.includes('"provider" = ?') && sql.includes('"provider_user_id" = ?')) {
        const row = db.userRows.find((row) => row.provider === params[0] && row.provider_user_id === params[1]);
        return row ? [row] : [];
      }
      if (sql.includes('from "users"') && sql.includes('"id" = ?')) {
        const row = db.userRows.find((row) => row.id === params[0]);
        return row ? [row] : [];
      }
      if (sql.includes('from "sessions"') && sql.includes('"token_hash" = ?') && sql.includes('"expires_at" > ?')) {
        const row = db.sessionRows.find((row) => row.token_hash === params[0] && row.expires_at > params[1]);
        return row ? [row] : [];
      }
      if (sql.includes('from "oauth_states"') && sql.includes('"state" = ?') && sql.includes('"provider" = ?')) {
        const row = db.oauthStateRows.find((row) => row.state === params[0] && row.provider === params[1] && row.expires_at > params[2]);
        return row ? [row] : [];
      }
      if (sql.includes('from "service_settings"')) return [];
      if (sql.includes('from "github_app_repositories"') && sql.includes('"connection_id" = ?')) {
        return [...db.githubRepositoryRows].filter((row) => row.connection_id === params[0]).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      }
      if (sql.includes('from "github_app_repositories"') && sql.includes('"user_id" = ?')) {
        return [...db.githubRepositoryRows].filter((row) => row.user_id === params[0]).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      }
      throw new Error(`Unsupported D1 select query: ${sql}`);
    };
    return {
      bind(...input) {
        if (input.length > db.maxParams) throw new Error(`too many bound parameters: ${input.length}`);
        params = input;
        return this;
      },
      async all() {
        return { results: selectRows(), success: true, meta: {} };
      },
      async raw() {
        return selectRows().map((row) => rowToValues(sql, row));
      },
      async first() {
        return selectRows()[0] ?? null;
      },
      async run() {
        if (sql.startsWith('insert into "runtime_registrations"')) {
          db.runtimeRows.push({
            id: params[0],
            user_id: params[1],
            slug: params[2],
            hostname: params[3],
            public_url: params[4],
            target_url: params[5],
            target_updated_at: params[6],
            local_service: params[7],
            status: params[8],
            created_at: params[9],
            updated_at: params[10],
            last_error: null
          });
          return { success: true, meta: {} };
        }
        if (sql.startsWith('update "runtime_registrations"')) {
          const row = db.runtimeRows.find((item) => item.id === params[params.length - 1]);
          if (row) {
            row.id = params[0];
            row.user_id = params[1];
            row.slug = params[2];
            row.hostname = params[3];
            row.public_url = params[4];
            row.target_url = params[5];
            row.target_updated_at = params[6];
            row.local_service = params[7];
            row.status = params[8];
            row.created_at = params[9];
            row.updated_at = params[10];
            row.last_error = params[11];
          }
          return { success: true, meta: {} };
        }
        if (sql.startsWith('insert into "runtime_connector_tokens"')) {
          db.runtimeConnectorTokenRows.push({
            token_hash: params[0],
            runtime_id: params[1],
            created_at: params[2],
            last_used_at: params[3],
            revoked_at: params[4]
          });
          return { success: true, meta: {} };
        }
        if (sql.startsWith('update "runtime_connector_tokens"') && sql.includes('"runtime_id" = ?')) {
          for (const row of db.runtimeConnectorTokenRows) {
            if (row.runtime_id === params[1]) row.revoked_at = params[0];
          }
          return { success: true, meta: {} };
        }
        if (sql.startsWith('update "runtime_connector_tokens"') && sql.includes('"token_hash" = ?')) {
          const row = db.runtimeConnectorTokenRows.find((item) => item.token_hash === params[1]);
          if (row) row.last_used_at = params[0];
          return { success: true, meta: {} };
        }
        if (sql.startsWith('insert into "users"')) {
          db.userRows.push({
            id: params[0],
            provider: params[1],
            provider_user_id: params[2],
            email: params[3],
            name: params[4],
            avatar_url: params[5],
            created_at: params[6],
            updated_at: params[7]
          });
          return { success: true, meta: {} };
        }
        if (sql.startsWith('update "users"')) {
          const row = db.userRows.find((item) => item.id === params[params.length - 1]);
          if (row) {
            row.id = params[0];
            row.provider = params[1];
            row.provider_user_id = params[2];
            row.email = params[3];
            row.name = params[4];
            row.avatar_url = params[5];
            row.created_at = params[6];
            row.updated_at = params[7];
          }
          return { success: true, meta: {} };
        }
        if (sql.startsWith('insert into "sessions"')) {
          db.sessionRows.push({
            id: params[0],
            user_id: params[1],
            token_hash: params[2],
            created_at: params[3],
            expires_at: params[4],
            last_seen_at: params[5]
          });
          return { success: true, meta: {} };
        }
        if (sql.startsWith('update "sessions"')) {
          const row = db.sessionRows.find((item) => item.id === params[1]);
          if (row) row.last_seen_at = params[0];
          return { success: true, meta: {} };
        }
        if (sql.startsWith('delete from "sessions"')) {
          db.sessionRows = db.sessionRows.filter((row) => row.token_hash !== params[0]);
          return { success: true, meta: {} };
        }
        if (sql.startsWith('insert into "oauth_states"')) {
          db.oauthStateRows.push({
            state: params[0],
            provider: params[1],
            return_to: params[2],
            created_at: params[3],
            expires_at: params[4]
          });
          return { success: true, meta: {} };
        }
        if (sql.startsWith('delete from "oauth_states"')) {
          db.oauthStateRows = db.oauthStateRows.filter((row) => row.state !== params[0]);
          return { success: true, meta: {} };
        }
        if (sql.startsWith('delete from "github_app_repositories"')) {
          db.githubRepositoryRows = db.githubRepositoryRows.filter((row) => row.connection_id !== params[0]);
          return { success: true, meta: {} };
        }
        if (sql.startsWith('insert into "github_app_repositories"')) {
          db.githubRepositoryInsertParamCounts.push(params.length);
          for (let index = 0; index < params.length; index += 15) {
            db.githubRepositoryRows.push({
              id: params[index],
              user_id: params[index + 1],
              connection_id: params[index + 2],
              installation_id: params[index + 3],
              owner: params[index + 4],
              repo: params[index + 5],
              full_name: params[index + 6],
              clone_url: params[index + 7],
              html_url: params[index + 8],
              default_branch: params[index + 9],
              private: params[index + 10],
              permissions_json: params[index + 11],
              selected: params[index + 12],
              created_at: params[index + 13],
              updated_at: params[index + 14]
            });
          }
          return { success: true, meta: {} };
        }
        if (sql.startsWith('insert into "runtime_usage_daily"')) {
          return { success: true, meta: { changes: 1 } };
        }
        if (sql.startsWith('update "mcp_oauth_refresh_tokens"')) {
          return { success: true, meta: { changes: 0 } };
        }
        throw new Error(`Unsupported D1 run query: ${sql}`);
      }
    };
  }
}

function rowToValues(sql, row) {
  if (sql.includes('from "github_app_repositories"')) return rowToGithubRepositoryValues(row);
  if (sql.includes('from "runtime_connector_tokens"')) return rowToRuntimeConnectorTokenValues(row);
  if (sql.includes('from "users"')) return rowToUserValues(row);
  if (sql.includes('from "sessions"')) return rowToSessionValues(row);
  if (sql.includes('from "oauth_states"')) return rowToOAuthStateValues(row);
  return rowToRuntimeRegistrationValues(row);
}

function rowToRuntimeRegistrationValues(row) {
  return [
    row.id,
    row.user_id,
    row.slug,
    row.hostname,
    row.public_url,
    row.target_url,
    row.target_updated_at,
    row.local_service,
    row.status,
    row.created_at,
    row.updated_at,
    row.last_error
  ];
}

function rowToRuntimeConnectorTokenValues(row) {
  return [row.token_hash, row.runtime_id, row.created_at, row.last_used_at, row.revoked_at];
}

function rowToUserValues(row) {
  return [row.id, row.provider, row.provider_user_id, row.email, row.name, row.avatar_url, row.created_at, row.updated_at];
}

function rowToSessionValues(row) {
  return [row.id, row.user_id, row.token_hash, row.created_at, row.expires_at, row.last_seen_at];
}

function rowToOAuthStateValues(row) {
  return [row.state, row.provider, row.return_to, row.created_at, row.expires_at];
}

function rowToGithubRepositoryValues(row) {
  return [
    row.id,
    row.user_id,
    row.connection_id,
    row.installation_id,
    row.owner,
    row.repo,
    row.full_name,
    row.clone_url,
    row.html_url,
    row.default_branch,
    row.private,
    row.permissions_json,
    row.selected,
    row.created_at,
    row.updated_at
  ];
}
