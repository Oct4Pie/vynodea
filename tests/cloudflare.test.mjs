import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { doctorCloudProfile, loadCloudProfile, startCloudLogin, waitForCloudProfileReady } from "../apps/cli/dist/cloudProfile.js";
import {
  buildCloudflaredCommand,
  buildCloudflaredQuickCommand,
  createCloudflareTunnelConfig,
  deriveProjectTunnelName,
  extractQuickTunnelUrl,
  planProjectCloudflarePaths,
  pruneStaleVynodeaCloudflareTunnels,
  resolveCloudflareExposeOptions,
  startCloudflareExposure
} from "../apps/cli/dist/cloudflare.js";

test("Cloudflare quick mode builds a trycloudflare command", () => {
  const resolved = resolveCloudflareExposeOptions({
    quick: true,
    localPort: 4949,
    bootstrapSecret: "secret-123"
  });
  assert.equal(resolved.mode, "quick");
  assert.equal(resolved.publicUrl, "https://pending.trycloudflare.invalid");

  const command = buildCloudflaredQuickCommand(resolved);
  assert.deepEqual(command, {
    bin: "cloudflared",
    args: ["tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:4949"]
  });
});

test("Cloudflare expose still supports BYO token tunnel mode", () => {
  const resolved = resolveCloudflareExposeOptions({
    hostname: "runtime.example.com",
    token: "token-123"
  });
  assert.equal(resolved.mode, "token");
  assert.equal(resolved.authMode, "central");
  assert.equal(resolved.publicUrl, "https://runtime.example.com");
  assert.equal(resolved.localUrl, "http://127.0.0.1:3939");
  assert.equal(resolved.noAutoupdate, true);

  const command = buildCloudflaredCommand(resolved);
  assert.deepEqual(command, {
    bin: "cloudflared",
    args: ["tunnel", "--no-autoupdate", "run", "--token", "token-123"]
  });
});

test("Cloudflare quick mode supports hosted connector registration", () => {
  const resolved = resolveCloudflareExposeOptions({
    quick: true,
    publicUrl: "https://alice-rt.vynodea.dev",
    registerUrl: "https://vynodea.dev/",
    connectorToken: "vyn_rt_secret"
  });
  assert.equal(resolved.mode, "quick");
  assert.equal(resolved.authMode, "central");
  assert.equal(resolved.publicUrl, "https://alice-rt.vynodea.dev");
  assert.equal(resolved.registerUrl, "https://vynodea.dev");
  assert.equal(resolved.connectorToken, "vyn_rt_secret");
});

test("Cloudflare commands can force HTTP/2 transport for WARP compatibility", () => {
  const quick = resolveCloudflareExposeOptions({
    quick: true,
    localPort: 4949,
    bootstrapSecret: "secret-123",
    tunnelProtocol: "http2"
  });
  assert.deepEqual(buildCloudflaredQuickCommand(quick).args, ["tunnel", "--protocol", "http2", "--no-autoupdate", "--url", "http://127.0.0.1:4949"]);

  const named = resolveCloudflareExposeOptions({
    hostname: "runtime.example.com",
    tunnel: "my-tunnel",
    configPath: "/tmp/cloudflare.yml",
    bootstrapSecret: "secret-123",
    tunnelProtocol: "http2"
  });
  assert.deepEqual(buildCloudflaredCommand(named).args, ["--config", "/tmp/cloudflare.yml", "tunnel", "--protocol", "http2", "--no-autoupdate", "run", "my-tunnel"]);
});

test("Cloudflare expose rejects unsupported tunnel protocols", async () => {
  await assert.rejects(
    () =>
      startCloudflareExposure({
        quick: true,
        bootstrapSecret: "secret-123",
        tunnelProtocol: "bogus"
      }),
    /protocol must be one of/
  );
});

test("Cloudflare quick registration reports invalid connector tokens without masking the error", async () => {
  const cloudflaredBin = await createFakeCloudflared();
  const localPort = await freePort();
  const register = await startHttpServer((req, res) => {
    if (req.url === "/api/connectors/alice/target" && req.method === "POST") {
      return sendJson(res, 401, { error: "Invalid connector token." });
    }
    sendJson(res, 404, { error: "not_found" });
  });
  try {
    await assert.rejects(
      () =>
        startCloudflareExposure({
          quick: true,
          authMode: "central",
          publicUrl: "https://alice-rt.vynodea.dev",
          registerUrl: register.url,
          connectorToken: "stale-token",
          cloudflaredBin,
          localPort
        }),
      /Vynodea rejected the saved connector token[\s\S]*vynodea login --cloud/
    );
  } finally {
    await register.close();
    await fs.rm(path.dirname(cloudflaredBin), { recursive: true, force: true });
  }
});

