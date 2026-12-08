import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RuntimeController } from "../apps/server/dist/runtime/runtimeController.js";
import { runAsAgent, runAsOperator } from "../apps/server/dist/runtime/actorContext.js";
import { completeOnboarding } from "../apps/server/dist/policy/approvalSettings.js";
import { notify, setNotifySender } from "../apps/server/dist/runtime/notify.js";
import { approvalPolicyPresets } from "../packages/shared/dist/index.js";

const PASSWORD = "approval-password";

class FakeProvider {
  async createWorkspace() {}
  async destroyWorkspace() {}
  async startWorkspace() {}
  async stopWorkspace() {}
  async getWorkspaceStatus() {
    return "running";
  }
  async exec() {
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false, risk: "safe" };
  }
  async listServices() {
    return [];
  }
}

async function setup({ password = true } = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-notify-"));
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
  completeOnboarding(config, { password: password ? PASSWORD : undefined, policy: approvalPolicyPresets.recommended });
  const controller = new RuntimeController(config, new FakeProvider());
  const workspace = await runAsOperator(() => controller.createWorkspace({ name: "demo" }));
  const calls = [];
  setNotifySender((message, onChoice) => calls.push({ message, onChoice }));
  const agent = { clientId: "mcp", sessionId: "s1", agentId: "agt_abc123" };
  await controller.agents.touch({ id: agent.agentId, clientName: "claude-code", startedAt: new Date().toISOString() });
  const ask = (cmd, approvalId) => runAsAgent(agent, () => controller.approval.gate({
    action: "exec.run", risk: "high", force: true, rule: "ask exec(git push*)", workspaceId: workspace.id, request: { cmd }, approvalId
  }));
  const cleanup = async () => {
    setNotifySender();
    await fs.rm(dataDir, { recursive: true, force: true });
  };
  return { config, controller, calls, ask, cleanup };
}

function withEnv(value, fn) {
  const previous = process.env.VYNODEA_NOTIFICATIONS;
  if (value === undefined) delete process.env.VYNODEA_NOTIFICATIONS;
  else process.env.VYNODEA_NOTIFICATIONS = value;
  return Promise.resolve(fn()).finally(() => {
    if (previous === undefined) delete process.env.VYNODEA_NOTIFICATIONS;
    else process.env.VYNODEA_NOTIFICATIONS = previous;
  });
}

async function waitFor(check) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("timed out");
}

test("a new pending approval sends one notification and a retry does not", () => withEnv(undefined, async () => {
  const { controller, calls, ask, cleanup } = await setup();
  try {
    await assert.rejects(ask("git push origin main"), /Approval required/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].message.title, "Vynodea: approval needed");
    assert.equal(calls[0].message.body, "claude-code in workspace demo\nRun: git push origin main");
    assert.match(calls[0].message.url, /^http:\/\/127\.0\.0\.1:\d+\/#approvals$/);
    // A password is set, so a click can't approve: no buttons.
    assert.equal(calls[0].message.actions, undefined);

    // Same request again before an answer reuses the pending approval.
    await assert.rejects(ask("git push origin main"), /Approval required/);
    assert.equal((await controller.listApprovals()).length, 1);

    // Retrying with the approval id after it is approved doesn't notify either.
    const [approval] = await controller.listApprovals();
    await runAsOperator(() => controller.respondApproval({ approvalId: approval.id, decision: "approved", password: PASSWORD }));
    await ask("git push origin main", approval.id);
    assert.equal(calls.length, 1);
  } finally {
    await cleanup();
  }
}));

test("without a password the notification's buttons approve or deny", () => withEnv(undefined, async () => {
  const { controller, calls, ask, cleanup } = await setup({ password: false });
  try {
    await assert.rejects(ask("git push origin main"), /Approval required/);
    await assert.rejects(ask("git push origin dev"), /Approval required/);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].message.actions, ["Approve", "Deny"]);
    assert.ok(calls[0].message.timeoutSeconds > 0);
    calls[0].onChoice("Approve");
    calls[1].onChoice("Deny");
    const status = async () => Object.fromEntries((await controller.listApprovals()).map((item) => [item.request.cmd, item.status]));
    await waitFor(async () => (await status())["git push origin main"] === "approved" && (await status())["git push origin dev"] === "denied");
    await ask("git push origin main", (await controller.listApprovals()).find((item) => item.request.cmd === "git push origin main").id);
  } finally {
    await cleanup();
  }
}));

test("a request too long to show in full gets no buttons", () => withEnv(undefined, async () => {
  const { calls, ask, cleanup } = await setup({ password: false });
  try {
    await assert.rejects(ask(`git push origin main ${"x".repeat(200)}`), /Approval required/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].message.actions, undefined);
    assert.ok(calls[0].message.body.endsWith("..."));
  } finally {
    await cleanup();
  }
}));

test("approvals decided by rules or bypass don't notify", () => withEnv(undefined, async () => {
  const { controller, calls, ask, cleanup } = await setup();
  try {
    const [workspace] = await controller.listWorkspaces();
    await runAsAgent({ agentId: "agt_abc123" }, () => controller.approval.gate({ action: "exec.run", risk: "safe", workspaceId: workspace.id, request: { cmd: "ls" } }));
    await runAsOperator(() => controller.enableBypass({ workspaceId: workspace.id, password: PASSWORD }));
    await ask("git push origin main");
    assert.equal(calls.length, 0);
    assert.equal((await controller.listApprovals()).length, 0);
  } finally {
    await cleanup();
  }
}));

test("the setting and VYNODEA_NOTIFICATIONS=off turn notifications off", async () => {
  await withEnv("off", async () => {
    const { calls, ask, cleanup } = await setup();
    try {
      await assert.rejects(ask("git push origin main"), /Approval required/);
      notify({ title: "t", body: "b" });
      assert.equal(calls.length, 0);
    } finally {
      await cleanup();
    }
  });
  await withEnv(undefined, async () => {
    const { config, calls, ask, cleanup } = await setup();
    try {
      await fs.writeFile(path.join(config.dataDir, "config.json"), JSON.stringify({ notifications: false }));
      await assert.rejects(ask("git push origin main"), /Approval required/);
      assert.equal(calls.length, 0);
    } finally {
      await cleanup();
    }
  });
});

test("the body reaches the notifier unchanged", () => withEnv(undefined, async () => {
  const calls = [];
  setNotifySender((message) => calls.push(message));
  try {
    const body = `Run: echo "hi" 'there' $(touch pwned) \`id\` \\ done`;
    notify({ title: "Vynodea: approval needed", body });
    assert.deepEqual(calls, [{ title: "Vynodea: approval needed", body }]);
  } finally {
    setNotifySender();
  }
}));
