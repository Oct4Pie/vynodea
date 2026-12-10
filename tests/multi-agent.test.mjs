import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";
import { StdioClientTransport } from "../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js";
import { RuntimeController } from "../apps/server/dist/runtime/runtimeController.js";
import { DeviceProvider } from "../apps/server/dist/runtime/providers/device/DeviceProvider.js";
import { RuntimeProviderRouter } from "../apps/server/dist/runtime/providers/router/RuntimeProviderRouter.js";
import { runAsOperator } from "../apps/server/dist/runtime/actorContext.js";
import { completeOnboarding } from "../apps/server/dist/policy/approvalSettings.js";
import { createMcpServer } from "../apps/server/dist/mcp/toolRegistry.js";
import { approvalPolicyPresets } from "../packages/shared/dist/index.js";

const testRoot = path.resolve(".test-tmp");

async function setup() {
  await fs.mkdir(testRoot, { recursive: true });
  const base = await fs.realpath(await fs.mkdtemp(path.join(testRoot, "agents-")));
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
  const open = async (name, { git = false } = {}) => {
    const folder = path.join(base, name);
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, "shared.txt"), "start\n");
    if (git) {
      execFileSync("git", ["init", "-q"], { cwd: folder });
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init", "--allow-empty"], { cwd: folder });
    }
    return runAsOperator(() => controller.openFolder({ path: folder, permissionMode: "full-access" }));
  };
  const previousHome = process.env.VYNODEA_HOME;
  process.env.VYNODEA_HOME = dataDir;
  const clients = [];
  const connect = async (name) => {
    const client = new Client({ name, version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await createMcpServer(controller, undefined, undefined, {}).connect(serverTransport);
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
    const id = (await ok("runtime_status")).agentId;
    return { name, id, call, ok };
  };
  const cleanup = async () => {
    for (const client of clients) await client.close();
    if (previousHome === undefined) delete process.env.VYNODEA_HOME;
    else process.env.VYNODEA_HOME = previousHome;
    await fs.rm(base, { recursive: true, force: true });
  };
  return { config, controller, open, connect, cleanup };
}

async function auditEntries(config) {
  const raw = await fs.readFile(config.auditLogPath, "utf8");
  return raw.trim().split("\n").map((line) => JSON.parse(line));
}

test("three concurrent sessions keep their workspaces, files, tasks and checkpoints apart", async () => {
  const { config, controller, open, connect, cleanup } = await setup();
  try {
    const wsA = await open("a", { git: true });
    const wsB = await open("b");
    const agents = [await connect("codex"), await connect("claude-ai"), await connect("antigravity")];
    const [one, two, three] = agents;
    const home = new Map([[one, wsA], [two, wsA], [three, wsB]]);

    const work = async (agent, round) => {
      const ws = home.get(agent);
      await agent.ok("workspace_manage", { action: "attach", workspace: ws.id });
      const file = `${agent.name}-${round}.txt`;
      await agent.ok("fs_manage", { action: "write", path: file, content: `${agent.name} ${round}\n` });
      const pwd = await agent.ok("exec_manage", { action: "run", command: `pwd && cat ${file}` });
      assert.equal(pwd.stdout, `${ws.folderPath}\n${agent.name} ${round}\n`);
      await agent.ok("task_manage", { action: "create", title: `${agent.name} ${round}` });
      const status = await agent.ok("workspace_inspect", { action: "attached" });
      assert.equal(status.id, ws.id);
      // Leave and come back, so attach state is exercised while the others run.
      await agent.ok("workspace_manage", { action: "detach" });
      const detached = await agent.call("fs_inspect", { action: "read", path: file });
      assert.equal(detached.data.code, "WORKSPACE_NOT_ATTACHED");
    };
    for (let round = 0; round < 4; round++) {
      await Promise.all(agents.map((agent) => work(agent, round)));
    }

    const filesA = (await fs.readdir(wsA.folderPath)).filter((name) => name.endsWith(".txt")).sort();
    const filesB = (await fs.readdir(wsB.folderPath)).filter((name) => name.endsWith(".txt")).sort();
    assert.deepEqual(filesA.filter((name) => name.startsWith("antigravity")), []);
    assert.deepEqual(filesB.filter((name) => !name.startsWith("antigravity") && name !== "shared.txt"), []);
    assert.equal(filesA.length, 9);
    assert.equal(filesB.length, 5);

    const tasksA = await runAsOperator(() => controller.taskList({ workspaceId: wsA.id }));
    const tasksB = await runAsOperator(() => controller.taskList({ workspaceId: wsB.id }));
    assert.equal(tasksA.length, 8, "no task lost to a concurrent write");
    assert.equal(tasksB.length, 4);
    for (const task of tasksA) assert.ok([one.id, two.id].includes(task.createdBy));
    assert.ok(tasksB.every((task) => task.createdBy === three.id));

    const checkpointsA = await runAsOperator(() => controller.listCheckpoints({ workspaceId: wsA.id }));
    const checkpointsB = await runAsOperator(() => controller.listCheckpoints({ workspaceId: wsB.id }));
    assert.deepEqual(checkpointsA.map((item) => item.sessionId).sort(), [one.id, two.id].sort(), "one checkpoint per session");
    assert.deepEqual(checkpointsB.map((item) => item.sessionId), [three.id]);

    const entries = (await auditEntries(config)).filter((entry) => entry.agentId);
    assert.ok(entries.length > 50);
    for (const entry of entries.filter((item) => item.workspaceId)) {
      assert.equal(entry.workspaceId, home.get(agents.find((agent) => agent.id === entry.agentId)).id, `${entry.tool} by ${entry.agentId}`);
    }
    assert.ok((await auditEntries(config)).filter((entry) => entry.tool !== "policy_tampered").every((entry) => entry.agentId));
  } finally {
    await cleanup();
  }
});

test("agent ids are unique per session and stable across calls", async () => {
  const { connect, cleanup } = await setup();
  try {
    const agents = await Promise.all(["codex", "codex", "claude-ai"].map(connect));
    const ids = agents.map((agent) => agent.id);
    for (const id of ids) assert.match(id, /^agt_[0-9a-f]{6}$/);
    assert.equal(new Set(ids).size, 3);
    for (const agent of agents) assert.equal((await agent.ok("runtime_status")).agentId, agent.id);
  } finally {
    await cleanup();
  }
});

test("a lone agent sees no presence; a second agent sees the first", async () => {
  const { open, connect, cleanup } = await setup();
  try {
    const ws = await open("a");
    const codex = await connect("codex");
    const attached = await codex.ok("workspace_manage", { action: "attach", workspace: ws.id });
    assert.equal(attached.otherAgents, undefined);
    await codex.ok("fs_manage", { action: "write", path: "src.txt", content: "x\n" });
    const task = await codex.ok("task_manage", { action: "create", title: "Fix login", status: "in_progress" });
    const proc = await codex.ok("exec_manage", { action: "start", command: "sleep 30" });
    const alone = await codex.call("fs_inspect", { action: "read", path: "src.txt" });
    assert.equal(alone.isError, undefined);
    assert.ok(!alone.content.some((item) => item.text.includes("otherAgents")));

    const claude = await connect("claude-ai");
    const entered = await claude.ok("workspace_manage", { action: "attach", workspace: ws.id });
    assert.equal(entered.otherAgents.length, 1);
    const [seen] = entered.otherAgents;
    assert.equal(seen.id, codex.id);
    assert.equal(seen.client, "codex");
    assert.deepEqual(seen.task, { id: task.id, title: "Fix login" });
    assert.deepEqual(seen.recentFiles, ["src.txt"]);
    assert.deepEqual(seen.processes, [{ id: proc.id, command: "sleep 30" }]);
    assert.ok(seen.since && seen.lastActive);

    const later = await codex.ok("fs_inspect", { action: "read", path: "src.txt" });
    assert.deepEqual(later.otherAgents.map((item) => [item.id, item.client]), [[claude.id, "claude-ai"]]);
    assert.equal(later.otherAgents[0].recentFiles, undefined, "later calls get the short form");

    const listed = await claude.ok("workspace_inspect", { action: "agents" });
    assert.equal(listed.you, claude.id);
    assert.deepEqual(listed.agents.map((item) => item.id).sort(), [codex.id, claude.id].sort());

    await claude.ok("workspace_manage", { action: "detach" });
    const quiet = await codex.ok("fs_inspect", { action: "read", path: "src.txt" });
    assert.equal(quiet.otherAgents, undefined);
    await codex.ok("exec_manage", { action: "stop", processId: proc.id });
  } finally {
    await cleanup();
  }
});

test("writing a file another agent changed since you read it warns", async () => {
  const { open, connect, cleanup } = await setup();
  try {
    const ws = await open("a");
    const codex = await connect("codex");
    const claude = await connect("claude-ai");
    for (const agent of [codex, claude]) await agent.ok("workspace_manage", { action: "attach", workspace: ws.id });

    await codex.ok("fs_inspect", { action: "read", path: "shared.txt" });
    await sleep(5);
    await claude.ok("fs_manage", { action: "write", path: "shared.txt", content: "claude\n" });
    await sleep(5);
    const result = await codex.ok("fs_manage", { action: "patch", path: "shared.txt", oldText: "claude", newText: "codex" });
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], new RegExp(`^shared\\.txt was changed by ${claude.id} \\(claude-ai\\) at \\S+, after you last read or wrote it\\.$`));
    assert.equal((await fs.readFile(path.join(ws.folderPath, "shared.txt"), "utf8")).trim(), "codex");

    const again = await codex.ok("fs_manage", { action: "write", path: "shared.txt", content: "codex 2\n" });
    assert.deepEqual(again.warnings, []);
  } finally {
    await cleanup();
  }
});

