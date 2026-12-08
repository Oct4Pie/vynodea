import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";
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
  async applyNetworkPolicy() {}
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
    const result = await call("exec_manage", { action: "run", cmd: "sleep 30", timeoutMs: 1000 });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, "TIMED_OUT");
    assert.match(result.structuredContent.nextAction, /timeoutMs/);
    assert.equal(result.structuredContent.commandStatus, "timed_out");
    assert.equal(result.structuredContent.exitCode, null);
    assert.equal(result.structuredContent.stdout, "partial");

    const audit = await call("audit_list", { tool: "exec_manage" });
    const [entry] = JSON.parse(audit.content[0].text);
    assert.equal(entry.result, "error");
    assert.equal(entry.error, "Command timed out");
  });
});

test("exec output limits cover text and structured content", async () => {
  await withClient(async ({ call, provider }) => {
    const repoPath = await createWorkspace(call);
    const stdout = "x".repeat(1600);
    provider.execResult = () => ({ exitCode: 0, stdout, stderr: "", timedOut: false, risk: "safe" });
    const result = await call("exec_manage", { action: "run", cmd: "print", maxOutputBytes: 1024, maxOutputChars: 500 });
    const structured = result.structuredContent;
    assert.equal(structured.stdout.length, 500);
    assert.equal(structured.stdoutTruncated, true);
    assert.deepEqual(structured.truncation.stdout, { originalChars: 1600, keptChars: 500, originalBytes: 1600, keptBytes: 500 });
    assert.equal(JSON.parse(result.content[0].text).stdout.length, 500);
    assert.equal(await fs.readFile(path.join(repoPath, structured.stdoutSavedTo), "utf8"), stdout);

    const bytesOnly = await call("exec_manage", { action: "run", cmd: "print", maxOutputBytes: 1024 });
    assert.equal(bytesOnly.structuredContent.stdout.length, 1024);
  });
});

