import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const cli = path.resolve("apps/cli/dist/index.js");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "vynodea-cli-ux-"));
process.env.VYNODEA_HOME = home;
process.env.VYNODEA_LOG_LEVEL = "error";

const server = await import("../apps/server/dist/main.js");
const { describeApproval } = await import("../packages/shared/dist/index.js");
const { startDashboardForCli, stdioCommand } = await import("../apps/cli/dist/shared.js");

const password = "correct-horse";

function run(args, options = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    input: options.input ?? "",
    env: { ...process.env, VYNODEA_HOME: home, NO_COLOR: "", ...options.env }
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

test.after(async () => {
  // The demo workspace gets a real container and network; remove them so test runs don't use up Docker's address pools.
  const controller = server.createRuntimeController();
  for (const workspace of await controller.listWorkspaces().catch(() => [])) {
    await controller.provider.destroyWorkspace(workspace).catch(() => undefined);
  }
  fs.rmSync(home, { recursive: true, force: true });
});

test("bare vynodea on a fresh home points at onboard and start", () => {
  const result = run([]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /not set up/u);
  assert.match(result.stdout, /vynodea onboard/u);
  assert.match(result.stdout, /vynodea start/u);
});

test("root help groups commands", () => {
  const { stdout } = run(["--help"]);
  assert.match(stdout, /Getting started:\n\s+doctor/u);
  assert.match(stdout, /Daily use:\n\s+approvals/u);
  assert.match(stdout, /Remote access:\n\s+remote/u);
  assert.match(stdout, /Advanced:\n\s+runtime\|rt/u);
  assert.match(stdout, /^\s+mcp\s/mu);
  assert.doesNotMatch(stdout, /^\s+(cloud|workspace|login|expose|advanced)\s/mu);
  assert.doesNotMatch(stdout, /approvals \[options\]/u);
});

test("removed aliases are unknown commands", () => {
  for (const args of [["cloud", "status"], ["expose", "cloudflare"], ["login"], ["remote", "start"], ["workspace", "list"]]) {
    assert.equal(run(args).code, 1, args.join(" "));
  }
});

test("approvals list, prefix match and password handling", async () => {
  assert.equal(run(["onboard", "--preset", "recommended", "--password-stdin"], { input: `${password}\n` }).code, 0);
  const controller = server.createRuntimeController();
  const workspace = await controller.createWorkspace({ name: "demo" });
  await assert.rejects(() => controller.setSecret({ workspaceId: workspace.id, name: "NPM_TOKEN", value: "x" }), /Approval required/u);

  const pending = JSON.parse(run(["approvals", "list", "--json"]).stdout);
  assert.equal(pending.length, 1);
  const short = pending[0].id.slice("appr_".length, "appr_".length + 6);

  const listed = run(["approvals"]);
  assert.equal(listed.code, 0);
  assert.match(listed.stdout, /demo\s+mcp\s+high\s+just now\s+Set secret NPM_TOKEN/u);
  assert.doesNotMatch(listed.stdout, /\u001b\[/u);

  const noTty = run(["approvals", "approve", short]);
  assert.equal(noTty.code, 1);
  assert.match(noTty.stderr, /No terminal to ask for the approval password\.\nPipe it in with --password-stdin/u);
  assert.doesNotMatch(noTty.stderr, /\n\s+at /u);

  const wrong = run(["approvals", "approve", short, "--password-stdin"], { input: "nope\n" });
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /Incorrect approval password/u);

  const approved = run(["approvals", "approve", short, "--password-stdin"], { input: `${password}\n` });
  assert.equal(approved.code, 0, approved.stderr);
  assert.match(approved.stdout, /Approved/u);
  const all = JSON.parse(run(["approvals", "list", "--all", "--json"]).stdout);
  assert.equal(all[0].status, "approved");

  await assert.rejects(() => controller.setSecret({ workspaceId: workspace.id, name: "OTHER", value: "x" }), /Approval required/u);
  const ambiguous = run(["approvals", "show", "appr_"]);
  assert.equal(ambiguous.code, 1);
  assert.match(ambiguous.stderr, /matches 2 approvals/u);
});

test("onboard --preset alone sets no password, and approvals then ask for none", async () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "vynodea-cli-nopw-"));
  const env = { VYNODEA_HOME: other };
  try {
    assert.match(run(["onboard", "--password-stdin"], { env, input: `${password}\n` }).stderr, /--password-stdin needs --preset/u);
    const onboarded = run(["onboard", "--preset", "recommended"], { env });
    assert.equal(onboarded.code, 0, onboarded.stderr);
    assert.equal(JSON.parse(run(["status", "--json"], { env }).stdout).onboarded, true);

    process.env.VYNODEA_HOME = other;
    const controller = server.createRuntimeController();
    await assert.rejects(() => controller.createWorkspace({ name: "host", runtimeProvider: "device", permissionMode: "full-access" }), /Approval required/u);
    process.env.VYNODEA_HOME = home;

    const [pending] = JSON.parse(run(["approvals", "list", "--json"], { env }).stdout);
    const approved = run(["approvals", "approve", pending.id], { env });
    assert.equal(approved.code, 0, approved.stderr);
    assert.match(approved.stdout, /Approved/u);
  } finally {
    process.env.VYNODEA_HOME = home;
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test("tasks list hides done tasks and show accepts a prefix", async () => {
  const controller = server.createRuntimeController();
  const [workspace] = await controller.listWorkspaces();
  const open = await controller.taskCreate({ workspaceId: workspace.id, title: "Add login page", description: "Email form" });
  const done = await controller.taskCreate({ workspaceId: workspace.id, title: "Old chore" });
  await controller.taskComplete({ workspaceId: workspace.id, taskId: done.id });

  const listed = run(["tasks"]);
  assert.match(listed.stdout, /todo\s+demo\s+just now\s+Add login page/u);
  assert.doesNotMatch(listed.stdout, /Old chore/u);
  assert.match(run(["tasks", "--all"]).stdout, /Old chore/u);

  const shown = JSON.parse(run(["tasks", "show", open.id.slice(5, 9), "--json"]).stdout);
  assert.equal(shown.title, "Add login page");
});

test("audit filters by workspace name and tool", async () => {
  const controller = server.createRuntimeController();
  const [workspace] = await controller.listWorkspaces();
  const audit = new server.AuditLogger(server.loadConfig().auditLogPath);
  await audit.record({ tool: "exec_manage", args: {}, workspaceId: workspace.id, risk: "medium", result: "success", clientId: "claude" });
  await audit.record({ tool: "fs_manage", args: {}, workspaceId: workspace.id, risk: "safe", result: "success", clientId: "claude" });
  await audit.record({ tool: "exec_manage", args: {}, risk: "high", result: "denied", clientId: "chatgpt" });

  const entries = JSON.parse(run(["audit", "--workspace", "demo", "--tool", "exec", "--json"]).stdout);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].clientId, "claude");
  assert.match(run(["audit", "--result", "denied"]).stdout, /exec_manage\s+-\s+high\s+denied\s+chatgpt/u);
});

