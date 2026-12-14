// Runs the Worker against a real SQLite database built from the D1 migrations.
import assert from "node:assert/strict";
import { createHash, createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { D1RuntimeRepository } from "../apps/control-plane/dist/worker/worker/d1Repository.js";
import { memoryRateLimiters } from "../apps/control-plane/dist/worker/shared/rateLimit.js";
import { adminRoutes, buildPath, TERMS_VERSION } from "../packages/shared/dist/index.js";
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

  const insertUsage = db.prepare("insert into runtime_usage_daily (runtime_id, day, requests) values (?, ?, 5)");
  insertUsage.run(runtime.id, new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10));
  insertUsage.run(runtime.id, new Date().toISOString().slice(0, 10));

  const ctx = { promises: [], waitUntil(promise) { this.promises.push(promise); } };
  await worker.scheduled({ cron: "17 * * * *", scheduledTime: Date.now() }, env, ctx);
  await Promise.all(ctx.promises);

  const clients = db.prepare("select client_id from mcp_oauth_clients").all().map((row) => row.client_id).sort();
  assert.deepEqual(clients, [live.clientId, "client_pending_code", "client_unused_new"].sort());
  assert.deepEqual(db.prepare("select code_hash from mcp_oauth_authorization_codes").all().map((row) => row.code_hash), ["code_live"]);
  assert.equal(db.prepare("select count(*) as n from mcp_oauth_refresh_tokens where token_hash = 'rt_expired'").get().n, 0);
  assert.equal((await refresh(env, live.clientId, live.refresh_token)).status, 200, "clients with live grants keep working");
  assert.deepEqual(
    db.prepare("select day from runtime_usage_daily").all().map((row) => row.day),
    [new Date().toISOString().slice(0, 10)],
    "usage older than 90 days is pruned"
  );
});

const PASSWORD = "correct-horse-battery-staple-42";
const ADMIN = "admin@example.com";

test("password signups must verify their email before reserving runtimes or minting connector tokens", async () => {
  const { env, db, email } = await emailEnv();
  const cookie = await signup(env, "new@example.com");

  assert.equal(email.sent.length, 1);
  const [message] = email.sent;
  assert.equal(message.to, "new@example.com");
  assert.deepEqual(message.from, { email: "noreply@vynodea.dev", name: "Vynodea" });
  assert.match(message.subject, /Verify/);
  assert.ok(message.html.includes("href="));
  const token = tokenFromEmail(message, "/verify-email");
  const stored = db.prepare("select token_hash, purpose, expires_at, created_at from email_tokens").all();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].token_hash, sha256Hex(token), "only the hash is stored");
  assert.equal(stored[0].purpose, "email_verification");
  assert.equal(Date.parse(stored[0].expires_at) - Date.parse(stored[0].created_at), 24 * 60 * 60 * 1000);

  const status = await me(env, cookie);
  assert.equal(status.emailEnabled, true);
  assert.equal(status.user.emailVerified, false);

  const blocked = await call(env, "/api/runtimes", postJson(cookie, { slug: "unverified" }));
  assert.equal(blocked.status, 403);
  assert.match((await blocked.json()).error, /Verify your email/);

  db.prepare("update password_credentials set email_verified_at = created_at").run();
  const runtime = await createRuntime(env, cookie, "half-verified");
  db.prepare("update password_credentials set email_verified_at = null").run();
  assert.equal((await call(env, `/api/runtimes/${runtime.id}/connection-bundle`, { headers: { cookie } })).status, 403);
  assert.equal((await call(env, `/api/runtimes/${runtime.id}/rotate-connector-token`, postJson(cookie))).status, 403);

  assert.equal((await call(env, "/api/auth/email/resend", postJson(cookie))).status, 429, "resend has a cooldown");
  db.prepare("update email_tokens set created_at = ?").run(new Date(Date.now() - 2 * 60_000).toISOString());
  assert.equal((await call(env, "/api/auth/email/resend", postJson(cookie))).status, 200);
  assert.equal(email.sent.length, 2);
  const resentToken = tokenFromEmail(email.sent[1], "/verify-email");

  assert.equal((await call(env, "/api/auth/email/verify", postJson("", { token: "x".repeat(43) }))).status, 400);
  assert.equal((await call(env, "/api/auth/email/verify", postJson("", { token: resentToken }))).status, 200);
  assert.equal((await me(env, cookie)).user.emailVerified, true);
  assert.equal((await call(env, "/api/auth/email/verify", postJson("", { token: resentToken }))).status, 400, "verification tokens are single use");
  assert.equal((await call(env, "/api/auth/email/verify", postJson("", { token }))).status, 400, "older tokens are invalidated");
  assert.equal((await call(env, `/api/runtimes/${runtime.id}/connection-bundle`, { headers: { cookie } })).status, 200);
  assert.equal((await call(env, "/api/auth/email/resend", postJson(cookie))).status, 400);
});

