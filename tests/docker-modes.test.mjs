import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { RuntimeController } from "../apps/server/dist/runtime/runtimeController.js";
import { DockerProvider } from "../apps/server/dist/runtime/providers/docker/DockerProvider.js";
import { runAsAgent, runAsOperator } from "../apps/server/dist/runtime/actorContext.js";
import { completeOnboarding } from "../apps/server/dist/policy/approvalSettings.js";
import { parseRule } from "../apps/server/dist/policy/permissions.js";
import { approvalPolicyPresets } from "../packages/shared/dist/index.js";

const PASSWORD = "approval-password";
const skip = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0 ? false : "docker not available";
const operator = (fn) => runAsOperator(fn);
const agent = (fn) => runAsAgent({ clientId: "test", sessionId: "s1" }, fn);

// Colima and Docker Desktop share the home folder, so the test folder lives in the repo.
async function setup(open) {
  const root = path.resolve(".test-tmp");
  await fs.mkdir(root, { recursive: true });
  const base = await fs.realpath(await fs.mkdtemp(path.join(root, "docker-modes-")));
  const dataDir = path.join(base, "data");
  const config = {
    dataDir,
    dbPath: path.join(dataDir, "runtime.sqlite"),
    auditLogPath: path.join(dataDir, "audit.log"),
    runtimeLogPath: path.join(dataDir, "runtime.log"),
    secretsPath: path.join(dataDir, "secrets.json"),
    workspaceRoot: path.join(dataDir, "workspaces"),
    templatesDir: path.resolve("templates"),
    defaultImage: "debian:bookworm-slim",
    workspaceQuotaBytes: 2_147_483_648,
    snapshotRetentionCount: 5,
    approvalSecretPath: path.join(dataDir, "approval.json"),
    logLevel: "error"
  };
  completeOnboarding(config, { password: PASSWORD, policy: approvalPolicyPresets.recommended });
  const provider = new DockerProvider("debian:bookworm-slim");
  const controller = new RuntimeController(config, provider);
  const folder = path.join(base, "project");
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, "go.mod"), "module example.com/app\n");
  const ws = await operator(() => controller.openFolder({ path: folder, docker: true, ...open }));
  const cleanup = async () => {
    await provider.destroyWorkspace(ws).catch(() => undefined);
    await fs.rm(base, { recursive: true, force: true });
  };
  const run = (cmd, as = operator) => as(() => controller.exec({ workspaceId: ws.id, cmd, timeoutMs: 30_000 }));
  return { controller, folder, ws, run, cleanup };
}

function containerId(ws) {
  return execFileSync("docker", ["inspect", "-f", "{{.Id}}", ws.containerName], { encoding: "utf8" }).trim();
}

const interfaces = async (run) => (await run("ls /sys/class/net")).stdout.split(/\s+/).filter(Boolean).sort();

test("docker read-only refuses file tool, git and command writes", { skip, timeout: 120_000 }, async () => {
  const { controller, folder, ws, run, cleanup } = await setup({ permissionMode: "read-only" });
  try {
    await assert.rejects(agent(() => controller.writeFile({ workspaceId: ws.id, path: "new.txt", content: "x" })), /read-only/);
    await assert.rejects(agent(() => controller.gitCommit({ workspaceId: ws.id, message: "x" })), /read-only/);
    const touched = await run("touch new.txt");
    assert.notEqual(touched.exitCode, 0);
    assert.match(touched.stderr, /Read-only file system/);
    await assert.rejects(fs.access(path.join(folder, "new.txt")));
    // Package caches live on a volume, so installs and npm still work with a read-only repo.
    const cache = await run('echo "$NPM_CONFIG_CACHE" && touch "$NPM_CONFIG_CACHE/probe" && echo ok');
    assert.equal(cache.exitCode, 0, cache.stderr);
    assert.match(cache.stdout, /^\/cache\/npm\nok/);
    const access = await operator(() => controller.workspaceAccess(ws.id));
    assert.equal(access.environment, "container");
    assert.equal(access.mode, "read-only");
    assert.deepEqual(access.writableRoots, []);
  } finally {
    await cleanup();
  }
});