test("workspace delete needs --yes outside a terminal", () => {
  assert.equal(JSON.parse(run(["ws", "--json"]).stdout)[0].name, "demo");
  const result = run(["ws", "delete", "demo"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Pass --yes/u);
});

test("status --json reports pending approvals and runtime state", () => {
  const status = JSON.parse(run(["status", "--json"]).stdout);
  assert.equal(status.onboarded, true);
  assert.equal(status.runtime.running, false);
  assert.equal(status.approvals.pending, 1);
  assert.equal(status.remote.state, "not set up");
});

test("errors are one line plus a fix, with the stack only on --verbose", () => {
  const plain = run(["rt", "status", "nope"]);
  assert.equal(plain.code, 1);
  assert.equal(plain.stderr.trim(), 'Error: No workspace matches "nope".\nRun `vynodea ws` to see them.');
  const verbose = run(["rt", "status", "nope", "--verbose"]);
  assert.match(verbose.stderr, /\n\s+at findByPrefix/u);
});

test("the CLI reuses only a dashboard that accepts its sign-in links", async () => {
  // Stand-in for another data folder's dashboard on the requested port.
  const other = http.createServer((req, res) => res.end(JSON.stringify({ ok: true, key: "someone-else" })));
  await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve));
  const port = other.address().port;
  let ours;
  try {
    ours = await startDashboardForCli({ host: "127.0.0.1", port });
    assert.equal(ours.existing, false);
    assert.notEqual(new URL(ours.url).port, String(port));
    const again = await startDashboardForCli({ host: "127.0.0.1", port });
    assert.equal(again.existing, true);
    assert.equal(again.url, ours.url);
    const login = await fetch(again.loginUrl, { redirect: "manual" });
    assert.equal(login.status, 303);
  } finally {
    await ours?.close();
    await new Promise((resolve) => other.close(resolve));
  }
});

