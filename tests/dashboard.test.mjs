import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AuditLogger } from "../apps/server/dist/audit/auditLogger.js";
import { startDashboardServer } from "../apps/server/dist/admin/dashboardServer.js";
import { dashboardLoginUrl } from "../apps/server/dist/admin/dashboardAuth.js";
import { runAsAgent } from "../apps/server/dist/runtime/actorContext.js";
import { completeOnboarding } from "../apps/server/dist/policy/approvalSettings.js";
import { approvalPolicyPresets } from "../packages/shared/dist/index.js";

let dashboardCookie;

async function signIn(handle, config) {
  const response = await fetch(dashboardLoginUrl(config.dataDir, handle.url), { redirect: "manual" });
  assert.equal(response.status, 303);
  dashboardCookie = response.headers.get("set-cookie")?.split(";")[0];
  return dashboardCookie;
}

async function startSignedDashboard(controller, config, options) {
  const handle = await startDashboardServer(controller, config, options);
  await signIn(handle, config);
  return handle;
}

function dfetch(url, init = {}) {
  const headers = new Headers(init.headers);
  if (dashboardCookie && !headers.has("cookie") && !headers.has("authorization")) headers.set("cookie", dashboardCookie);
  return fetch(url, { ...init, headers });
}

async function pendingApproval(controller, workspaceId) {
  await runAsAgent({}, () => assert.rejects(() => controller.exec({ workspaceId, cmd: "git push origin main" }), /Approval required/));
  return (await controller.listApprovals()).find((item) => item.status === "pending");
}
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
  async applyAccess() {}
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