test("verification tokens expire after 24 hours", async () => {
  const { env, db, email } = await emailEnv();
  await signup(env, "late@example.com");
  const token = tokenFromEmail(email.sent[0], "/verify-email");
  db.prepare("update email_tokens set expires_at = ?").run(new Date(Date.now() - 1000).toISOString());
  assert.equal((await call(env, "/api/auth/email/verify", postJson("", { token }))).status, 400);
});

test("non-password users are not gated by email verification", async () => {
  const email = fakeEmail();
  const { env } = await createEnv({ EMAIL: email, EMAIL_FROM: "noreply@vynodea.dev" });
  const cookie = await mockLogin(env, "Oauth Person");
  assert.equal((await me(env, cookie)).user.emailVerified, true);
  await createRuntime(env, cookie, "oauth-person");
  assert.equal(email.sent.length, 0);
});

test("password reset is uniform, single use, expiring, and revokes sessions", async () => {
  const { env, db, email } = await emailEnv();
  const cookie = await signup(env, "reset@example.com");
  const otherCookie = (await login(env, "reset@example.com", PASSWORD)).headers.get("set-cookie").split(";")[0];
  email.sent.length = 0;

  const unknown = await call(env, "/api/auth/password-reset/request", postJson("", { email: "nobody@example.com" }));
  const known = await call(env, "/api/auth/password-reset/request", postJson("", { email: "Reset@Example.com" }));
  assert.equal(unknown.status, 200);
  assert.equal(known.status, 200);
  assert.deepEqual(await unknown.json(), await known.json());
  assert.equal(email.sent.length, 1);
  assert.equal(email.sent[0].to, "reset@example.com");
  const token = tokenFromEmail(email.sent[0], "/reset-password");
  const row = db.prepare("select token_hash, created_at, expires_at from email_tokens where purpose = 'password_reset'").get();
  assert.equal(row.token_hash, sha256Hex(token));
  assert.equal(Date.parse(row.expires_at) - Date.parse(row.created_at), 30 * 60_000);

  await call(env, "/api/auth/password-reset/request", postJson("", { email: "reset@example.com" }));
  assert.equal(email.sent.length, 1, "repeat requests inside the cooldown do not send more mail");

  const weak = await call(env, "/api/auth/password-reset/complete", postJson("", { token, password: "short" }));
  assert.equal(weak.status, 400);
  const newPassword = "a-different-long-passphrase-77";
  const done = await call(env, "/api/auth/password-reset/complete", postJson("", { token, password: newPassword }));
  assert.equal(done.status, 200, await done.clone().text());
  assert.match(done.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal((await me(env, cookie)).authenticated, false, "existing sessions are revoked");
  assert.equal((await me(env, otherCookie)).authenticated, false);
  assert.equal(db.prepare("select count(*) as n from sessions").get().n, 0);

  const reuse = await call(env, "/api/auth/password-reset/complete", postJson("", { token, password: "yet-another-long-passphrase-88" }));
  assert.equal(reuse.status, 400, "reset tokens are single use");
  assert.equal((await login(env, "reset@example.com", PASSWORD)).status, 400);
  assert.equal((await login(env, "reset@example.com", newPassword)).status, 200);

  env.TEST_CLIENT_IP = `${env.TEST_CLIENT_IP}-b`;
  db.prepare("update email_tokens set created_at = ?").run(new Date(Date.now() - 2 * 60_000).toISOString());
  await call(env, "/api/auth/password-reset/request", postJson("", { email: "reset@example.com" }));
  assert.equal(email.sent.length, 2);
  const expiring = tokenFromEmail(email.sent[1], "/reset-password");
  db.prepare("update email_tokens set expires_at = ? where token_hash = ?").run(new Date(Date.now() - 1000).toISOString(), sha256Hex(expiring));
  const expired = await call(env, "/api/auth/password-reset/complete", postJson("", { token: expiring, password: "expired-token-passphrase-99" }));
  assert.equal(expired.status, 400);
  assert.equal((await login(env, "reset@example.com", newPassword)).status, 200);
});

test("password reset requests are rate limited", async () => {
  const { env } = await emailEnv();
  const statuses = [];
  for (let attempt = 0; attempt < 12; attempt += 1) {
    statuses.push((await call(env, "/api/auth/password-reset/request", postJson("", { email: `r${attempt}@example.com` }))).status);
  }
  assert.ok(statuses.slice(0, 10).every((status) => status === 200));
  assert.equal(statuses.at(-1), 429);
});

test("without an email binding reset and verification return 503 and are not enforced", async () => {
  const { env } = await createEnv({ CONTROL_PLANE_AUTH_MODE: "password" });
  const cookie = await signup(env, "nomail@example.com");
  assert.equal((await me(env, cookie)).emailEnabled, false);
  await createRuntime(env, cookie, "nomail");
  for (const [route, body] of [
    ["/api/auth/password-reset/request", { email: "nomail@example.com" }],
    ["/api/auth/password-reset/complete", { token: "x".repeat(43), password: PASSWORD }],
    ["/api/auth/email/verify", { token: "x".repeat(43) }],
    ["/api/auth/email/resend", {}]
  ]) {
    const response = await call(env, route, postJson(cookie, body));
    assert.equal(response.status, 503, route);
    assert.equal((await response.json()).error, "Email is not configured on this server.");
  }
});

test("email verification migration grandfathers existing password accounts", async () => {
  const db = new DatabaseSync(":memory:");
  const migrations = await migrationFiles();
  const index = migrations.findIndex((migration) => migration.sql.includes("email_verified_at"));
  assert.ok(index > 0);
  for (const migration of migrations.slice(0, index)) db.exec(migration.sql);
  db.prepare(
    "insert into password_credentials (user_id, email, password_hash, failed_attempts, password_changed_at, created_at, updated_at) values ('u1', 'old@example.com', 'h', '0', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')"
  ).run();
  for (const migration of migrations.slice(index)) db.exec(migration.sql);
  assert.equal(db.prepare("select email_verified_at from password_credentials where user_id = 'u1'").get().email_verified_at, "2026-01-01T00:00:00.000Z");
});

test("admin routes answer 404 unless the caller is a listed admin with a verified email", async () => {
  const { env, db } = await adminEnv();
  const userCookie = await signup(env, "user@example.com");
  const adminCookie = await signup(env, ADMIN);
  const anonymous = "";

  for (const cookie of [anonymous, userCookie, adminCookie]) {
    for (const route of Object.values(adminRoutes)) {
      const url = buildPath(route.path, { id: "x" });
      const response = await call(env, url, route.method === "GET" ? { headers: { cookie } } : postJson(cookie, {}));
      assert.equal(response.status, 404, `${route.method} ${route.path}`);
    }
  }
  assert.equal((await me(env, adminCookie)).user.admin, false, "unverified email is not enough");

  db.prepare("update password_credentials set email_verified_at = created_at").run();
  assert.equal((await me(env, adminCookie)).user.admin, true);
  assert.equal((await me(env, userCookie)).user.admin, false);
  assert.equal((await adminGet(env, userCookie, adminRoutes.users.path)).status, 404);

  const users = await (await adminGet(env, adminCookie, adminRoutes.users.path)).json();
  assert.equal(users.total, 2);
  assert.deepEqual(users.items.map((user) => user.email).sort(), [ADMIN, "user@example.com"]);
  assert.ok(users.items.every((user) => user.emailVerified && user.termsAcceptedAt));
  const search = await (await adminGet(env, adminCookie, `${adminRoutes.users.path}?q=USER@`)).json();
  assert.deepEqual(search.items.map((user) => user.email), ["user@example.com"]);

  await createRuntime(env, userCookie, "listed");
  const runtimes = await (await adminGet(env, adminCookie, adminRoutes.runtimes.path)).json();
  assert.equal(runtimes.total, 1);
  assert.equal(runtimes.items[0].slug, "listed");
  assert.equal(runtimes.items[0].ownerEmail, "user@example.com");
  const overview = await (await adminGet(env, adminCookie, adminRoutes.overview.path)).json();
  assert.equal(overview.users, 2);
  assert.equal(overview.runtimes, 1);
  assert.deepEqual(overview.settings, { signupsOpen: true, relayPaused: false, maxRuntimesPerUser: null });
});

test("suspension blocks sign-in, tokens, connectors and the relay until lifted", async (t) => {
  const { env, db, adminCookie, userCookie, userId } = await adminSetup();
  const { runtime, connect } = await connectRuntime(t, env, userCookie, "suspend-me");
  const tokens = await authorize(env, userCookie, `${runtime.publicUrl}/mcp`);
  assert.equal((await mcpPost(env, runtime)).status, 200);

  const suspended = await adminPost(env, adminCookie, adminRoutes.suspendUser, userId, { reason: "phishing pages" });
  assert.equal(suspended.status, 200, await suspended.clone().text());
  assert.equal(db.prepare("select count(*) as n from sessions where user_id = ?").get(userId).n, 0);
  assert.equal((await me(env, userCookie)).authenticated, false);

  const login = await call(env, "/api/auth/login", postJson("", { email: "user@example.com", password: PASSWORD }));
  assert.equal(login.status, 403);
  assert.deepEqual(await login.json(), { error: "This account is suspended. Contact contact@oct4pie.me." });
  const refused = await refresh(env, tokens.clientId, tokens.refresh_token);
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /suspended/);
  assert.equal((await connect()).status, 403);
  const relay = await mcpPost(env, runtime);
  assert.equal(relay.status, 403);
  assert.deepEqual(await relay.json(), { error: "runtime_suspended" });

  assert.equal((await adminPost(env, adminCookie, adminRoutes.unsuspendUser, userId)).status, 200);
  const back = await call(env, "/api/auth/login", postJson("", { email: "user@example.com", password: PASSWORD }));
  assert.equal(back.status, 200);
  assert.equal((await refresh(env, tokens.clientId, tokens.refresh_token)).status, 200);
  assert.equal((await connect()).status, 200);
  assert.equal((await mcpPost(env, runtime)).status, 200);
});