test("docker offline has no network and still runs cat go.mod", { skip, timeout: 120_000 }, async () => {
  const { run, cleanup } = await setup({ network: false });
  try {
    const result = await run("cat go.mod");
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /module example\.com\/app/);
    assert.deepEqual(await interfaces(run), ["lo"]);
  } finally {
    await cleanup();
  }
});

test("docker full-access has the network and a writable root filesystem", { skip, timeout: 120_000 }, async () => {
  const { controller, ws, run, cleanup } = await setup({ permissionMode: "full-access", network: false });
  try {
    assert.ok((await interfaces(run)).includes("eth0"));
    const wrote = await run("touch /var/tmp/x && echo ok > /tmp/x.sh && chmod +x /tmp/x.sh && /tmp/x.sh; id -u");
    assert.equal(wrote.exitCode, 0, wrote.stderr);
    assert.notEqual(wrote.stdout.trim().split("\n").at(-1), "0");
    const access = await operator(() => controller.workspaceAccess(ws.id));
    assert.equal(access.network, true);
    assert.equal(access.savedNetworkPolicy, "offline");
  } finally {
    await cleanup();
  }
});

test("docker mode change replaces the container and keeps the files", { skip, timeout: 180_000 }, async () => {
  const { controller, folder, ws, run, cleanup } = await setup({ network: false });
  try {
    assert.equal((await run("echo kept > kept.txt")).exitCode, 0);
    const before = containerId(ws);
    await operator(() => controller.updateWorkspaceAccess({ workspaceId: ws.id, permissionMode: "read-only" }));
    assert.notEqual(containerId(ws), before);
    assert.equal((await run("cat kept.txt")).stdout, "kept\n");
    assert.notEqual((await run("touch other.txt")).exitCode, 0);

    const readOnly = containerId(ws);
    await operator(() => controller.updateWorkspaceAccess({ workspaceId: ws.id, approvalMode: "ask-writes" }));
    assert.equal(containerId(ws), readOnly);

    await operator(() => controller.updateWorkspaceAccess({ workspaceId: ws.id, permissionMode: "workspace-write", network: true }));
    assert.ok((await interfaces(run)).includes("eth0"));
    assert.equal(await fs.readFile(path.join(folder, "kept.txt"), "utf8"), "kept\n");
  } finally {
    await cleanup();
  }
});

test("docker bypass keeps deny rules, user-only control and expiry", { skip, timeout: 180_000 }, async () => {
  const { controller, ws, run, cleanup } = await setup({ network: false });
  try {
    await operator(() => controller.addRule({ ...parseRule("deny", "exec(make deploy*)"), workspaceId: ws.id }));
    await assert.rejects(agent(() => controller.enableBypass({ workspaceId: ws.id, password: PASSWORD })), /Only the user/);
    await operator(() => controller.enableBypass({ workspaceId: ws.id, password: PASSWORD, forMs: 4_000 }));

    assert.ok((await interfaces(run)).includes("eth0"));
    await assert.rejects(run("make deploy", agent), /make deploy/);
    await assert.rejects(run("sudo ls", agent), /sudo/);
    const push = await run("git push --dry-run 2>/dev/null; echo asked-nobody", agent);
    assert.match(push.stdout, /asked-nobody/);
    await assert.rejects(agent(() => controller.updateWorkspaceAccess({ workspaceId: ws.id, network: true })), /Bypass is on/);

    await new Promise((resolve) => setTimeout(resolve, 4_500));
    assert.deepEqual(await interfaces(run), ["lo"]);
    assert.equal((await operator(() => controller.workspaceAccess(ws.id))).mode, "workspace-write");
  } finally {
    await cleanup();
  }
});
