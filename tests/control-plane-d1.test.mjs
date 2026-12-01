// Runs the Worker against a real SQLite database built from the D1 migrations.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { D1RuntimeRepository } from "../apps/control-plane/dist/worker/worker/d1Repository.js";
import worker from "../apps/control-plane/dist/worker/worker.js";

const privateJwk = JSON.stringify(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "jwk" }));

test("reusing a rotated refresh token revokes the whole token family", async () => {
  const { env, db } = await createEnv();
  const cookie = await mockLogin(env, "Family User");
  const runtime = await createRuntime(env, cookie, "family");
  const resource = `${runtime.publicUrl}/mcp`;

  const first = await authorize(env, cookie, resource);
  const second = await refresh(env, first.clientId, first.refresh_token);
  assert.equal(second.status, 200);
  const secondTokens = await second.json();
  const third = await refresh(env, first.clientId, secondTokens.refresh_token);
  assert.equal(third.status, 200);
  const thirdTokens = await third.json();

  const other = await authorize(env, cookie, resource);

  const replay = await refresh(env, first.clientId, first.refresh_token);
  assert.equal(replay.status, 400);
  assert.equal((await refresh(env, first.clientId, thirdTokens.refresh_token)).status, 400, "newest token in the family is revoked");

  const familyIds = db.prepare("select distinct family_id from mcp_oauth_refresh_tokens where client_id = ?").all(first.clientId);
  assert.equal(familyIds.length, 1);
  const active = db.prepare("select count(*) as n from mcp_oauth_refresh_tokens where family_id = ? and revoked_at is null").get(familyIds[0].family_id);
  assert.equal(active.n, 0);

  assert.equal((await refresh(env, other.clientId, other.refresh_token)).status, 200, "other grants are untouched");
});

test("a refresh token that loses a rotation race revokes its family", async () => {
  const { env, db } = await createEnv();
  const repository = new D1RuntimeRepository(env.DB);
  const cookie = await mockLogin(env, "Race User");
  const runtime = await createRuntime(env, cookie, "race");
  const tokens = await authorize(env, cookie, `${runtime.publicUrl}/mcp`);
  const hash = sha256Hex(tokens.refresh_token);
  const now = new Date().toISOString();

  assert.equal(await repository.rotateMcpOAuthRefreshToken(hash, now), true);
  assert.equal(await repository.rotateMcpOAuthRefreshToken(hash, now), false);

  db.prepare("update mcp_oauth_refresh_tokens set revoked_at = null where token_hash = ?").run(hash);
  const original = repository.rotateMcpOAuthRefreshToken.bind(repository);
  let raced = false;
  repository.rotateMcpOAuthRefreshToken = async (...args) => {
    if (!raced) {
      raced = true;
      await original(...args);
    }
    return original(...args);
  };
  const { ControlPlaneMcpOAuthService } = await import("../apps/control-plane/dist/worker/shared/mcpOAuth.js");
  const service = new ControlPlaneMcpOAuthService(workerConfig(), { authenticate: async () => undefined }, repository);
  const form = new URLSearchParams({ grant_type: "refresh_token", client_id: tokens.clientId, refresh_token: tokens.refresh_token });
  await assert.rejects(service.token(new Request("https://vynodea.dev/oauth/token", { method: "POST", body: form })), /Refresh token is invalid or expired/);
  const family = db.prepare("select family_id from mcp_oauth_refresh_tokens where token_hash = ?").get(hash).family_id;
  const rows = db.prepare("select revoked_at from mcp_oauth_refresh_tokens where family_id = ?").all(family);
  assert.equal(rows.length, 2, "the child token was stored before the race was detected");
  assert.ok(rows.every((row) => row.revoked_at));
});

test("scheduled maintenance prunes unused OAuth clients and expired grants", async () => {
  const { env, db } = await createEnv();
  const cookie = await mockLogin(env, "Prune User");
  const runtime = await createRuntime(env, cookie, "prune");
  const live = await authorize(env, cookie, `${runtime.publicUrl}/mcp`);

  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  const past = new Date(Date.now() - 60_000).toISOString();
  const future = new Date(Date.now() + 60 * 60_000).toISOString();
  const insertClient = db.prepare("insert into mcp_oauth_clients (id, client_id, client_name, redirect_uris_json, created_at) values (?, ?, 'x', '[]', ?)");
  insertClient.run("c1", "client_unused_old", old);
  insertClient.run("c2", "client_unused_new", new Date().toISOString());
  insertClient.run("c3", "client_pending_code", old);
  insertClient.run("c4", "client_expired_only", old);
  const insertCode = db.prepare(
    "insert into mcp_oauth_authorization_codes (code_hash, client_id, user_id, runtime_id, resource, redirect_uri, scope, code_challenge, code_challenge_method, created_at, expires_at) values (?, ?, 'u', 'r', 'res', 'uri', 's', 'c', 'S256', ?, ?)"
  );
  insertCode.run("code_live", "client_pending_code", old, future);
  insertCode.run("code_expired", "client_expired_only", old, past);
  db.prepare(
    "insert into mcp_oauth_refresh_tokens (token_hash, client_id, user_id, runtime_id, resource, scope, created_at, expires_at, revoked_at, family_id) values ('rt_expired', 'client_expired_only', 'u', 'r', 'res', 's', ?, ?, ?, 'f')"
  ).run(old, past, past);
  db.prepare("update mcp_oauth_clients set created_at = ? where client_id = ?").run(old, live.clientId);

  const ctx = { promises: [], waitUntil(promise) { this.promises.push(promise); } };
  await worker.scheduled({ cron: "17 * * * *", scheduledTime: Date.now() }, env, ctx);
  await Promise.all(ctx.promises);

  const clients = db.prepare("select client_id from mcp_oauth_clients").all().map((row) => row.client_id).sort();
  assert.deepEqual(clients, [live.clientId, "client_pending_code", "client_unused_new"].sort());
  assert.deepEqual(db.prepare("select code_hash from mcp_oauth_authorization_codes").all().map((row) => row.code_hash), ["code_live"]);
  assert.equal(db.prepare("select count(*) as n from mcp_oauth_refresh_tokens where token_hash = 'rt_expired'").get().n, 0);
  assert.equal((await refresh(env, live.clientId, live.refresh_token)).status, 200, "clients with live grants keep working");
});