test("admins cannot suspend themselves", async () => {
  const { env, db, adminCookie } = await adminSetup();
  const adminId = db.prepare("select id from users where email = ?").get(ADMIN).id;
  const response = await adminPost(env, adminCookie, adminRoutes.suspendUser, adminId, { reason: "oops" });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "You cannot suspend your own account.");
  assert.equal(db.prepare("select suspended_at from users where id = ?").get(adminId).suspended_at, null);
  assert.equal(db.prepare("select count(*) as n from admin_audit_log").get().n, 0);
});

test("a paused relay answers 503 for every runtime", async (t) => {
  const { env, adminCookie, userCookie } = await adminSetup();
  const { runtime } = await connectRuntime(t, env, userCookie, "paused");
  assert.equal((await adminPost(env, adminCookie, adminRoutes.updateSettings, undefined, { relayPaused: true })).status, 200);

  const relay = await mcpPost(env, runtime);
  assert.equal(relay.status, 503);
  assert.deepEqual(await relay.json(), { error: "relay_paused" });
  assert.equal((await call(env, `${runtime.publicUrl}/health`)).status, 503);
  // Unknown hosts are turned away before the pause is read.
  assert.equal((await call(env, "https://other-rt.vynodea.dev/health")).status, 404);

  assert.equal((await adminPost(env, adminCookie, adminRoutes.updateSettings, undefined, { relayPaused: false })).status, 200);
  assert.equal((await mcpPost(env, runtime)).status, 200);
});