test("tasks show who created, updated and owns them", async () => {
  const { open, connect, cleanup } = await setup();
  try {
    const ws = await open("a");
    const codex = await connect("codex");
    const claude = await connect("claude-ai");
    for (const agent of [codex, claude]) await agent.ok("workspace_manage", { action: "attach", workspace: ws.id });
    const created = await codex.ok("task_manage", { action: "create", title: "Write docs" });
    assert.deepEqual([created.createdBy, created.updatedBy, created.owner], [codex.id, codex.id, codex.id]);
    const claimed = await claude.ok("task_manage", { action: "claim", taskId: created.id });
    assert.deepEqual([claimed.status, claimed.owner, claimed.updatedBy, claimed.createdBy], ["in_progress", claude.id, claude.id, codex.id]);
    const listed = await codex.ok("task_inspect", { action: "list" });
    assert.equal(listed.result[0].owner, claude.id);
    assert.equal(listed.otherAgents[0].task, "Write docs");
  } finally {
    await cleanup();
  }
});

test("state writes from concurrent callers keep each other's rows", async () => {
  const { controller, open, cleanup } = await setup();
  try {
    const ws = await open("a");
    const first = await controller.store.read();
    const second = await controller.store.read();
    const row = (id) => ({ id, workspaceId: ws.id, cmd: "true", cwd: ".", status: "exited", risk: "safe", startedAt: new Date().toISOString(), logPath: "/dev/null" });
    first.processes.push(row("proc_one"));
    second.processes.push(row("proc_two"));
    second.workspaces[0].lastUsedAt = new Date().toISOString();
    await controller.store.write(first);
    await controller.store.write(second);
    const after = await controller.store.read();
    assert.deepEqual(after.processes.map((item) => item.id).sort(), ["proc_one", "proc_two"]);
    assert.equal(after.workspaces.length, 1);
  } finally {
    await cleanup();
  }
});

