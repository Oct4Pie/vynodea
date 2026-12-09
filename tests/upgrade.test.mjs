import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { RuntimeController } from "../apps/server/dist/runtime/runtimeController.js";
import { runAsOperator } from "../apps/server/dist/runtime/actorContext.js";

class FakeProvider {
  async createWorkspace() {}
  async destroyWorkspace() {}
  async startWorkspace() {}
  async stopWorkspace() {}
  async getWorkspaceStatus() {
    return "created";
  }
  async listServices() {
    return [];
  }
}

// runtime-0.1.2.sql is a database written by @vynodea/server 0.1.2 with one Docker workspace.
async function oldDataDir() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-upgrade-"));
  const db = new DatabaseSync(path.join(dataDir, "runtime.sqlite"));
  db.exec(await fs.readFile(path.resolve("tests/fixtures/runtime-0.1.2.sql"), "utf8"));
  db.close();
  return dataDir;
}

function configFor(dataDir) {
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
    approvalSecretPath: path.join(dataDir, "approval.json")
  };
}

test("a 0.1.2 database opens, keeps its workspaces and isn't reported as tampered", async () => {
  const dataDir = await oldDataDir();
  try {
    const controller = new RuntimeController(configFor(dataDir), new FakeProvider());
    const [workspace] = await runAsOperator(() => controller.listWorkspaces());
    assert.equal(workspace.name, "demo");
    assert.equal(workspace.runtimeProvider, "docker");
    assert.deepEqual(await controller.bypass.integrity(), { ok: true, problems: [] });

    // The seal written during the upgrade holds on the next start.
    const again = new RuntimeController(configFor(dataDir), new FakeProvider());
    assert.equal((await again.bypass.integrity()).ok, true);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
