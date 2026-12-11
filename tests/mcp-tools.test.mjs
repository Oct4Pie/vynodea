import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";
import { spawn } from "node:child_process";
import { createMcpServer } from "../apps/server/dist/mcp/toolRegistry.js";
import { RuntimeController } from "../apps/server/dist/runtime/runtimeController.js";
import { ALL_SCOPES, DEFAULT_AI_SCOPES } from "../packages/shared/dist/index.js";

class FakeProvider {
  ports = [];
  execResult = () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, risk: "safe" });
  async createWorkspace() {}
  async destroyWorkspace() {}
  async startWorkspace() {}
  async recreateWorkspace() {}
  async stopWorkspace() {}
  async getWorkspaceStatus() {
    return "running";
  }
  async exec(input) {
    return this.execResult(input);
  }
  async startProcess(input) {
    const child = spawn("bash", ["-c", input.cmd], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    return { child, signal: async (signal) => process.kill(-child.pid, signal) };
  }
  async setupExec() {
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false, risk: "safe" };
  }
  async listSetupCaches() {
    return [];
  }
  async listServices() {
    return [{ name: "dev", image: "fake", status: "running", ports: this.ports }];
  }
  async getServiceLogs() {
    return "";
  }
  async applyAccess() {}
  async exposePort({ port }) {
    const mapping = this.ports.find((item) => item.containerPort === port);
    return { host: mapping.host, hostPort: mapping.hostPort, url: `http://${mapping.host}:${mapping.hostPort}` };
  }
  async closePort() {}
}

