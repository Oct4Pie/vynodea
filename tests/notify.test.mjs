import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RuntimeController } from "../apps/server/dist/runtime/runtimeController.js";
import { runAsAgent, runAsOperator } from "../apps/server/dist/runtime/actorContext.js";
import { completeOnboarding } from "../apps/server/dist/policy/approvalSettings.js";
import { notify, setNotifyRunner } from "../apps/server/dist/runtime/notify.js";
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

async function setup() {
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
  completeOnboarding(config, { password: PASSWORD, policy: approvalPolicyPresets.recommended });
  const controller = new RuntimeController(config, new FakeProvider());
  const workspace = await runAsOperator(() => controller.createWorkspace({ name: "demo" }));
  const calls = [];
  setNotifyRunner((command, args) => calls.push({ command, args }));
  const agent = { clientId: "mcp", sessionId: "s1", agentId: "agt_abc123" };
  await controller.agents.touch({ id: agent.agentId, clientName: "claude-code", startedAt: new Date().toISOString() });
  const ask = (cmd, approvalId) => runAsAgent(agent, () => controller.approval.gate({
    action: "exec.run", risk: "high", force: true, rule: "ask exec(git push*)", workspaceId: workspace.id, request: { cmd }, approvalId
  }));
  const cleanup = async () => {
    setNotifyRunner();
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

function bodyOf(call) {
  return call.args.at(-1);
}

test("a new pending approval sends one notification and a retry does not", () => withEnv(undefined, async () => {
  const { controller, calls, ask, cleanup } = await setup();
  try {
    await assert.rejects(ask("git push origin main"), /Approval required/);
    assert.equal(calls.length, 1);
    const expectedCommand = process.platform === "darwin" ? "osascript" : process.platform === "linux" ? "notify-send" : undefined;
    if (expectedCommand) {
      assert.equal(calls[0].command, expectedCommand);
      assert.equal(calls[0].args.at(-2), "Vynodea: approval needed");
      assert.equal(bodyOf(calls[0]), "claude-code in workspace demo\nRun: git push origin main");
    }

    // Same request again before an answer reuses the pending approval.
    await assert.rejects(ask("git push origin main"), /Approval required/);
    assert.equal((await controller.listApprovals()).length, 1);

    // Retrying with the approval id after it is approved doesn't notify either.
    const [approval] = await controller.listApprovals();
    await runAsOperator(() => controller.respondApproval({ approvalId: approval.id, decision: "approved", password: PASSWORD }));
    await ask("git push origin main", approval.id);
    assert.equal(calls.length, expectedCommand ? 1 : 0);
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
      notify({ title: "t", body: "b" }, "darwin");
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

test("title and body are passed as arguments, not through a shell", () => withEnv(undefined, async () => {
  const calls = [];
  setNotifyRunner((command, args) => calls.push({ command, args }));
  try {
    const body = `Run: echo "hi" 'there' $(touch pwned) \`id\` \\ done`;
    notify({ title: "Vynodea: approval needed", body }, "darwin");
    notify({ title: "Vynodea: approval needed", body }, "linux");
    notify({ title: "Vynodea: approval needed", body }, "win32");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].command, "osascript");
    assert.deepEqual(calls[0].args.slice(-2), ["Vynodea: approval needed", body]);
    assert.ok(calls[0].args.slice(0, -2).every((arg) => !arg.includes(body)));
    assert.deepEqual(calls[1], { command: "notify-send", args: ["--", "Vynodea: approval needed", body] });
  } finally {
    setNotifyRunner();
  }

  // The real runner, pointed at a fake notify-send, gets the body verbatim and runs no shell.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-notify-bin-"));
  const previousPath = process.env.PATH;
  try {
    const out = path.join(dir, "args.json");
    const marker = path.join(dir, "pwned");
    const fake = path.join(dir, "notify-send");
    await fs.writeFile(fake, `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));\n`, { mode: 0o755 });
    process.env.PATH = `${dir}${path.delimiter}${previousPath}`;
    const body = `echo "x" $(touch ${marker}) \`touch ${marker}\` ; touch ${marker}`;
    notify({ title: "Vynodea: approval needed", body }, "linux");
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !(await fs.stat(out).catch(() => null))) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(JSON.parse(await fs.readFile(out, "utf8")), ["--", "Vynodea: approval needed", body]);
    await assert.rejects(fs.stat(marker));
  } finally {
    process.env.PATH = previousPath;
    await fs.rm(dir, { recursive: true, force: true });
  }
}));