test("a setup code links one computer once, and only before it expires", async () => {
  const { env, db, userCookie } = await adminSetup();
  const runtime = await createRuntime(env, userCookie, "setup-code");
  const tokensBefore = db.prepare("select count(*) as n from runtime_connector_tokens where runtime_id = ?").get(runtime.id).n;

  const created = await call(env, `/api/runtimes/${runtime.id}/setup-code`, postJson(userCookie));
  assert.equal(created.status, 200, await created.clone().text());
  const { code, expiresAt } = await created.json();
  assert.match(code, /^([0-9A-HJKMNP-TV-Z]{4}-){5}[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.ok(Date.parse(expiresAt) - Date.now() <= 10 * 60 * 1000);
  // Only a hash is stored, and no connector token exists until the code is used.
  assert.equal(db.prepare("select count(*) as n from setup_codes where code_hash like '%' || ? || '%'").get(code).n, 0);
  assert.equal(db.prepare("select count(*) as n from runtime_connector_tokens where runtime_id = ?").get(runtime.id).n, tokensBefore);

  // Spaces, dashes and case don't matter when pasting.
  const exchanged = await call(env, "/api/local-setup/exchange", postJson("", { code: ` ${code.replaceAll("-", " ").toLowerCase()} ` }));
  assert.equal(exchanged.status, 200, await exchanged.clone().text());
  const bundle = await exchanged.json();
  assert.equal(bundle.runtimeId, runtime.id);
  assert.equal(bundle.slug, "setup-code");
  assert.match(bundle.connectorToken, /^vyn_rt_/);
  assert.deepEqual(Object.keys(bundle).sort(), ["connectorToken", "mcpUrl", "publicUrl", "runtimeId", "slug"]);
  assert.equal(db.prepare("select count(*) as n from runtime_connector_tokens where runtime_id = ?").get(runtime.id).n, tokensBefore + 1);

  const again = await call(env, "/api/local-setup/exchange", postJson("", { code }));
  assert.equal(again.status, 400);
  assert.match((await again.json()).error, /not valid or has expired/);

  const expired = await (await call(env, `/api/runtimes/${runtime.id}/setup-code`, postJson(userCookie))).json();
  db.prepare("update setup_codes set expires_at = '2000-01-01T00:00:00.000Z'").run();
  assert.equal((await call(env, "/api/local-setup/exchange", postJson("", { code: expired.code }))).status, 400);

  // A code made for the browser redirect works only with the waiting CLI's verifier.
  const verifier = "v".repeat(43);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const bound = await (await call(env, `/api/runtimes/${runtime.id}/setup-code`, postJson(userCookie, { challenge }))).json();
  const stolen = await call(env, "/api/local-setup/exchange", postJson("", { code: bound.code }));
  assert.equal(stolen.status, 400);
  assert.match((await stolen.json()).error, /belongs to another login/);
  const boundAgain = await (await call(env, `/api/runtimes/${runtime.id}/setup-code`, postJson(userCookie, { challenge }))).json();
  assert.equal((await call(env, "/api/local-setup/exchange", postJson("", { code: boundAgain.code, verifier: "w".repeat(43) }))).status, 400);
  const boundOk = await (await call(env, `/api/runtimes/${runtime.id}/setup-code`, postJson(userCookie, { challenge }))).json();
  assert.equal((await call(env, "/api/local-setup/exchange", postJson("", { code: boundOk.code, verifier }))).status, 200);

  // A write with the sign-in cookie from a sibling host is refused.
  const sibling = await call(env, `/api/runtimes/${runtime.id}/setup-code`, { ...postJson(userCookie), headers: { ...postJson(userCookie).headers, "sec-fetch-site": "same-site" } });
  assert.equal(sibling.status, 403);

  // Rotating the connector token (unlinking the computer) voids codes not used yet.
  const beforeRotate = await (await call(env, `/api/runtimes/${runtime.id}/setup-code`, postJson(userCookie))).json();
  assert.equal((await call(env, `/api/runtimes/${runtime.id}/rotate-connector-token`, postJson(userCookie))).status, 200);
  assert.equal((await call(env, "/api/local-setup/exchange", postJson("", { code: beforeRotate.code }))).status, 400);

  const revokedCode = await (await call(env, `/api/runtimes/${runtime.id}/setup-code`, postJson(userCookie))).json();
  assert.equal((await call(env, `/api/runtimes/${runtime.id}/revoke`, postJson(userCookie))).status, 200);
  assert.equal((await call(env, "/api/local-setup/exchange", postJson("", { code: revokedCode.code }))).status, 400);

  // Codes are made only for your own runtimes, and only when signed in.
  const other = await createRuntime(env, userCookie, "setup-other");
  const stranger = await signup(env, "stranger@example.com");
  db.prepare("update password_credentials set email_verified_at = created_at").run();
  assert.equal((await call(env, `/api/runtimes/${other.id}/setup-code`, postJson(stranger))).status, 404);
  assert.equal((await call(env, `/api/runtimes/${other.id}/setup-code`, postJson(""))).status, 401);
});

test("admins can change the runtime limit per user", async () => {
  const { env, adminCookie, userCookie } = await adminSetup();
  const set = await adminPost(env, adminCookie, adminRoutes.updateSettings, undefined, { maxRuntimesPerUser: 1 });
  assert.equal((await set.json()).maxRuntimesPerUser, 1);
  await createRuntime(env, userCookie, "limit-one");
  const blocked = await call(env, "/api/runtimes", postJson(userCookie, { slug: "limit-two" }));
  assert.equal(blocked.status, 429);
  assert.match((await blocked.json()).error, /Runtime limit reached \(1\/1\)/);

  await adminPost(env, adminCookie, adminRoutes.updateSettings, undefined, { maxRuntimesPerUser: null });
  await createRuntime(env, userCookie, "limit-two");
});

test("closed sign-ups block new accounts but not existing ones", async () => {
  const { env, adminCookie } = await adminSetup();
  const closed = await adminPost(env, adminCookie, adminRoutes.updateSettings, undefined, { signupsOpen: false });
  assert.deepEqual(await closed.json(), { signupsOpen: false, relayPaused: false, maxRuntimesPerUser: null });

  const blocked = await call(env, "/api/auth/signup", postJson("", { email: "late@example.com", password: PASSWORD }));
  assert.equal(blocked.status, 403);
  assert.deepEqual(await blocked.json(), { error: "New sign-ups are closed right now." });
  assert.equal((await login(env, "user@example.com", PASSWORD)).status, 200);

  await adminPost(env, adminCookie, adminRoutes.updateSettings, undefined, { signupsOpen: true });
  await signup(env, "late@example.com");
});

test("sign-up records terms acceptance and older accounts can accept later", async () => {
  const { env, db } = await emailEnv();
  const cookie = await signup(env, "terms@example.com");
  const row = db.prepare("select terms_accepted_at, terms_version from users where email = ?").get("terms@example.com");
  assert.ok(row.terms_accepted_at);
  assert.equal(row.terms_version, TERMS_VERSION);
  assert.equal((await me(env, cookie)).user.termsAccepted, true);

  db.prepare("update users set terms_accepted_at = null, terms_version = null").run();
  assert.equal((await me(env, cookie)).user.termsAccepted, false);
  assert.equal((await call(env, "/api/auth/terms/accept", postJson("", {}))).status, 401);
  assert.equal((await call(env, "/api/auth/terms/accept", postJson(cookie, {}))).status, 200);
  assert.equal((await me(env, cookie)).user.termsAccepted, true);
  assert.equal(db.prepare("select terms_version from users").get().terms_version, TERMS_VERSION);
});

test("runtime health checks the machine, not just the heartbeat", async (t) => {
  const { env, userCookie } = await adminSetup();
  const { runtime } = await connectRuntime(t, env, userCookie, "gone");
  assert.equal((await call(env, `${runtime.publicUrl}/health`)).status, 200);

  const connectedFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "gone-tunnel.trycloudflare.com") return new Response("", { status: 530 });
    return connectedFetch(input, init);
  };
  t.after(() => {
    globalThis.fetch = connectedFetch;
  });
  const health = await call(env, `${runtime.publicUrl}/health`);
  assert.equal(health.status, 503);
  assert.equal((await health.json()).status, "unreachable");
  const relay = await mcpPost(env, runtime);
  assert.equal(relay.status, 503);
  assert.equal((await relay.json()).error, "runtime_offline");
});

