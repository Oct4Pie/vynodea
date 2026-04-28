import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { saveConnectionProfile, startProxy } from "../apps/cli/dist/proxy.js";

test("local proxy forwards MCP requests with bearer token and MCP headers", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "devruntime-proxy-test-"));
  process.env.DEVRUNTIME_HOME = dataDir;
  const remote = await startFakeRemote(async (req, body) => {
    assert.equal(req.headers.authorization, "Bearer access-123");
    assert.equal(req.headers["mcp-session-id"], "session-123");
    assert.equal(body, '{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
    return {
      status: 200,
      headers: { "content-type": "application/json", "mcp-session-id": "session-123" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } })
    };
  });
  const proxyPort = await freePort();
  try {
    await saveConnectionProfile(profile({ remoteUrl: remote.url, accessToken: "access-123" }));
    const proxy = await startProxy({ localPort: proxyPort });
    try {
      const response = await fetch(proxy.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-session-id": "session-123"
        },
        body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("mcp-session-id"), "session-123");
      assert.deepEqual(await response.json(), { jsonrpc: "2.0", id: 1, result: { tools: [] } });
    } finally {
      await proxy.close();
    }
  } finally {
    await remote.close();
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DEVRUNTIME_HOME;
  }
});

test("local proxy refreshes expired access tokens before forwarding", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "devruntime-proxy-refresh-test-"));
  process.env.DEVRUNTIME_HOME = dataDir;
  let tokenRefreshes = 0;
  const remote = await startFakeRemote(async (req) => {
    if (req.url === "/oauth/token") {
      tokenRefreshes += 1;
      assert.equal(req.headers.authorization, undefined);
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          access_token: "fresh-token",
          refresh_token: "fresh-refresh",
          expires_in: 3600,
          token_type: "Bearer"
        })
      };
    }
    assert.equal(req.headers.authorization, "Bearer fresh-token");
    return {
      status: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ok: true })
    };
  });
  const proxyPort = await freePort();
  try {
    await saveConnectionProfile(
      profile({
        remoteUrl: remote.url,
        tokenEndpoint: `${remote.origin}/oauth/token`,
        accessToken: "expired-token",
        refreshToken: "refresh-123",
        expiresAt: Math.floor(Date.now() / 1000) - 10
      })
    );
    const proxy = await startProxy({ localPort: proxyPort });
    try {
      const response = await fetch(proxy.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}"
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true });
      assert.equal(tokenRefreshes, 1);
    } finally {
      await proxy.close();
    }
  } finally {
    await remote.close();
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DEVRUNTIME_HOME;
  }
});

function profile(overrides) {
  const now = new Date().toISOString();
  return {
    name: "default",
    remoteUrl: overrides.remoteUrl,
    resource: overrides.remoteUrl,
    issuer: "http://127.0.0.1",
    authorizationEndpoint: "http://127.0.0.1/oauth/authorize",
    tokenEndpoint: overrides.tokenEndpoint ?? "http://127.0.0.1/oauth/token",
    clientId: "client-123",
    accessToken: overrides.accessToken,
    refreshToken: overrides.refreshToken,
    expiresAt: overrides.expiresAt,
    scopes: ["workspace:read"],
    createdAt: now,
    updatedAt: now
  };
}

async function startFakeRemote(handler) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const result = await handler(req, body);
    res.writeHead(result.status, result.headers);
    res.end(result.body);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return {
    origin,
    url: `${origin}/mcp`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      })
  };
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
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
