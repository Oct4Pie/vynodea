import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StreamableHTTPClientTransport } from "../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js";
import { startHttpServer } from "../apps/server/dist/mcp/httpServer.js";
import { RuntimeController } from "../apps/server/dist/runtime/runtimeController.js";

const execFileAsync = promisify(execFile);

class FakeProvider {
  async createWorkspace() {}
  async destroyWorkspace() {}
  async startWorkspace() {}
  async stopWorkspace() {}
  async getWorkspaceStatus() {
    return "running";
  }
  async exec(input) {
    return { exitCode: 0, stdout: `ran:${input.cmd}`, stderr: "", timedOut: false, risk: "safe" };
  }
  async startProcess() {
    throw new Error("not used in smoke");
  }
  async listServices() {
    return [];
  }
  async getServiceLogs() {
    return "";
  }
  async restartService() {}
  async exposePort() {
    return { host: "127.0.0.1", hostPort: 39000, url: "http://127.0.0.1:39000" };
  }
  async closePort() {}
}

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "devruntime-smoke-oauth-"));
const port = await freePort();
const publicUrl = `http://127.0.0.1:${port}`;
const config = {
  dataDir,
  statePath: path.join(dataDir, "state.json"),
  dbPath: path.join(dataDir, "runtime.sqlite"),
  auditLogPath: path.join(dataDir, "audit.log"),
  workspaceRoot: path.join(dataDir, "workspaces"),
  templatesDir: path.resolve("templates"),
  defaultImage: "fake",
  httpHost: "127.0.0.1",
  httpPort: port,
  allowedOrigins: [],
  publicUrl,
  oauthEnabled: true,
  oauthIssuer: publicUrl,
  mcpResource: `${publicUrl}/mcp`,
  oauthBootstrapSecret: "smoke-secret"
};

const handle = await startHttpServer(new RuntimeController(config, new FakeProvider()), config);
try {
  const doctor = await execFileAsync("node", ["apps/cli/dist/index.js", "doctor", "--remote", handle.url], { cwd: path.resolve(import.meta.dirname, "..") });
  assert.match(doctor.stdout, /ok\s+Protected resource metadata/);
  assert.match(doctor.stdout, /ok\s+MCP auth challenge/);

  const metadata = await fetch(`${publicUrl}/.well-known/oauth-protected-resource`).then((response) => response.json());
  assert.equal(metadata.resource, config.mcpResource);

  const authMetadata = await fetch(`${publicUrl}/.well-known/oauth-authorization-server`).then((response) => response.json());
  const registered = await fetch(authMetadata.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "smoke-oauth",
      grant_types: ["authorization_code"],
      response_types: ["code"],
      redirect_uris: ["http://127.0.0.1/callback"],
      token_endpoint_auth_method: "none"
  })
  }).then(async (response) => {
    if (response.status !== 201) assert.fail(await response.text());
    return response.json();
  });

  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  const authorize = new URL(authMetadata.authorization_endpoint);
  authorize.searchParams.set("client_id", registered.client_id);
  authorize.searchParams.set("redirect_uri", "http://127.0.0.1/callback");
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("scope", "openid workspace:read fs:read git:read");
  authorize.searchParams.set("resource", config.mcpResource);
  authorize.searchParams.set("state", "smoke-state");
  authorize.searchParams.set("code_challenge", challenge);
  authorize.searchParams.set("code_challenge_method", "S256");

  const redirectLocation = await completeAuthorization(authorize);
  const code = new URL(redirectLocation).searchParams.get("code");
  assert.ok(code);

  const token = await fetch(authMetadata.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: registered.client_id,
      code,
      code_verifier: verifier,
      redirect_uri: "http://127.0.0.1/callback",
      resource: config.mcpResource
  })
  }).then(async (response) => {
    if (response.status !== 200) assert.fail(await response.text());
    return response.json();
  });

  const client = new Client({ name: "smoke-oauth", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(handle.url), {
    requestInit: { headers: { Authorization: `Bearer ${token.access_token}` } }
  });
  await client.connect(transport);
  const tools = await client.listTools();
  assert.ok(tools.tools.some((tool) => tool.name === "workspace.manage"));
  assert.ok(tools.tools.some((tool) => tool.name === "fs.manage"));
  assert.ok(!tools.tools.some((tool) => tool.name === "fs.write"));
  const writeResult = await client.callTool({ name: "fs.manage", arguments: { action: "write", path: "blocked.txt", content: "nope" } });
  assert.equal(writeResult.isError, true);
  assert.match(writeResult.content[0].text, /fs:write/);
  await transport.close();

  console.log(`ok oauth smoke url=${handle.url}`);
} finally {
  await handle.close();
  await fs.rm(dataDir, { recursive: true, force: true });
}

async function completeAuthorization(authorizationUrl) {
  const jar = [];
  let response = await fetch(authorizationUrl, { redirect: "manual" });
  collectCookies(response, jar);
  for (let i = 0; i < 8; i += 1) {
    const location = response.headers.get("location");
    assert.ok(location);
    const nextUrl = new URL(location, authorizationUrl);
    if (nextUrl.origin === "http://127.0.0.1" && nextUrl.pathname === "/callback") return nextUrl.href;
    if (nextUrl.pathname.startsWith("/interaction/")) {
      response = await fetch(nextUrl, {
        method: "POST",
        redirect: "manual",
        headers: { cookie: cookieHeader(jar), "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ bootstrap_secret: "smoke-secret" })
      });
    } else {
      response = await fetch(nextUrl, { redirect: "manual", headers: { cookie: cookieHeader(jar) } });
    }
    collectCookies(response, jar);
  }
  assert.fail("OAuth authorization did not complete.");
}

function collectCookies(response, jar) {
  const setCookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : splitSetCookie(response.headers.get("set-cookie"));
  for (const setCookie of setCookies) {
    const cookie = setCookie.split(";")[0];
    const name = cookie.split("=")[0];
    const index = jar.findIndex((entry) => entry.startsWith(`${name}=`));
    if (index >= 0) jar.splice(index, 1, cookie);
    else jar.push(cookie);
  }
}

function splitSetCookie(value) {
  if (!value) return [];
  return value.split(/,(?=[^;]+?=)/g);
}

function cookieHeader(jar) {
  return jar.join("; ");
}

function base64Url(buffer) {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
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
