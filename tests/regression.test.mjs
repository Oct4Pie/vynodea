import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createMcpServer } from "../apps/server/dist/mcp/toolRegistry.js";
import { buildWorkspaceProfileUpdateInput } from "../apps/server/dist/runtime/workspaceProfileUpdate.js";
import { setupPackagePresetMap } from "../apps/server/dist/runtime/setupPackages.js";
import { RuntimeController } from "../apps/server/dist/runtime/runtimeController.js";

class FakeProvider {
  async createWorkspace() {}
  async destroyWorkspace() {}
  async startWorkspace() {}
  async recreateWorkspace() {}
  async stopWorkspace() {}
  async getWorkspaceStatus() {
    return "running";
  }
  async exec() {
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false, risk: "safe" };
  }
  async setupExec(input) {
    return { exitCode: 0, stdout: `setup:${input.cmd}`, stderr: "", timedOut: false, risk: "safe" };
  }
  async clearSetupCache() {}
  async listSetupCaches(workspaces) {
    return workspaces.map((workspace) => ({
      image: workspace.setupCacheImage ?? `vynodea-workspace-${workspace.id}:setup`,
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      status: workspace.setupCacheStatus ?? "missing",
      active: workspace.setupCacheStatus === "ready"
    }));
  }
  async pruneSetupCaches({ workspaces, mode }) {
    return (await this.listSetupCaches(workspaces)).filter((entry) => mode === "all" || entry.status !== "ready");
  }
  async listOrphanResources() {
    return [];
  }
  async pruneOrphanResources() {
    return [];
  }
  async startProcess() {
    throw new Error("not used");
  }
  async listServices() {
    return [];
  }
  async getServiceLogs() {
    return "";
  }
  async applyNetworkPolicy() {}
  async restartService() {}
  async exposePort() {
    return { host: "127.0.0.1", hostPort: 39000, url: "http://127.0.0.1:39000" };
  }
  async closePort() {}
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
    defaultImage: "fake",
    workspaceQuotaBytes: 2_147_483_648,
    snapshotRetentionCount: 5,
    approvalSecret: "approval-secret",
    approvalSecretPath: path.join(dataDir, "approval.json"),
    approvalRiskThreshold: "never",
    dashboardToken: undefined,
    httpHost: "127.0.0.1",
    httpPort: 0,
    httpBearerToken: undefined,
    allowedOrigins: [],
    publicUrl: "http://127.0.0.1:0",
    oauthEnabled: false,
    oauthIssuer: "http://127.0.0.1:0",
    mcpResource: "http://127.0.0.1:0/mcp",
    oauthBootstrapSecret: undefined
  };
}