test("git diff maxBytes bounds text and structured output", async () => {
  await withClient(async ({ call }) => {
    const repoPath = await createWorkspace(call);
    await call("fs_manage", { action: "write", path: "big.txt", content: "line of text\n".repeat(100) });
    const result = await call("git_inspect", { action: "diff", maxBytes: 400 });
    const structured = result.structuredContent;
    assert.equal(structured.truncated, true);
    assert.ok(Buffer.byteLength(structured.text) <= 400);
    assert.equal(structured.keptBytes, Buffer.byteLength(structured.text));
    assert.ok(structured.originalBytes > 1300);
    assert.ok(result.content[0].text.startsWith(structured.text));
    assert.ok(result.content[0].text.length < 600);
    assert.equal((await fs.readFile(path.join(repoPath, structured.savedTo), "utf8")).length, structured.originalChars);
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
      const verified = await call("preview_manage", { action: "verify", previewId: opened.structuredContent.id });
      assert.ok(!verified.isError, verified.content[0].text);
      assert.equal(verified.structuredContent.port, 3000);
      assert.equal(verified.structuredContent.status, "reachable");

      const down = await call("preview_manage", { action: "port_status", port: 5173, timeoutMs: 500 });
      assert.ok(!down.isError, down.content[0].text);
      assert.equal(down.structuredContent.reachable, false);
      assert.equal(down.structuredContent.httpStatus, null);

      const unpublished = await call("preview_manage", { action: "verify", port: 8080 });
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
    const inline = await call("browser_manage", { action: "screenshot" });
    assert.ok(!inline.isError, inline.content[0]?.text);
    assert.equal(inline.content[0].type, "image");
    assert.equal(inline.structuredContent.screenshotPath, ".runtime/browser/shot.png");
    assert.equal(inline.structuredContent.data, undefined);

    saved = true;
    const toRepo = await call("browser_manage", { action: "screenshot", attach: false, saveToRepo: true });
    assert.ok(!toRepo.isError, toRepo.content[0]?.text);
    assert.equal(toRepo.structuredContent.screenshotPath, "artifacts/shot.png");

    const byPublicName = await call("audit_list", { tool: "browser_manage" });
    const byInternalName = await call("audit_list", { tool: "browser.manage" });
    assert.equal(JSON.parse(byPublicName.content[0].text).length, 2);
    assert.equal(JSON.parse(byInternalName.content[0].text).length, 2);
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

    const browser = (await call("browser_manage", { action: "snapshot" })).structuredContent;
    assert.equal(browser.code, "BROWSER_SESSION_REQUIRED");
    assert.equal(browser.retryable, false);
    assert.match(browser.nextAction, /browser_manage with action=open/);
    assert.doesNotMatch(browser.message, /browser\.open/);

    const approval = (await call("approval_manage", { action: "status", approvalId: "apr_missing" })).structuredContent;
    assert.equal(approval.code, "APPROVAL_NOT_FOUND");
    assert.equal(approval.retryable, false);
    assert.match(approval.nextAction, /approval_manage with action=list/);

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
      call("exec_manage", { action: "run", cmd: "slow" }).then(() => order.push("exec")),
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
      secrets_manage: command,
      service_manage: local,
      preview_manage: local,
      browser_manage: local,
      network_manage: local,
      approval_manage: local,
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

test("preview_manage verify accepts previewId", async () => {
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
      const verified = await call("preview_manage", { action: "verify", previewId: opened.structuredContent.id });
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
    const listed = await call("task_manage", { action: "list" });
    assert.ok(!listed.isError, listed.content[0].text);
    const tasks = JSON.parse(listed.content[0].text);
    assert.deepEqual(tasks.map((task) => task.title), ["write tests"]);
    assert.equal(tasks[0].workspaceId, first.structuredContent.id);

    const elsewhere = await call("task_manage", { action: "list", workspaceId: other.structuredContent.id });
    assert.deepEqual(JSON.parse(elsewhere.content[0].text), []);
  });
});

test("output limits keep surrogate pairs and UTF-8 characters whole", async () => {
  await withClient(async ({ call, provider }) => {
    await createWorkspace(call);
    provider.execResult = () => ({ exitCode: 0, stdout: "\u{1F600}".repeat(100), stderr: "", timedOut: false, risk: "safe" });
    const chars = await call("exec_manage", { action: "run", cmd: "emoji", maxOutputChars: 91 });
    assert.ok(chars.structuredContent.stdout.isWellFormed());
    assert.equal(chars.structuredContent.stdout.length, 90);

    provider.execResult = () => ({ exitCode: 0, stdout: "€".repeat(1000), stderr: "", timedOut: false, risk: "safe" });
    const bytes = await call("exec_manage", { action: "run", cmd: "euro", maxOutputBytes: 1025 });
    const kept = bytes.structuredContent.stdout;
    assert.equal(Buffer.byteLength(kept), 1023);
    assert.doesNotMatch(kept, /�/);
  });
});

test("non-zero exits are results marked ok false", async () => {
  await withClient(async ({ call, provider }) => {
    await createWorkspace(call);
    provider.execResult = () => ({ exitCode: 1, stdout: "", stderr: "boom", timedOut: false, risk: "safe" });
    const failed = await call("exec_manage", { action: "run", cmd: "false" });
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
    const cwd = (await call("exec_manage", { action: "run", cmd: "ls", cwd: "/workspace/repo" })).structuredContent;
    assert.equal(cwd.code, "INVALID_CWD");
    assert.match(cwd.nextAction, /relative to the workspace root/);

    const read = (await call("fs_inspect", { action: "read", path: "/etc/passwd" })).structuredContent;
    assert.equal(read.code, "PATH_OUTSIDE_WORKSPACE");
    assert.match(read.nextAction, /workspace-relative path/);

    const offline = await call("network_manage", { action: "set_policy", policy: "offline" });
    assert.ok(!offline.isError, offline.content[0].text);
    const blocked = (await call("exec_manage", { action: "run", cmd: "curl example.com" })).structuredContent;
    assert.equal(blocked.code, "NETWORK_POLICY_BLOCKED");
    assert.match(blocked.nextAction, /network_manage/);
  });
});

test("schema errors come back as the error envelope", async () => {
  await withClient(async ({ call }) => {
    const result = await call("exec_manage", { action: "run", cmd: 42, timeoutMs: 5 });
    assert.equal(result.isError, true);
    const envelope = result.structuredContent;
    assert.equal(envelope.code, "INVALID_ARGUMENTS");
    assert.equal(envelope.tool, "exec_manage");
    assert.deepEqual(envelope.fields.sort(), ["cmd", "timeoutMs"]);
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
  });
});
