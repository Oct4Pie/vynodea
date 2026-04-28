import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { saveConnectionProfile, startProxy } from "../apps/cli/dist/proxy.js";

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "devruntime-smoke-proxy-"));
process.env.DEVRUNTIME_HOME = dataDir;
let sawBearer = false;
const remote = await startRemote(async (req) => {
  sawBearer = req.headers.authorization === "Bearer smoke-token";
  return {
    status: 200,
    headers: { "content-type": "application/json", "mcp-session-id": "smoke-session" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } })
  };
});
const proxyPort = await freePort();

try {
  await saveConnectionProfile({
    name: "default",
    remoteUrl: remote.url,
    resource: remote.url,
    issuer: remote.origin,
    authorizationEndpoint: `${remote.origin}/oauth/authorize`,
    tokenEndpoint: `${remote.origin}/oauth/token`,
    clientId: "smoke-client",
    accessToken: "smoke-token",
    scopes: ["workspace:read"],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  const proxy = await startProxy({ localPort: proxyPort });
  try {
    const response = await fetch(proxy.url, {
      method: "POST",
      headers: { "content-type": "application/json", "mcp-session-id": "smoke-session" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("mcp-session-id"), "smoke-session");
    assert.equal(sawBearer, true);
    console.log(`ok proxy smoke url=${proxy.url}`);
  } finally {
    await proxy.close();
  }
} finally {
  await remote.close();
  await fs.rm(dataDir, { recursive: true, force: true });
  delete process.env.DEVRUNTIME_HOME;
}

async function startRemote(handler) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = http.createServer(async (req, res) => {
    const result = await handler(req);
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