test("MCP bursts and health probes have independent limits", async (t) => {
  const { env, userCookie } = await adminSetup();
  const { runtime } = await connectRuntime(t, env, userCookie, "bursts");
  const limits = memoryRateLimiters();
  const bind = (limiter) => ({ limit: async ({ key }) => ({ success: await limiter.limit(key) }) });
  env.RUNTIME_MCP_RATE_LIMITER = bind(limits.runtimeMcp);
  env.RUNTIME_HEALTH_RATE_LIMITER = bind(limits.runtimeHealth);
  for (let i = 0; i < 999; i++) assert.equal(await limits.runtimeMcp.limit(runtime.id), true);
  assert.equal((await mcpPost(env, runtime)).status, 200);
  const limited = await mcpPost(env, runtime);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "10");
  for (let i = 0; i < 119; i++) assert.equal(await limits.runtimeHealth.limit(runtime.id), true);
  assert.equal((await call(env, `${runtime.publicUrl}/health`)).status, 200);
  assert.equal((await call(env, `${runtime.publicUrl}/health`)).status, 503);
});

test("proxied MCP POSTs are counted per runtime per day", async (t) => {
  const { env, db, adminCookie, userCookie } = await adminSetup();
  const { runtime } = await connectRuntime(t, env, userCookie, "counted");
  for (let index = 0; index < 3; index += 1) assert.equal((await mcpPost(env, runtime)).status, 200);
  assert.equal((await call(env, `${runtime.publicUrl}/health`)).status, 200);

  const today = new Date().toISOString().slice(0, 10);
  assert.deepEqual(
    db.prepare("select runtime_id, day, requests from runtime_usage_daily").all().map((row) => ({ ...row })),
    [{ runtime_id: runtime.id, day: today, requests: 3 }]
  );
  const runtimes = await (await adminGet(env, adminCookie, adminRoutes.runtimes.path)).json();
  assert.equal(runtimes.items[0].requestsToday, 3);
  assert.equal(runtimes.items[0].requestsWeek, 3);
  assert.equal((await (await adminGet(env, adminCookie, adminRoutes.overview.path)).json()).requestsToday, 3);
});