test("dashboard serves static app and local admin endpoints", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-dashboard-test-"));
  const port = await freePort();
  const config = configFor(dataDir, port);
  const controller = new RuntimeController(config, new FakeProvider());
  const workspace = await controller.createWorkspace({ name: "dashboard-test", template: "blank-node" });
  await controller.writeFile({ workspaceId: workspace.id, path: "DASHBOARD.md", content: "dashboard smoke\n" });
  const approval = await pendingApproval(controller, workspace.id);
  completeOnboarding(config, { password: "approval-password", policy: approvalPolicyPresets.recommended });
  const draft = await controller.draftPullRequest({ workspaceId: workspace.id, title: "Dashboard draft", description: "Review this change.", branchName: "dashboard draft", sourceRepo: "acme/dashboard" });
  await new AuditLogger(config.auditLogPath).record({ tool: "fs.write", args: { path: "DASHBOARD.md" }, risk: "medium", result: "success" });

  const handle = await startSignedDashboard(controller, config, { port });
  try {
    const html = await dfetch(`${handle.url}/`).then((response) => response.text());
    assert.match(html, /Vynodea/);

    const summary = await dfetch(`${handle.url}/api/summary`).then((response) => response.json());
    assert.equal(summary.workspaces.length, 1);
    assert.equal(summary.approvals.length, 1);
    assert.equal(summary.audit.length, 1);
    assert.equal(summary.prDrafts.length, 1);
    assert.equal(summary.githubRepos.length, 0);
    assert.ok(summary.runtime.clientSetup.some((entry) => entry.title === "Claude" && entry.value.includes("vynodea")));

    const status = await dfetch(`${handle.url}/api/status`).then((response) => response.json());
    assert.ok(status.clientSetup.some((entry) => entry.title === "Antigravity" && entry.value.includes("mcp --stdio")));

    const runtimeImagePresets = await dfetch(`${handle.url}/api/runtime-image-presets`).then((response) => response.json());
    assert.ok(runtimeImagePresets.some((preset) => preset.name === "python312" && preset.image === "python:3.12-bookworm"));

    const setupPackagePresets = await dfetch(`${handle.url}/api/setup-package-presets`).then((response) => response.json());
    assert.ok(setupPackagePresets.some((preset) => preset.name === "python" && preset.packages.includes("python3")));

    const setupScriptTemplates = await dfetch(`${handle.url}/api/setup-script-templates`).then((response) => response.json());
    assert.ok(setupScriptTemplates.some((template) => template.name === "playwright" && template.script.includes("playwright install")));

    const repo = await dfetch(`${handle.url}/api/github/repos`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fullName: "acme/dashboard", targetBranch: "main" })
    }).then((response) => response.json());
    assert.equal(repo.fullName, "acme/dashboard");

    const repos = await dfetch(`${handle.url}/api/github/repos`).then((response) => response.json());
    assert.equal(repos.length, 1);
    assert.equal(repos[0].cloneUrl, "https://github.com/acme/dashboard.git");

    const diff = await dfetch(`${handle.url}/api/workspaces/${workspace.id}/diff`).then((response) => response.text());
    assert.match(diff, /DASHBOARD.md/);
    const services = await dfetch(`${handle.url}/api/services?workspaceId=${workspace.id}`).then((response) => response.json());
    assert.equal(services[0].name, "dev");

    const draftDetail = await dfetch(`${handle.url}/api/pr-drafts/${draft.id}`).then((response) => response.json());
    assert.equal(draftDetail.branchName, "vynodea/dashboard-draft");
    assert.match(draftDetail.diff, /DASHBOARD.md/);
    await controller.writeFile({ workspaceId: workspace.id, path: "DASHBOARD.md", content: "dashboard smoke\nupdated draft\n" });
    const updatedDraft = await dfetch(`${handle.url}/api/pr-drafts/${draft.id}/update`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then((response) => response.json());
    assert.match(updatedDraft.diff, /updated draft/);
    const general = await dfetch(`${handle.url}/api/config/general`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ branchFormat: "custom/{name}", diffDisplay: "split" })
    }).then((response) => response.json());
    assert.equal(general.branchFormat, "custom/{name}");
    assert.equal(general.diffDisplay, "split");
    const formattedDraft = await dfetch(`${handle.url}/api/pr-drafts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: workspace.id, title: "Branch Format Check" })
    }).then((response) => response.json());
    assert.equal(formattedDraft.branchName, "vynodea/custom/branch-format-check");

    await controller.gitCommitForWorkspace(workspace.id, "baseline for stash", undefined, true);
    await controller.writeFile({ workspaceId: workspace.id, path: "STASH.md", content: "stash this\n" });
    const stash = await dfetch(`${handle.url}/api/workspaces/${workspace.id}/git-stashes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "dashboard stash", includeUntracked: true })
    }).then((response) => response.json());
    assert.equal(stash.ref, "stash@{0}");
    const stashes = await dfetch(`${handle.url}/api/workspaces/${workspace.id}/git-stashes`).then((response) => response.json());
    assert.equal(stashes.length, 1);
    const stashDiff = await dfetch(`${handle.url}/api/workspaces/${workspace.id}/git-stashes/show?ref=${encodeURIComponent(stash.ref)}`, { method: "POST" }).then((response) => response.text());
    assert.match(stashDiff, /STASH.md/);
    const droppedStash = await dfetch(`${handle.url}/api/workspaces/${workspace.id}/git-stashes/drop?ref=${encodeURIComponent(stash.ref)}`, { method: "POST" }).then((response) => response.text());
    assert.match(droppedStash, /Dropped/);

    const deletedDraft = await dfetch(`${handle.url}/api/pr-drafts/${draft.id}`, { method: "DELETE" }).then((response) => response.json());
    assert.equal(deletedDraft.ok, true);
    assert.equal(deletedDraft.draftId, draft.id);
    await dfetch(`${handle.url}/api/pr-drafts/${formattedDraft.id}`, { method: "DELETE" }).then((response) => response.json());
    const missingDraft = await dfetch(`${handle.url}/api/pr-drafts/${draft.id}`);
    assert.equal(missingDraft.status, 404);

    const setupSaved = await dfetch(`${handle.url}/api/workspaces/${workspace.id}/setup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true, cacheEnabled: true, script: "echo dashboard-setup" })
    }).then((response) => response.json());
    assert.equal(setupSaved.setupScriptEnabled, true);
    assert.equal(setupSaved.setupCacheEnabled, true);
    const setupRun = await dfetch(`${handle.url}/api/workspaces/${workspace.id}/setup/run`, { method: "POST" }).then((response) => response.json());
    assert.equal(setupRun.exitCode, 0);
    const setupLog = await dfetch(`${handle.url}/api/workspaces/${workspace.id}/setup/log`).then((response) => response.json());
    assert.match(setupLog.content, /dashboard-setup/);
    const maintenanceSaved = await dfetch(`${handle.url}/api/workspaces/${workspace.id}/maintenance`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true, failurePolicy: "continue", script: "echo dashboard-maintenance" })
    }).then((response) => response.json());
    assert.equal(maintenanceSaved.maintenanceScriptEnabled, true);
    const maintenanceRun = await dfetch(`${handle.url}/api/workspaces/${workspace.id}/maintenance/run`, { method: "POST" }).then((response) => response.json());
    assert.equal(maintenanceRun.exitCode, 0);
    const maintenanceLog = await dfetch(`${handle.url}/api/workspaces/${workspace.id}/maintenance/log`).then((response) => response.json());
    assert.match(maintenanceLog.content, /dashboard-maintenance/);
    const setupDoctor = await dfetch(`${handle.url}/api/workspaces/${workspace.id}/setup/doctor`).then((response) => response.json());
    assert.ok(setupDoctor.checks.some((check) => check.label === "Maintenance script"));
    const setupCacheCleared = await dfetch(`${handle.url}/api/workspaces/${workspace.id}/setup/cache/clear`, { method: "POST" }).then((response) => response.json());
    assert.equal(setupCacheCleared.setupCacheStatus, "empty");
    const setupCaches = await dfetch(`${handle.url}/api/setup-caches`).then((response) => response.json());
    assert.equal(setupCaches.length, 1);
    const prunedCaches = await dfetch(`${handle.url}/api/setup-caches/prune`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "stale" })
    }).then((response) => response.json());
    assert.equal(prunedCaches.mode, "stale");
    const recreated = await dfetch(`${handle.url}/api/workspaces/${workspace.id}/recreate`, { method: "POST" }).then((response) => response.json());
    assert.equal(recreated.status, "running");
    const profile = await dfetch(`${handle.url}/api/workspaces/${workspace.id}/profile`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        runtimeImage: "node:22-bookworm",
        networkPolicy: "offline",
        runtimeEnv: { FOO: "bar" },
        setupPackagePresets: ["git"],
        setupPackages: ["ripgrep", "jq"],
        setupSecretNames: ["NPM_TOKEN"]
      })
    }).then((response) => response.json());
    assert.equal(profile.runtimeImage, "node:22-bookworm");
    assert.equal(profile.networkPolicy, "offline");
    assert.deepEqual(profile.runtimeEnv, { FOO: "bar" });
    assert.deepEqual(profile.setupPackagePresets, ["git"]);
    assert.deepEqual(profile.setupPackages, ["ripgrep", "jq"]);
    assert.deepEqual(profile.setupSecretNames, ["NPM_TOKEN"]);

    const savedSecret = await dfetch(`${handle.url}/api/workspaces/${workspace.id}/secrets`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "NPM_TOKEN", value: "secret-value" })
    }).then((response) => response.json());
    assert.equal(savedSecret.name, "NPM_TOKEN");
    const secrets = await dfetch(`${handle.url}/api/workspaces/${workspace.id}/secrets`).then((response) => response.json());
    assert.deepEqual(secrets.map((secret) => secret.name), ["NPM_TOKEN"]);
    assert.doesNotMatch(JSON.stringify(secrets), /secret-value/);
    const deletedSecret = await dfetch(`${handle.url}/api/workspaces/${workspace.id}/secrets/NPM_TOKEN`, { method: "DELETE" }).then((response) => response.json());
    assert.equal(deletedSecret.removed, true);

    const storage = await dfetch(`${handle.url}/api/storage?workspaceId=${workspace.id}`).then((response) => response.json());
    assert.equal(storage.workspaceId, workspace.id);
    assert.match(JSON.stringify(storage), /quotaBytes/);
    const cleanup = await dfetch(`${handle.url}/api/processes/cleanup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: workspace.id })
    }).then((response) => response.json());
    assert.equal(cleanup.workspaceId, workspace.id);
    const runtimeOrphans = await dfetch(`${handle.url}/api/runtime-orphans`).then((response) => response.json());
    assert.deepEqual(runtimeOrphans.resources.map((resource) => resource.name), ["vynodea_ws_deleted_dev"]);
    assert.equal(runtimeOrphans.removed.length, 0);
    const prunedRuntimeOrphans = await dfetch(`${handle.url}/api/runtime-orphans/prune`, { method: "POST" }).then((response) => response.json());
    assert.deepEqual(prunedRuntimeOrphans.removed.map((resource) => resource.name), ["vynodea_ws_deleted_dev"]);

    const approved = await dfetch(`${handle.url}/api/approvals/${approval.id}/approve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "approval-password" })
    }).then((response) => response.json());
    assert.equal(approved.status, "approved");

    const deletedWorkspace = await dfetch(`${handle.url}/api/workspaces/${workspace.id}`, { method: "DELETE" }).then((response) => response.json());
    assert.equal(deletedWorkspace.deletedWorkspaceId, workspace.id);
    const summaryAfterDelete = await dfetch(`${handle.url}/api/summary`).then((response) => response.json());
    assert.equal(summaryAfterDelete.workspaces.length, 0);
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("dashboard service and process controls are scoped to the workspace", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-dashboard-services-test-"));
  const port = await freePort();
  const config = configFor(dataDir, port);
  const provider = new FakeProvider();
  const controller = new RuntimeController(config, provider);
  const workspace = await controller.createWorkspace({ name: "services-test" });
  const other = await controller.createWorkspace({ name: "services-other" });
  const logPath = path.join(dataDir, "proc.log");
  await fs.writeFile(logPath, "process output\n");
  const state = await controller.store.read();
  for (const [id, workspaceId] of [["proc_a", workspace.id], ["proc_b", other.id]]) {
    state.processes.push({ id, workspaceId, cmd: "pnpm dev", cwd: "/workspace/repo", status: "exited", risk: "safe", startedAt: new Date().toISOString(), exitCode: 0, logPath });
  }
  await controller.store.write(state);

  const handle = await startSignedDashboard(controller, config, { port });
  const post = (url) => dfetch(`${handle.url}${url}`, { method: "POST" });
  try {
    const query = `workspaceId=${workspace.id}`;
    const stopped = await post(`/api/services/dev/stop?${query}`).then((response) => response.json());
    assert.equal(stopped[0].status, "stopped");
    const started = await post(`/api/services/dev/start?${query}`).then((response) => response.json());
    assert.equal(started[0].status, "running");
    const restarted = await post(`/api/services/dev/restart?${query}`).then((response) => response.json());
    assert.equal(restarted[0].status, "running");
    assert.deepEqual(provider.serviceCalls, ["stop:dev", "start:dev", "restart:dev"]);
    const serviceLogs = await dfetch(`${handle.url}/api/services/dev/logs?${query}`).then((response) => response.text());
    assert.match(serviceLogs, /dev log line/);

    const processes = await dfetch(`${handle.url}/api/processes?${query}`).then((response) => response.json());
    assert.deepEqual(processes.map((item) => item.id), ["proc_a"]);
    const allProcesses = await dfetch(`${handle.url}/api/processes`).then((response) => response.json());
    assert.equal(allProcesses.length, 2);
    const processLogs = await dfetch(`${handle.url}/api/processes/proc_a/logs?${query}`).then((response) => response.text());
    assert.match(processLogs, /process output/);
    const foreignLogs = await dfetch(`${handle.url}/api/processes/proc_b/logs?${query}`);
    assert.equal(foreignLogs.status, 404);
    const stoppedProcess = await post(`/api/processes/proc_a/stop?${query}`).then((response) => response.json());
    assert.equal(stoppedProcess.status, "stopped");
    const foreignStop = await post(`/api/processes/proc_b/stop?${query}`);
    assert.equal(foreignStop.status, 404);
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("dashboard rejects non-loopback bind hosts", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-dashboard-host-test-"));
  const port = await freePort();
  const config = configFor(dataDir, port);
  const controller = new RuntimeController(config, new FakeProvider());
  try {
    await assert.rejects(() => startDashboardServer(controller, config, { host: "0.0.0.0", port }), /loopback/);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("dashboard onboarding sets the approval password and policy, then approves requests", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-dashboard-approval-test-"));
  const port = await freePort();
  const config = configFor(dataDir, port);
  const controller = new RuntimeController(config, new FakeProvider());
  const workspace = await controller.createWorkspace({ name: "approval-dashboard" });
  const approval = await pendingApproval(controller, workspace.id);
  const handle = await startSignedDashboard(controller, config, { port });
  const post = (url, body, method = "POST") => dfetch(`${handle.url}${url}`, { method, headers: { "content-type": "application/json", origin: handle.url }, body: JSON.stringify(body) });
  try {
    assert.equal((await dfetch(`${handle.url}/api/onboarding`).then((r) => r.json())).completed, false);
    const tooShort = await post("/api/onboarding", { password: "short", policy: approvalPolicyPresets.recommended });
    assert.equal(tooShort.status, 400);

    const done = await post("/api/onboarding", { password: "new-approval-password", policy: approvalPolicyPresets.strict }).then((r) => r.json());
    assert.equal(done.completed, true);
    assert.equal(done.policy.categories.host_access, "block");
    const persisted = JSON.parse(await fs.readFile(path.join(dataDir, "approval.json"), "utf8"));
    assert.match(persisted.passwordHash, /^scrypt\$/);

    const again = await post("/api/onboarding", { password: "attacker-password", policy: approvalPolicyPresets.relaxed });
    assert.equal(again.status, 403);
    const wrongPolicy = await post("/api/approvals/policy", { currentPassword: "nope", policy: approvalPolicyPresets.relaxed }, "PUT");
    assert.equal(wrongPolicy.status, 403);
    const policy = await post("/api/approvals/policy", { currentPassword: "new-approval-password", policy: approvalPolicyPresets.recommended }, "PUT").then((r) => r.json());
    assert.equal(policy.policy.categories.host_access, "ask");

    const wrong = await post(`/api/approvals/${approval.id}/approve`, { password: "wrong" });
    assert.equal(wrong.status, 403);
    const approved = await post(`/api/approvals/${approval.id}/approve`, { password: "new-approval-password" }).then((r) => r.json());
    assert.equal(approved.status, "approved");
    assert.equal(approved.resolvedBy, "operator");
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("dashboard onboarding without a password answers approvals with none, and a password added later is required", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-dashboard-nopw-test-"));
  const port = await freePort();
  const config = configFor(dataDir, port);
  const controller = new RuntimeController(config, new FakeProvider());
  const workspace = await controller.createWorkspace({ name: "no-password" });
  const first = await pendingApproval(controller, workspace.id);
  const handle = await startSignedDashboard(controller, config, { port });
  const post = (url, body, method = "POST") => dfetch(`${handle.url}${url}`, { method, headers: { "content-type": "application/json", origin: handle.url }, body: JSON.stringify(body) });
  try {
    const done = await post("/api/onboarding", { policy: approvalPolicyPresets.recommended }).then((r) => r.json());
    assert.equal(done.completed, true);
    assert.equal(done.passwordSet, false);
    const approved = await post(`/api/approvals/${first.id}/approve`, {}).then((r) => r.json());
    assert.equal(approved.status, "approved");

    const added = await post("/api/approvals/policy", { newPassword: "later-password", policy: approvalPolicyPresets.strict }, "PUT").then((r) => r.json());
    assert.equal(added.passwordSet, true);
    const second = await pendingApproval(controller, workspace.id);
    assert.equal((await post(`/api/approvals/${second.id}/deny`, {})).status, 403);
    assert.equal((await post("/api/approvals/policy", { removePassword: true, policy: approvalPolicyPresets.strict }, "PUT")).status, 403);
    const removed = await post("/api/approvals/policy", { currentPassword: "later-password", removePassword: true, policy: approvalPolicyPresets.strict }, "PUT").then((r) => r.json());
    assert.equal(removed.passwordSet, false);
    assert.equal((await post(`/api/approvals/${second.id}/deny`, {}).then((r) => r.json())).status, "denied");
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("dashboard API requires a CLI-issued session and rejects reused links, bad hosts, and cross-origin writes", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-dashboard-session-test-"));
  const port = await freePort();
  const config = configFor(dataDir, port);
  const controller = new RuntimeController(config, new FakeProvider());
  const handle = await startDashboardServer(controller, config, { port });
  try {
    assert.equal((await fetch(`${handle.url}/api/status`)).status, 401);
    assert.equal((await fetch(`${handle.url}/health`)).status, 200);
    const link = dashboardLoginUrl(dataDir, handle.url);
    const first = await fetch(link, { redirect: "manual" });
    assert.equal(first.status, 303);
    const cookie = first.headers.get("set-cookie");
    assert.match(cookie, /vynodea_dashboard=v1\./);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.equal((await fetch(link, { redirect: "manual" })).status, 401);
    const tampered = new URL(link);
    tampered.searchParams.set("token", `${tampered.searchParams.get("token")}x`);
    assert.equal((await fetch(tampered, { redirect: "manual" })).status, 401);

    const session = cookie.split(";")[0];
    assert.equal((await fetch(`${handle.url}/api/status`, { headers: { cookie: session } })).status, 200);
    assert.equal((await fetch(`${handle.url}/api/status`, { headers: { cookie: "vynodea_dashboard=v1.9999999999999.forged" } })).status, 401);
    const crossOrigin = await fetch(`${handle.url}/api/config/general`, { method: "POST", headers: { cookie: session, origin: "http://evil.example", "content-type": "application/json" }, body: "{}" });
    assert.equal(crossOrigin.status, 403);
    const rebinding = await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/api/status", headers: { host: `attacker.example:${port}`, cookie: session } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on("error", reject);
    });
    assert.equal(rebinding, 421);
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("dashboard supports token-authenticated remote mode", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-dashboard-auth-test-"));
  const port = await freePort();
  const config = configFor(dataDir, port);
  config.dashboardToken = "dashboard-secret";
  const controller = new RuntimeController(config, new FakeProvider());
  const workspace = await controller.createWorkspace({ name: "dashboard-auth", template: "blank-node" });

  const handle = await startDashboardServer(controller, config, { host: "127.0.0.1", port });
  try {
    const loginHtml = await dfetch(`${handle.url}/`, { headers: { accept: "text/html" }, redirect: "manual" });
    assert.equal(loginHtml.status, 303);
    assert.equal(loginHtml.headers.get("location"), "/login");

    const loginPage = await dfetch(`${handle.url}/login`).then((response) => response.text());
    assert.match(loginPage, /Dashboard access token required/);

    const unauthorized = await dfetch(`${handle.url}/api/summary`);
    assert.equal(unauthorized.status, 401);

    const login = await dfetch(`${handle.url}/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: "dashboard-secret" }),
      redirect: "manual"
    });
    assert.equal(login.status, 303);
    const setCookie = login.headers.get("set-cookie");
    assert.match(setCookie ?? "", /vynodea_dashboard=/);
    const cookie = setCookie?.split(";")[0];

    const summary = await dfetch(`${handle.url}/api/summary`, {
      headers: { cookie }
    }).then((response) => response.json());
    assert.equal(summary.workspaces.length, 1);

    const bearer = await dfetch(`${handle.url}/api/summary`, {
      headers: { authorization: "Bearer dashboard-secret" }
    }).then((response) => response.json());
    assert.equal(bearer.workspaces.length, 1);
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("dashboard allows non-loopback bind when token is configured", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-dashboard-remote-host-test-"));
  const port = await freePort();
  const config = configFor(dataDir, port);
  config.dashboardToken = "dashboard-secret";
  const controller = new RuntimeController(config, new FakeProvider());
  const handle = await startDashboardServer(controller, config, { host: "0.0.0.0", port });
  try {
    assert.match(handle.url, /0\.0\.0\.0/);
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/health`)).json(), { ok: true });
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("dashboard GitHub defaults to Vynodea Remote and local config overrides it", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-dashboard-github-remote-"));
  const dashboardPort = await freePort();
  const remote = await startFakeRemoteGithubConnector();
  const config = configFor(dataDir, dashboardPort);
  const controller = new RuntimeController(config, new FakeProvider());

  await fs.writeFile(path.join(dataDir, "cloud.json"), JSON.stringify({
    current: "default",
    profiles: {
      default: {
        name: "default",
        controlUrl: remote.url,
        publicUrl: "https://alice-rt.vynodea.dev",
        mcpUrl: "https://alice-rt.vynodea.dev/mcp",
        registerUrl: remote.url,
        connectorToken: "connector-token",
        createdAt: "2026-06-18T00:00:00.000Z",
        updatedAt: "2026-06-18T00:00:00.000Z"
      }
    }
  }, null, 2));

  const handle = await startSignedDashboard(controller, config, { port: dashboardPort });
  try {
    const status = await dfetch(`${handle.url}/api/github/status`).then((response) => response.json());
    assert.equal(status.githubAppProvider, "vynodea_remote");
    assert.equal(status.githubAppState, "remote_ready");
    assert.equal(status.githubStatusLabel, "Remote ready");
    assert.equal(status.mode, "vynodea_remote");
    assert.equal(status.canSyncInstalledRepositories, true);
    assert.equal(status.syncInstalledRepositoriesUnavailableReason, undefined);
    assert.match(status.installUrl, new RegExp(`${remote.url.replaceAll(".", "\\.")}/api/github/install/start`));
    assert.equal(status.githubActions[0].kind, "sync_installed_repositories");
    assert.equal(status.githubActions[0].enabled, true);

    const synced = await dfetch(`${handle.url}/api/github/sync`, { method: "POST" }).then((response) => response.json());
    assert.equal(synced.synced, 1);
    assert.equal(synced.repositories[0].fullName, "acme/remote-repo");
    assert.equal(synced.repositories[0].installationId, "987");
    assert.equal(remote.requests.repositories, 1);

    await dfetch(`${handle.url}/api/github/app-config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ appId: "12345", privateKey: "not-a-real-key", slug: "local-test-app" })
    }).then((response) => response.json());

    const overridden = await dfetch(`${handle.url}/api/github/status`).then((response) => response.json());
    assert.equal(overridden.githubAppProvider, "local");
    assert.equal(overridden.githubAppState, "local_ready");
    assert.equal(overridden.mode, "repo_sources_and_pr_drafts");
    assert.equal(overridden.canSyncInstalledRepositories, true);
    assert.match(overridden.installUrl, /github\.com\/apps\/local-test-app\/installations\/new/);
  } finally {
    await handle.close();
    await remote.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("dashboard GitHub Remote requires a linked installation before sync", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-dashboard-github-remote-unlinked-"));
  const dashboardPort = await freePort();
  const remote = await startFakeRemoteGithubConnector({ linked: false });
  const config = configFor(dataDir, dashboardPort);
  const controller = new RuntimeController(config, new FakeProvider());

  await fs.writeFile(path.join(dataDir, "cloud.json"), JSON.stringify({
    current: "default",
    profiles: {
      default: {
        name: "default",
        controlUrl: remote.url,
        publicUrl: "https://alice-rt.vynodea.dev",
        mcpUrl: "https://alice-rt.vynodea.dev/mcp",
        registerUrl: remote.url,
        connectorToken: "connector-token",
        createdAt: "2026-06-18T00:00:00.000Z",
        updatedAt: "2026-06-18T00:00:00.000Z"
      }
    }
  }, null, 2));

  const handle = await startSignedDashboard(controller, config, { port: dashboardPort });
  try {
    const status = await dfetch(`${handle.url}/api/github/status`).then((response) => response.json());
    assert.equal(status.githubAppProvider, "vynodea_remote");
    assert.equal(status.githubAppState, "remote_not_linked");
    assert.equal(status.githubStatusLabel, "Link required");
    assert.equal(status.githubStatusVariant, "warning");
    assert.equal(status.canSyncInstalledRepositories, false);
    assert.match(status.syncInstalledRepositoriesUnavailableReason, /no GitHub App installation is linked/i);
    assert.equal(status.githubActions[0].kind, "open_url");
    assert.equal(status.githubActions[0].label, "Link existing GitHub App installation");
    assert.match(status.githubActions[0].href, /\/api\/github\/link\/start/);

    const syncResponse = await dfetch(`${handle.url}/api/github/sync`, { method: "POST" });
    assert.equal(syncResponse.status, 409);
    const syncBody = await syncResponse.json();
    assert.match(syncBody.error, /no GitHub App installation is linked/i);
    assert.equal(remote.requests.repositories, 0);
  } finally {
    await handle.close();
    await remote.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

function configFor(dataDir, port) {
  return {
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
    oauthBootstrapSecret: undefined,
    githubApiBaseUrl: "https://api.github.com",
    githubWebBaseUrl: "https://github.com"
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

function startFakeRemoteGithubConnector(options = {}) {
  const linked = options.linked !== false;
  const requests = { status: 0, repositories: 0, tokens: 0 };
  const repositories = linked ? [
    {
      owner: "acme",
      repo: "remote-repo",
      fullName: "acme/remote-repo",
      cloneUrl: "https://github.com/acme/remote-repo.git",
      htmlUrl: "https://github.com/acme/remote-repo",
      defaultBranch: "main",
      installationId: "987",
      private: true
    }
  ] : [];
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const auth = req.headers.authorization;
      if (auth !== "Bearer connector-token") {
        sendJson(res, 401, { error: "invalid connector token" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/connectors/alice/github/status") {
        requests.status++;
        const origin = `http://${req.headers.host}`;
        sendJson(res, 200, linked ? {
          provider: "vynodea_remote",
          configured: true,
          state: "linked",
          installationCount: 1,
          repositoryCount: repositories.length,
          canSyncRepositories: true,
          canCreatePullRequests: true,
          message: "Vynodea Remote GitHub App is linked to this Remote account.",
          installUrl: `${origin}/api/github/install/start?returnTo=%2F`,
          linkExistingUrl: `${origin}/api/github/link/start?returnTo=%2F`,
          appUrl: "https://github.com/apps/vynodea/installations/new",
          secondaryActions: []
        } : {
          provider: "vynodea_remote",
          configured: true,
          state: "not_linked",
          installationCount: 0,
          repositoryCount: 0,
          canSyncRepositories: false,
          canCreatePullRequests: false,
          message: "Vynodea Remote is connected, but no GitHub App installation is linked to this Remote account.",
          installUrl: `${origin}/api/github/install/start?returnTo=%2F`,
          linkExistingUrl: `${origin}/api/github/link/start?returnTo=%2F`,
          appUrl: "https://github.com/apps/vynodea/installations/new",
          primaryAction: {
            kind: "link_existing",
            label: "Link existing GitHub App installation",
            href: `${origin}/api/github/link/start?returnTo=%2F`
          },
          secondaryActions: [
            {
              kind: "install",
              label: "Install Vynodea Remote GitHub App",
              href: `${origin}/api/github/install/start?returnTo=%2F`
            }
          ]
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/connectors/alice/github/repositories") {
        requests.repositories++;
        sendJson(res, 200, {
          repositories
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/connectors/alice/github/installations/987/access-token") {
        requests.tokens++;
        sendJson(res, 200, { token: "remote-installation-token" });
        return;
      }
      sendJson(res, 404, { error: "not found" });
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (typeof address === "object" && address) {
        resolve({
          url: `http://127.0.0.1:${address.port}`,
          requests,
          close: () => new Promise((closeResolve, closeReject) => server.close((error) => error ? closeReject(error) : closeResolve()))
        });
      } else {
        reject(new Error("Could not allocate fake Remote connector port."));
      }
    });
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
