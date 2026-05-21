import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RuntimeController } from "../apps/server/dist/runtime/runtimeController.js";
import { DockerProvider } from "../apps/server/dist/runtime/providers/docker/DockerProvider.js";

const dockerIntegrationEnabled = process.env.VYNODEA_DOCKER_INTEGRATION === "1" && dockerAvailable();

test("Docker setup installs packages as root then runs user setup as workspace user", { skip: !dockerIntegrationEnabled, timeout: 300_000 }, async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-docker-setup-"));
  const provider = new DockerProvider("debian:bookworm-slim", { strictContainers: false });
  const controller = new RuntimeController(configFor(dataDir), provider);
  let workspace;
  try {
    workspace = await controller.createWorkspace({ name: "docker-setup" });
    await controller.updateWorkspaceProfile({
      workspaceId: workspace.id,
      runtimeImage: "debian:bookworm-slim",
      networkPolicy: "open",
      setupPackages: ["jq"]
    });
    await controller.updateWorkspaceSetup({
      workspaceId: workspace.id,
      enabled: true,
      cacheEnabled: true,
      script: "id -u > setup-uid.txt\ncommand -v jq > jq-path.txt"
    });

    const started = await controller.startWorkspace(workspace.id);
    assert.equal(started.setupLastStatus, "success");
    assert.equal(started.setupCacheStatus, "ready");
    assert.equal(started.runtimeProfileStatus, "applied");

    const result = await controller.exec({ workspaceId: workspace.id, cmd: "cat setup-uid.txt && cat jq-path.txt && id -u && command -v jq", timeoutMs: 60_000 });
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /^1000\n/);
    assert.match(result.stdout, /\/jq/m);

    let caches = await controller.listWorkspaceSetupCaches();
    assert.ok(caches.some((cache) => cache.workspaceId === workspace.id && cache.status === "ready" && cache.active));

    const changed = await controller.updateWorkspaceProfile({ workspaceId: workspace.id, runtimeEnv: { VYNODEA_DOCKER_SETUP_TEST: "1" } });
    assert.equal(changed.setupCacheStatus, "stale");
    caches = await controller.listWorkspaceSetupCaches();
    assert.ok(caches.some((cache) => cache.workspaceId === workspace.id && cache.status === "stale"));

    const pruned = await controller.pruneWorkspaceSetupCaches({ mode: "stale" });
    assert.ok(pruned.removed.some((cache) => cache.workspaceId === workspace.id));
  } finally {
    if (workspace) await provider.destroyWorkspace(workspace).catch(() => undefined);
    await controller.pruneWorkspaceSetupCaches({ mode: "all" }).catch(() => undefined);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

function dockerAvailable() {
  const result = spawnSync("docker", ["info"], { stdio: "ignore" });
  return result.status === 0;
}

function configFor(dataDir) {
  return {
    dataDir,
    statePath: path.join(dataDir, "state.json"),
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
    approvalRiskThreshold: "never",
    httpHost: "127.0.0.1",
    httpPort: 3939,
    allowedOrigins: [],
    publicUrl: "http://127.0.0.1:3939",
    oauthEnabled: false,
    oauthMode: "local",
    oauthIssuer: "http://127.0.0.1:3939",
    oauthJwksUri: "http://127.0.0.1:3939/oauth/jwks",
    mcpResource: "http://127.0.0.1:3939/mcp",
    strictContainers: false,
    requireRootlessDocker: false,
    logLevel: "error",
    githubApiBaseUrl: "https://api.github.com",
    githubWebBaseUrl: "https://github.com"
  };
}