test("a five-minute heartbeat repeats the handshake with one D1 row written", async (t) => {
  const { env, db, userCookie } = await adminSetup();
  const { connect } = await connectRuntime(t, env, userCookie, "heartbeat");
  const changes = () => db.prepare("select total_changes() as n").get().n;
  const before = changes();
  const fetch = globalThis.fetch;
  let checks = 0;
  globalThis.fetch = (input, init) => {
    if (new Headers(init?.headers).has("x-vynodea-connector-challenge")) checks++;
    return fetch(input, init);
  };
  const response = await connect();
  assert.equal(response.status, 200);
  assert.equal((await response.json()).heartbeatIntervalMs, 300_000);
  assert.equal(checks, 1);
  assert.equal(changes() - before, 1);
});

test("the shared machine picker prefers a live machine over a newer stale one", async (t) => {
  const { env, db, userCookie } = await adminSetup();
  const live = (await connectRuntime(t, env, userCookie, "live-one")).runtime;
  const stale = (await connectRuntime(t, env, userCookie, "stale-one")).runtime;
  // D1 returns newest first. Both rows still say connected until liveness is computed.
  db.prepare("update runtime_registrations set created_at = ? where id = ?").run("2020-01-01T00:00:00Z", live.id);
  db.prepare("update runtime_registrations set target_updated_at = ? where id = ?").run(new Date(Date.now() - 20 * 60_000).toISOString(), stale.id);
  const { form } = await authorizationRequest(env, "https://mcp.vynodea.dev/mcp");
  const page = await call(env, `/oauth/authorize?${form}`, { headers: { cookie: userCookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes(`value="${live.id}" checked`));
  assert.match(html, /<code>live-one<\/code> <span class="meta">online<\/span>/);
  assert.match(html, /<code>stale-one<\/code> <span class="meta">offline<\/span>/);
  assert.equal((await mcpPost(env, live)).status, 200);
  assert.equal((await mcpPost(env, stale)).status, 503);
});

test("Remote reserves the final daily call once across machines and keeps discovery available", async (t) => {
  const { env, db, userCookie } = await adminSetup();
  const a = (await connectRuntime(t, env, userCookie, "quota-one")).runtime;
  const b = (await connectRuntime(t, env, userCookie, "quota-two")).runtime;
  const url = (runtime) => runtime.publicUrl + "/mcp";
  const first = await authorize(env, userCookie, url(a));
  const second = await authorize(env, userCookie, url(b));
  const shared = "https://mcp.vynodea.dev/mcp";
  const common = await authorize(env, userCookie, shared);
  env.VYNODEA_DAILY_TOOL_LIMIT = "1";
  const tool = (target, grant, id) => call(env, target, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + grant.access_token },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "runtime_status", arguments: {} } })
  });
  assert.equal((await mcpPost(env, a)).status, 200);
  const responses = await Promise.all([tool(url(a), first, 0), tool(url(b), second, "second")]);
  const bodies = await Promise.all(responses.map((res) => res.json()));
  assert.deepEqual(responses.map((res) => res.status), [200, 200]);
  const denied = bodies.filter((body) => body.result.isError);
  assert.equal(denied.length, 1);
  assert.equal(denied[0].id, bodies[0].result.isError ? 0 : "second");
  const nextDay = new Date();
  nextDay.setUTCHours(24, 0, 0, 0);
  assert.deepEqual(denied[0].result.structuredContent, { code: "DAILY_TOOL_LIMIT", resetAt: nextDay.toISOString() });
  assert.equal((await (await tool(shared, common, "shared")).json()).result.isError, true);
  assert.equal((await mcpPost(env, b)).status, 200);
  assert.equal(db.prepare("select sum(tool_calls) as n from runtime_usage_daily").get().n, 1);
  db.prepare("update runtime_usage_daily set day = '2000-01-01'").run();
  assert.equal((await (await tool(url(a), first, 2)).json()).result.isError, undefined);
  env.VYNODEA_DAILY_TOOL_LIMIT = "0";
  assert.equal((await (await tool(url(a), first, 3)).json()).result.isError, undefined);
});