test("a legacy dashboard is skipped even if its health check succeeds", async () => {
  const legacy = http.createServer((_req, res) => res.end(JSON.stringify({ ok: true })));
  await new Promise((resolve) => legacy.listen(0, "127.0.0.1", resolve));
  const port = legacy.address().port;
  let ours;
  try {
    ours = await startDashboardForCli({ host: "127.0.0.1", port });
    assert.equal(ours.existing, false);
    assert.notEqual(new URL(ours.url).port, String(port));
  } finally {
    await ours?.close();
    await new Promise((resolve) => legacy.close(resolve));
  }
});

test("dashboard sign-in works on IPv6 loopback", async (t) => {
  const probe = http.createServer();
  try {
    await new Promise((resolve, reject) => probe.once("error", reject).listen(0, "::1", resolve));
  } catch (error) {
    if (["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes(error.code)) return t.skip("no IPv6 loopback");
    throw error;
  }
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const handle = await startDashboardForCli({ host: "::1", port });
  try {
    assert.equal(new URL(handle.url).hostname, "[::1]");
    assert.equal((await fetch(handle.loginUrl, { redirect: "manual" })).status, 303);
  } finally {
    await handle.close();
  }
});

test("stdio config points at the CLI entry", () => {
  assert.deepEqual(stdioCommand("/usr/local/bin/vynodea"), { command: "vynodea", args: ["mcp", "--stdio"] });
  const local = stdioCommand("/repo/apps/cli/dist/index.js");
  assert.equal(local.command, "node");
  assert.equal(local.args[0], path.resolve("apps/cli/dist/index.js"));
});

test("approval requests read as plain actions", () => {
  assert.equal(describeApproval({ action: "exec.run", request: { cmd: "rm -rf build", cwd: "." }, reason: "" }), "Run: rm -rf build");
  assert.equal(describeApproval({ action: "workspace.setNetworkPolicy", request: { policy: "open" }, reason: "" }), "Set network policy to open");
});

test("mcp --stdio writes only JSON-RPC to stdout", async () => {
  const stdioHome = fs.mkdtempSync(path.join(os.tmpdir(), "vynodea-stdio-"));
  try {
    const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    const child = spawn(process.execPath, [cli, "mcp", "--stdio"], { env: { ...process.env, VYNODEA_HOME: stdioHome, VYNODEA_LOG_LEVEL: "debug" } });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stdin.write(`${init}\n`);
    for (let i = 0; i < 100 && !stdout.includes("\n"); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    child.kill();
    const lines = stdout.split("\n").filter(Boolean);
    assert.ok(lines.length > 0);
    for (const line of lines) assert.equal(JSON.parse(line).jsonrpc, "2.0");
  } finally {
    fs.rmSync(stdioHome, { recursive: true, force: true });
  }
});