test("cloud login callback saves a local hosted connector profile", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-cloud-login-"));
  const previousHome = process.env.VYNODEA_HOME;
  const previousLog = console.log;
  const logs = [];
  process.env.VYNODEA_HOME = home;
  console.log = (...args) => logs.push(args.join(" "));
  try {
    const callbackPort = await freePort();
    const loginPromise = startCloudLogin({
      controlUrl: "http://127.0.0.1:8787",
      callbackPort,
      openBrowser: false
    });
    const onboardingUrl = await waitForLoggedUrl(logs);
    const nonce = new URL(onboardingUrl).searchParams.get("nonce");
    assert.ok(nonce);

    const response = await fetch(`http://127.0.0.1:${callbackPort}/configure`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:8787" },
      body: JSON.stringify({
        nonce,
        controlUrl: "http://127.0.0.1:8787",
        publicUrl: "https://alice-rt.vynodea.dev",
        mcpUrl: "https://alice-rt.vynodea.dev/mcp",
        registerUrl: "http://127.0.0.1:8787",
        connectorToken: "vyn_rt_alice_secret"
      })
    });
    assert.equal(response.status, 200);

    const profile = await loginPromise;
    assert.equal(profile.mcpUrl, "https://alice-rt.vynodea.dev/mcp");
    assert.equal(profile.connectorToken, "vyn_rt_alice_secret");
    assert.equal((await loadCloudProfile()).publicUrl, "https://alice-rt.vynodea.dev");
  } finally {
    console.log = previousLog;
    if (previousHome === undefined) delete process.env.VYNODEA_HOME;
    else process.env.VYNODEA_HOME = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("cloud login falls back when the default callback port is busy", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-cloud-login-port-"));
  const occupied = await listenOnPort(3950);
  const previousHome = process.env.VYNODEA_HOME;
  const previousLog = console.log;
  const logs = [];
  process.env.VYNODEA_HOME = home;
  console.log = (...args) => logs.push(args.join(" "));
  try {
    const loginPromise = startCloudLogin({
      controlUrl: "http://127.0.0.1:8787",
      openBrowser: false
    });
    const onboardingUrl = await waitForLoggedUrl(logs);
    const setupUrl = new URL(onboardingUrl).searchParams.get("localSetup");
    const nonce = new URL(onboardingUrl).searchParams.get("nonce");
    assert.ok(setupUrl);
    assert.ok(nonce);
    assert.notEqual(new URL(setupUrl).port, "3950");

    const response = await fetch(setupUrl, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:8787" },
      body: JSON.stringify({
        nonce,
        controlUrl: "http://127.0.0.1:8787",
        publicUrl: "https://fallback-rt.vynodea.dev",
        mcpUrl: "https://fallback-rt.vynodea.dev/mcp",
        registerUrl: "http://127.0.0.1:8787",
        connectorToken: "vyn_rt_fallback_secret"
      })
    });
    assert.equal(response.status, 200);
    assert.equal((await loginPromise).publicUrl, "https://fallback-rt.vynodea.dev");
  } finally {
    console.log = previousLog;
    if (previousHome === undefined) delete process.env.VYNODEA_HOME;
    else process.env.VYNODEA_HOME = previousHome;
    await occupied.close();
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("cloud doctor checks profile, local runtime, hosted route, and MCP challenge", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-cloud-doctor-"));
  const previousHome = process.env.VYNODEA_HOME;
  process.env.VYNODEA_HOME = home;
  const control = await startHttpServer((req, res) => {
    if (req.url === "/health") return sendJson(res, 200, { ok: true });
    if (req.url === "/api/auth/me") return sendJson(res, 200, { authenticated: false, authMethods: { password: true, github: false, mock: false } });
    sendJson(res, 404, { error: "not_found" });
  });
  const remote = await startHttpServer((req, res) => {
    if (req.url === "/.well-known/oauth-protected-resource") {
      return sendJson(res, 200, { resource: `${remote.url}/mcp`, authorization_servers: [control.url] });
    }
    if (req.url === "/mcp") {
      res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${remote.url}/.well-known/oauth-protected-resource"` });
      res.end("Missing bearer token");
      return;
    }
    sendJson(res, 404, { error: "not_found" });
  });
  const local = await startHttpServer((req, res) => {
    if (req.url === "/health") return sendJson(res, 200, { ok: true });
    sendJson(res, 404, { error: "not_found" });
  });
  try {
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(
      path.join(home, "cloud.json"),
      JSON.stringify(
        {
          current: "default",
          profiles: {
            default: {
              name: "default",
              controlUrl: control.url,
              publicUrl: remote.url,
              mcpUrl: `${remote.url}/mcp`,
              registerUrl: control.url,
              connectorToken: "vyn_rt_secret",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            }
          }
        },
        null,
        2
      )
    );
    const checks = await doctorCloudProfile({ localPort: local.port });
    assert.deepEqual(checks.map((check) => `${check.level}:${check.label}`), [
      "ok:Cloud profile",
      "ok:Control plane",
      "ok:Control-plane auth",
      "ok:Local runtime",
      "ok:Remote runtime route",
      "ok:MCP auth challenge"
    ]);
  } finally {
    if (previousHome === undefined) delete process.env.VYNODEA_HOME;
    else process.env.VYNODEA_HOME = previousHome;
    await Promise.all([control.close(), remote.close(), local.close()]);
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("cloud start readiness waits for the hosted route before declaring ready", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-cloud-ready-"));
  const previousHome = process.env.VYNODEA_HOME;
  process.env.VYNODEA_HOME = home;
  let remoteHealthAttempts = 0;
  const control = await startHttpServer((req, res) => {
    if (req.url === "/health") return sendJson(res, 200, { ok: true });
    if (req.url === "/api/auth/me") return sendJson(res, 200, { authenticated: false, authMethods: { password: true, github: false, mock: false } });
    sendJson(res, 404, { error: "not_found" });
  });
  const remote = await startHttpServer((req, res) => {
    if (req.url === "/.well-known/oauth-protected-resource") {
      remoteHealthAttempts += 1;
      if (remoteHealthAttempts < 3) return sendJson(res, 530, { error: "edge_not_ready" });
      return sendJson(res, 200, { resource: `${remote.url}/mcp`, authorization_servers: [control.url] });
    }
    if (req.url === "/mcp") {
      res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${remote.url}/.well-known/oauth-protected-resource"` });
      res.end("Missing bearer token");
      return;
    }
    sendJson(res, 404, { error: "not_found" });
  });
  const local = await startHttpServer((req, res) => {
    if (req.url === "/health") return sendJson(res, 200, { ok: true });
    sendJson(res, 404, { error: "not_found" });
  });
  try {
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(
      path.join(home, "cloud.json"),
      JSON.stringify(
        {
          current: "default",
          profiles: {
            default: {
              name: "default",
              controlUrl: control.url,
              publicUrl: remote.url,
              mcpUrl: `${remote.url}/mcp`,
              registerUrl: control.url,
              connectorToken: "vyn_rt_secret",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            }
          }
        },
        null,
        2
      )
    );
    const readiness = await waitForCloudProfileReady({ localPort: local.port, timeoutMs: 2_000, intervalMs: 10 });
    assert.equal(readiness.ready, true);
    assert.equal(remoteHealthAttempts, 3);
  } finally {
    if (previousHome === undefined) delete process.env.VYNODEA_HOME;
    else process.env.VYNODEA_HOME = previousHome;
    await Promise.all([control.close(), remote.close(), local.close()]);
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("Cloudflare expose builds a local tunnel config when credentials are provided", () => {
  const resolved = resolveCloudflareExposeOptions({
    hostname: "runtime.example.com",
    tunnel: "my-tunnel",
    credentialsFile: "/Users/me/.cloudflared/uuid.json",
    localPort: 4949,
    bootstrapSecret: "secret-123"
  });
  assert.equal(resolved.mode, "generated-config");

  const config = createCloudflareTunnelConfig({ ...resolved, configPath: "/tmp/runtime.yml" });
  assert.match(config, /tunnel: my-tunnel/);
  assert.match(config, /credentials-file: \/Users\/me\/\.cloudflared\/uuid\.json/);
  assert.match(config, /hostname: runtime\.example\.com/);
  assert.match(config, /service: http:\/\/127\.0\.0\.1:4949/);

  const command = buildCloudflaredCommand({ ...resolved, configPath: "/tmp/runtime.yml" });
  assert.deepEqual(command, {
    bin: "cloudflared",
    args: ["--config", "/tmp/runtime.yml", "tunnel", "--no-autoupdate", "run", "my-tunnel"]
  });
});

test("Cloudflare expose supports an existing cloudflared config file", () => {
  const resolved = resolveCloudflareExposeOptions({
    hostname: "runtime.example.com",
    tunnel: "my-tunnel",
    configPath: "/Users/me/.cloudflared/config-runtime.yml",
    bootstrapSecret: "secret-123"
  });
  assert.equal(resolved.mode, "existing-config");

  const command = buildCloudflaredCommand(resolved);
  assert.deepEqual(command, {
    bin: "cloudflared",
    args: ["--config", "/Users/me/.cloudflared/config-runtime.yml", "tunnel", "--no-autoupdate", "run", "my-tunnel"]
  });
});

test("project-local Cloudflare paths live under $PWD/.cloudflared", () => {
  const cwd = "/tmp/work/demo-app";
  const tunnelName = deriveProjectTunnelName(cwd);
  const planned = planProjectCloudflarePaths({ cwd });
  assert.equal(planned.baseDir, path.join(cwd, ".cloudflared"));
  assert.equal(planned.tunnelName, tunnelName);
  assert.equal(planned.configPath, path.join(cwd, ".cloudflared", "config.yml"));
  assert.equal(planned.certPath, path.join(cwd, ".cloudflared", "cert.pem"));
  assert.equal(planned.credentialsFile, path.join(cwd, ".cloudflared", `${tunnelName}.json`));
  assert.equal(planned.metadataPath, path.join(cwd, ".cloudflared", "vynodea.json"));
});

test("project-local tunnel name is stable for a given working directory", () => {
  const cwd = "/tmp/work/demo-app";
  assert.equal(deriveProjectTunnelName(cwd), deriveProjectTunnelName(cwd));
  assert.notEqual(deriveProjectTunnelName(cwd), deriveProjectTunnelName("/tmp/work/another-app"));
  assert.match(deriveProjectTunnelName(cwd), /^vynodea-demo-app-[a-f0-9]{8}$/u);
});

test("Cloudflare prune deletes only stale inactive Vynodea tunnels", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-prune-cloudflared-"));
  const callsPath = path.join(dir, "calls.jsonl");
  const cloudflaredBin = path.join(dir, "cloudflared");
  const tunnels = [
    {
      id: "tun_stale",
      name: "vynodea-old-runtime",
      created_at: "2026-01-01T00:00:00Z",
      conns_inactive_at: "2026-01-02T00:00:00Z",
      connections: []
    },
    {
      id: "tun_active",
      name: "vynodea-active-runtime",
      created_at: "2026-01-01T00:00:00Z",
      status: "healthy",
      connections: [{ id: "conn_1" }]
    },
    {
      id: "tun_fresh",
      name: "vynodea-fresh-runtime",
      created_at: "2026-06-15T00:00:00Z",
      connections: []
    }
  ];
  await fs.writeFile(
    cloudflaredBin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + "\\n");
if (args.includes("--version")) {
  console.log("cloudflared version fake");
  process.exit(0);
}
if (args.includes("list")) {
  console.log(${JSON.stringify(JSON.stringify(tunnels))});
  process.exit(0);
}
if (args.includes("delete")) {
  process.exit(0);
}
process.exit(1);
`,
    { mode: 0o755 }
  );
  try {
    const result = await pruneStaleVynodeaCloudflareTunnels({
      cloudflaredBin,
      certPath: "/tmp/cert.pem",
      staleDays: 30,
      now: new Date("2026-06-17T00:00:00Z")
    });
    assert.equal(result.inspected, 3);
    assert.deepEqual(result.deleted.map((tunnel) => tunnel.name), ["vynodea-old-runtime"]);
    assert.deepEqual(
      result.skipped.map((tunnel) => tunnel.reason).sort(),
      ["active connections", "inactive for less than 30 days"]
    );
    const calls = (await fs.readFile(callsPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(calls.at(-1), ["tunnel", "--origincert", "/tmp/cert.pem", "delete", "tun_stale"]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Cloudflare quick mode extracts the random trycloudflare URL from logs", () => {
  const url = extractQuickTunnelUrl("INF +--------------------------------------------------------------------------------------------+\nINF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable): |\nINF |  https://bold-hall-example.trycloudflare.com                                              |\nINF +--------------------------------------------------------------------------------------------+");
  assert.equal(url, "https://bold-hall-example.trycloudflare.com");
});

test("Cloudflare expose rejects incomplete or conflicting options", () => {
  assert.throws(
    () =>
      resolveCloudflareExposeOptions({
        quick: true
      }),
    /Local authentication mode requires/
  );
  assert.throws(
    () =>
      resolveCloudflareExposeOptions({
        quick: true,
        authMode: "central"
      }),
    /requires --public-url/
  );
  assert.throws(
    () =>
      resolveCloudflareExposeOptions({
        quick: true,
        authMode: "central",
        publicUrl: "https://alice-rt.vynodea.dev"
      }),
    /requires --register and --connector-token/
  );
  assert.throws(
    () =>
      resolveCloudflareExposeOptions({
        quick: true,
        hostname: "runtime.example.com",
        bootstrapSecret: "secret-123"
      }),
    /cannot be combined/
  );
  assert.throws(
    () =>
      resolveCloudflareExposeOptions({
        hostname: "runtime.example.com",
        token: "token-123",
        tunnel: "my-tunnel",
        credentialsFile: "/tmp/creds.json",
        bootstrapSecret: "secret-123"
      }),
    /Choose either Cloudflare Tunnel token mode/
  );
  assert.throws(
    () =>
      resolveCloudflareExposeOptions({
        hostname: "runtime.example.com",
        tunnel: "my-tunnel",
        bootstrapSecret: "secret-123"
      }),
    /Provide either --token/
  );
  assert.throws(
    () =>
      resolveCloudflareExposeOptions({
        hostname: "runtime.example.com",
        configPath: "/tmp/cloudflare.yml",
        bootstrapSecret: "secret-123"
      }),
    /requires --tunnel/
  );
  assert.throws(
    () =>
      resolveCloudflareExposeOptions({
        hostname: "runtime.example.com",
        tunnel: "my-tunnel",
        configPath: "/tmp/cloudflare.yml",
        credentialsFile: "/tmp/creds.json",
        bootstrapSecret: "secret-123"
      }),
    /Do not also pass --credentials-file/
  );
  assert.throws(
    () =>
      resolveCloudflareExposeOptions({
        publicUrl: "http://runtime.example.com",
        token: "token-123",
        bootstrapSecret: "secret-123"
      }),
    /must use https/
  );
});

function waitForLoggedUrl(logs) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      const text = logs.join("\n");
      const match = text.match(/https?:\/\/[^\s]+/u);
      if (match) {
        resolve(match[0]);
        return;
      }
      if (Date.now() - startedAt > 5000) {
        reject(new Error("Timed out waiting for onboarding URL."));
        return;
      }
      setTimeout(check, 25);
    };
    check();
  });
}

function startHttpServer(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address !== "object") {
        reject(new Error("server did not bind"));
        return;
      }
      resolve({
        port: address.port,
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((resolveClose, rejectClose) => server.close((error) => (error ? rejectClose(error) : resolveClose())))
      });
    });
  });
}

function listenOnPort(port) {
  const server = net.createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      resolve({
        close: () => new Promise((resolveClose, rejectClose) => server.close((error) => (error ? rejectClose(error) : resolveClose())))
      });
    });
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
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

async function createFakeCloudflared() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-fake-cloudflared-"));
  const file = path.join(dir, "cloudflared");
  await fs.writeFile(
    file,
    `#!/usr/bin/env node
if (process.argv.includes("--version")) {
  console.log("cloudflared version fake");
  process.exit(0);
}
console.error("INF |  https://fake-quick.trycloudflare.com  |");
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
    { mode: 0o755 }
  );
  return file;
}