test("every admin action writes one audit row", async (t) => {
  const { env, db, adminCookie, userCookie, userId } = await adminSetup();
  const { runtime } = await connectRuntime(t, env, userCookie, "audited");
  const steps = [
    [adminRoutes.suspendUser, userId, { reason: "spam" }],
    [adminRoutes.unsuspendUser, userId],
    [adminRoutes.revokeSessions, userId],
    [adminRoutes.disconnectRuntime, runtime.id],
    [adminRoutes.deleteRuntime, runtime.id],
    [adminRoutes.updateSettings, undefined, { signupsOpen: false }]
  ];
  for (const [route, id, body] of steps) {
    const response = await adminPost(env, adminCookie, route, id, body);
    assert.equal(response.status, 200, `${route.path}: ${await response.clone().text()}`);
  }

  const rows = db.prepare("select admin_email, action, target, reason from admin_audit_log order by rowid").all().map((row) => ({ ...row }));
  assert.deepEqual(rows, [
    { admin_email: ADMIN, action: "user.suspend", target: "user@example.com", reason: "spam" },
    { admin_email: ADMIN, action: "user.unsuspend", target: "user@example.com", reason: null },
    { admin_email: ADMIN, action: "user.revoke_sessions", target: "user@example.com", reason: null },
    { admin_email: ADMIN, action: "runtime.disconnect", target: "audited", reason: null },
    { admin_email: ADMIN, action: "runtime.delete", target: "audited", reason: null },
    { admin_email: ADMIN, action: "settings.update", target: "signupsOpen=false", reason: null }
  ]);
  const stored = db.prepare("select status, target_url from runtime_registrations where id = ?").get(runtime.id);
  assert.deepEqual({ ...stored }, { status: "revoked", target_url: null });
  const overview = await (await adminGet(env, adminCookie, adminRoutes.overview.path)).json();
  assert.equal(overview.audit.length, 6);
});