async function withClient(fn, { scopes = [...ALL_SCOPES] } = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-mcp-tools-"));
  const previousHome = process.env.VYNODEA_HOME;
  process.env.VYNODEA_HOME = dataDir;
  const config = {
    dataDir,
    dbPath: path.join(dataDir, "runtime.sqlite"),
    auditLogPath: path.join(dataDir, "audit.log"),
    secretsPath: path.join(dataDir, "secrets.json"),
    workspaceRoot: path.join(dataDir, "workspaces"),
    templatesDir: path.resolve("templates"),
    defaultImage: "fake",
    workspaceQuotaBytes: 2_147_483_648,
    snapshotRetentionCount: 5
  };
  const provider = new FakeProvider();
  const controller = new RuntimeController(config, provider);
  const server = createMcpServer(controller, { scopes }, undefined, {});
  const client = new Client({ name: "mcp-tools-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const call = (name, args) => client.callTool({ name, arguments: args });
  try {
    await fn({ call, client, provider, controller, dataDir });
  } finally {
    await client.close();
    if (previousHome === undefined) delete process.env.VYNODEA_HOME;
    else process.env.VYNODEA_HOME = previousHome;
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

async function createWorkspace(call) {
  const created = await call("workspace_manage", { action: "create", name: "tools" });
  assert.ok(!created.isError, created.content[0]?.text);
  return created.structuredContent.repoPath;
}

test("exec timeout is a tool error with the partial output", async () => {
  await withClient(async ({ call, provider }) => {
    await createWorkspace(call);
    provider.execResult = () => ({ exitCode: null, stdout: "partial", stderr: "", timedOut: true, risk: "safe" });
    const result = await call("exec_manage", { action: "run", command: "sleep 30", timeoutMs: 1000 });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, "TIMED_OUT");
    assert.match(result.structuredContent.nextAction, /timeoutMs/);
    assert.equal(result.structuredContent.commandStatus, "timed_out");
    assert.equal(result.structuredContent.exitCode, null);
    assert.equal(result.structuredContent.stdout, "partial");

    const audit = await call("audit_list", { tool: "exec_manage" });
    const [entry] = JSON.parse(audit.content[0].text);
    assert.equal(entry.result, "timed_out");
    assert.equal(entry.error, "Command timed out");
  });
});

test("exec output limits cover text and structured content", async () => {
  await withClient(async ({ call, provider }) => {
    const repoPath = await createWorkspace(call);
    const stdout = "x".repeat(1600);
    provider.execResult = () => ({ exitCode: 0, stdout, stderr: "", timedOut: false, risk: "safe" });
    const result = await call("exec_manage", { action: "run", command: "print", maxBytes: 1024, maxChars: 500 });
    const structured = result.structuredContent;
    assert.ok(structured.stdout.length <= 500);
    assert.match(structured.stdout, /^x+\n\[\.\.\. cut \.\.\.\]\nx+$/);
    const { savedTo, ...sizes } = structured.stdoutTruncation;
    assert.deepEqual(sizes, { truncated: true, kept: "both", originalBytes: 1600, keptBytes: structured.stdout.length, keptChars: structured.stdout.length });
    assert.equal(structured.stderrTruncation, undefined);
    assert.equal(JSON.parse(result.content[0].text).stdout, structured.stdout);
    assert.equal(await fs.readFile(path.join(repoPath, savedTo), "utf8"), stdout);

    const bytesOnly = await call("exec_manage", { action: "run", command: "print", maxBytes: 1024 });
    assert.ok(Buffer.byteLength(bytesOnly.structuredContent.stdout) <= 1024);

    // A long run keeps its first lines and its summary at the end.
    provider.execResult = () => ({ exitCode: 0, stdout: Array.from({ length: 10_000 }, (_, i) => `line ${i}\n`).join(""), stderr: "", timedOut: false, risk: "safe" });
    const lines = (await call("exec_manage", { action: "run", command: "print", maxChars: 300 })).structuredContent.stdout;
    assert.ok(lines.length <= 300);
    assert.ok(lines.startsWith("line 0\n"));
    assert.ok(lines.endsWith("line 9999\n"));
    assert.ok(lines.includes("[... cut ...]\n"));
  });
});

test("git diff maxBytes bounds text and structured output", async () => {
  await withClient(async ({ call }) => {
    const repoPath = await createWorkspace(call);
    await call("fs_manage", { action: "write", path: "big.txt", content: "line of text\n".repeat(100) });
    const result = await call("git_inspect", { action: "diff", maxBytes: 400 });
    const { text, truncation } = result.structuredContent;
    assert.equal(truncation.truncated, true);
    assert.equal(truncation.kept, "head");
    assert.ok(Buffer.byteLength(text) <= 400);
    assert.equal(truncation.keptBytes, Buffer.byteLength(text));
    assert.ok(truncation.originalBytes > 1300);
    assert.ok(result.content[0].text.startsWith(text));
    assert.ok(result.content[0].text.length < 600);
    assert.equal((await fs.stat(path.join(repoPath, truncation.savedTo))).size, truncation.originalBytes);
  });
});

test("preview verify resolves previewId and port_status accepts unreachable ports", async () => {
  const app = http.createServer((req, res) => res.end("ok"));
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  try {
    await withClient(async ({ call, provider }) => {
      await createWorkspace(call);
      provider.ports = [
        { containerPort: 3000, host: "127.0.0.1", hostPort: app.address().port },
        { containerPort: 5173, host: "127.0.0.1", hostPort: 1 }
      ];
      const opened = await call("preview_manage", { action: "open", port: 3000 });
      const verified = await call("preview_inspect", { action: "verify", previewId: opened.structuredContent.id });
      assert.ok(!verified.isError, verified.content[0].text);
      assert.equal(verified.structuredContent.port, 3000);
      assert.equal(verified.structuredContent.status, "reachable");

      const down = await call("preview_inspect", { action: "port_status", port: 5173, timeoutMs: 500 });
      assert.ok(!down.isError, down.content[0].text);
      assert.equal(down.structuredContent.reachable, false);
      assert.equal(down.structuredContent.httpStatus, null);

      const unpublished = await call("preview_inspect", { action: "verify", port: 8080 });
      assert.equal(unpublished.structuredContent.status, "unpublished");
      assert.equal(unpublished.structuredContent.url, null);
    });
  } finally {
    app.close();
  }
});

test("browser screenshot passes the output schema", async () => {
  await withClient(async ({ call, controller }) => {
    await createWorkspace(call);
    let saved = false;
    controller.browserScreenshot = async () => ({
      url: "http://127.0.0.1:3000/",
      runtimePath: ".runtime/browser/shot.png",
      bytes: 4,
      mimeType: "image/png",
      ...(saved ? { path: "artifacts/shot.png", uri: "workspace://ws/repo/artifacts/shot.png" } : { data: "iVBO" })
    });
    const inline = await call("browser_inspect", { action: "screenshot" });
    assert.ok(!inline.isError, inline.content[0]?.text);
    assert.equal(inline.content[0].type, "image");
    assert.equal(inline.structuredContent.screenshotPath, ".runtime/browser/shot.png");
    assert.equal(inline.structuredContent.data, undefined);

    saved = true;
    const toRepo = await call("browser_manage", { action: "save_screenshot", attach: false });
    assert.ok(!toRepo.isError, toRepo.content[0]?.text);
    assert.equal(toRepo.structuredContent.screenshotPath, "artifacts/shot.png");

    const byPublicName = await call("audit_list", { tool: "browser_manage" });
    const byInternalName = await call("audit_list", { tool: "browser.manage" });
    assert.equal(JSON.parse(byPublicName.content[0].text).length, 1);
    assert.equal(JSON.parse(byInternalName.content[0].text).length, 1);
  });
});

test("tool errors carry a code and a specific next action", async () => {
  await withClient(async ({ call }) => {
    await createWorkspace(call);
    await call("fs_manage", { action: "write", path: "a.txt", content: "a\n" });

    const missing = (await call("fs_manage", { action: "insert_after", path: "a.txt", content: "b" })).structuredContent;
    assert.equal(missing.code, "MISSING_ARGUMENT");
    assert.equal(missing.missingArgument, "pattern");
    assert.equal(missing.blockedBy, "invalid_arguments");
    assert.equal(missing.retryable, false);
    assert.match(missing.nextAction, /fs_manage with action=insert_after/);
    assert.equal(missing.tool, "fs_manage");

    const browser = (await call("browser_inspect", { action: "snapshot" })).structuredContent;
    assert.equal(browser.code, "BROWSER_SESSION_REQUIRED");
    assert.equal(browser.retryable, false);
    assert.match(browser.nextAction, /browser_manage with action=open/);
    assert.doesNotMatch(browser.message, /browser\.open/);

    const approval = (await call("approval_inspect", { action: "status", approvalId: "apr_missing" })).structuredContent;
    assert.equal(approval.code, "APPROVAL_NOT_FOUND");
    assert.equal(approval.retryable, false);
    assert.match(approval.nextAction, /approval_inspect with action=list/);

    const workspace = (await call("workspace_manage", { action: "attach", workspace: "nope" })).structuredContent;
    assert.equal(workspace.code, "WORKSPACE_NOT_FOUND");
    assert.equal(workspace.blockedBy, "not_found");
    assert.equal(workspace.retryable, false);
  });

  await withClient(
    async ({ call }) => {
      await createWorkspace(call);
      const scope = (await call("git_manage", { action: "checkout", branch: "next" })).structuredContent;
      assert.equal(scope.code, "MISSING_SCOPE");
      assert.equal(scope.missingScope, "git:write");
      assert.equal(scope.blockedBy, "auth_scope");
    },
    { scopes: ALL_SCOPES.filter((scope) => scope !== "git:write") }
  );
});

test("slow tool calls do not block other calls in a session", async () => {
  await withClient(async ({ call, provider }) => {
    await createWorkspace(call);
    provider.execResult = async () => {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, risk: "safe" };
    };
    const order = [];
    await Promise.all([
      call("exec_manage", { action: "run", command: "slow" }).then(() => order.push("exec")),
      call("runtime_status", {}).then(() => order.push("status"))
    ]);
    assert.deepEqual(order, ["status", "exec"]);
  });
});

test("default profile annotations", async () => {
  await withClient(async ({ client }) => {
    const { tools } = await client.listTools();
    const hints = Object.fromEntries(
      tools.map((tool) => [tool.name, [tool.annotations.readOnlyHint, tool.annotations.destructiveHint, tool.annotations.openWorldHint]])
    );
    const read = [true, false, false];
    const local = [false, false, false];
    const destructive = [false, true, false];
    const command = [false, true, true];
    assert.deepEqual(hints, {
      workspace_inspect: read,
      fs_inspect: read,
      git_inspect: read,
      exec_inspect: read,
      audit_list: read,
      runtime_status: read,
      workspace_manage: destructive,
      fs_manage: destructive,
      git_manage: destructive,
      exec_manage: command,
      secrets_inspect: read,
      secrets_manage: command,
      service_inspect: read,
      service_manage: local,
      preview_inspect: read,
      preview_manage: local,
      browser_inspect: read,
      browser_manage: destructive,
      network_inspect: read,
      network_manage: local,
      approval_inspect: read,
      approval_manage: local,
      task_inspect: read,
      task_manage: destructive,
      github_inspect: [true, false, true],
      github_manage: [false, true, true]
    });
  });
});

test("inspect tools serve reads and reject writes", async () => {
  await withClient(async ({ call }) => {
    await createWorkspace(call);
    await call("fs_manage", { action: "write", path: "notes.txt", content: "hello\n" });

    const read = await call("fs_inspect", { action: "read", path: "notes.txt" });
    assert.ok(!read.isError, read.content[0].text);
    assert.equal(read.content[0].text, "hello\n");
    const tree = await call("fs_inspect", { action: "tree" });
    assert.match(tree.content[0].text, /notes\.txt/);
    const diff = await call("git_inspect", { action: "diff" });
    assert.ok(!diff.isError, diff.content[0].text);
    const status = await call("workspace_inspect", { action: "status" });
    assert.equal(status.structuredContent.name, "tools");
    const processes = await call("exec_inspect", { action: "list" });
    assert.ok(!processes.isError, processes.content[0].text);

    const write = await call("fs_inspect", { action: "write", path: "notes.txt", content: "x" });
    assert.equal(write.isError, true);
    const managedRead = await call("fs_manage", { action: "read", path: "notes.txt" });
    assert.equal(managedRead.isError, true);

    const tasks = await call("task_inspect", { action: "list" });
    assert.ok(!tasks.isError, tasks.content[0].text);
    const network = await call("network_inspect", {});
    assert.ok(!network.isError, network.content[0].text);
    for (const [tool, action] of [["task_inspect", "create"], ["browser_inspect", "click"], ["preview_inspect", "open"], ["service_inspect", "restart"], ["secrets_inspect", "set"], ["network_inspect", "set_policy"], ["approval_inspect", "respond"]]) {
      assert.equal((await call(tool, { action })).isError, true, `${tool} ${action}`);
    }
    for (const [tool, action] of [["task_manage", "list"], ["browser_manage", "snapshot"], ["preview_manage", "list"], ["service_manage", "logs"], ["secrets_manage", "list"], ["network_manage", "status"], ["approval_manage", "list"]]) {
      assert.equal((await call(tool, { action })).isError, true, `${tool} ${action}`);
    }
  });
});

test("default scopes allow file deletes and git branches, stash pop needs approval", async () => {
  assert.ok(DEFAULT_AI_SCOPES.includes("fs:delete"));
  assert.ok(DEFAULT_AI_SCOPES.includes("git:write"));
  await withClient(
    async ({ call }) => {
      await createWorkspace(call);
      await call("fs_manage", { action: "write", path: "gone.txt", content: "x" });
      const deleted = await call("fs_manage", { action: "delete", path: "gone.txt" });
      assert.ok(!deleted.isError, deleted.content[0].text);

      for (const action of ["stash_pop", "stash_drop"]) {
        const result = await call("git_manage", { action });
        assert.equal(result.structuredContent.code, "APPROVAL_REQUIRED", `${action}: ${result.content[0].text}`);
      }
    },
    { scopes: [...DEFAULT_AI_SCOPES] }
  );
});

test("preview_inspect verify accepts previewId", async () => {
  const app = http.createServer((req, res) => res.end("ok"));
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  try {
    await withClient(async ({ call, provider }) => {
      await createWorkspace(call);
      provider.ports = [
        { containerPort: 3000, host: "127.0.0.1", hostPort: app.address().port },
        { containerPort: 5173, host: "127.0.0.1", hostPort: 1 }
      ];
      const opened = await call("preview_manage", { action: "open", port: 3000 });
      const verified = await call("preview_inspect", { action: "verify", previewId: opened.structuredContent.id });
      assert.ok(!verified.isError, verified.content[0].text);
      assert.equal(verified.structuredContent.port, 3000);
      assert.equal(verified.structuredContent.status, "reachable");
    });
  } finally {
    app.close();
  }
});

test("task_manage uses the attached workspace", async () => {
  await withClient(async ({ call }) => {
    await createWorkspace(call);
    const other = await call("workspace_manage", { action: "create", name: "other" });
    const first = await call("workspace_manage", { action: "attach", workspace: "tools" });
    assert.ok(!first.isError, first.content[0].text);

    const created = await call("task_manage", { action: "create", title: "write tests" });
    assert.ok(!created.isError, created.content[0].text);
    const listed = await call("task_inspect", { action: "list" });
    assert.ok(!listed.isError, listed.content[0].text);
    const tasks = JSON.parse(listed.content[0].text);
    assert.deepEqual(tasks.map((task) => task.title), ["write tests"]);
    assert.equal(tasks[0].workspaceId, first.structuredContent.id);

    const elsewhere = await call("task_inspect", { action: "list", workspaceId: other.structuredContent.id });
    assert.deepEqual(JSON.parse(elsewhere.content[0].text), []);
  });
});

test("output limits keep surrogate pairs and UTF-8 characters whole", async () => {
  await withClient(async ({ call, provider }) => {
    await createWorkspace(call);
    provider.execResult = () => ({ exitCode: 0, stdout: "\u{1F600}".repeat(100), stderr: "", timedOut: false, risk: "safe" });
    const chars = await call("exec_manage", { action: "run", command: "emoji", maxChars: 91 });
    assert.ok(chars.structuredContent.stdout.isWellFormed());
    assert.equal(chars.structuredContent.stdout.length, 90);

    provider.execResult = () => ({ exitCode: 0, stdout: "€".repeat(1000), stderr: "", timedOut: false, risk: "safe" });
    const bytes = await call("exec_manage", { action: "run", command: "euro", maxBytes: 1025 });
    const kept = bytes.structuredContent.stdout;
    assert.ok(Buffer.byteLength(kept) <= 1025);
    assert.ok(kept.isWellFormed());
    assert.doesNotMatch(kept, /\uFFFD/);
  });
});

test("non-zero exits are results marked ok false", async () => {
  await withClient(async ({ call, provider }) => {
    await createWorkspace(call);
    provider.execResult = () => ({ exitCode: 1, stdout: "", stderr: "boom", timedOut: false, risk: "safe" });
    const failed = await call("exec_manage", { action: "run", command: "false" });
    assert.ok(!failed.isError);
    assert.equal(failed.structuredContent.ok, false);
    assert.equal(failed.structuredContent.commandStatus, "failed");
    assert.match(failed.structuredContent.summary, /exited with code 1/);
  });
});

test("exec_inspect has no cross-workspace listing", async () => {
  await withClient(async ({ client }) => {
    const { tools } = await client.listTools();
    const inspect = tools.find((tool) => tool.name === "exec_inspect");
    assert.equal(inspect.inputSchema.properties.all, undefined);
  });
});

test("path and policy errors name what to fix", async () => {
  await withClient(async ({ call }) => {
    await createWorkspace(call);
    const cwd = (await call("exec_manage", { action: "run", command: "ls", cwd: "/workspace/repo" })).structuredContent;
    assert.equal(cwd.code, "INVALID_CWD");
    assert.match(cwd.nextAction, /relative to the workspace root/);

    const read = (await call("fs_inspect", { action: "read", path: "/etc/passwd" })).structuredContent;
    assert.equal(read.code, "PATH_OUTSIDE_WORKSPACE");
    assert.match(read.nextAction, /workspace-relative path/);

    const offline = await call("network_manage", { action: "set_policy", policy: "offline" });
    assert.ok(!offline.isError, offline.content[0].text);
    const blocked = (await call("preview_manage", { action: "open", port: 3000 })).structuredContent;
    assert.equal(blocked.code, "NETWORK_POLICY_BLOCKED");
    assert.match(blocked.nextAction, /network_manage/);
  });
});

test("schema errors come back as the error envelope", async () => {
  await withClient(async ({ call }) => {
    const result = await call("exec_manage", { action: "run", command: 42, timeoutMs: 5 });
    assert.equal(result.isError, true);
    const envelope = result.structuredContent;
    assert.equal(envelope.code, "INVALID_ARGUMENTS");
    assert.equal(envelope.tool, "exec_manage");
    assert.deepEqual(envelope.fields.sort(), ["command", "timeoutMs"]);
    assert.match(envelope.nextAction, /exec_manage/);
  });
});

test("audit entries use public tool names", async () => {
  await withClient(async ({ call, dataDir }) => {
    await createWorkspace(call);
    const old = { timestamp: new Date().toISOString(), clientId: "old", tool: "browser.manage", argsHash: "sha256:x", risk: "safe", result: "success" };
    await fs.appendFile(path.join(dataDir, "audit.log"), `${JSON.stringify(old)}\n`);
    const [first] = (await fs.readFile(path.join(dataDir, "audit.log"), "utf8")).split("\n");
    assert.equal(JSON.parse(first).tool, "workspace_manage");
    const listed = JSON.parse((await call("audit_list", { tool: "browser.manage" })).content[0].text);
    assert.deepEqual(listed.map((entry) => entry.tool), ["browser_manage"]);
  });
});

async function waitForExit(call, processId) {
  for (let i = 0; i < 100; i++) {
    const [record] = JSON.parse((await call("exec_inspect", { action: "list" })).content[0].text).filter((item) => item.id === processId);
    if (record.status !== "running") return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("byte-capped logs say they were cut and where the rest is", async () => {
  await withClient(async ({ call, provider, controller }) => {
    const repoPath = await createWorkspace(call);
    const line = "log line ".repeat(10) + "\n";
    const started = await call("exec_manage", { action: "start", command: `for i in $(seq 1 60); do printf '${line}'; done` });
    await waitForExit(call, started.structuredContent.id);

    const logs = await call("exec_inspect", { action: "logs", processId: started.structuredContent.id, maxBytes: 1025 });
    const { text, truncation } = logs.structuredContent;
    assert.equal(truncation.truncated, true);
    assert.equal(truncation.kept, "tail");
    assert.equal(truncation.originalBytes, line.length * 60);
    assert.equal(truncation.keptBytes, Buffer.byteLength(text));
    assert.ok(truncation.keptBytes <= 1025);
    assert.ok(text.endsWith(line));
    assert.match(logs.content[0].text, /^\[Truncated: kept the last \d+ of 5460 bytes\. Full output saved to /);
    assert.equal((await fs.readFile(path.join(repoPath, truncation.savedTo), "utf8")).length, line.length * 60);

    const whole = await call("exec_inspect", { action: "logs", processId: started.structuredContent.id });
    assert.equal(whole.structuredContent.truncation, undefined);

    const state = await controller.store.read();
    const workspace = state.workspaces[0];
    workspace.setupLastLogPath = path.join(workspace.rootPath, ".runtime", "logs", "setup.log");
    await controller.store.write(state);
    await fs.mkdir(path.dirname(workspace.setupLastLogPath), { recursive: true });
    await fs.writeFile(workspace.setupLastLogPath, "setup output\n".repeat(200));
    const setup = (await call("workspace_inspect", { action: "setup_log", maxBytes: 100 })).structuredContent;
    assert.deepEqual({ ...setup.truncation, savedTo: undefined }, { truncated: true, kept: "tail", originalBytes: 2600, keptBytes: 100, keptChars: 100, savedTo: undefined });
    assert.ok(setup.truncation.savedTo);

    provider.getServiceLogs = async () => "service line\n".repeat(100);
    const service = (await call("service_inspect", { action: "logs", maxBytes: 130 })).structuredContent;
    assert.equal(service.text, "service line\n".repeat(10));
    assert.equal(service.truncation.kept, "tail");
    assert.equal(service.truncation.originalBytes, 1300);
    assert.ok(service.truncation.savedTo);

    await call("fs_manage", { action: "write", path: "big.txt", content: "0123456789".repeat(100) });
    const read = await call("fs_inspect", { action: "read", path: "big.txt", maxBytes: 25 });
    assert.equal(read.structuredContent.text, "0123456789012345678901234");
    assert.deepEqual(read.structuredContent.truncation, { truncated: true, kept: "head", originalBytes: 1000, keptBytes: 25, keptChars: 25 });
    assert.match(read.content[0].text, /\[Truncated: kept the first 25 of 1000 bytes\.\]$/);
  });
});

test("unknown and misplaced arguments are rejected with the allowed ones", async () => {
  await withClient(async ({ call }) => {
    await createWorkspace(call);
    const logs = (await call("exec_inspect", { action: "logs", processId: "proc_x", maxOutputBytes: 1025 })).structuredContent;
    assert.equal(logs.code, "INVALID_ARGUMENTS");
    assert.deepEqual(logs.fields, ["maxOutputBytes"]);
    assert.deepEqual(logs.allowedFields, ["action", "workspaceId", "processId", "maxBytes", "maxChars"]);
    assert.match(logs.message, /maxOutputBytes is not an argument \(did you mean maxBytes\?\)/);

    const service = await call("service_manage", { action: "start", name: "web", cmd: "npm run dev", port: 3000 });
    assert.equal(service.isError, true);
    assert.deepEqual(service.structuredContent.fields, ["name", "cmd", "port"]);
    assert.deepEqual(service.structuredContent.allowedFields, ["action", "workspaceId", "service"]);
    assert.match(service.structuredContent.message, /name is not an argument \(did you mean service\?\)/);

    const command = (await call("exec_manage", { action: "run", cmd: "ls" })).structuredContent;
    assert.match(command.message, /cmd is not an argument \(did you mean command\?\)/);
    const misplaced = (await call("exec_manage", { action: "run", command: "ls", processId: "proc_x" })).structuredContent;
    assert.match(misplaced.message, /processId is not used by action=run/);

    const tree = (await call("fs_inspect", { action: "list" })).structuredContent;
    assert.equal(tree.code, "INVALID_ARGUMENTS");
    assert.match(tree.message, /did you mean action=tree\?/);
    assert.match(tree.nextAction, /action=tree/);
    const edit = (await call("fs_manage", { action: "edit", path: "a.txt" })).structuredContent;
    assert.match(edit.message, /did you mean action=patch\?/);

    const status = await call("runtime_status", { verbose: true });
    assert.deepEqual(status.structuredContent.fields, ["verbose"]);

    const task = await call("task_manage", { action: "create", title: "started already", status: "in_progress" });
    assert.equal(task.structuredContent.status, "in_progress");
  });
});

test("advertised input schemas do not set additionalProperties", async () => {
  await withClient(async ({ client }) => {
    const { tools } = await client.listTools();
    for (const tool of tools) {
      assert.equal(tool.inputSchema.type, "object", tool.name);
      assert.equal(tool.inputSchema.additionalProperties, undefined, tool.name);
    }
  });
});

test("edit diffs cover only the edit for untracked and tracked files", async () => {
  await withClient(async ({ call }) => {
    await createWorkspace(call);
    const lines = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`);
    await call("fs_manage", { action: "write", path: "notes.txt", content: `${lines.join("\n")}\n` });
    const untracked = (await call("fs_manage", { action: "patch", path: "notes.txt", oldText: "line 20\n", newText: "line twenty\n" })).structuredContent;
    assert.equal(untracked.diff.trimEnd(), ["--- a/notes.txt", "+++ b/notes.txt", "@@ -17,7 +17,7 @@", " line 17", " line 18", " line 19", "-line 20", "+line twenty", " line 21", " line 22", " line 23"].join("\n"));

    await call("git_manage", { action: "commit", message: "notes", paths: ["notes.txt"], includeUntracked: true });
    const tracked = (await call("fs_manage", { action: "replace_lines", path: "notes.txt", startLine: 2, endLine: 2, content: "line two\n" })).structuredContent;
    assert.match(tracked.diff, /^-line 2\n\+line two$/m);
    assert.doesNotMatch(tracked.diff, /twenty/);

    const created = (await call("fs_manage", { action: "write", path: "new.txt", content: "a\n" })).structuredContent;
    assert.equal(created.diff.trimEnd(), "--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,1 @@\n+a");

    const big = (await call("fs_manage", { action: "write", path: "big.txt", content: "x".repeat(30_000) })).structuredContent;
    assert.equal(big.diffTruncation.kept, "head");
    assert.ok(big.diff.length <= 20_000);
    assert.ok(big.diffTruncation.savedTo);
  });
});

test("character caps keep grapheme clusters whole", async () => {
  await withClient(async ({ call, provider }) => {
    await createWorkspace(call);
    const family = "\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}";
    provider.execResult = () => ({ exitCode: 0, stdout: family.repeat(10), stderr: "", timedOut: false, risk: "safe" });
    const result = await call("exec_manage", { action: "run", command: "emoji", maxChars: 30 });
    assert.equal(result.structuredContent.stdout, family.repeat(2));
    assert.equal(result.structuredContent.stdoutTruncation.keptChars, 22);

    const bytes = await call("exec_manage", { action: "run", command: "emoji", maxBytes: 30 });
    assert.equal(bytes.structuredContent.stdout, family);
  });
});

test("preview list reports whether each open preview answers", async () => {
  const app = http.createServer((req, res) => res.end("ok"));
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  try {
    await withClient(async ({ call, provider }) => {
      await createWorkspace(call);
      provider.ports = [
        { containerPort: 3000, host: "127.0.0.1", hostPort: app.address().port },
        { containerPort: 5173, host: "127.0.0.1", hostPort: 1 }
      ];
      await call("preview_manage", { action: "open", port: 3000 });
      await call("preview_manage", { action: "open", port: 5173 });
      const listed = JSON.parse((await call("preview_inspect", { action: "list", timeoutMs: 500 })).content[0].text);
      const byPort = Object.fromEntries(listed.map((preview) => [preview.port, preview]));
      assert.equal(byPort[3000].status, "open");
      assert.equal(byPort[3000].reachable, true);
      assert.equal(byPort[3000].httpStatus, 200);
      assert.equal(byPort[5173].reachable, false);
      assert.ok(Date.parse(byPort[5173].checkedAt) > Date.now() - 10_000);
    });
  } finally {
    app.close();
  }
});

test("audit results separate failed commands, timeouts and errors", async () => {
  await withClient(async ({ call, provider }) => {
    await createWorkspace(call);
    provider.execResult = () => ({ exitCode: 3, stdout: "", stderr: "boom", timedOut: false, risk: "safe" });
    await call("exec_manage", { action: "run", command: "exit 3" });
    provider.execResult = () => ({ exitCode: null, stdout: "", stderr: "", timedOut: true, risk: "safe" });
    await call("exec_manage", { action: "run", command: "sleep 30", timeoutMs: 1000 });
    await call("fs_inspect", { action: "read", path: "missing.txt" });

    const results = async (filter) => JSON.parse((await call("audit_list", filter)).content[0].text).map((entry) => `${entry.tool}:${entry.result}`);
    assert.deepEqual(await results({ tool: "exec_manage" }), ["exec_manage:timed_out", "exec_manage:failed"]);
    assert.deepEqual(await results({ result: "failed" }), ["exec_manage:failed"]);
    assert.deepEqual(await results({ result: "error" }), ["fs_inspect:error"]);
  });
});

test("tool calls are audited in the runtime's data folder, not VYNODEA_HOME", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-audit-data-"));
  const otherHome = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-other-home-"));
  const previousHome = process.env.VYNODEA_HOME;
  process.env.VYNODEA_HOME = otherHome;
  const config = {
    dataDir,
    dbPath: path.join(dataDir, "runtime.sqlite"),
    auditLogPath: path.join(dataDir, "audit.log"),
    secretsPath: path.join(dataDir, "secrets.json"),
    workspaceRoot: path.join(dataDir, "workspaces"),
    templatesDir: path.resolve("templates"),
    defaultImage: "fake",
    workspaceQuotaBytes: 2_147_483_648,
    snapshotRetentionCount: 5
  };
  const server = createMcpServer(new RuntimeController(config, new FakeProvider()), { scopes: [...ALL_SCOPES] }, undefined, {});
  const client = new Client({ name: "audit-path-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await client.callTool({ name: "runtime_status", arguments: {} });
    const audit = await fs.readFile(path.join(dataDir, "audit.log"), "utf8");
    assert.match(audit, /"tool":"runtime_status"/);
    await assert.rejects(fs.access(path.join(otherHome, "audit.log")));
  } finally {
    await client.close();
    if (previousHome === undefined) delete process.env.VYNODEA_HOME;
    else process.env.VYNODEA_HOME = previousHome;
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(otherHome, { recursive: true, force: true });
  }
});

test("long output is cut at a line break under the default cap", async () => {
  await withClient(async ({ call, provider }) => {
    await createWorkspace(call);
    const stdout = Array.from({ length: 20_000 }, (_, i) => `line ${i}`).join("\n") + "\n";
    provider.execResult = () => ({ exitCode: 0, stdout, stderr: "", timedOut: false, risk: "safe" });
    const head = (await call("exec_manage", { action: "run", command: "print" })).structuredContent;
    assert.ok(head.stdout.length <= 20_000);
    assert.ok(head.stdout.endsWith("\n"));
    assert.ok(head.stdoutTruncation.savedTo);
    assert.equal(head.stdoutTruncation.keptChars, head.stdout.length);
  });
});

test("reading a missing file says it isn't there", async () => {
  await withClient(async ({ call }) => {
    await createWorkspace(call);
    const result = await call("fs_inspect", { action: "read", path: "AGENTS.md" });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /No such file or folder: AGENTS\.md/);
    assert.doesNotMatch(result.content[0].text, /ENOENT|realpath/);
  });
});
