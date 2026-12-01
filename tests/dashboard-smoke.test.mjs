import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startDashboardServer } from "../apps/server/dist/admin/dashboardServer.js";
import { dashboardLoginUrl } from "../apps/server/dist/admin/dashboardAuth.js";
import { runAsAgent } from "../apps/server/dist/runtime/actorContext.js";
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
    return [
      { type: "container", name: "vynodea_ws_deleted_dev", workspaceId: "ws_deleted", status: "Exited" }
    ];
  }
  async pruneOrphanResources() {
    return this.listOrphanResources();
  }
  async startProcess() {
    throw new Error("not used");
  }
  serviceStatus = "running";
  serviceCalls = [];
  async listServices() {
    return [{ name: "dev", image: "fake", role: "dev", status: this.serviceStatus, ports: [] }];
  }
  async getServiceLogs({ service }) {
    return `${service} log line\n`;
  }
  async applyNetworkPolicy() {}
  async startService({ service }) {
    this.serviceCalls.push(`start:${service}`);
    this.serviceStatus = "running";
  }
  async stopService({ service }) {
    this.serviceCalls.push(`stop:${service}`);
    this.serviceStatus = "stopped";
  }
  async restartService({ service }) {
    this.serviceCalls.push(`restart:${service}`);
    this.serviceStatus = "running";
  }
  async exposePort() {
    return { host: "127.0.0.1", hostPort: 39000, url: "http://127.0.0.1:39000" };
  }
  async closePort() {}
}

test("dashboard playwright smoke test", async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-dashboard-smoke-"));
  const port = await freePort();
  const config = configFor(dataDir, port);
  const provider = new FakeProvider();
  const controller = new RuntimeController(config, provider);

  // Start the server
  const handle = await startDashboardServer(controller, config, { port });

  let browser;
  try {
    let playwright;
    try {
      playwright = await import("playwright");
    } catch (err) {
      t.skip(`Playwright package not available: ${err.message}`);
      return;
    }

    try {
      browser = await playwright.chromium.launch({ headless: true });
    } catch (err) {
      t.skip(`Playwright Chromium browser is not available: ${err.message}`);
      return;
    }

    const context = await browser.newContext();
    const page = await context.newPage();

    const consoleErrors = [];
    page.on("pageerror", (err) => {
      consoleErrors.push(err);
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text();
        // Ignore expected network errors from API calls to fake server
        if (text.includes("Failed to load resource") || text.includes("HTTP 404")) return;
        consoleErrors.push(new Error(`Console error: ${text}`));
      }
    });

    await page.goto(handle.url);
    await page.waitForSelector("text=Sign in required", { timeout: 10000 });

    const workspace = await controller.createWorkspace({ name: "smoke" });
    await runAsAgent({}, () => assert.rejects(() => controller.exec({ workspaceId: workspace.id, cmd: "git push origin main" }), /Approval required/));

    await page.goto(dashboardLoginUrl(config.dataDir, handle.url));
    await page.waitForSelector("text=Set up approvals", { timeout: 10000 });
    await page.fill("#password", "smoke-approval-pw");
    await page.fill("#repeat", "smoke-approval-pw");
    await page.click("button:has-text('Next')");
    await page.click("button:has-text('Strict')");
    await page.click("button:has-text('Next')");
    await page.click("button:has-text('Save and continue')");
    await page.waitForSelector("text=Home", { timeout: 10000 });

    await page.click("text=Approvals");
    await page.waitForSelector("text=git push origin main", { timeout: 10000 });
    await page.fill("input[aria-label='Approval password']", "smoke-approval-pw");
    await page.click("button:has-text('Approve')");
    await page.waitForSelector("text=Nothing waiting for approval.", { timeout: 10000 });
    const [approval] = await controller.listApprovals();
    assert.equal(approval.status, "approved");

    // Navigate to workspaces screen
    await page.click("text=Workspaces");
    await page.waitForSelector("text=Create and manage project workspaces", { timeout: 10000 });

    // Navigate to settings screen
    await page.click("text=Settings");
    await page.waitForSelector("text=Manage your Vynodea runtime", { timeout: 10000 });

    // GitHub sync is visible, but disabled until the backend says Remote or local App sync can run.
    await page.goto(`${handle.url}/#github`);
    await page.waitForSelector("text=Sync installed repositories", { timeout: 10000 });
    const syncButton = page.getByRole("button", { name: "Sync installed repositories" });
    assert.equal(await syncButton.isDisabled(), true);
    await page.waitForSelector("text=This machine is not connected to Vynodea Remote yet.", { timeout: 10000 });

    // Secrets: set, list by name only, delete through the confirm dialog.
    await page.goto(`${handle.url}/#workspace-detail/${workspace.id}`);
    await page.getByRole("button", { name: "Secrets" }).click();
    await page.getByLabel("Secret name").fill("API_TOKEN");
    await page.getByLabel("Secret value").fill("smoke-secret-value");
    await page.getByRole("button", { name: "Save secret" }).click();
    const deleteSecret = page.getByRole("button", { name: "Delete API_TOKEN" });
    await deleteSecret.waitFor({ timeout: 10000 });
    assert.equal(await page.getByLabel("Secret value").inputValue(), "");
    assert.doesNotMatch(await page.content(), /smoke-secret-value/);
    await deleteSecret.click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    await page.getByText("No secrets.").waitFor({ timeout: 10000 });

    // Service controls and logs.
    await page.getByRole("button", { name: "Services", exact: true }).click();
    const devService = page.getByTestId("service-dev");
    await devService.getByRole("button", { name: "Restart" }).click();
    await page.getByText("Restarted dev").waitFor({ timeout: 10000 });
    await devService.getByRole("button", { name: "Logs" }).click();
    await devService.getByText("dev log line").waitFor({ timeout: 10000 });
    await devService.getByRole("button", { name: "Stop" }).click();
    await page.getByText("Stopped dev").waitFor({ timeout: 10000 });
    await devService.getByRole("button", { name: "Start", exact: true }).waitFor({ timeout: 10000 });
    assert.deepEqual(provider.serviceCalls, ["restart:dev", "stop:dev"]);

    // Assert no browser console/runtime errors occurred
    if (consoleErrors.length > 0) {
      throw new Error(`Browser console errors encountered:\n${consoleErrors.map((e) => e.message).join("\n")}`);
    }
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch (err) {
        // ignore
      }
    }
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

function configFor(dataDir, port) {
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
    approvalSecretPath: path.join(dataDir, "approval.json"),
    dashboardToken: undefined,
    httpHost: "127.0.0.1",
    httpPort: port,
    httpBearerToken: undefined,
    allowedOrigins: [],
    publicUrl: `http://127.0.0.1:${port}`,
    oauthEnabled: false,
    oauthIssuer: `http://127.0.0.1:${port}`,
    mcpResource: `http://127.0.0.1:${port}/mcp`,
    oauthBootstrapSecret: undefined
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