async function adminEnv() {
  const created = await emailEnv();
  created.env.VYNODEA_ADMIN_EMAILS = " Admin@Example.com ,ops@example.com";
  return created;
}

async function adminSetup() {
  const { env, db } = await adminEnv();
  const adminCookie = await signup(env, ADMIN);
  const userCookie = await signup(env, "user@example.com");
  db.prepare("update password_credentials set email_verified_at = created_at").run();
  const userId = db.prepare("select id from users where email = 'user@example.com'").get().id;
  return { env, db, adminCookie, userCookie, userId };
}

function adminGet(env, cookie, url) {
  return call(env, url, { headers: { cookie } });
}

function adminPost(env, cookie, route, id, body) {
  return call(env, id ? buildPath(route.path, { id }) : route.path, postJson(cookie, body));
}

async function connectRuntime(t, env, cookie, slug) {
  const runtime = await createRuntime(env, cookie, slug);
  const bundle = await (await call(env, `/api/runtimes/${runtime.id}/connection-bundle`, { headers: { cookie } })).json();
  const target = `https://${slug}-tunnel.trycloudflare.com`;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== target) return originalFetch(input, init);
    if (url.pathname === "/health") {
      const challenge = new Headers(init?.headers).get("x-vynodea-connector-challenge");
      if (!challenge) return Response.json({ ok: true });
      return Response.json({ ok: true, challenge, proof: createHmac("sha256", bundle.connectorToken).update(challenge).digest("base64url") });
    }
    return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const connect = () =>
    call(env, `/api/connectors/${slug}/target`, {
      method: "POST",
      headers: { authorization: `Bearer ${bundle.connectorToken}`, "content-type": "application/json" },
      body: JSON.stringify({ targetUrl: target })
    });
  assert.equal((await connect()).status, 200);
  return { runtime, connect };
}

function mcpPost(env, runtime) {
  return call(env, `${runtime.publicUrl}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
  });
}

function fakeEmail() {
  return {
    sent: [],
    async send(message) {
      this.sent.push(message);
      return { messageId: `msg-${this.sent.length}` };
    }
  };
}

async function emailEnv() {
  const email = fakeEmail();
  const created = await createEnv({ CONTROL_PLANE_AUTH_MODE: "password", EMAIL: email, EMAIL_FROM: "noreply@vynodea.dev" });
  return { ...created, email };
}

async function signup(env, address, password = PASSWORD) {
  const response = await call(env, "/api/auth/signup", postJson("", { email: address, password }));
  assert.equal(response.status, 200, await response.clone().text());
  return response.headers.get("set-cookie").split(";")[0];
}

function login(env, address, password) {
  return call(env, "/api/auth/login", postJson("", { email: address, password }));
}

async function me(env, cookie) {
  return (await call(env, "/api/auth/me", { headers: { cookie } })).json();
}

function tokenFromEmail(message, page) {
  const match = message.text.match(/https:\/\/vynodea\.dev\/#(\/[a-z-]+)\?token=([\w-]+)/);
  assert.ok(match, `no link in ${message.text}`);
  assert.equal(match[1], page);
  return match[2];
}

async function migrationFiles() {
  const migrationDir = path.resolve("apps/control-plane/migrations");
  const names = (await fs.readdir(migrationDir)).filter((name) => name.endsWith(".sql")).sort();
  return Promise.all(names.map(async (name) => ({ name, sql: await fs.readFile(path.join(migrationDir, name), "utf8") })));
}

async function createEnv(extra = {}) {
  const db = new DatabaseSync(":memory:");
  for (const migration of await migrationFiles()) db.exec(migration.sql);
  const env = {
    TEST_CLIENT_IP: `198.51.100.${randomBytes(2).readUInt16BE() % 250}-${randomBytes(4).toString("hex")}`,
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
  const request = new Request(new URL(url, "https://vynodea.dev"), init);
  request.headers.set("cf-connecting-ip", env.TEST_CLIENT_IP);
  return worker.fetch(request, env, ctx).then(async (response) => {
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

async function authorizationRequest(env, resource) {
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
    code_challenge_method: "S256"
  });
  return { clientId, redirectUri, verifier, form };
}

async function authorize(env, cookie, resource) {
  const { clientId, redirectUri, verifier, form } = await authorizationRequest(env, resource);
  form.set("decision", "approve");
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
