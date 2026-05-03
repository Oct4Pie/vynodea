import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CloudflareTunnelProvider } from "../apps/control-plane/dist/server/cloudflare.js";
import { ControlPlaneService } from "../apps/control-plane/dist/server/controlPlane.js";
import { startControlPlaneServer } from "../apps/control-plane/dist/server/index.js";

test("control plane API provisions runtime slugs and returns connection bundles", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "devruntime-control-plane-"));
  const port = await freePort();
  const config = configFor(dataDir, port);
  const service = new ControlPlaneService(config, {
    async provision(input) {
      return {
        tunnelId: "11111111-2222-3333-4444-555555555555",
        tunnelName: `devruntime-${input.slug}`,
        tunnelTarget: "11111111-2222-3333-4444-555555555555.cfargotunnel.com",
        tunnelToken: "secret-tunnel-token",
        dnsRecordId: "dns_123"
      };
    },
    async rotateToken() {
      return "rotated-tunnel-token";
    }
  });
  const handle = await startControlPlaneServer({ config, service });
  try {
    const html = await fetch(`${handle.url}/`).then((response) => response.text());
    assert.match(html, /DevRuntime Control Plane/);

    const created = await fetch(`${handle.url}/api/runtimes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "User 2738", localService: "http://127.0.0.1:3939" })
    }).then((response) => response.json());
    assert.equal(created.slug, "user-2738");
    assert.equal(created.publicUrl, "https://user-2738.devruntime.dev");
    assert.equal(created.tunnelToken, "<redacted>");

    const summary = await fetch(`${handle.url}/api/summary`).then((response) => response.json());
    assert.equal(summary.runtimes.length, 1);
    assert.equal(summary.cloudflareMode, "mock");

    const bundle = await fetch(`${handle.url}/api/runtimes/${created.id}/connection-bundle`).then((response) => response.json());
    assert.equal(bundle.tunnelToken, "secret-tunnel-token");
    assert.equal(bundle.mcpUrl, "https://user-2738.devruntime.dev/mcp");
    assert.deepEqual(bundle.cloudflaredCommand.slice(0, 5), ["cloudflared", "tunnel", "--no-autoupdate", "run", "--token"]);

    const rotated = await fetch(`${handle.url}/api/runtimes/${created.id}/rotate-token`, { method: "POST" }).then((response) => response.json());
    assert.equal(rotated.tunnelToken, "<redacted>");
    const rotatedBundle = await fetch(`${handle.url}/api/runtimes/${created.id}/connection-bundle`).then((response) => response.json());
    assert.equal(rotatedBundle.tunnelToken, "rotated-tunnel-token");
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("Cloudflare tunnel provider creates remote tunnel config and DNS CNAME", async () => {
  const api = await startFakeCloudflareApi();
  try {
    const provider = new CloudflareTunnelProvider({
      ...configFor("/tmp/devruntime-control-plane-unused", 3977),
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
      hostname: "alice.devruntime.dev",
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
    assert.equal(api.requests[0].body.name, "devruntime-alice");
    assert.equal(api.requests[0].body.config_src, "cloudflare");
    assert.deepEqual(api.requests[1].body.config.ingress, [
      { hostname: "alice.devruntime.dev", service: "http://127.0.0.1:3939" },
      { service: "http_status:404" }
    ]);
    assert.equal(api.requests[2].body.type, "CNAME");
    assert.equal(api.requests[2].body.name, "alice.devruntime.dev");
    assert.equal(api.requests[2].body.content, "tun_123.cfargotunnel.com");
    assert.equal(api.requests[2].body.proxied, true);
  } finally {
    await api.close();
  }
});

function configFor(dataDir, port) {
  return {
    host: "127.0.0.1",
    port,
    publicBaseUrl: `http://127.0.0.1:${port}`,
    dataDir,
    statePath: path.join(dataDir, "state.json"),
    rootDomain: "devruntime.dev",
    runtimeLocalService: "http://127.0.0.1:3939",
    cloudflare: {
      mode: "mock",
      apiBaseUrl: "https://api.cloudflare.com/client/v4"
    }
  };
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
