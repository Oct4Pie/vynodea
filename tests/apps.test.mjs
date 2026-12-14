import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Client } from "../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";
import { RuntimeController } from "../apps/server/dist/runtime/runtimeController.js";
import { DeviceProvider } from "../apps/server/dist/runtime/providers/device/DeviceProvider.js";
import { RuntimeProviderRouter } from "../apps/server/dist/runtime/providers/router/RuntimeProviderRouter.js";
import { runAsAgent, runAsOperator } from "../apps/server/dist/runtime/actorContext.js";
import { completeOnboarding } from "../apps/server/dist/policy/approvalSettings.js";
import { createMcpServer } from "../apps/server/dist/mcp/toolRegistry.js";
import { ALL_SCOPES } from "../apps/server/dist/policy/scopes.js";
import { createDashboardApi } from "../apps/server/dist/admin/api.js";
import { AuditLogger } from "../apps/server/dist/audit/auditLogger.js";
import { approvalPolicyPresets } from "../packages/shared/dist/index.js";

const testRoot = path.resolve(".test-tmp");
const cli = path.resolve("apps/cli/dist/index.js");
const clientId = "client_5f2a9c0e7b1d";

async function setup() {
  await fs.mkdir(testRoot, { recursive: true });
  const base = await fs.realpath(await fs.mkdtemp(path.join(testRoot, "apps-")));
  const dataDir = path.join(base, "data");
  const config = {
    dataDir,
    dbPath: path.join(dataDir, "runtime.sqlite"),
    auditLogPath: path.join(dataDir, "audit.log"),
    runtimeLogPath: path.join(dataDir, "runtime.log"),
    secretsPath: path.join(dataDir, "secrets.json"),
    workspaceRoot: path.join(dataDir, "workspaces"),
    templatesDir: path.resolve("templates"),
    defaultImage: "fake",
    workspaceQuotaBytes: 2_147_483_648,
    snapshotRetentionCount: 5,
    approvalSecretPath: path.join(dataDir, "approval.json")
  };
  completeOnboarding(config, { password: "approval-password", policy: approvalPolicyPresets.recommended });
  const controller = new RuntimeController(config, new RuntimeProviderRouter({ device: new DeviceProvider({ dataDir }) }));
  const previousHome = process.env.VYNODEA_HOME;
  process.env.VYNODEA_HOME = dataDir;
  const open = async (name) => {
    const folder = path.join(base, name);
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, "notes.txt"), `${name}\n`);
    // App limits must still apply in full-access mode, including on hosts without bubblewrap.
    const permissionMode = process.platform === "darwin" ? "workspace-write" : "full-access";
    return runAsOperator(() => controller.openFolder({ path: folder, name, permissionMode }));
  };
  const clients = [];
  const connect = async (name, id) => {
    const client = new Client({ name, version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await createMcpServer(controller, id ? { scopes: [...ALL_SCOPES], clientId: id } : undefined, undefined, {}).connect(serverTransport);
    await client.connect(clientTransport);
    clients.push(client);
    const call = async (tool, args = {}) => {
      const result = await client.callTool({ name: tool, arguments: args });
      return { ...result, data: result.structuredContent ?? JSON.parse(result.content[0].text) };
    };
    const ok = async (tool, args) => {
      const result = await call(tool, args);
      assert.ok(!result.isError, `${name} ${tool}: ${result.content[0]?.text}`);
      return result.data;
    };
    const refused = async (tool, args, pattern = /This app can only use these workspaces: .*The user can change that in the Vynodea dashboard under Apps\./) => {
      const result = await call(tool, args);
      assert.equal(result.isError, true, `${name} ${tool} should be refused`);
      assert.equal(result.data.code, "APP_WORKSPACE_LIMIT", result.data.message);
      assert.match(result.data.message, pattern);
      return result.data;
    };
    await ok("runtime_status");
    return { client, call, ok, refused };
  };
  const limit = (ids) => runAsOperator(() => controller.apps.setWorkspaces(clientId, ids));
  const cleanup = async () => {
    for (const client of clients) await client.close();
    if (previousHome === undefined) delete process.env.VYNODEA_HOME;
    else process.env.VYNODEA_HOME = previousHome;
    await fs.rm(base, { recursive: true, force: true });
  };
  return { base, config, controller, open, connect, limit, cleanup };
}

test("OAuth apps are recorded on their first call and local clients are not", async () => {
  const { controller, connect, cleanup } = await setup();
  try {
    await connect("chatgpt", clientId);
    await connect("claude-code");
    const apps = await controller.apps.list();
    assert.equal(apps.length, 1);
    assert.equal(apps[0].clientId, clientId);
    assert.equal(apps[0].name, "chatgpt");
    assert.equal(apps[0].workspaceIds, null);
    assert.ok(apps[0].firstSeen && apps[0].lastSeen);
  } finally {
    await cleanup();
  }
});

test("a limited app only reaches its workspaces", async () => {
  const { base, open, connect, limit, cleanup } = await setup();
  try {
    const app = await open("app");
    const docs = await open("docs");
    const other = await open("other");
    const remote = await connect("chatgpt", clientId);
    const local = await connect("claude-code");
    await limit(["app", docs.id]);

    await remote.ok("workspace_manage", { action: "attach", workspace: "app" });
    assert.match(JSON.stringify(await remote.ok("fs_inspect", { action: "read", path: "notes.txt" })), /app\\n/);
    await remote.ok("fs_inspect", { action: "read", path: "notes.txt", workspaceId: docs.id });
    const denied = await remote.refused("fs_inspect", { action: "read", path: "notes.txt", workspaceId: other.id });
    assert.match(denied.message, /: app, docs\./);
    await remote.refused("workspace_manage", { action: "attach", workspace: "other" });
    await remote.refused("exec_manage", { action: "run", command: "true", workspaceId: "other" });
    await remote.refused("workspace_inspect", { action: "status", workspaceId: other.id });

    const listed = async (agent) => (await agent.ok("workspace_inspect", { action: "list" })).result.map((workspace) => workspace.name).sort();
    assert.deepEqual(await listed(remote), ["app", "docs"]);
    assert.deepEqual(await listed(local), ["app", "docs", "other"]);

    // A limited app can't add workspaces, even ones it would need approval for anyway.
    const folder = path.join(base, "new");
    await fs.mkdir(folder);
    await remote.refused("workspace_manage", { action: "open", path: folder });
    await remote.refused("workspace_manage", { action: "create", name: "fresh" });

    // The attached workspace is checked on every call, so a new limit applies right away.
    await limit([docs.id]);
    await remote.refused("fs_inspect", { action: "read", path: "notes.txt" });

    await limit(null);
    await remote.ok("workspace_manage", { action: "attach", workspace: "other" });
    assert.deepEqual(await listed(remote), ["app", "docs", "other"]);

    await limit([]);
    await remote.refused("workspace_manage", { action: "attach", workspace: "app" }, /This app can't use any workspace\. The user can change that/);
    await remote.refused("fs_inspect", { action: "read", path: "notes.txt" }, /can't use any workspace/);
    assert.deepEqual(await listed(remote), []);

    await local.ok("workspace_manage", { action: "attach", workspace: "other" });
    await local.ok("fs_inspect", { action: "read", path: "notes.txt", workspaceId: app.id });
  } finally {
    await cleanup();
  }
});

test("deleting a workspace drops it from app limits", async () => {
  const { controller, open, connect, limit, cleanup } = await setup();
  try {
    const app = await open("app");
    const docs = await open("docs");
    await connect("chatgpt", clientId);
    await limit([app.id, docs.id]);
    await runAsOperator(() => controller.deleteWorkspace({ workspaceId: docs.id }));
    assert.deepEqual((await controller.apps.list())[0].workspaceIds, [app.id]);
    await runAsOperator(() => controller.deleteWorkspace({ workspaceId: app.id }));
    assert.deepEqual((await controller.apps.list())[0].workspaceIds, []);
    assert.equal((await controller.policyIntegrity()).ok, true);
  } finally {
    await cleanup();
  }
});

test("only the user can change app limits", async () => {
  const { controller, open, connect, cleanup } = await setup();
  try {
    await open("app");
    const remote = await connect("chatgpt", clientId);
    const tools = (await remote.client.listTools()).tools.map((tool) => tool.name);
    assert.ok(!tools.some((name) => /^apps?_/.test(name)), tools.join(", "));
    await assert.rejects(
      () => runAsAgent({ clientId, sessionId: "s1" }, () => controller.apps.setWorkspaces(clientId, null)),
      /Only the user can change which workspaces an app may use/
    );
  } finally {
    await cleanup();
  }
});

test("app limits are signed and a changed limit blocks every app", async () => {
  const { config, controller, open, connect, limit, cleanup } = await setup();
  try {
    const app = await open("app");
    const remote = await connect("chatgpt", clientId);
    await limit([app.id]);
    assert.equal((await controller.policyIntegrity()).ok, true);
    const db = new DatabaseSync(config.dbPath);
    db.prepare("update apps set workspace_ids_json = null").run();
    db.close();
    assert.equal((await controller.policyIntegrity()).ok, false);
    await remote.refused("workspace_manage", { action: "attach", workspace: "app" }, /can't use any workspace/);
  } finally {
    await cleanup();
  }
});

test("dashboard API lists apps and sets their workspaces", async () => {
  const { config, controller, open, connect, cleanup } = await setup();
  try {
    const app = await open("app");
    await connect("chatgpt", clientId);
    const api = createDashboardApi({ controller, audit: new AuditLogger(config.auditLogPath), config });
    const put = (workspaceIds, id = clientId) =>
      api.request(`/api/apps/${id}/workspaces`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceIds }) });

    const listed = await (await api.request("/api/apps")).json();
    assert.equal(listed[0].name, "chatgpt");
    assert.equal(listed[0].workspaceIds, null);

    const saved = await put([app.id]);
    assert.equal(saved.status, 200);
    assert.deepEqual((await saved.json()).workspaceIds, [app.id]);
    assert.equal((await put(["missing"])).status, 404);
    assert.equal((await put(null, "client_unknown")).status, 404);
    assert.equal((await put(null)).status, 200);
    assert.equal((await controller.apps.list())[0].workspaceIds, null);

    const audit = (await fs.readFile(config.auditLogPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(audit.filter((entry) => entry.tool === "app_workspaces" && entry.clientId === "operator").length, 2);
  } finally {
    await cleanup();
  }
});

test("vynodea apps lists, limits and blocks apps", async () => {
  const { config, controller, open, connect, cleanup } = await setup();
  try {
    await open("app");
    await open("docs");
    await connect("chatgpt", clientId);
    const run = (...args) => {
      const result = spawnSync(process.execPath, [cli, "apps", ...args], { encoding: "utf8", env: { ...process.env, VYNODEA_HOME: config.dataDir, NO_COLOR: "1" } });
      return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    };

    const listed = run();
    assert.equal(listed.code, 0, listed.stderr);
    assert.match(listed.stdout, /chatgpt\s+5f2a9c0e\s+just now\s+All workspaces/);
    assert.match(listed.stdout, /Local apps started on this machine/);

    const limited = run("limit", "5f2a", "app", "docs");
    assert.equal(limited.code, 0, limited.stderr);
    assert.match(limited.stdout, /chatgpt can use only app, docs\./);
    assert.match(run().stdout, /Only: app, docs/);

    const blocked = run("block", "chatgpt");
    assert.equal(blocked.code, 0, blocked.stderr);
    assert.deepEqual((await controller.apps.list())[0].workspaceIds, []);
    assert.match(run().stdout, /Blocked/);

    assert.equal(run("limit", "chatgpt", "--all").code, 0);
    assert.equal((await controller.apps.list())[0].workspaceIds, null);

    assert.equal(run("limit", "chatgpt").code, 1);
    assert.match(run("limit", "nobody", "--all").stderr, /No app matches "nobody"/);
  } finally {
    await cleanup();
  }
});
