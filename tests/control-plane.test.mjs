import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createLocalJWKSet, jwtVerify } from "../apps/control-plane/node_modules/jose/dist/webapi/index.js";
import { CloudflareTunnelProvider } from "../apps/control-plane/dist/server/cloudflare.js";
import { ControlPlaneService } from "../apps/control-plane/dist/server/controlPlane.js";
import { startControlPlaneServer } from "../apps/control-plane/dist/server/index.js";
import { JsonRuntimeRepository } from "../apps/control-plane/dist/server/stateStore.js";
import { runtimeRegistrationActiveSlugIndexName } from "../apps/control-plane/dist/shared/schema.js";
import { controlPlaneMigrationSignatures } from "../apps/control-plane/dist/shared/schemaIntrospection.js";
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
      "connector_token_hash",
      "target_url",
      "target_updated_at",
      "local_service",
      "status",
      "created_at",
      "updated_at",
      "last_error"
    ]
  );
  assert.match(migrationSql, /ADD `connector_token_hash` text NOT NULL DEFAULT ''/);
  assert.match(migrationSql, /DROP COLUMN `tunnel_token`/);
  assert.match(migrationSql, /DROP COLUMN `dns_record_id`/);

  for (const [tableName, expectedSignature] of Object.entries(signatures).filter(([tableName]) => tableName !== "runtime_registrations")) {
    const tableMatch = migrationSql.match(new RegExp(`CREATE TABLE [\`"]${tableName}[\`"]\\s*\\(([\\s\\S]*?)\\);`, "i"));
    assert.ok(tableMatch, `${tableName} migration table is missing`);
    const migratedColumns = tableMatch[1]
      .split("\n")
      .map((line) => line.trim().replace(/,$/, ""))
      .filter(Boolean)
      .map((line) => {
        const match = line.match(/^[`"]?([a-z0-9_]+)[`"]?\s+text\b/i);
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

test("control plane API provisions runtime slugs and returns connection bundles", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-control-plane-"));
  const port = await freePort();
  const config = configFor(dataDir, port);
  const service = new ControlPlaneService(config, new JsonRuntimeRepository(config.statePath));
  const handle = await startControlPlaneServer({ config, service });
  try {
    const html = await fetch(`${handle.url}/`).then((response) => response.text());
    assert.match(html, /Vynodea Control Plane/);

    const created = await fetch(`${handle.url}/api/runtimes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "User 2738", localService: "http://127.0.0.1:3939" })
    }).then((response) => response.json());
    assert.equal(created.slug, "user-2738");
    assert.equal(created.publicUrl, "https://user-2738.vynodea.dev");
    assert.equal(created.connectorTokenHash, "<redacted>");
    assert.equal(created.status, "reserved");

    const summary = await fetch(`${handle.url}/api/summary`).then((response) => response.json());
    assert.equal(summary.runtimes.length, 1);
    assert.deepEqual(summary.routing, {
      defaultMode: "worker-dispatch",
      runtimeWildcard: "*.vynodea.dev",
      runtimeRoute: "*.vynodea.dev/*",
      connectorTarget: "quick-trycloudflare",
      byoCloudflareMode: "optional"
    });

    const bundle = await fetch(`${handle.url}/api/runtimes/${created.id}/connection-bundle`).then((response) => response.json());
    assert.match(bundle.connectorToken, /^vyn_rt_user-2738_/);
    assert.equal(bundle.mcpUrl, "https://user-2738.vynodea.dev/mcp");
    assert.equal(bundle.env.VYNODEA_OAUTH_MODE, "central");
    assert.equal(bundle.env.VYNODEA_OAUTH_ISSUER, config.mcpOAuth.issuer);
    assert.equal(bundle.env.VYNODEA_MCP_RESOURCE, "https://user-2738.vynodea.dev/mcp");
    assert.deepEqual(bundle.vynodeaCommand.slice(0, 5), ["vynodea", "expose", "cloudflare", "--quick", "--auth"]);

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
    assert.equal(connected.runtime.targetUrl, "https://bold-hall-example.trycloudflare.com");

    const rotatedBundle = await fetch(`${handle.url}/api/runtimes/${created.id}/rotate-connector-token`, { method: "POST" }).then((response) => response.json());
    assert.match(rotatedBundle.connectorToken, /^vyn_rt_user-2738_/);
    assert.notEqual(rotatedBundle.connectorToken, bundle.connectorToken);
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
    assert.equal(authorization.status, 302);
    const redirect = new URL(authorization.headers.get("location"));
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
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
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
      ["https://first-runtime.vynodea.dev", "https://second-runtime.vynodea.dev"]
    );
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("BYO Cloudflare tunnel provider creates remote tunnel config and DNS CNAME", async () => {
  const api = await startFakeCloudflareApi();
  try {
    const provider = new CloudflareTunnelProvider({
      ...configFor("/tmp/vynodea-control-plane-unused", 3977),
      cloudflare: {
        mode: "live",
        apiBaseUrl: api.url,
        apiToken: "cf-token",
        accountId: "acct_123",
        zoneId: "zone_123"
      }
    });
    const provisioned = await provider.provision({
      slug: "alice",
      hostname: "alice.custom.example.com",
      localService: "http://127.0.0.1:3939"
    });
    assert.equal(provisioned.tunnelId, "tun_123");
    assert.equal(provisioned.tunnelTarget, "tun_123.cfargotunnel.com");
    assert.equal(provisioned.tunnelToken, "token-from-create");
    assert.equal(provisioned.dnsRecordId, "dns_123");

    assert.deepEqual(api.requests.map((request) => `${request.method} ${request.path}`), [
      "POST /accounts/acct_123/cfd_tunnel",
      "PUT /accounts/acct_123/cfd_tunnel/tun_123/configurations",
      "POST /zones/zone_123/dns_records"
    ]);
    assert.equal(api.requests[0].body.name, "vynodea-alice");
    assert.equal(api.requests[0].body.config_src, "cloudflare");
    assert.deepEqual(api.requests[1].body.config.ingress, [
      { hostname: "alice.custom.example.com", service: "http://127.0.0.1:3939" },
      { service: "http_status:404" }
    ]);
    assert.equal(api.requests[2].body.type, "CNAME");
    assert.equal(api.requests[2].body.name, "alice.custom.example.com");
    assert.equal(api.requests[2].body.content, "tun_123.cfargotunnel.com");
    assert.equal(api.requests[2].body.proxied, true);
  } finally {
    await api.close();
  }
});

test("Cloudflare Worker serves full-stack control-plane API with D1 and R2 bindings", async () => {
  const env = createWorkerEnv();
  const ctx = createExecutionContext();

  const health = await worker.fetch(new Request("https://vynodea.dev/health"), env, ctx);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const cookie = await mockLogin(env, ctx, "Worker User");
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
  assert.equal(runtime.publicUrl, "https://worker-user.vynodea.dev");
  assert.equal(runtime.connectorTokenHash, "<redacted>");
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
  assert.equal(bundle.mcpUrl, "https://worker-user.vynodea.dev/mcp");
  assert.match(bundle.connectorToken, /^vyn_rt_worker-user_/);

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

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (request, init) => {
    const upstream = new URL(request instanceof Request ? request.url : request);
    if (upstream.hostname === "worker-target.trycloudflare.com") {
      return Response.json({
        proxied: true,
        path: upstream.pathname,
        publicUrl: request instanceof Request ? request.headers.get("x-vynodea-public-url") : null
      });
    }
    return originalFetch(request, init);
  };
  try {
    const blocked = await worker.fetch(new Request("https://worker-user.vynodea.dev/not-mcp"), env, ctx);
    assert.equal(blocked.status, 403);

    const proxied = await worker.fetch(new Request("https://worker-user.vynodea.dev/mcp"), env, ctx);
    assert.equal(proxied.status, 200);
    assert.deepEqual(await proxied.json(), {
      proxied: true,
      path: "/mcp",
      publicUrl: "https://worker-user.vynodea.dev"
    });
  } finally {
    globalThis.fetch = originalFetch;
  }

  await Promise.all(ctx.promises);
  assert.ok(env.ARTIFACTS.objects.some((item) => item.key.endsWith("/reserved.json")));
  assert.ok(env.ARTIFACTS.objects.some((item) => item.key.includes("/connected-")));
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
    }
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

function startFakeCloudflareApi() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const body = await readJson(req);
    requests.push({ method: req.method, path: req.url, body, authorization: req.headers.authorization });
    if (req.method === "POST" && req.url === "/accounts/acct_123/cfd_tunnel") {
      sendCloudflare(res, { id: "tun_123", name: body.name, token: "token-from-create" });
      return;
    }
    if (req.method === "PUT" && req.url === "/accounts/acct_123/cfd_tunnel/tun_123/configurations") {
      sendCloudflare(res, { updated: true });
      return;
    }
    if (req.method === "POST" && req.url === "/zones/zone_123/dns_records") {
      sendCloudflare(res, { id: "dns_123" });
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ success: false, errors: [{ message: "not found" }] }));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address !== "object") {
        reject(new Error("fake Cloudflare API did not bind"));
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
  return text ? JSON.parse(text) : {};
}

function sendCloudflare(res, result) {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ success: true, errors: [], messages: [], result }));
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
  userRows = [];
  sessionRows = [];
  oauthStateRows = [];

  prepare(sql) {
    const db = this;
    let params = [];
    const selectRows = () => {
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
      throw new Error(`Unsupported D1 select query: ${sql}`);
    };
    return {
      bind(...input) {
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
        if (sql.startsWith('insert into "runtime_registrations"') || sql.startsWith("insert into runtime_registrations")) {
          db.runtimeRows.push({
            id: params[0],
            user_id: params[1],
            slug: params[2],
            hostname: params[3],
            public_url: params[4],
            connector_token_hash: params[5],
            target_url: params[6],
            target_updated_at: params[7],
            local_service: params[8],
            status: params[9],
            created_at: params[10],
            updated_at: params[11],
            last_error: null
          });
          return { success: true, meta: {} };
        }
        if (sql.startsWith('update "runtime_registrations"') || sql.startsWith("update runtime_registrations set tunnel_token = ?")) {
          const row = db.runtimeRows.find((item) => item.id === params[params.length - 1]);
          if (row) {
            row.id = params[0];
            row.user_id = params[1];
            row.slug = params[2];
            row.hostname = params[3];
            row.public_url = params[4];
            row.connector_token_hash = params[5];
            row.target_url = params[6];
            row.target_updated_at = params[7];
            row.local_service = params[8];
            row.status = params[9];
            row.created_at = params[10];
            row.updated_at = params[11];
            row.last_error = params[12];
          }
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
        throw new Error(`Unsupported D1 run query: ${sql}`);
      }
    };
  }
}

function rowToValues(sql, row) {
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
    row.connector_token_hash,
    row.target_url,
    row.target_updated_at,
    row.local_service,
    row.status,
    row.created_at,
    row.updated_at,
    row.last_error
  ];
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
