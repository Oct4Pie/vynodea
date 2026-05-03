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
import { JsonRuntimeRepository } from "../apps/control-plane/dist/server/stateStore.js";
import { runtimeRegistrationActiveSlugIndexName } from "../apps/control-plane/dist/shared/schema.js";
import { runtimeRegistrationMigrationSignature } from "../apps/control-plane/dist/shared/schemaIntrospection.js";
import worker from "../apps/control-plane/dist/worker/worker.js";

test("control plane D1 migration is generated from the Drizzle schema shape", async () => {
  const migrationSql = await readControlPlaneMigrationSql();
  const tableMatch = migrationSql.match(/CREATE TABLE [`"]runtime_registrations[`"]\s*\(([\s\S]*?)\);/i);
  assert.ok(tableMatch, "runtime_registrations migration table is missing");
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
  assert.deepEqual(migratedColumns, runtimeRegistrationMigrationSignature());
  assert.match(migrationSql, new RegExp(`${runtimeRegistrationActiveSlugIndexName}[\\s\\S]*WHERE[\\s\\S]*status[\\s\\S]*revoked`));
});

test("control plane API provisions runtime slugs and returns connection bundles", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "devruntime-control-plane-"));
  const port = await freePort();
  const config = configFor(dataDir, port);
  const service = new ControlPlaneService(
    config,
    {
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
    },
    new JsonRuntimeRepository(config.statePath)
  );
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

test("Cloudflare Worker serves full-stack control-plane API with D1 and R2 bindings", async () => {
  const env = createWorkerEnv();
  const ctx = createExecutionContext();

  const health = await worker.fetch(new Request("https://devruntime.dev/health"), env, ctx);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const created = await worker.fetch(
    new Request("https://devruntime.dev/api/runtimes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "Worker User", localService: "http://127.0.0.1:3939" })
    }),
    env,
    ctx
  );
  assert.equal(created.status, 201);
  const runtime = await created.json();
  assert.equal(runtime.slug, "worker-user");
  assert.equal(runtime.publicUrl, "https://worker-user.devruntime.dev");
  assert.equal(runtime.tunnelToken, "<redacted>");
  assert.match(runtime.tunnelTarget, /\.cfargotunnel\.com$/);

  const summary = await worker.fetch(new Request("https://devruntime.dev/api/summary"), env, ctx).then((response) => response.json());
  assert.equal(summary.cloudflareMode, "mock");
  assert.equal(summary.runtimes.length, 1);

  const bundle = await worker.fetch(new Request(`https://devruntime.dev/api/runtimes/${runtime.id}/connection-bundle`), env, ctx).then((response) => response.json());
  assert.equal(bundle.mcpUrl, "https://worker-user.devruntime.dev/mcp");
  assert.match(bundle.tunnelToken, /^mock-token-worker-user-/);

  const rotated = await worker.fetch(new Request(`https://devruntime.dev/api/runtimes/${runtime.id}/rotate-token`, { method: "POST" }), env, ctx);
  assert.equal(rotated.status, 200);
  const rotatedBundle = await worker.fetch(new Request(`https://devruntime.dev/api/runtimes/${runtime.id}/connection-bundle`), env, ctx).then((response) => response.json());
  assert.notEqual(rotatedBundle.tunnelToken, bundle.tunnelToken);

  await Promise.all(ctx.promises);
  assert.ok(env.ARTIFACTS.objects.some((item) => item.key.endsWith("/provisioned.json")));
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
    ROOT_DOMAIN: "devruntime.dev",
    RUNTIME_LOCAL_SERVICE: "http://127.0.0.1:3939",
    CONTROL_PLANE_MODE: "mock",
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
  rows = [];

  prepare(sql) {
    const db = this;
    let params = [];
    const selectRows = () => {
      if (sql.includes('from "runtime_registrations"') && sql.includes("order by")) {
        return [...db.rows].sort((a, b) => b.created_at.localeCompare(a.created_at));
      }
      if (sql.includes('from "runtime_registrations"') && sql.includes('"slug" = ?') && sql.includes('"status" <> ?')) {
        const row = db.rows.find((row) => row.slug === params[0] && row.status !== params[1]);
        return row ? [row] : [];
      }
      if (sql.includes('from "runtime_registrations"') && sql.includes('"id" = ?') && sql.includes('"slug" = ?')) {
        const row = db.rows.find((row) => row.id === params[0] || row.slug === params[1]);
        return row ? [row] : [];
      }
      if (sql.startsWith("select * from runtime_registrations order by created_at")) {
        return [...db.rows].sort((a, b) => b.created_at.localeCompare(a.created_at));
      }
      if (sql.startsWith("select * from runtime_registrations where id = ? or slug = ?")) {
        const row = db.rows.find((row) => row.id === params[0] || row.slug === params[1]);
        return row ? [row] : [];
      }
      if (sql.startsWith("select id from runtime_registrations where slug = ?")) {
        const row = db.rows.find((row) => row.slug === params[0] && row.status !== "revoked");
        return row ? [{ id: row.id }] : [];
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
        return selectRows().map(rowToRuntimeRegistrationValues);
      },
      async first() {
        return selectRows()[0] ?? null;
      },
      async run() {
        if (sql.startsWith('insert into "runtime_registrations"') || sql.startsWith("insert into runtime_registrations")) {
          db.rows.push({
            id: params[0],
            user_id: params[1],
            slug: params[2],
            hostname: params[3],
            public_url: params[4],
            tunnel_id: params[5],
            tunnel_name: params[6],
            tunnel_target: params[7],
            tunnel_token: params[8],
            dns_record_id: params[9],
            local_service: params[10],
            status: params[11],
            created_at: params[12],
            updated_at: params[13],
            last_token_rotated_at: null,
            last_error: null
          });
          return { success: true, meta: {} };
        }
        if (sql.startsWith('update "runtime_registrations"') || sql.startsWith("update runtime_registrations set tunnel_token = ?")) {
          const row = db.rows.find((item) => item.id === params[params.length - 1]);
          if (row) {
            row.id = params[0];
            row.user_id = params[1];
            row.slug = params[2];
            row.hostname = params[3];
            row.public_url = params[4];
            row.tunnel_id = params[5];
            row.tunnel_name = params[6];
            row.tunnel_target = params[7];
            row.tunnel_token = params[8];
            row.dns_record_id = params[9];
            row.local_service = params[10];
            row.status = params[11];
            row.created_at = params[12];
            row.updated_at = params[13];
            row.last_token_rotated_at = params[14];
            row.last_error = params[15];
          }
          return { success: true, meta: {} };
        }
        throw new Error(`Unsupported D1 run query: ${sql}`);
      }
    };
  }
}

function rowToRuntimeRegistrationValues(row) {
  return [
    row.id,
    row.user_id,
    row.slug,
    row.hostname,
    row.public_url,
    row.tunnel_id,
    row.tunnel_name,
    row.tunnel_target,
    row.tunnel_token,
    row.dns_record_id,
    row.local_service,
    row.status,
    row.created_at,
    row.updated_at,
    row.last_token_rotated_at,
    row.last_error
  ];
}