async function createEnv(extra = {}) {
  const db = new DatabaseSync(":memory:");
  const migrationDir = path.resolve("apps/control-plane/migrations");
  for (const file of (await fs.readdir(migrationDir)).filter((name) => name.endsWith(".sql")).sort()) {
    db.exec(await fs.readFile(path.join(migrationDir, file), "utf8"));
  }
  const env = {
    ROOT_DOMAIN: "vynodea.dev",
    RUNTIME_LOCAL_SERVICE: "http://127.0.0.1:3939",
    CONTROL_PLANE_AUTH_MODE: "mock",
    CENTRAL_OAUTH_PRIVATE_JWK: privateJwk,
    DB: new SqliteD1(db),
    ...extra
  };
  return { env, db };
}

function workerConfig() {
  return {
    publicBaseUrl: "https://vynodea.dev",
    rootDomain: "vynodea.dev",
    runtimeSubdomain: "rt",
    runtimeLocalService: "http://127.0.0.1:3939",
    maxRuntimesPerUser: 3,
    maxRemoteRuntimes: 10,
    mcpOAuth: { issuer: "https://vynodea.dev", privateJwk, accessTokenTtlSeconds: 3600, refreshTokenTtlSeconds: 86400 },
    auth: { mode: "mock", sessionCookieName: "s", sessionTtlSeconds: 3600 },
    cloudflare: { mode: "live", apiBaseUrl: "https://api.cloudflare.com/client/v4" },
    githubApp: { apiBaseUrl: "https://api.github.com", webBaseUrl: "https://github.com", customAppMode: "disabled" }
  };
}

function call(env, url, init = {}) {
  const ctx = { promises: [], waitUntil(promise) { this.promises.push(promise); }, passThroughOnException() {} };
  return worker.fetch(new Request(new URL(url, "https://vynodea.dev"), init), env, ctx).then(async (response) => {
    await Promise.all(ctx.promises);
    return response;
  });
}

function postJson(cookie, body) {
  return { method: "POST", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body ?? {}) };
}

async function mockLogin(env, name) {
  const response = await call(env, "/api/auth/mock-login", postJson("", { name }));
  assert.equal(response.status, 200);
  return response.headers.get("set-cookie").split(";")[0];
}

async function createRuntime(env, cookie, slug) {
  const response = await call(env, "/api/runtimes", postJson(cookie, { slug }));
  assert.equal(response.status, 201, await response.clone().text());
  return response.json();
}

async function authorize(env, cookie, resource) {
  const redirectUri = "http://127.0.0.1:9/callback";
  const registration = await call(env, "/oauth/register", postJson("", { client_name: "d1", redirect_uris: [redirectUri] }));
  assert.equal(registration.status, 201);
  const { client_id: clientId } = await registration.json();
  const verifier = randomBytes(32).toString("base64url");
  const form = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    resource,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    decision: "approve"
  });
  const approved = await call(env, "/oauth/authorize", { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: form });
  assert.equal(approved.status, 302, await approved.clone().text());
  const code = new URL(approved.headers.get("location")).searchParams.get("code");
  const token = await call(env, "/oauth/token", {
    method: "POST",
    body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code, redirect_uri: redirectUri, code_verifier: verifier })
  });
  assert.equal(token.status, 200, await token.clone().text());
  return { ...(await token.json()), clientId };
}

function refresh(env, clientId, refreshToken) {
  return call(env, "/oauth/token", { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken }) });
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

class SqliteD1 {
  constructor(db) {
    this.db = db;
  }

  prepare(sql) {
    const db = this.db;
    let params = [];
    const statement = () => db.prepare(sql);
    return {
      bind(...input) {
        params = input.map((value) => (value === undefined ? null : typeof value === "boolean" ? Number(value) : value));
        return this;
      },
      async all() {
        return { results: statement().all(...params), success: true, meta: {} };
      },
      async raw() {
        return statement().all(...params).map((row) => Object.values(row));
      },
      async first() {
        return statement().get(...params) ?? null;
      },
      async run() {
        const result = statement().run(...params);
        return { success: true, results: [], meta: { changes: Number(result.changes) } };
      }
    };
  }

  async batch(statements) {
    return Promise.all(statements.map((statement) => statement.all()));
  }
}
