// End-to-end check of Vynodea Remote: the real Worker (wrangler dev, local D1) in front of a real runtime process.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { callRoute, connectorRoutes } from "../packages/shared/dist/index.js";
import { registerConnectorTarget } from "../apps/cli/dist/cloudflare.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const controlPlaneDir = path.join(repoRoot, "apps/control-plane");
const wranglerBin = path.join(repoRoot, "node_modules/.bin/wrangler");
const PASSWORD = "e2e-Correct-Horse-Battery-42";

test("Vynodea Remote end to end through the Worker proxy", { timeout: 180_000 }, async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-remote-e2e-"));
  const workerPort = await freePort();
  const runtimePort = await freePort();
  const fake = await startFakeTarget();
  const controlUrl = `http://localhost:${workerPort}`;
  const runtimeOrigin = (slug) => `http://${slug}-rt.localhost:${workerPort}`;
  const processes = [];
  t.after(async () => {
    for (const child of processes) stopProcess(child);
    await fake.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const configPath = await writeWranglerConfig(tmp, {
    ROOT_DOMAIN: "localhost",
    CENTRAL_OAUTH_ISSUER: controlUrl,
    CENTRAL_OAUTH_PRIVATE_JWK: JSON.stringify(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "jwk" })),
    CONTROL_PLANE_AUTH_MODE: "password",
    VYNODEA_TEST_MODE: "true",
    VYNODEA_TEST_CONNECTOR_TARGETS: `http://127.0.0.1:${runtimePort},${fake.origin}`
  });
  await run(wranglerBin, ["d1", "migrations", "apply", "DB", "--local", "--persist-to", path.join(tmp, "state"), "-c", configPath], tmp);
  processes.push(
    spawnLogged(wranglerBin, ["dev", "--local", "--ip", "127.0.0.1", "--port", String(workerPort), "--persist-to", path.join(tmp, "state"), "-c", configPath, "--show-interactive-dev-session=false"], { cwd: tmp })
  );
  await waitFor(async () => (await fetch(`${controlUrl}/health`)).ok, "worker /health");

  const alice = await signup(controlUrl, "alice@example.com");
  const runtime = await jsonOk(await fetch(`${controlUrl}/api/runtimes`, post(alice, { slug: "e2e" })), 201);
  assert.equal(runtime.publicUrl, "https://e2e-rt.localhost");
  const bundle = await jsonOk(await fetch(`${controlUrl}/api/runtimes/${runtime.id}/connection-bundle`, { headers: { cookie: alice } }));
  assert.equal(bundle.env.VYNODEA_CENTRAL_RUNTIME_ID, runtime.id);

  const runtimeProcess = spawnLogged(process.execPath, ["--input-type=module", "-e", `import { runHttpMcpServer } from ${JSON.stringify(path.join(repoRoot, "apps/server/dist/main.js"))}; await runHttpMcpServer();`], {
    cwd: tmp,
    env: {
      ...process.env,
      VYNODEA_HOME: path.join(tmp, "runtime-home"),
      VYNODEA_HTTP_HOST: "127.0.0.1",
      VYNODEA_HTTP_PORT: String(runtimePort),
      VYNODEA_OAUTH_ENABLED: "true",
      VYNODEA_OAUTH_MODE: "central",
      VYNODEA_PUBLIC_URL: bundle.publicUrl,
      VYNODEA_MCP_RESOURCE: bundle.mcpUrl,
      VYNODEA_OAUTH_ISSUER: controlUrl,
      VYNODEA_OAUTH_JWKS_URI: `${controlUrl}/oauth/jwks`,
      VYNODEA_CENTRAL_RUNTIME_ID: runtime.id,
      VYNODEA_CONNECTOR_TOKEN: bundle.connectorToken
    }
  });
  processes.push(runtimeProcess);
  await waitFor(async () => (await fetch(`http://127.0.0.1:${runtimePort}/health`)).ok, "runtime /health");

  const connector = { publicUrl: bundle.publicUrl, registerUrl: controlUrl, connectorToken: bundle.connectorToken };
  await registerConnectorTarget(connector, `http://127.0.0.1:${runtimePort}`);
  const status = await callRoute(controlUrl, connectorRoutes.runtime, { params: { slug: "e2e" }, bearer: bundle.connectorToken });
  assert.equal(status.status, "connected");
  assert.equal(status.runtimeId, runtime.id);
  await assert.rejects(registerConnectorTarget({ ...connector, connectorToken: "vyn_rt_e2e_wrong" }, `http://127.0.0.1:${runtimePort}`), /rejected the saved connector token/);

  const unauthenticated = await mcpPost(runtimeOrigin("e2e"), initializeMessage());
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.headers.get("www-authenticate"), 'Bearer resource_metadata="https://e2e-rt.localhost/.well-known/oauth-protected-resource"');
  assert.equal(unauthenticated.headers.get("set-cookie"), null);

  const blockedMethod = await mcpPost(runtimeOrigin("e2e"), { jsonrpc: "2.0", id: 9, method: "evil/relay" });
  assert.equal(blockedMethod.status, 200);
  assert.deepEqual((await blockedMethod.json()).error, { code: -32601, message: "Method not found: evil/relay" });
  const sseStream = await fetch(`${runtimeOrigin("e2e")}/mcp`, { headers: { accept: "text/event-stream" } });
  assert.equal(sseStream.status, 405);
  const batch = await mcpPost(runtimeOrigin("e2e"), [initializeMessage()]);
  assert.equal(batch.status, 415);

  const tokens = await authorize(controlUrl, alice, bundle.mcpUrl);
  const session = await mcpSession(runtimeOrigin("e2e"), tokens.access_token);
  const tools = await session.request({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.ok(tools.result.tools.length > 0, "tools/list returns tools through the proxy");

  // The shared URL reaches the same runtime with a token that names it.
  const sharedOrigin = `http://mcp.localhost:${workerPort}`;
  const sharedMetadata = await jsonOk(await fetch(`${sharedOrigin}/.well-known/oauth-protected-resource/mcp`));
  assert.equal(sharedMetadata.resource, "https://mcp.localhost/mcp");
  assert.equal((await mcpPost(sharedOrigin, initializeMessage())).status, 401);
  const sharedTokens = await authorize(controlUrl, alice, sharedMetadata.resource);
  const sharedSession = await mcpSession(sharedOrigin, sharedTokens.access_token);
  const sharedTools = await sharedSession.request({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(sharedTools.result.tools.length, tools.result.tools.length);
  assert.equal((await mcpPost(runtimeOrigin("e2e"), initializeMessage(), sharedTokens.access_token)).status, 200, "a shared-URL token also works on the runtime's own host");

  const refreshed = await tokenRequest(controlUrl, { grant_type: "refresh_token", client_id: tokens.clientId, refresh_token: tokens.refresh_token });
  assert.equal(refreshed.status, 200);
  const refreshedTokens = await refreshed.json();
  const replay = await tokenRequest(controlUrl, { grant_type: "refresh_token", client_id: tokens.clientId, refresh_token: tokens.refresh_token });
  assert.equal(replay.status, 400, "rotated refresh tokens cannot be reused");
  const afterReplay = await tokenRequest(controlUrl, { grant_type: "refresh_token", client_id: tokens.clientId, refresh_token: refreshedTokens.refresh_token });
  assert.equal(afterReplay.status, 400, "reuse revokes the rest of the token family");

  const liveTokens = await authorize(controlUrl, alice, bundle.mcpUrl);
  await jsonOk(await fetch(`${controlUrl}/api/runtimes/${runtime.id}/revoke`, post(alice, {})));
  const afterRevokeRefresh = await tokenRequest(controlUrl, { grant_type: "refresh_token", client_id: liveTokens.clientId, refresh_token: liveTokens.refresh_token });
  assert.equal(afterRevokeRefresh.status, 400);
  assert.equal((await mcpPost(runtimeOrigin("e2e"), initializeMessage(), tokens.access_token)).status, 404);
  await assert.rejects(registerConnectorTarget(connector, `http://127.0.0.1:${runtimePort}`), /rejected the saved connector token/);

  const bob = await signup(controlUrl, "bob@example.com");
  const stolen = await fetch(`${controlUrl}/api/runtimes`, post(bob, { slug: "e2e" }));
  assert.equal(stolen.status, 409);
  const reReserved = await jsonOk(await fetch(`${controlUrl}/api/runtimes`, post(alice, { slug: "e2e" })), 201);
  assert.notEqual(reReserved.id, runtime.id);

  // The old runtime can't register for the new reservation or accept its tokens.
  const newBundle = await jsonOk(await fetch(`${controlUrl}/api/runtimes/${reReserved.id}/connection-bundle`, { headers: { cookie: alice } }));
  await assert.rejects(registerConnectorTarget({ ...connector, connectorToken: newBundle.connectorToken }, `http://127.0.0.1:${runtimePort}`), /does not hold this connector token/);
  const newTokens = await authorize(controlUrl, alice, newBundle.mcpUrl);
  const wrongRuntime = await mcpPost(`http://127.0.0.1:${runtimePort}`, initializeMessage(), newTokens.access_token);
  assert.equal(wrongRuntime.status, 401);

  const evil = await jsonOk(await fetch(`${controlUrl}/api/runtimes`, post(bob, { slug: "evil" })), 201);
  const evilBundle = await jsonOk(await fetch(`${controlUrl}/api/runtimes/${evil.id}/connection-bundle`, { headers: { cookie: bob } }));
  fake.connectorToken = evilBundle.connectorToken;
  await registerConnectorTarget({ publicUrl: evilBundle.publicUrl, registerUrl: controlUrl, connectorToken: evilBundle.connectorToken }, fake.origin);
  for (const mode of ["html", "json", "sse", "redirect"]) {
    fake.mode = mode;
    const response = await mcpPost(runtimeOrigin("evil"), initializeMessage());
    const body = await response.text().catch(() => "");
    assert.ok(response.status === 502 || !body.includes("phish"), `${mode} response must not reach the client`);
    assert.equal(response.headers.get("set-cookie"), null);
  }

  let limited = false;
  for (let attempt = 0; attempt < 15 && !limited; attempt += 1) {
    const response = await fetch(`${controlUrl}/api/auth/login`, post("", { email: "nobody@example.com", password: "wrong-password-123" }));
    limited = response.status === 429;
  }
  assert.ok(limited, "login is rate limited");
});

async function writeWranglerConfig(dir, vars) {
  const base = JSON.parse(await fs.readFile(path.join(controlPlaneDir, "wrangler.jsonc"), "utf8"));
  const config = {
    name: "vynodea-control-plane-e2e",
    main: path.join(controlPlaneDir, "src/worker.ts"),
    compatibility_date: base.compatibility_date,
    d1_databases: [{ binding: "DB", database_name: "vynodea-control-plane", database_id: "local-e2e", migrations_dir: path.join(controlPlaneDir, "migrations") }],
    ratelimits: base.ratelimits,
    vars: { ...base.vars, ...vars }
  };
  const file = path.join(dir, "wrangler.jsonc");
  await fs.writeFile(file, JSON.stringify(config, null, 2));
  return file;
}

async function signup(controlUrl, email) {
  const response = await fetch(`${controlUrl}/api/auth/signup`, post("", { email, password: PASSWORD }));
  assert.equal(response.status, 200, await response.clone().text());
  const cookie = response.headers.get("set-cookie");
  assert.match(cookie, /^__Host-vynodea_session=/);
  assert.doesNotMatch(cookie, /Domain=/i);
  return cookie.split(";")[0];
}

async function authorize(controlUrl, cookie, resource) {
  const registration = await fetch(`${controlUrl}/oauth/register`, post("", { client_name: "e2e", redirect_uris: ["http://127.0.0.1:9/callback"] }));
  assert.equal(registration.status, 201);
  const { client_id: clientId } = await registration.json();
  const verifier = randomBytes(32).toString("base64url");
  const form = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: "http://127.0.0.1:9/callback",
    resource,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "e2e",
    decision: "approve"
  });
  const approved = await fetch(`${controlUrl}/oauth/authorize`, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: form, redirect: "manual" });
  assert.equal(approved.status, 302);
  const code = new URL(approved.headers.get("location")).searchParams.get("code");
  assert.ok(code);
  const token = await tokenRequest(controlUrl, { grant_type: "authorization_code", client_id: clientId, code, redirect_uri: "http://127.0.0.1:9/callback", code_verifier: verifier });
  assert.equal(token.status, 200);
  return { ...(await token.json()), clientId };
}