test("MCP compact and full tool profiles", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-mcp-test-"));
  const config = configFor(dataDir);
  const controller = new RuntimeController(config, new FakeProvider());

  // Retrieve McpServer class dynamically from an instance to avoid direct imports
  const tempServer = createMcpServer(controller);
  const McpServerClass = tempServer.constructor;
  const originalRegisterTool = McpServerClass.prototype.registerTool;

  try {
    // 1. Test compact profile
    process.env.VYNODEA_TOOL_PROFILE = "compact";
    const compactTools = [];
    McpServerClass.prototype.registerTool = function(name, extra, handler) {
      compactTools.push(name);
      return originalRegisterTool.call(this, name, extra, handler);
    };

    createMcpServer(controller);

    // 2. Test full profile
    process.env.VYNODEA_TOOL_PROFILE = "full";
    const fullTools = [];
    McpServerClass.prototype.registerTool = function(name, extra, handler) {
      fullTools.push(name);
      return originalRegisterTool.call(this, name, extra, handler);
    };

    createMcpServer(controller);

    assert.ok(compactTools.length > 0, "Should register compact tools");
    assert.ok(fullTools.length > compactTools.length, "Full profile should register more tools than compact profile");

    // E.g. browser.click or browser.type is full-only
    assert.ok(!compactTools.includes("browser_click"), "Compact tools should not contain advanced browser interactions");
    assert.ok(fullTools.includes("browser_click"), "Full tools should contain advanced browser interactions");

  } finally {
    McpServerClass.prototype.registerTool = originalRegisterTool;
    delete process.env.VYNODEA_TOOL_PROFILE;
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("GitHub status owns installed repository sync capability", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-github-status-test-"));
  const config = configFor(dataDir);
  const controller = new RuntimeController(config, new FakeProvider());

  try {
    const initial = await controller.githubStatus();
    assert.equal(initial.canSyncInstalledRepositories, false);
    assert.match(initial.syncInstalledRepositoriesUnavailableReason, /local GitHub App ID and private key/);

    const privateKeyPath = path.join(dataDir, "github-app.pem");
    await fs.writeFile(privateKeyPath, "not-a-real-key\n");
    await controller.saveGithubAppConfig({ appId: "12345", privateKeyPath });
    const configured = await controller.githubStatus();
    assert.equal(configured.canSyncInstalledRepositories, true);
    assert.equal(configured.syncInstalledRepositoriesUnavailableReason, undefined);
    assert.equal(await controller.git.githubPrivateKey(), "not-a-real-key");
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("profile schema validation input building", () => {
  // Test valid payload
  const valid = buildWorkspaceProfileUpdateInput({
    networkPolicy: "dev",
    runtimeImage: "node:22",
    setupPackages: ["git", "curl"]
  });
  assert.equal(valid.networkPolicy, "dev");
  assert.equal(valid.runtimeImage, "node:22");
  assert.deepEqual(valid.setupPackages, ["git", "curl"]);

  // Test cleaning invalid elements in arrays
  const withInvalidElements = buildWorkspaceProfileUpdateInput({
    setupPackages: ["git", 123, "curl", null]
  });
  assert.deepEqual(withInvalidElements.setupPackages, ["git", "curl"]);

  // Test invalid network policy throws ZodError
  assert.throws(() => {
    buildWorkspaceProfileUpdateInput({
      networkPolicy: "invalid_policy_name"
    });
  });
});

test("git recommendedSourceAction logic", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-git-rec-test-"));
  const config = configFor(dataDir);
  const controller = new RuntimeController(config, new FakeProvider());

  try {
    const rec1 = controller.git.recommendedSourceAction({
      workspaceSource: false,
      uncommittedTrackedFiles: [],
      untrackedFiles: [],
      stashes: [],
      aheadBy: 0,
      behindBy: 0
    });
    assert.equal(rec1, "Link this workspace to a GitHub repository source before refreshing.");

    const rec2 = controller.git.recommendedSourceAction({
      workspaceSource: true,
      uncommittedTrackedFiles: ["a.ts"],
      untrackedFiles: [],
      stashes: [],
      aheadBy: 0,
      behindBy: 0
    });
    assert.equal(rec2, "Review local changes, then commit, stash, draft, discard, or refresh with an explicit localChanges mode.");

    const rec3 = controller.git.recommendedSourceAction({
      workspaceSource: true,
      uncommittedTrackedFiles: [],
      untrackedFiles: [],
      stashes: [],
      aheadBy: 1,
      behindBy: 1
    });
    assert.equal(rec3, "Local and source both moved; inspect diff/log before refreshing.");

    const rec4 = controller.git.recommendedSourceAction({
      workspaceSource: true,
      uncommittedTrackedFiles: [],
      untrackedFiles: [],
      stashes: [],
      aheadBy: 0,
      behindBy: 1
    });
    assert.equal(rec4, "Refresh workspace from the source branch.");

    const rec5 = controller.git.recommendedSourceAction({
      workspaceSource: true,
      uncommittedTrackedFiles: [],
      untrackedFiles: [],
      stashes: [],
      aheadBy: 1,
      behindBy: 0
    });
    assert.equal(rec5, "Create or update a PR draft for local commits.");

    const rec6 = controller.git.recommendedSourceAction({
      workspaceSource: true,
      uncommittedTrackedFiles: [],
      untrackedFiles: [],
      stashes: [{ ref: "refs/stash@{0}", message: "On main: work" }],
      aheadBy: 0,
      behindBy: 0
    });
    assert.equal(rec6, "Workspace is clean; review stashes if any are still needed.");

    const rec7 = controller.git.recommendedSourceAction({
      workspaceSource: true,
      uncommittedTrackedFiles: [],
      untrackedFiles: [],
      stashes: [],
      aheadBy: 0,
      behindBy: 0
    });
    assert.equal(rec7, "Workspace is clean and aligned.");
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("setup package presets map structure", () => {
  assert.ok(setupPackagePresetMap.has("git"));
  assert.ok(setupPackagePresetMap.has("python"));
  assert.ok(setupPackagePresetMap.has("curl"));

  const gitPreset = setupPackagePresetMap.get("git");
  assert.equal(gitPreset.name, "git");
  assert.ok(Array.isArray(gitPreset.packages));
});
