import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StdioClientTransport } from "../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, "..");
const home = await fs.mkdtemp(path.join(os.tmpdir(), "devruntime-smoke-local-"));
let workspace;
let transport;

try {
  const client = new Client({ name: "smoke-local", version: "0.0.0" });
  transport = new StdioClientTransport({
    command: "node",
    args: ["apps/cli/dist/index.js", "mcp", "--stdio"],
    cwd: repoRoot,
    env: {
      DEVRUNTIME_HOME: home
    },
    stderr: "pipe"
  });
  await client.connect(transport);

  const tools = await client.listTools();
  assert.ok(tools.tools.some((tool) => tool.name === "workspace.manage"));
  assert.ok(tools.tools.some((tool) => tool.name === "fs.manage"));
  assert.ok(!tools.tools.some((tool) => tool.name === "workspace.create"));

  workspace = toolJson(
    await client.callTool({
      name: "workspace.manage",
      arguments: {
        action: "create",
        name: `smoke-${randomSuffix()}`,
        template: "blank-node"
      }
    })
  );
  assert.ok(workspace.id);
  assert.ok(workspace.networkName);

  await client.callTool({
    name: "fs.manage",
    arguments: {
      action: "write",
      path: "SMOKE.md",
      content: "# Smoke\n\nlocal stdio ok\n"
    }
  });
  const read = await client.callTool({ name: "fs.manage", arguments: { action: "read", path: "SMOKE.md" } });
  assert.match(read.content[0].text, /local stdio ok/);
  const attached = await client.callTool({ name: "fs.manage", arguments: { action: "attach", path: "SMOKE.md" } });
  assert.equal(attached.content[1].type, "resource");
  assert.match(attached.content[1].resource.text, /local stdio ok/);

  const diff = await client.callTool({ name: "project.manage", arguments: { domain: "git", action: "diff" } });
  assert.match(diff.content[0].text, /SMOKE.md/);

  console.log(`ok local stdio smoke workspace=${workspace.id}`);
} finally {
  await transport?.close().catch(() => undefined);
  if (workspace?.containerName) await execFileAsync("docker", ["rm", "-f", workspace.containerName]).catch(() => undefined);
  if (workspace?.networkName) await execFileAsync("docker", ["network", "rm", workspace.networkName]).catch(() => undefined);
  await fs.rm(home, { recursive: true, force: true });
}

function toolJson(result) {
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  return JSON.parse(result.content[0].text);
}

function randomSuffix() {
  return createHash("sha256").update(randomBytes(16)).digest("hex").slice(0, 8);
}