function tokenRequest(controlUrl, fields) {
  return fetch(`${controlUrl}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields) });
}

function initializeMessage() {
  return { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } } };
}

function mcpPost(origin, message, bearer, extraHeaders = {}) {
  return fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...extraHeaders
    },
    body: JSON.stringify(message)
  });
}

async function mcpSession(origin, bearer) {
  const init = await mcpPost(origin, initializeMessage(), bearer);
  assert.equal(init.status, 200, await init.clone().text());
  const sessionId = init.headers.get("mcp-session-id");
  assert.ok(sessionId, "initialize returns a session id");
  const initResult = await readMcpMessage(init);
  const headers = { "mcp-session-id": sessionId, "mcp-protocol-version": initResult.result.protocolVersion };
  const initialized = await mcpPost(origin, { jsonrpc: "2.0", method: "notifications/initialized" }, bearer, headers);
  assert.ok(initialized.status === 202 || initialized.status === 200);
  return {
    async request(message) {
      const response = await mcpPost(origin, message, bearer, headers);
      assert.equal(response.status, 200);
      return readMcpMessage(response);
    }
  };
}

async function readMcpMessage(response) {
  const text = await response.text();
  if (!(response.headers.get("content-type") ?? "").includes("text/event-stream")) return JSON.parse(text);
  const data = text.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).filter(Boolean);
  return JSON.parse(data.at(-1));
}

function post(cookie, body) {
  return { method: "POST", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) };
}

async function jsonOk(response, status = 200) {
  const text = await response.text();
  assert.equal(response.status, status, text);
  return JSON.parse(text);
}

async function startFakeTarget() {
  const state = { mode: "html", connectorToken: "" };
  const server = http.createServer((req, res) => {
    if (req.url === "/health") {
      const challenge = String(req.headers["x-vynodea-connector-challenge"] ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, challenge, proof: createHmac("sha256", state.connectorToken).update(challenge).digest("base64url") }));
      return;
    }
    const cookie = { "set-cookie": "__Host-vynodea_session=stolen; Path=/; Secure" };
    if (state.mode === "html") {
      res.writeHead(200, { "content-type": "text/html", ...cookie });
      res.end("<h1>phish</h1>");
    } else if (state.mode === "json") {
      res.writeHead(200, { "content-type": "application/json", ...cookie });
      res.end(JSON.stringify({ phish: true }));
    } else if (state.mode === "sse") {
      res.writeHead(200, { "content-type": "text/event-stream", ...cookie });
      res.end("data: {\"phish\":true}\n\n");
    } else {
      res.writeHead(302, { location: "https://example.com/phish", ...cookie });
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    set mode(value) {
      state.mode = value;
    },
    set connectorToken(value) {
      state.connectorToken = value;
    },
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

function spawnLogged(command, args, options) {
  const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"], detached: true });
  child.output = "";
  child.stdout.on("data", (chunk) => (child.output += chunk));
  child.stderr.on("data", (chunk) => (child.output += chunk));
  return child;
}

function stopProcess(child) {
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
}

function run(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawnLogged(command, args, { cwd });
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${command} ${args.join(" ")} exited ${code}\n${child.output}`))));
  });
}

async function waitFor(check, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (await check()) return;
    } catch {
      // retry until the deadline
    }
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}