test("a stdio agent leaves presence when its client disconnects", async () => {
  const { config, open, connect, cleanup } = await setup();
  const stdio = new Client({ name: "antigravity-client", version: "1.0.0" });
  try {
    const ws = await open("a");
    await stdio.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve("apps/cli/dist/index.js"), "mcp", "--stdio"], env: { ...process.env, VYNODEA_HOME: config.dataDir }, stderr: "ignore" }));
    const attached = await stdio.callTool({ name: "workspace_manage", arguments: { action: "attach", workspace: ws.id } });
    assert.ok(!attached.isError, attached.content[0]?.text);
    const codex = await connect("codex");
    const seen = await codex.ok("workspace_manage", { action: "attach", workspace: ws.id });
    assert.deepEqual(seen.otherAgents.map((agent) => agent.client), ["antigravity-client"]);
    await stdio.close();
    for (let i = 0; i < 50; i += 1) {
      const { agents } = await codex.ok("workspace_inspect", { action: "agents" });
      if (!agents.some((agent) => agent.client === "antigravity-client")) return;
      await sleep(100);
    }
    assert.fail("the stdio agent was still listed after it disconnected");
  } finally {
    await stdio.close().catch(() => undefined);
    await cleanup();
  }
});

test("tools accept a workspace name in workspaceId", async () => {
  const { open, connect, cleanup } = await setup();
  try {
    const ws = await open("named");
    const codex = await connect("codex");
    const read = await codex.ok("fs_inspect", { action: "read", path: "shared.txt", workspaceId: ws.name });
    assert.match(JSON.stringify(read), /start/);
    const missing = await codex.call("fs_inspect", { action: "read", path: "shared.txt", workspaceId: "no-such-workspace" });
    assert.equal(missing.data.code, "WORKSPACE_NOT_FOUND");
  } finally {
    await cleanup();
  }
});

test("processes opening the database at once neither fail nor see a tampered policy", async () => {
  const dir = await fs.mkdtemp(path.join((await import("node:os")).tmpdir(), "vynodea-open-race-"));
  const store = path.resolve("apps/server/dist/runtime/stateStore.js");
  const script = `
    const { StateStore } = await import(${JSON.stringify(store)});
    const store = new StateStore(${JSON.stringify(path.join(dir, "runtime.sqlite"))});
    for (let i = 0; i < 20; i++) {
      await store.saveAgent({ id: "agt_" + process.pid + "_" + i, startedAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), files: [] });
      await store.read();
      if (store.policyTampered()) throw new Error("policy looked tampered");
    }`;
  const { spawn } = await import("node:child_process");
  try {
    const codes = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve) => {
      const child = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("exit", (code) => resolve(code === 0 ? 0 : stderr));
    })));
    assert.deepEqual(codes, Array(8).fill(0));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
