import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RuntimeController } from "../apps/server/dist/runtime/runtimeController.js";
import { RuntimeProviderRouter } from "../apps/server/dist/runtime/providers/router/RuntimeProviderRouter.js";
import { DeviceProvider } from "../apps/server/dist/runtime/providers/device/DeviceProvider.js";
import { runAsAgent, runAsOperator } from "../apps/server/dist/runtime/actorContext.js";
import { completeOnboarding } from "../apps/server/dist/policy/approvalSettings.js";
import { approvalPolicyPresets } from "../packages/shared/dist/index.js";

const APPROVAL_PASSWORD = "test-approval-password";

function approve(controller, approvalId, decision = "approved") {
  return runAsOperator(() => controller.respondApproval({ approvalId, decision, password: APPROVAL_PASSWORD }));
}

class FakeProvider {
  previews = new Map();
  appliedPolicies = [];
  serviceStates = new Map();
  execCalls = [];
  createdWorkspaces = [];
  destroyedWorkspaces = [];
  devHostPort = 39000;

  async createWorkspace(workspace) {
    this.createdWorkspaces.push({ id: workspace.id, runtimeProvider: workspace.runtimeProvider, permissionMode: workspace.permissionMode });
    this.serviceStates.set(workspace.id, new Map([["dev", "running"]]));
  }
  async destroyWorkspace(workspace) {
    this.destroyedWorkspaces.push({ id: workspace.id, runtimeProvider: workspace.runtimeProvider, permissionMode: workspace.permissionMode });
  }
  async startWorkspace() {}
  async recreateWorkspace(workspace) {
    this.execCalls.push({ cmd: "recreate-workspace", workspaceId: workspace.id });
  }
  async stopWorkspace() {}
  async getWorkspaceStatus() {
    return "running";
  }
  async exec(input) {
    this.execCalls.push(input);
    if (input.cmd === "fail-maintenance") {
      return {
        exitCode: 2,
        stdout: "",
        stderr: "maintenance failed",
        timedOut: false,
        risk: "safe"
      };
    }
    if (input.cmd === "print-secret") {
      return {
        exitCode: 0,
        stdout: input.env?.DATABASE_URL ?? "",
        stderr: "",
        timedOut: false,
        risk: "safe"
      };
    }
    return {
      exitCode: 0,
      stdout: `ran:${input.cmd}`,
      stderr: "",
      timedOut: false,
      risk: "safe"
    };
  }
  async setupExec(input) {
    this.execCalls.push({ ...input, root: Boolean(input.packageInstallCmd) });
    return {
      exitCode: 0,
      stdout: input.cmd.includes("$PRIVATE_TOKEN") ? `secret:${input.env.PRIVATE_TOKEN}` : `setup:${input.cmd}`,
      stderr: "",
      timedOut: false,
      risk: "safe"
    };
  }
  async clearSetupCache(workspace) {
    this.execCalls.push({ cmd: "clear-setup-cache", workspaceId: workspace.id });
  }
  async listSetupCaches(workspaces) {
    return workspaces
      .filter((workspace) => workspace.setupCacheImage || workspace.setupCacheStatus)
      .map((workspace) => ({
        image: workspace.setupCacheImage ?? `vynodea-workspace-${workspace.id}:setup`,
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        status: workspace.setupCacheStatus ?? "missing",
        active: workspace.setupCacheStatus === "ready",
        staleReason: workspace.setupCacheStaleReason
      }));
  }
  async pruneSetupCaches({ workspaces, mode }) {
    return (await this.listSetupCaches(workspaces)).filter((entry) => mode === "all" || entry.status !== "ready");
  }
  async listOrphanResources() {
    return [
      { type: "container", name: "vynodea_ws_deleted_dev", workspaceId: "ws_deleted", status: "Exited" },
      { type: "network", name: "vynodea_ws_deleted_net", workspaceId: "ws_deleted" }
    ];
  }
  async pruneOrphanResources() {
    return this.listOrphanResources();
  }
  async startProcess(input) {
    const child = spawn("bash", ["-lc", input.cmd], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    return { child, signal: async (signal) => process.kill(-child.pid, signal) };
  }
  async listServices(workspace) {
    const metadataPath = path.join(workspace.rootPath, ".runtime", "template.json");
    const metadata = await fs
      .readFile(metadataPath, "utf8")
      .then((raw) => JSON.parse(raw))
      .catch(() => ({ services: ["dev"] }));
    const services = (metadata.services ?? ["dev"]).map((service) =>
      typeof service === "string" ? { name: service, role: service === "dev" ? "dev" : "worker" } : service
    );
    const state = this.serviceStates.get(workspace.id) ?? new Map([["dev", "running"]]);
    return services.map((service) => ({
      name: service.name,
      image: service.image ?? "fake",
      role: service.role,
      status: service.name === "dev" ? "running" : state.get(service.name) ?? "created",
      ports: service.name === "dev" ? [{ containerPort: 3000, host: "127.0.0.1", hostPort: this.devHostPort }] : service.containerPort ? [{ containerPort: service.containerPort }] : []
    }));
  }
  async startService({ workspace, service }) {
    const state = this.serviceStates.get(workspace.id) ?? new Map();
    state.set(service, "running");
    this.serviceStates.set(workspace.id, state);
  }
  async stopService({ workspace, service }) {
    const state = this.serviceStates.get(workspace.id) ?? new Map();
    state.set(service, "stopped");
    this.serviceStates.set(workspace.id, state);
  }
  async applyAccess(workspace) {
    this.appliedPolicies.push({ workspaceId: workspace.id, policy: workspace.networkPolicy });
  }
  async getServiceLogs(input) {
    return `logs:${input.service}`;
  }
  async restartService() {
    this.devHostPort += 1;
  }
  async exposePort(input) {
    const preview = { host: "127.0.0.1", hostPort: this.devHostPort, url: `http://127.0.0.1:${this.devHostPort}` };
    this.previews.set(input.previewId, preview);
    return preview;
  }
  async closePort(input) {
    this.previews.delete(input.preview.id);
  }
}

async function withController(fn, overrides = {}) {
  const { actor = "operator", approvals, ...configOverrides } = overrides;
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-test-"));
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
    approvalSecretPath: path.join(dataDir, "approval.json"),
    ...configOverrides
  };
  if (approvals) completeOnboarding(config, { password: APPROVAL_PASSWORD, policy: approvals === true ? approvalPolicyPresets.recommended : approvals });

  let controller;
  try {
    const provider = new FakeProvider();
    controller = new RuntimeController(config, provider);
    const run = () => fn(controller, config, provider);
    await (actor === "agent" ? runAsAgent({ clientId: "test" }, run) : runAsOperator(run));
  } finally {
    if (controller) {
      for (const child of controller.runningProcesses.values()) {
        if (child && child.exitCode === null && !child.killed) {
          try {
            child.kill("SIGKILL");
          } catch (e) {
            // ignore
          }
        }
      }
    }
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

function assertDependencyDetails(actual, expected) {
  assert.equal(actual.packageManager, expected.packageManager);
  assert.deepEqual(actual.evidence, expected.evidence);
  assert.equal(typeof actual.availableOnPath, "boolean");
  assert.ok(Array.isArray(actual.scripts));
}

test("workspace lifecycle records provider start failures as error state", async () => {
  await withController(async (controller, _config, provider) => {
    const workspace = await controller.createWorkspace({ name: "docker-start-failure" });
    provider.startWorkspace = async () => {
      throw new Error("failed to connect to the docker API at unix:///tmp/docker.sock");
    };

    await assert.rejects(() => controller.startWorkspace(workspace.id), /docker API/);
    const state = await controller.store.read();
    assert.equal(state.workspaces.find((item) => item.id === workspace.id)?.status, "error");
  });
});

test("workspace lifecycle records provider status failures as error state", async () => {
  await withController(async (controller, _config, provider) => {
    const workspace = await controller.createWorkspace({ name: "docker-status-failure" });
    provider.getWorkspaceStatus = async () => {
      throw new Error("Cannot connect to the Docker daemon at unix:///tmp/docker.sock");
    };

    await assert.rejects(() => controller.status(workspace.id), /Docker daemon/);
    const state = await controller.store.read();
    assert.equal(state.workspaces.find((item) => item.id === workspace.id)?.status, "error");
  });
});

test("workspace lifecycle records provider recreate failures as error state", async () => {
  await withController(async (controller, _config, provider) => {
    const workspace = await controller.createWorkspace({ name: "docker-recreate-failure" });
    provider.recreateWorkspace = async () => {
      throw new Error("failed to connect to the docker API at unix:///tmp/docker.sock");
    };

    await assert.rejects(() => controller.recreateWorkspace({ workspaceId: workspace.id }), /docker API/);
    const state = await controller.store.read();
    assert.equal(state.workspaces.find((item) => item.id === workspace.id)?.status, "error");
  });
});

test("filesystem policy blocks traversal, symlink escape, and binary reads", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "policy" });
    await controller.writeFile({ workspaceId: workspace.id, path: "src/app.txt", content: "hello" });
    assert.equal((await controller.readFile({ workspaceId: workspace.id, path: "src/app.txt", maxBytes: 1000 })).text, "hello");
    await controller.writeFile({ workspaceId: workspace.id, path: "src/lines.txt", content: "one\ntwo\nthree\nfour\n" });
    assert.equal((await controller.readFile({ workspaceId: workspace.id, path: "src/lines.txt", startLine: 2, endLine: 3 })).text, "two\nthree\n");

    await assert.rejects(() => controller.readFile({ workspaceId: workspace.id, path: "../state.json", maxBytes: 1000 }), /Path traversal/);

    await fs.symlink("/etc/passwd", path.join(workspace.repoPath, "passwd-link"));
    await assert.rejects(() => controller.readFile({ workspaceId: workspace.id, path: "passwd-link", maxBytes: 1000 }), /leaves the workspace/);

    await fs.writeFile(path.join(workspace.repoPath, "binary.dat"), Buffer.from([0, 1, 2, 3]));
    await assert.rejects(() => controller.readFile({ workspaceId: workspace.id, path: "binary.dat", maxBytes: 1000 }), /Binary files/);
  });
});

test("fs attach returns base64 media metadata for binary workspace files", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "attach" });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    await fs.writeFile(path.join(workspace.repoPath, "pixel.png"), png);

    const attached = await controller.attachFile({ workspaceId: workspace.id, path: "pixel.png" });
    assert.equal(attached.mimeType, "image/png");
    assert.equal(attached.kind, "image");
    assert.equal(attached.data, png.toString("base64"));
    assert.equal(attached.text, undefined);
    assert.equal(attached.uri, `workspace://${workspace.id}/repo/pixel.png`);
  });
});

test("fs attach returns embedded text resource metadata for text workspace files", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "attach-text" });
    await controller.writeFile({ workspaceId: workspace.id, path: "notes.md", content: "# Notes\n" });

    const attached = await controller.attachFile({ workspaceId: workspace.id, path: "notes.md" });
    assert.equal(attached.mimeType, "text/markdown");
    assert.equal(attached.kind, "text");
    assert.equal(attached.text, "# Notes\n");
    assert.equal(attached.data, undefined);
    assert.equal(attached.uri, `workspace://${workspace.id}/repo/notes.md`);
  });
});

test("fs attach enforces size limits", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "attach-limit" });
    await fs.writeFile(path.join(workspace.repoPath, "large.bin"), Buffer.alloc(16));
    await assert.rejects(() => controller.attachFile({ workspaceId: workspace.id, path: "large.bin", maxBytes: 8 }), /File is too large/);
  });
});

test("offline refuses installs, previews and sidecars but not commands", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "offline" });
    await controller.setNetworkPolicy({ workspaceId: workspace.id, policy: "offline" });
    assert.deepEqual(await controller.networkStatus(workspace.id), {
      workspaceId: workspace.id,
      policy: "offline",
      status: "running"
    });

    await assert.rejects(() => controller.installDependencies({ workspaceId: workspace.id }), /network, which is off/);
    await assert.rejects(() => controller.openPreview({ workspaceId: workspace.id, port: 3000 }), /network, which is off/);
    await assert.rejects(() => controller.startService({ workspaceId: workspace.id, service: "postgres" }), /network, which is off/);

    for (const cmd of ["cat go.mod", "go build ./...", "curl https://example.com"]) {
      const result = await controller.exec({ workspaceId: workspace.id, cmd });
      assert.equal(result.exitCode, 0, cmd);
    }
  });
});

test("exec keeps package manager commands on the workspace PATH", async () => {
  await withController(async (controller, _config, provider) => {
    const workspace = await controller.createWorkspace({ name: "package-manager-path" });
    const result = await controller.exec({ workspaceId: workspace.id, cmd: "pnpm test" });
    assert.equal(result.stdout, "ran:pnpm test");
    assert.equal(provider.execCalls.at(-1).cmd, "pnpm test");
  });
});

test("open network policy requires approval and applies provider policy", async () => {
  await withController(
    async (controller, _config, provider) => {
      const workspace = await controller.createWorkspace({ name: "open-policy" });
      await controller.setNetworkPolicy({ workspaceId: workspace.id, policy: "offline" });
      await assert.rejects(() => controller.setNetworkPolicy({ workspaceId: workspace.id, policy: "open" }), /Approval required/);
      const [approval] = await controller.listApprovals();
      await approve(controller, approval.id);
      const updated = await controller.setNetworkPolicy({ workspaceId: workspace.id, policy: "open", approvalId: approval.id });
      assert.equal(updated.networkPolicy, "open");
      assert.deepEqual(provider.appliedPolicies.at(-1), { workspaceId: workspace.id, policy: "open" });
      assert.equal((await controller.networkStatus(workspace.id)).policy, "open");
      assert.equal(workspace.id, updated.id);
    },
    { actor: "agent", approvals: true }
  );
});

test("dependency detection respects lockfiles", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "deps" });
    await controller.writeFile({ workspaceId: workspace.id, path: "package.json", content: "{\"scripts\":{}}\n" });
    await controller.writeFile({ workspaceId: workspace.id, path: "pnpm-lock.yaml", content: "lockfileVersion: '9.0'\n" });
    assertDependencyDetails(await controller.detectDependencies({ workspaceId: workspace.id }), {
      packageManager: "pnpm",
      evidence: ["pnpm-lock.yaml", "package.json"]
    });
  });
});

test("fs search returns structured matches and tree ignores cache directories by default", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "searchable" });
    await controller.writeFile({ workspaceId: workspace.id, path: "src/main.jsx", content: "import React from 'react';\nconsole.log(React);\n" });
    await fs.mkdir(path.join(workspace.repoPath, ".npm-cache"), { recursive: true });
    await fs.writeFile(path.join(workspace.repoPath, ".npm-cache", "ignored.txt"), "React should be ignored\n");

    const tree = await controller.tree({ workspaceId: workspace.id,});
    assert.ok(tree.includes("src/"));
    assert.ok(!tree.some((entry) => entry.startsWith(".npm-cache")));

    const results = JSON.parse(await controller.search({ workspaceId: workspace.id, query: "React", path: "src" }));
    assert.deepEqual(results, [
      { path: "src/main.jsx", line: 1, text: "import React from 'react';" },
      { path: "src/main.jsx", line: 2, text: "console.log(React);" }
    ]);

    const phraseResults = JSON.parse(await controller.search({ workspaceId: workspace.id, query: "import React", path: "src" }));
    assert.deepEqual(phraseResults, [{ path: "src/main.jsx", line: 1, text: "import React from 'react';" }]);

    const regexResults = JSON.parse(await controller.search({ workspaceId: workspace.id, query: "console\\.log\\(.+\\)", path: "src", literal: false }));
    assert.deepEqual(regexResults, [{ path: "src/main.jsx", line: 2, text: "console.log(React);" }]);

    const saved = await controller.saveToolOutput({ workspaceId: workspace.id, content: "large output\n", prefix: "test-output" });
    assert.match(saved.path, /^\.runtime\/tool-output\/test-output-/);
    assert.equal((await controller.readFile({ workspaceId: workspace.id, path: saved.path })).text, "large output\n");
  });
});

test("templates can seed new workspaces", async () => {
  await withController(async (controller) => {
    const templates = await controller.listTemplates();
    assert.ok(templates.some((template) => template.name === "blank-node"));
    assert.ok(templates.some((template) => template.name === "blank-fullstack"));
    assert.ok(templates.some((template) => template.name === "next-express-postgres"));
    assert.ok(templates.some((template) => template.name === "vite-fastapi-postgres"));
    const workspace = await controller.createWorkspace({ name: "templated", template: "blank-node" });
    const packageJson = (await controller.readFile({ workspaceId: workspace.id, path: "package.json", maxBytes: 10_000 })).text;
    assert.match(packageJson, /blank-node/);
    assert.match((await controller.readFile({ workspaceId: workspace.id, path: ".gitignore", maxBytes: 10_000 })).text, /node_modules/);
    assertDependencyDetails(await controller.detectDependencies({ workspaceId: workspace.id }), {
      packageManager: "npm",
      evidence: ["package.json"]
    });
  });
});

test("multi-service templates persist service metadata and support sidecar lifecycle", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "fullstack", template: "blank-fullstack" });
    const metadata = JSON.parse(await fs.readFile(path.join(workspace.rootPath, ".runtime", "template.json"), "utf8"));
    assert.equal(metadata.name, "blank-fullstack");
    assert.equal(metadata.services[1].name, "postgres");
    assert.equal(metadata.services[2].name, "redis");

    const initialServices = await controller.listServices({ workspaceId: workspace.id });
    assert.equal(initialServices.length, 3);
    assert.equal(initialServices[1].name, "postgres");
    assert.equal(initialServices[1].status, "created");
    assert.equal(initialServices[2].name, "redis");
    assert.equal(initialServices[2].status, "created");

    const started = await controller.startService({ workspaceId: workspace.id, service: "postgres" });
    assert.equal(started.find((service) => service.name === "postgres")?.status, "running");
    assert.equal(started.find((service) => service.name === "redis")?.status, "created");

    const stopped = await controller.stopService({ workspaceId: workspace.id, service: "postgres" });
    assert.equal(stopped.find((service) => service.name === "postgres")?.status, "stopped");
  });
});

test("workspace snapshots capture and restore repo state", async () => {
  await withController(
    async (controller) => {
      const workspace = await controller.createWorkspace({ name: "snapshot", template: "blank-node" });
      await controller.writeFile({ workspaceId: workspace.id, path: "notes.txt", content: "before\n" });
      const snapshot = await controller.createSnapshot({ workspaceId: workspace.id, label: "before-change" });
      assert.equal(snapshot.label, "before-change");
      assert.equal((await controller.snapshots({ workspaceId: workspace.id })).length, 1);

      const metadataPath = path.join(workspace.rootPath, ".runtime", "template.json");
      const metadata = await fs.readFile(metadataPath, "utf8");
      await fs.rm(metadataPath);
      await controller.writeFile({ workspaceId: workspace.id, path: "notes.txt", content: "after\n" });
      await assert.rejects(() => controller.restoreSnapshot({ workspaceId: workspace.id }), /Approval required/);

      const [approval] = await controller.listApprovals();
      await approve(controller, approval.id);
      const restored = await controller.restoreSnapshot({ workspaceId: workspace.id, approvalId: approval.id });
      assert.equal(restored.snapshot.id, snapshot.id);
      assert.equal((await controller.readFile({ workspaceId: workspace.id, path: "notes.txt", maxBytes: 1000 })).text, "before\n");
      assert.deepEqual(JSON.parse(await fs.readFile(metadataPath, "utf8")), JSON.parse(metadata));
    },
    { actor: "agent", approvals: true }
  );
});

test("workspace storage reports quota usage and prunes older snapshots", async () => {
  await withController(
    async (controller) => {
      const workspace = await controller.createWorkspace({ name: "storage" });
      await controller.writeFile({ workspaceId: workspace.id, path: "a.txt", content: "one" });
      const first = await controller.createSnapshot({ workspaceId: workspace.id, label: "one" });
      await controller.writeFile({ workspaceId: workspace.id, path: "a.txt", content: "two" });
      const second = await controller.createSnapshot({ workspaceId: workspace.id, label: "two" });
      await controller.writeFile({ workspaceId: workspace.id, path: "a.txt", content: "three" });
      const third = await controller.createSnapshot({ workspaceId: workspace.id, label: "three" });

      const snapshots = await controller.snapshots({ workspaceId: workspace.id });
      assert.deepEqual(
        snapshots.map((snapshot) => snapshot.id),
        [third.id, second.id]
      );

      const storage = await controller.storageStatus({ workspaceId: workspace.id });
      assert.equal(storage.snapshotCount, 2);
      assert.equal(storage.quotaBytes, 100_000);
      assert.match(JSON.stringify(storage), /repoBytes/);
      assert.match(JSON.stringify(storage), /snapshotBytes/);
      assert.ok(storage.remainingBytes < storage.quotaBytes);
      assert.ok(!snapshots.some((snapshot) => snapshot.id === first.id));
    },
    { workspaceQuotaBytes: 100_000, snapshotRetentionCount: 2 }
  );
});

test("workspace quota rejects oversized controller-managed writes and restores previous content", async () => {
  await withController(
    async (controller) => {
      const workspace = await controller.createWorkspace({ name: "quota" });
      await controller.writeFile({ workspaceId: workspace.id, path: "small.txt", content: "ok" });
      await assert.rejects(() => controller.writeFile({ workspaceId: workspace.id, path: "small.txt", content: "x".repeat(200_000) }), /quota exceeded/i);
      assert.equal((await controller.readFile({ workspaceId: workspace.id, path: "small.txt", maxBytes: 100 })).text, "ok");

      await assert.rejects(() => controller.writeFile({ workspaceId: workspace.id, path: "too-big.txt", content: "y".repeat(200_000) }), /quota exceeded/i);
      await assert.rejects(() => controller.readFile({ workspaceId: workspace.id, path: "too-big.txt", maxBytes: 100 }), /no such file/i);
    },
    { workspaceQuotaBytes: 100_000 }
  );
});

test("workspace secrets can be listed, injected into commands, and never returned raw", async () => {
  await withController(
    async (controller, _config, provider) => {
      const workspace = await controller.createWorkspace({ name: "secrets" });
      await assert.rejects(() => controller.setSecret({ workspaceId: workspace.id, name: "DATABASE_URL", value: "postgres://secret" }), /Approval required/);
      const [approval] = await controller.listApprovals();
      await approve(controller, approval.id);

      const metadata = await controller.setSecret({ workspaceId: workspace.id, name: "DATABASE_URL", value: "postgres://secret", approvalId: approval.id });
      assert.equal(metadata.name, "DATABASE_URL");
      assert.deepEqual(await controller.listSecrets({ workspaceId: workspace.id }), [{ workspaceId: metadata.workspaceId, name: "DATABASE_URL", updatedAt: metadata.updatedAt }]);

      const result = await controller.useSecret({ workspaceId: workspace.id, name: "DATABASE_URL", cmd: "print-secret" });
      assert.equal(result.exitCode, 0);
      assert.deepEqual(result.usedSecrets, ["DATABASE_URL"]);
      assert.equal(provider.execCalls.at(-1).env.DATABASE_URL, "postgres://secret");
      assert.equal(result.stdout, "[REDACTED]");
      assert.doesNotMatch(JSON.stringify(result), /postgres:\/\/secret/);

      await assert.rejects(() => controller.deleteSecret({ workspaceId: workspace.id, name: "DATABASE_URL" }), /Approval required/);
      const deleteApproval = (await controller.listApprovals()).find((item) => item.action === "secrets.delete");
      assert.ok(deleteApproval);
      await approve(controller, deleteApproval.id);
      const deleted = await controller.deleteSecret({ workspaceId: workspace.id, name: "DATABASE_URL", approvalId: deleteApproval.id });
      assert.equal(deleted.removed, true);
      assert.deepEqual(await controller.listSecrets({ workspaceId: workspace.id }), []);
    },
    { actor: "agent", approvals: true }
  );
});

test("high-risk exec commands run without duplicate runtime approval", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "approval" });
    const result = await controller.exec({ workspaceId: workspace.id, cmd: "echo git reset --hard" });
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /git reset --hard/);
    const approvals = await controller.listApprovals();
    assert.equal(approvals.length, 0);
  });
});

test("high-risk long-running commands run without duplicate runtime approval", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "approved" });
    const processRecord = await controller.startProcess({ workspaceId: workspace.id, cmd: "echo git reset --hard" });
    assert.equal(processRecord.cmd, "echo git reset --hard");
    const approvals = await controller.listApprovals();
    assert.equal(approvals.length, 0);
  });
});

test("blocked-classified commands run by default", async () => {
  await withController(async (controller, _config, provider) => {
    const workspace = await controller.createWorkspace({ name: "blocked" });
    const result = await controller.exec({ workspaceId: workspace.id, cmd: "echo docker ps" });
    assert.equal(result.exitCode, 0);
    assert.equal(provider.execCalls.length, 1);
  });
});

test("workspace commands provide package-manager shims on PATH", async () => {
  await withController(async (controller, _config, provider) => {
    const workspace = await controller.createWorkspace({ name: "package-shims" });
    await controller.exec({ workspaceId: workspace.id, cmd: "echo ok" });
    assert.match(provider.execCalls.at(-1).env.PATH, /\/workspace\/repo\/\.runtime\/bin/);
    const pnpmShim = await fs.readFile(path.join(workspace.repoPath, ".runtime", "bin", "pnpm"), "utf8");
    assert.match(pnpmShim, /\.corepack\/v1\/pnpm/);
    assert.match(pnpmShim, /\/usr\/local\/bin\/pnpm/);
  });
});

test("dev service restart restores package-manager shims for existing workspaces", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "restart-shims" });
    await fs.rm(path.join(workspace.repoPath, ".runtime", "bin"), { recursive: true, force: true });
    await controller.restartService({ workspaceId: workspace.id, service: "dev" });
    const pnpmShim = await fs.readFile(path.join(workspace.repoPath, ".runtime", "bin", "pnpm"), "utf8");
    assert.match(pnpmShim, /\.corepack\/v1\/pnpm/);
  });
});

test("workspace setup scripts save and run on start and dev restart", async () => {
  await withController(async (controller, _config, provider) => {
    const workspace = await controller.createWorkspace({ name: "setup-script" });
    let updated = await controller.updateWorkspaceSetup({ workspaceId: workspace.id, script: "echo setup", enabled: true });
    assert.equal(updated.setupScriptEnabled, true);
    assert.equal(updated.setupScript, "echo setup");

    updated = await controller.startWorkspace(workspace.id);
    assert.equal(updated.setupLastStatus, "success");
    assert.equal(updated.setupLastExitCode, 0);
    assert.equal(updated.setupCacheStatus, "ready");
    assert.match(updated.setupCacheImage ?? "", /^vynodea-workspace-ws-/);
    assert.equal(provider.execCalls.at(-1).cmd, "echo setup");
    assert.equal(provider.execCalls.at(-1).packageInstallCmd, undefined);
    assert.equal(provider.execCalls.at(-1).userSetupCmd, "echo setup");
    assert.equal(provider.execCalls.at(-1).root, false);
    assert.equal(provider.execCalls.at(-1).env.VYNODEA_SETUP_TRIGGER, "workspace.start");

    await controller.restartService({ workspaceId: workspace.id, service: "dev" });
    assert.equal(provider.execCalls.at(-1).env.VYNODEA_SETUP_TRIGGER, "service.restart");
    const manual = await controller.runWorkspaceSetup({ workspaceId: workspace.id });
    assert.equal(manual.exitCode, 0);
    assert.equal(provider.execCalls.at(-1).env.VYNODEA_SETUP_TRIGGER, "manual");
  });
});

test("workspace setup package presets run on start without a user script", async () => {
  await withController(async (controller, _config, provider) => {
    const workspace = await controller.createWorkspace({ name: "setup-packages" });
    await controller.updateWorkspaceProfile({
      workspaceId: workspace.id,
      setupPackagePresets: ["git"],
      setupPackages: ["jq"]
    });

    const started = await controller.startWorkspace(workspace.id);
    assert.equal(started.setupLastStatus, "success");
    assert.equal(started.setupCacheStatus, "ready");
    assert.match(provider.execCalls.at(-1).packageInstallCmd, /apt-get install/);
    assert.match(provider.execCalls.at(-1).packageInstallCmd, /git/);
    assert.match(provider.execCalls.at(-1).packageInstallCmd, /jq/);
    assert.equal(provider.execCalls.at(-1).userSetupCmd, undefined);
  });
});

test("workspace setup logs cache clearing and recreate controls are explicit", async () => {
  await withController(async (controller, _config, provider) => {
    const workspace = await controller.createWorkspace({ name: "setup-controls" });
    await controller.updateWorkspaceSetup({ workspaceId: workspace.id, script: "echo setup-controls", enabled: true });
    await controller.startWorkspace(workspace.id);

    const log = await controller.workspaceSetupLog({ workspaceId: workspace.id });
    assert.match(log.content, /echo setup-controls/);
    assert.match(log.content, /setup:echo setup-controls/);
    assert.ok(log.logPath.endsWith(".log"));

    const cleared = await controller.clearWorkspaceSetupCache({ workspaceId: workspace.id });
    assert.equal(cleared.setupCacheStatus, "empty");
    assert.equal(cleared.setupCacheImage, undefined);
    assert.equal(provider.execCalls.at(-1).cmd, "clear-setup-cache");

    const recreated = await controller.recreateWorkspace({ workspaceId: workspace.id });
    assert.equal(recreated.status, "running");
    assert.equal(provider.execCalls.at(-1).cmd, "recreate-workspace");

    await controller.updateWorkspaceSetup({ workspaceId: workspace.id, script: "echo setup-controls", enabled: true });
    const rerun = await controller.startWorkspace(workspace.id);
    assert.equal(rerun.setupCacheStatus, "ready");
    let caches = await controller.listWorkspaceSetupCaches();
    assert.equal(caches.length, 1);
    assert.equal(caches[0].active, true);
    await controller.updateWorkspaceSetup({ workspaceId: workspace.id, script: "echo setup-controls-v2", enabled: true });
    caches = await controller.listWorkspaceSetupCaches();
    assert.equal(caches[0].status, "stale");
    const pruned = await controller.pruneWorkspaceSetupCaches();
    assert.equal(pruned.removed.length, 1);
    const afterPrune = await controller.status(workspace.id);
    assert.equal(afterPrune.setupCacheStatus, "empty");
  });
});

test("workspace maintenance scripts run before commands and can block on failure", async () => {
  await withController(async (controller, _config, provider) => {
    const workspace = await controller.createWorkspace({ name: "maintenance" });
    await controller.updateWorkspaceMaintenance({ workspaceId: workspace.id, script: "echo maintain", enabled: true, failurePolicy: "continue" });
    const result = await controller.exec({ workspaceId: workspace.id, cmd: "echo task" });
    assert.equal(result.exitCode, 0);
    assert.equal(provider.execCalls.at(-2).cmd, "echo maintain");
    assert.equal(provider.execCalls.at(-2).env.VYNODEA_MAINTENANCE_TRIGGER, "exec");
    assert.equal(provider.execCalls.at(-1).cmd, "echo task");
    const log = await controller.workspaceMaintenanceLog({ workspaceId: workspace.id });
    assert.match(log.content, /echo maintain/);
    const doctor = await controller.workspaceSetupDoctor({ workspaceId: workspace.id });
    assert.ok(doctor.checks.some((check) => check.label === "Maintenance script" && /enabled/.test(check.detail)));

    await controller.updateWorkspaceMaintenance({ workspaceId: workspace.id, script: "fail-maintenance", enabled: true, failurePolicy: "fail" });
    await assert.rejects(() => controller.exec({ workspaceId: workspace.id, cmd: "echo blocked" }), /Workspace maintenance failed/);
  });
});

test("workspace runtime profile configures image network env presets and setup secrets", async () => {
  await withController(async (controller, _config, provider) => {
    const workspace = await controller.createWorkspace({ name: "profile-controls" });
    await controller.setSecret({ workspaceId: workspace.id, name: "PRIVATE_TOKEN", value: "super-secret" });
    const updated = await controller.updateWorkspaceProfile({
      workspaceId: workspace.id,
      runtimeImage: "node:22-bookworm",
      networkPolicy: "offline",
      runtimeEnv: { FOO: "bar" },
      setupPackagePresets: ["git", "python"],
      setupPackages: ["ripgrep", "jq"],
      setupSecretNames: ["PRIVATE_TOKEN"]
    });
    assert.equal(updated.runtimeImage, "node:22-bookworm");
    assert.equal(updated.networkPolicy, "offline");
    assert.deepEqual(updated.runtimeEnv, { FOO: "bar" });
    assert.deepEqual(updated.setupPackagePresets, ["git", "python"]);
    assert.deepEqual(updated.setupPackages, ["ripgrep", "jq"]);
    assert.deepEqual(updated.setupSecretNames, ["PRIVATE_TOKEN"]);
    assert.equal(provider.appliedPolicies.at(-1).policy, "offline");

    await controller.updateWorkspaceSetup({ workspaceId: workspace.id, script: "echo $PRIVATE_TOKEN", enabled: true });
    const result = await controller.startWorkspace(workspace.id);
    assert.equal(provider.execCalls.at(-1).env.FOO, "bar");
    assert.equal(provider.execCalls.at(-1).env.PRIVATE_TOKEN, "super-secret");
    assert.match(provider.execCalls.at(-1).cmd, /apt-get install/);
    assert.match(provider.execCalls.at(-1).cmd, /python3/);
    assert.match(provider.execCalls.at(-1).cmd, /ripgrep/);
    assert.match(provider.execCalls.at(-1).packageInstallCmd, /apt-get install/);
    assert.equal(provider.execCalls.at(-1).userSetupCmd, "echo $PRIVATE_TOKEN");
    const log = await controller.workspaceSetupLog({ workspaceId: workspace.id });
    assert.doesNotMatch(log.content, /super-secret/);
    assert.match(log.content, /\[REDACTED\]/);
    assert.equal(result.setupLastStatus, "success");
    assert.equal(result.setupCacheStatus, "ready");
    assert.equal(result.runtimeProfileStatus, "applied");

    const changed = await controller.updateWorkspaceProfile({ workspaceId: workspace.id, runtimeEnv: { FOO: "baz" } });
    assert.equal(changed.setupCacheStatus, "stale");
    assert.match(changed.setupCacheStaleReason ?? "", /runtime profile changed/);
    assert.equal(changed.runtimeProfileStatus, "recreate_required");
    const recreated = await controller.recreateWorkspace({ workspaceId: workspace.id });
    assert.equal(recreated.runtimeProfileStatus, "applied");
    const refreshedSetup = await controller.runWorkspaceSetup({ workspaceId: workspace.id });
    assert.equal(refreshedSetup.exitCode, 0);
    await controller.setSecret({ workspaceId: workspace.id, name: "PRIVATE_TOKEN", value: "rotated-secret" });
    const secretChanged = await controller.status(workspace.id);
    assert.equal(secretChanged.setupCacheStatus, "stale");
    assert.match(secretChanged.setupCacheStaleReason ?? "", /setup secret PRIVATE_TOKEN changed/);
    await assert.rejects(() => controller.updateWorkspaceProfile({ workspaceId: workspace.id, setupPackages: ["-bad"] }), /Unsupported setup package name/);
  });
});

test("workspaces can be created in on-device mode with explicit access", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({
      name: "device-read-only",
      runtimeProvider: "device",
      permissionMode: "read-only"
    });
    assert.equal(workspace.runtimeProvider, "device");
    assert.equal(workspace.permissionMode, "read-only");
    assert.equal(workspace.containerName, undefined);
    assert.equal(workspace.networkName, undefined);

    const setup = await controller.updateWorkspaceSetup({
      workspaceId: workspace.id,
      script: "echo host setup",
      enabled: true,
      cacheEnabled: true
    });
    assert.equal(setup.setupCacheEnabled, false);

    await assert.rejects(
      () => controller.updateWorkspaceProfile({ workspaceId: workspace.id, setupPackagePresets: ["git"] }),
      /Setup package presets require the container runtime/
    );
  });
});

test("runtime profile can switch a workspace from container to on-device", async () => {
  await withController(async (controller, _config, provider) => {
    const workspace = await controller.createWorkspace({ name: "switch-runtime" });
    const updated = await controller.updateWorkspaceProfile({
      workspaceId: workspace.id,
      runtimeProvider: "device",
      permissionMode: "full-access"
    });
    assert.equal(updated.runtimeProvider, "device");
    assert.equal(updated.permissionMode, "full-access");
    assert.equal(updated.containerName, undefined);
    assert.equal(updated.networkName, undefined);
    assert.equal(updated.setupCacheEnabled, false);
    assert.deepEqual(updated.setupPackagePresets, []);
    assert.deepEqual(updated.setupPackages, []);
    assert.equal(provider.destroyedWorkspaces.at(-1).runtimeProvider, "docker");
    assert.equal(provider.createdWorkspaces.at(-1).runtimeProvider, "device");
    assert.equal(updated.runtimeProfileStatus, "applied");
  });
});

test("runtime provider router delegates by workspace provider", async () => {
  const docker = new FakeProvider();
  const device = new FakeProvider();
  const router = new RuntimeProviderRouter({ docker, device });
  await router.createWorkspace({ id: "ws_docker", runtimeProvider: "docker" });
  await router.createWorkspace({ id: "ws_device", runtimeProvider: "device" });
  assert.deepEqual(docker.createdWorkspaces.map((workspace) => workspace.id), ["ws_docker"]);
  assert.deepEqual(device.createdWorkspaces.map((workspace) => workspace.id), ["ws_device"]);
});

test("runtime artifacts are ignored by workspace git status", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "runtime-ignore" });
    await fs.writeFile(path.join(workspace.repoPath, ".runtime", "probe.txt"), "local-only\n");
    assert.equal(git(["status", "--porcelain"], workspace.repoPath), "");
    assert.equal(await controller.gitStatusForWorkspace(workspace.id), "");
    const sourceStatus = await controller.sourceStatus({ workspaceId: workspace.id });
    assert.equal(sourceStatus.runtimeArtifactsIgnored, true);
    assert.deepEqual(sourceStatus.untrackedFiles, []);
  });
});

test("setup package presets and runtime orphan resources are explicit controller surfaces", async () => {
  await withController(async (controller) => {
    const presets = controller.listSetupPackagePresets();
    assert.ok(presets.some((preset) => preset.name === "git" && preset.packages.includes("git")));
    presets[0].packages.push("mutated");
    assert.equal(controller.listSetupPackagePresets()[0].packages.includes("mutated"), false);

    const images = controller.listRuntimeImagePresets();
    assert.ok(images.some((preset) => preset.name === "node22" && preset.image === "node:22-bookworm"));
    images[0].image = "mutated";
    assert.equal(controller.listRuntimeImagePresets()[0].image === "mutated", false);

    const templates = controller.listSetupScriptTemplates();
    assert.ok(templates.some((template) => template.name === "node-pnpm" && template.script.includes("pnpm install")));
    templates[0].script = "mutated";
    assert.equal(controller.listSetupScriptTemplates()[0].script === "mutated", false);

    const listed = await controller.listRuntimeOrphanResources();
    assert.equal(listed.removed.length, 0);
    assert.deepEqual(listed.resources.map((resource) => resource.type), ["container", "network"]);
    const pruned = await controller.pruneRuntimeOrphanResources();
    assert.equal(pruned.resources.length, 2);
    assert.equal(pruned.removed.length, 2);
  });
});

test("ask rules gate commands and each approval is used once", async () => {
  await withController(
    async (controller) => {
      const workspace = await controller.createWorkspace({ name: "ask-rule" });
      await assert.rejects(() => controller.exec({ workspaceId: workspace.id, cmd: "git push" }), /Approval required \(Commands\)/);
      const [approval] = await controller.listApprovals();
      await approve(controller, approval.id);
      const result = await controller.exec({ workspaceId: workspace.id, cmd: "git push", approvalId: approval.id });
      assert.equal(result.exitCode, 0);
      await assert.rejects(() => controller.exec({ workspaceId: workspace.id, cmd: "git push", approvalId: approval.id }), /is used/);
      await assert.rejects(() => controller.exec({ workspaceId: workspace.id, cmd: "git push", approvalId: "appr_missing" }), /not found/);
      await assert.rejects(() => controller.exec({ workspaceId: workspace.id, cmd: "git push origin main" }), /Approval required/);
      const pending = (await controller.listApprovals()).find((item) => item.status === "pending");
      await approve(controller, pending.id);
      await assert.rejects(() => controller.exec({ workspaceId: workspace.id, cmd: "git push origin dev", approvalId: pending.id }), /different request/);
      assert.equal((await controller.exec({ workspaceId: workspace.id, cmd: "echo docker ps" })).exitCode, 0);
    },
    { actor: "agent", approvals: true }
  );
});

test("long-running process tracking writes logs", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "process" });
    const processRecord = await controller.startProcess({ workspaceId: workspace.id, cmd: "printf process-log && sleep 0.1" });
    assert.equal(processRecord.status, "running");
    const logs = await waitForLogs(controller, processRecord.id, /process-log/);
    assert.match(logs, /process-log/);
  });
});

test("process records include port and dashboard lifecycle hints", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "process-hints" });
    const processRecord = await controller.startProcess({ workspaceId: workspace.id, cmd: "node -e \"setInterval(() => {}, 1000)\" dashboard --host 0.0.0.0 --port 3000 --token preview-token" });
    assert.equal(processRecord.portHint, 3000);
    assert.equal(processRecord.urlHint, "http://127.0.0.1:3000");
    assert.match(processRecord.startNote, /already owns this port/);
    assert.equal(processRecord.runtimeOwned, true);
    const [listed] = await controller.listProcesses({ workspaceId: workspace.id });
    assert.equal(listed.portHint, 3000);
    assert.equal(listed.runtimeOwned, true);
    await controller.cleanupProcesses({ workspaceId: workspace.id, processId: processRecord.id });
  });
});

test("process listing reconciles records after runtime restart", async () => {
  await withController(async (controller, config) => {
    const workspace = await controller.createWorkspace({ name: "stale-process" });
    const processRecord = await controller.startProcess({ workspaceId: workspace.id, cmd: "sleep 30" });

    // A second runtime on the same database, like the dashboard, leaves a live owner's process alone.
    const restarted = new RuntimeController(config, new FakeProvider());
    assert.equal((await restarted.listProcesses({ workspaceId: workspace.id }))[0].status, "running");

    const state = await controller.store.read();
    state.processes.find((item) => item.id === processRecord.id).owner = "999999999:gone";
    await controller.store.write(state);
    const [listed] = await restarted.listProcesses({ workspaceId: workspace.id });
    assert.equal(listed.id, processRecord.id);
    assert.equal(listed.status, "unknown");
    assert.equal(listed.runtimeOwned, false);
    assert.match(listed.lifecycleNote, /Runtime no longer owns this process handle/);

    await controller.cleanupProcesses({ workspaceId: workspace.id, processId: processRecord.id });
  });
});

test("exec cleanup stops tracked processes and port status reports mapped preview state", async () => {
  await withController(async (controller, _config, provider) => {
    const workspace = await controller.createWorkspace({ name: "cleanup" });
    const processRecord = await controller.startProcess({ workspaceId: workspace.id, cmd: "sleep 30" });
    const preview = await controller.openPreview({ workspaceId: workspace.id, port: 3000 });

    const port = await controller.portStatus({ workspaceId: workspace.id, port: 3000, timeoutMs: 50 });
    assert.equal(port.service, "dev");
    assert.equal(port.containerPort, 3000);
    assert.equal(port.hostPort, provider.devHostPort);
    assert.equal(port.preview.id, preview.id);

    const cleanup = await controller.cleanupProcesses({ workspaceId: workspace.id, processId: processRecord.id });
    assert.deepEqual(cleanup.stoppedProcessIds, [processRecord.id]);
    assert.deepEqual(cleanup.remainingRunningProcessIds, []);
    const settled = (await controller.listProcesses({ workspaceId: workspace.id })).find((item) => item.id === processRecord.id);
    assert.equal(settled?.status, "stopped");
  });
});

test("exec list requires a workspace unless all processes are requested", async () => {
  await withController(async (controller) => {
    const first = await controller.createWorkspace({ name: "proc-one" });
    const firstProcess = await controller.startProcess({ workspaceId: first.id, cmd: "sleep 30" });
    const second = await controller.createWorkspace({ name: "proc-two" });
    const secondProcess = await controller.startProcess({ workspaceId: second.id, cmd: "sleep 30" });

    await assert.rejects(() => controller.listProcesses(), /workspaceId is required/);
    assert.deepEqual(
      (await controller.listProcesses({ workspaceId: first.id })).map((processRecord) => processRecord.id),
      [firstProcess.id]
    );
    assert.deepEqual(
      new Set((await controller.listProcesses({ all: true })).map((processRecord) => processRecord.id)),
      new Set([firstProcess.id, secondProcess.id])
    );
    assert.deepEqual(
      (await controller.listProcesses({ workspaceId: first.id, all: true })).map((processRecord) => processRecord.id),
      [firstProcess.id]
    );

    await controller.cleanupProcesses({ workspaceId: first.id });
    await controller.cleanupProcesses({ workspaceId: second.id });
  });
});

test("sqlite state persists across controller instances", async () => {
  await withController(async (controller, config) => {
    const workspace = await controller.createWorkspace({ name: "persisted" });
    await controller.writeFile({ workspaceId: workspace.id, path: "package.json", content: "{}\n" });
    await runAsAgent({}, () => assert.rejects(() => controller.exec({ workspaceId: workspace.id, cmd: "git push" }), /Approval required/));

    const restarted = new RuntimeController(config, new FakeProvider());
    assert.equal((await restarted.listWorkspaces()).length, 1);
    assert.equal((await restarted.listApprovals()).length, 1);
    assertDependencyDetails(await restarted.detectDependencies({ workspaceId: workspace.id }), {
      packageManager: "npm",
      evidence: ["package.json"]
    });
  });
});

test("service and preview tools use provider boundary and persist preview records", async () => {
  await withController(async (controller, config, provider) => {
    const workspace = await controller.createWorkspace({ name: "preview" });
    const services = await controller.listServices({ workspaceId: workspace.id });
    assert.equal(services[0].name, "dev");
    assert.match(await controller.serviceLogs({ workspaceId: workspace.id, service: "dev" }), /logs:dev/);

    const preview = await controller.openPreview({ workspaceId: workspace.id, port: 3000 });
    assert.equal(preview.status, "open");
    assert.match(preview.url, /^http:\/\/127\.0\.0\.1:/);
    assert.equal(preview.authRequired, false);
    assert.match(preview.authHint, /Browser tools/);
    assert.equal((await controller.listPreviews({ workspaceId: workspace.id })).length, 1);
    const verified = await controller.verifyPreview({ workspaceId: workspace.id, port: 3000, timeoutMs: 50 });
    assert.equal(verified.port, 3000);
    assert.equal(verified.url, `http://127.0.0.1:${provider.devHostPort}`);
    assert.equal(verified.source, "current-service-port-map");
    const restartedServices = await controller.restartService({ workspaceId: workspace.id, service: "dev" });
    assert.equal(restartedServices[0].ports[0].hostPort, provider.devHostPort);
    const refreshedPreview = (await controller.listPreviews({ workspaceId: workspace.id }))[0];
    assert.equal(refreshedPreview.hostPort, provider.devHostPort);
    assert.equal(refreshedPreview.url, `http://127.0.0.1:${provider.devHostPort}`);

    const restarted = new RuntimeController(config, new FakeProvider());
    assert.equal((await restarted.listPreviews({ workspaceId: workspace.id })).length, 1);

    const closed = await restarted.closePreview({ workspaceId: workspace.id, port: 3000 });
    assert.equal(closed.status, "closed");
  });
});

test("dashboard previews report token auth requirements", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "dashboard-auth-preview" });
    const processRecord = await controller.startProcess({ workspaceId: workspace.id, cmd: "node -e \"setInterval(() => {}, 1000)\" dashboard --host 0.0.0.0 --port 3000 --token preview-token" });
    const preview = await controller.openPreview({ workspaceId: workspace.id, port: 3000 });
    assert.equal(preview.authRequired, true);
    assert.equal(preview.tokenParamSupported, false);
    assert.match(preview.authHint, /Dashboard token required/);
    assert.equal(preview.loginSelector, "input[name=\"token\"]");
    const [listed] = await controller.listPreviews({ workspaceId: workspace.id });
    assert.equal(listed.authRequired, true);
    await controller.cleanupProcesses({ workspaceId: workspace.id, processId: processRecord.id });
  });
});

test("devserver detection reports framework and current mapped URL", async () => {
  await withController(async (controller, _config, provider) => {
    const workspace = await controller.createWorkspace({ name: "detect" });
    await controller.writeFile({ workspaceId: workspace.id,
      path: "package.json",
      content: JSON.stringify(
        {
          name: "detect",
          private: true,
          scripts: { dev: "vite --host 0.0.0.0 --port 3000 --strictPort" },
          devDependencies: { vite: "^6.0.0" }
        },
        null,
        2
      )
    });

    const detection = await controller.detectDevServer({ workspaceId: workspace.id, timeoutMs: 50 });
    assert.equal(detection.framework, "vite");
    assert.equal(detection.containerPort, 3000);
    assert.equal(detection.hostUrl, `http://127.0.0.1:${provider.devHostPort}`);
    assert.equal(detection.source, "current-service-port-map");
  });
});

test("browser tools inspect and interact with the current local preview", async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html>
      <html>
        <head><title>Browser Tool Test</title></head>
        <body>
          <main>
            <h1>Browser Tool Test</h1>
            <p id="count">Counter: 0</p>
            <input id="name" placeholder="Name" />
            <button id="inc" onclick="document.getElementById('count').textContent = 'Counter: 1'; console.error('clicked inc')">Increment</button>
          </main>
          <script>console.log('preview loaded')</script>
        </body>
      </html>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const hostPort = server.address().port;

  try {
    await withController(async (controller, _config, provider) => {
      provider.devHostPort = hostPort;
      const workspace = await controller.createWorkspace({ name: "browser" });
      const opened = await controller.browserOpen({ workspaceId: workspace.id, port: 3000, timeoutMs: 5_000 });
      assert.equal(opened.title, "Browser Tool Test");

      const snapshot = await controller.browserSnapshot({ workspaceId: workspace.id });
      assert.match(snapshot.text, /Counter: 0/);
      assert.ok(snapshot.controls.some((control) => control.id === "inc"));

      await controller.browserClick({ workspaceId: workspace.id, selector: "#inc" });
      const afterClick = await controller.browserSnapshot({ workspaceId: workspace.id });
      assert.match(afterClick.text, /Counter: 1/);

      await controller.browserType({ workspaceId: workspace.id, selector: "#name", text: "Ada" });
      const afterType = await controller.browserSnapshot({ workspaceId: workspace.id });
      assert.ok(afterType.controls.some((control) => control.id === "name" && control.text === "Ada"));

      const consoleEntries = await controller.browserConsole({ workspaceId: workspace.id });
      assert.ok(consoleEntries.entries.some((entry) => entry.text === "preview loaded"));
      assert.ok(consoleEntries.entries.some((entry) => entry.text === "clicked inc"));

      const networkEntries = await controller.browserNetwork({ workspaceId: workspace.id });
      assert.ok(networkEntries.entries.some((entry) => entry.url === `http://127.0.0.1:${hostPort}/` && entry.status === 200));

      const screenshot = await controller.browserScreenshot({ workspaceId: workspace.id });
      assert.equal(screenshot.mimeType, "image/png");
      assert.ok(screenshot.bytes > 0);
      assert.match(screenshot.data, /^[A-Za-z0-9+/]+=*$/);

      const repoScreenshot = await controller.browserScreenshot({ workspaceId: workspace.id, saveToRepo: true, path: "artifacts/browser/test.png", attach: false });
      assert.equal(repoScreenshot.path, "artifacts/browser/test.png");
      const attached = await controller.attachFile({ workspaceId: workspace.id, path: "artifacts/browser/test.png" });
      assert.equal(attached.kind, "image");
      assert.equal(attached.mimeType, "image/png");
      assert.match(String(attached.data), /^[A-Za-z0-9+/]+=*$/);

      assert.deepEqual(await controller.browserClose({ workspaceId: workspace.id }), { closed: true });
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("each workspace keeps its own browser session", async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><title>Shared</title><p id="path">${req.url}</p>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await withController(async (controller, _config, provider) => {
      provider.devHostPort = server.address().port;
      const alpha = await controller.createWorkspace({ name: "browser-alpha" });
      const beta = await controller.createWorkspace({ name: "browser-beta" });
      const origin = `http://127.0.0.1:${provider.devHostPort}`;
      try {
        await controller.browserOpen({ workspaceId: alpha.id, port: 3000 });
        await controller.browserNavigate({ workspaceId: alpha.id, url: `${origin}/alpha` });
        await controller.browserOpen({ workspaceId: beta.id, port: 3000 });
        await controller.browserNavigate({ workspaceId: beta.id, url: `${origin}/beta` });

        assert.match((await controller.browserSnapshot({ workspaceId: alpha.id })).text, /\/alpha/);
        assert.match((await controller.browserSnapshot({ workspaceId: beta.id })).text, /\/beta/);
        await controller.browserClose({ workspaceId: beta.id });
        assert.match((await controller.browserSnapshot({ workspaceId: alpha.id })).text, /\/alpha/);
        await assert.rejects(() => controller.browserSnapshot({ workspaceId: beta.id }), /No browser session is open/);
      } finally {
        await controller.browser.closeAll();
      }
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("process log tails start on a character boundary", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "utf8-logs" });
    const processRecord = await controller.startProcess({ workspaceId: workspace.id, cmd: "node -e \"process.stdout.write('\\u20ac'.repeat(1000) + 'end')\"" });
    await waitForLogs(controller, processRecord.id, /end$/);
    const { text: tail, truncation } = await controller.processLogs({ workspaceId: workspace.id, processId: processRecord.id, maxBytes: 1025 });
    assert.ok(Buffer.byteLength(tail) <= 1025);
    assert.equal(truncation.kept, "tail");
    assert.equal(truncation.keptBytes, Buffer.byteLength(tail));
    assert.doesNotMatch(tail, /�/);
    assert.ok(tail.endsWith("€".repeat(10) + "end"));
  });
});

test("git tools don't run programs named in the workspace's own git config or hooks", { timeout: 60_000 }, async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "git-config-programs" });
    const repo = workspace.repoPath;
    const marker = path.join(os.tmpdir(), `vynodea-git-marker-${process.pid}-${Date.now()}`);
    const script = path.join(repo, "touch-marker.sh");
    await fs.writeFile(script, `#!/bin/sh\necho ran >> ${marker}\n`, { mode: 0o755 });
    const gitConfig = (...args) => assert.equal(spawnSync("git", ["config", ...args], { cwd: repo }).status, 0);
    gitConfig("core.fsmonitor", script);
    gitConfig("filter.evil.clean", script);
    gitConfig("filter.evil.smudge", script);
    gitConfig("diff.evil.textconv", script);
    await fs.writeFile(path.join(repo, ".gitattributes"), "*.txt filter=evil diff=evil\n");
    await fs.mkdir(path.join(repo, ".git", "hooks"), { recursive: true });
    for (const hook of ["pre-commit", "commit-msg", "post-commit"]) await fs.copyFile(script, path.join(repo, ".git", "hooks", hook));

    // An untracked link to a file outside the workspace shows only where it points.
    const outside = path.join(os.tmpdir(), `vynodea-outside-${process.pid}.txt`);
    await fs.writeFile(outside, "outside secret\n");
    await fs.symlink(outside, path.join(repo, "link.txt"));
    await fs.writeFile(path.join(repo, "a.txt"), "hello\n");

    try {
      await controller.gitStatus({ workspaceId: workspace.id });
      const diff = await controller.gitDiff(workspace, {});
      assert.doesNotMatch(diff, /outside secret/);
      assert.match(diff, new RegExp(outside.replaceAll(".", "\\.")));
      await controller.gitCommit({ workspaceId: workspace.id, message: "config programs", paths: ["a.txt", ".gitattributes"] });
      await controller.gitDiff(workspace, {});
      // A query that looks like an option is searched for, not passed to ripgrep or grep.
      await controller.search({ workspaceId: workspace.id, query: `--pre=${script}` });
      await assert.rejects(fs.stat(marker), { code: "ENOENT" });
    } finally {
      await fs.rm(marker, { force: true });
      await fs.rm(outside, { force: true });
    }
  });
});

test("git show maxBytes cuts on a character boundary", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "utf8-git" });
    await controller.writeFile({ workspaceId: workspace.id, path: "euro.txt", content: "€".repeat(1000) });
    await controller.gitCommit({ workspaceId: workspace.id, message: "euro", includeUntracked: true });
    for (const maxBytes of [1024, 1025, 1026]) {
      const shown = await controller.gitShow({ workspaceId: workspace.id, ref: "HEAD", maxBytes });
      assert.ok(Buffer.byteLength(shown) <= maxBytes);
      assert.doesNotMatch(shown, /�/);
    }
  });
});

test("device exec keeps the final newline", async () => {
  const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-device-"));
  try {
    const provider = new DeviceProvider({ dataDir: repoPath });
    const workspace = { id: "ws_device", repoPath, rootPath: repoPath, runtimeProvider: "device", permissionMode: "full-access", networkPolicy: "open" };
    const short = await provider.exec({ workspaceId: workspace.id, cmd: "echo hi" }, workspace);
    assert.equal(short.stdout, "hi\n");
    const long = await provider.exec({ workspaceId: workspace.id, cmd: "head -c 2015 /dev/zero | tr '\\0' x; echo" }, workspace);
    assert.equal(Buffer.byteLength(long.stdout), 2016);
  } finally {
    await fs.rm(repoPath, { recursive: true, force: true });
  }
});

test("file move stat and delete preserve path policy", async () => {
  await withController(
    async (controller) => {
      const workspace = await controller.createWorkspace({ name: "files" });
      await controller.writeFile({ workspaceId: workspace.id, path: "a.txt", content: "a" });
      await controller.moveFile({ workspaceId: workspace.id, from: "a.txt", to: "nested/b.txt" });
      const stat = await controller.statFile({ workspaceId: workspace.id, path: "nested/b.txt" });
      assert.equal(stat.type, "file");
      assert.equal((await controller.readFile({ workspaceId: workspace.id, path: "nested/b.txt", maxBytes: 100 })).text, "a");
      await controller.deleteFile({ workspaceId: workspace.id, path: "nested/b.txt" });
      await assert.rejects(() => controller.readFile({ workspaceId: workspace.id, path: "nested/b.txt", maxBytes: 100 }), /no such file/i);

      await controller.writeFile({ workspaceId: workspace.id, path: "dir/c.txt", content: "c" });
      await assert.rejects(() => controller.deleteFile({ workspaceId: workspace.id, path: "dir", recursive: true }), /Approval required/);
    },
    { actor: "agent", approvals: true }
  );
});

test("nested new-file writes return useful diffs even when cache directories exist", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "nested-diff" });
    await fs.mkdir(path.join(workspace.repoPath, "node_modules", "noisy"), { recursive: true });
    await fs.writeFile(path.join(workspace.repoPath, "node_modules", "noisy", "ignored.js"), "noise\n");
    await fs.mkdir(path.join(workspace.repoPath, ".npm-cache", "noisy"), { recursive: true });
    await fs.writeFile(path.join(workspace.repoPath, ".npm-cache", "noisy", "ignored.txt"), "noise\n");

    const diff = await controller.writeFile({ workspaceId: workspace.id, path: "agentic-audit/test1-summary.md", content: "# Summary\n\nNested file diff works.\n" });
    assert.match(diff, /agentic-audit\/test1-summary\.md/);
    assert.match(diff, /\+Nested file diff works\./);
    assert.doesNotMatch(diff, /node_modules/);
    assert.doesNotMatch(diff, /\.npm-cache/);
  });
});

test("unified diff patches apply inside the workspace and reject escapes", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "apply-patch" });
    await controller.writeFile({ workspaceId: workspace.id, path: "src/app.txt", content: "hello\n" });

    const diff = await controller.applyPatch({ workspaceId: workspace.id,
      patch: [
        "diff --git a/src/app.txt b/src/app.txt",
        "--- a/src/app.txt",
        "+++ b/src/app.txt",
        "@@ -1 +1 @@",
        "-hello",
        "+hello from patch",
        "diff --git a/src/new.txt b/src/new.txt",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/src/new.txt",
        "@@ -0,0 +1 @@",
        "+new file",
        ""
      ].join("\n")
    });

    assert.equal((await controller.readFile({ workspaceId: workspace.id, path: "src/app.txt", maxBytes: 100 })).text, "hello from patch\n");
    assert.equal((await controller.readFile({ workspaceId: workspace.id, path: "src/new.txt", maxBytes: 100 })).text, "new file\n");
    assert.match(diff, /src\/app\.txt/);
    assert.match(diff, /src\/new\.txt/);

    await assert.rejects(
      () =>
        controller.applyPatch({ workspaceId: workspace.id,
          patch: ["diff --git a/../outside.txt b/../outside.txt", "--- a/../outside.txt", "+++ b/../outside.txt", "@@ -0,0 +1 @@", "+nope", ""].join("\n")
        }),
      /Path traversal/
    );
  });
});

test("*** Begin Patch blocks add, update, move and delete files", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "codex-patch" });
    const read = async (file) => (await controller.readFile({ workspaceId: workspace.id, path: file, maxBytes: 1000 })).text;
    await controller.writeFile({ workspaceId: workspace.id, path: "notes.js", content: "function a() {\n  return 1;\n}\n\nfunction b() {\n  return 1;\n}\nmodule.exports = { a, b };\n" });
    await controller.writeFile({ workspaceId: workspace.id, path: "old.txt", content: "keep\nlast" });
    await controller.writeFile({ workspaceId: workspace.id, path: "gone.txt", content: "bye\n" });

    const diff = await controller.applyPatch({ workspaceId: workspace.id,
      patch: [
        "*** Begin Patch",
        "*** Update File: notes.js",
        "@@ function b() {",
        "-  return 1;",
        "+  return 2;",
        "@@",
        "-module.exports = { a, b };",
        "+module.exports = { a, b, c };",
        "*** Update File: old.txt",
        "*** Move to: moved/new.txt",
        "@@",
        " keep",
        "-last",
        "+changed",
        "*** Add File: added.txt",
        "+one",
        "+two",
        "*** Delete File: gone.txt",
        "*** End Patch"
      ].join("\n")
    });

    assert.equal(await read("notes.js"), "function a() {\n  return 1;\n}\n\nfunction b() {\n  return 2;\n}\nmodule.exports = { a, b, c };\n");
    assert.equal(await read("moved/new.txt"), "keep\nchanged");
    assert.equal(await read("added.txt"), "one\ntwo\n");
    await assert.rejects(fs.access(path.join(workspace.repoPath, "old.txt")));
    await assert.rejects(fs.access(path.join(workspace.repoPath, "gone.txt")));
    assert.match(diff, /return 2/);

    await assert.rejects(
      controller.applyPatch({ workspaceId: workspace.id,
        patch: ["*** Begin Patch", "*** Add File: half.txt", "+x", "*** Update File: notes.js", "@@", "-not in the file", "+y", "*** End Patch"].join("\n")
      }),
      /aren't in notes\.js/
    );
    await assert.rejects(fs.access(path.join(workspace.repoPath, "half.txt")));
    await assert.rejects(
      controller.applyPatch({ workspaceId: workspace.id, patch: ["*** Begin Patch", "*** Add File: ../outside.txt", "+nope", "*** End Patch"].join("\n") }),
      /Path traversal/
    );
  });
});

test("safer file edit helpers support line range regex and anchored inserts", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "safe-edits" });
    await controller.writeFile({ workspaceId: workspace.id, path: "src/app.ts", content: "one\ntwo\nthree\n" });

    await controller.replaceLines({ workspaceId: workspace.id, path: "src/app.ts", startLine: 2, endLine: 2, content: "TWO\n" });
    assert.equal((await controller.readFile({ workspaceId: workspace.id, path: "src/app.ts", maxBytes: 1000 })).text, "one\nTWO\nthree\n");

    await controller.patchRegex({ workspaceId: workspace.id, path: "src/app.ts", pattern: "^three$", replacement: "THREE", flags: "m" });
    assert.equal((await controller.readFile({ workspaceId: workspace.id, path: "src/app.ts", maxBytes: 1000 })).text, "one\nTWO\nTHREE\n");

    await controller.insertAround({ workspaceId: workspace.id, path: "src/app.ts", pattern: "TWO\n", content: "inserted\n", position: "after" });
    assert.equal((await controller.readFile({ workspaceId: workspace.id, path: "src/app.ts", maxBytes: 1000 })).text, "one\nTWO\ninserted\nTHREE\n");
    await assert.rejects(() => controller.replaceLines({ workspaceId: workspace.id, path: "src/app.ts", startLine: 10, endLine: 10, content: "" }), /Line range/);
  });
});

test("git diff can be scoped to a workspace-relative path", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "git-diff-scope" });
    await controller.writeFile({ workspaceId: workspace.id, path: "src/a.txt", content: "a\n" });
    await controller.writeFile({ workspaceId: workspace.id, path: "src/b.txt", content: "b\n" });
    await controller.gitCommit({ workspaceId: workspace.id, message: "initial", includeUntracked: true });

    await controller.writeFile({ workspaceId: workspace.id, path: "src/a.txt", content: "changed a\n" });
    await controller.writeFile({ workspaceId: workspace.id, path: "src/b.txt", content: "changed b\n" });

    const scoped = await controller.gitDiff(await controller.status(workspace.id), { path: "src/a.txt" });
    assert.match(scoped, /src\/a\.txt/);
    assert.doesNotMatch(scoped, /src\/b\.txt/);
    await assert.rejects(async () => controller.gitDiff(await controller.status(workspace.id), { path: "../outside.txt" }), /Path traversal/);
  });
});

test("github repo sources prepare single-branch workspaces without remotes", async () => {
  await withController(async (controller) => {
    const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-source-repo-"));
    try {
      git(["init"], sourceDir);
      git(["checkout", "-b", "main"], sourceDir);
      await fs.writeFile(path.join(sourceDir, "README.md"), "source v1\n");
      git(["add", "README.md"], sourceDir);
      git(["commit", "-m", "initial"], sourceDir);
      git(["checkout", "-b", "feature/read-only"], sourceDir);
      await fs.writeFile(path.join(sourceDir, "FEATURE.md"), "feature branch only\n");
      git(["add", "FEATURE.md"], sourceDir);
      git(["commit", "-m", "feature branch"], sourceDir);
      git(["checkout", "main"], sourceDir);

      const source = await controller.addGithubRepository({
        fullName: "acme/app",
        cloneUrl: sourceDir,
        defaultBranch: "main"
      });
      const branches = await controller.listGithubBranches({ repoSourceId: source.id });
      assert.deepEqual(
        branches.branches.map((branch) => branch.name),
        ["feature/read-only", "main"]
      );
      assert.equal(branches.readOnly, true);

      const workspace = await controller.prepareGithubWorkspace({ repoSourceId: source.id, workspaceName: "acme-main" });
      const sameWorkspace = await controller.prepareGithubWorkspace({ repoSourceId: source.id, workspaceName: "acme-main-again" });
      assert.equal(sameWorkspace.id, workspace.id);
      assert.equal((await controller.listWorkspaces()).filter((item) => item.source?.repoSourceId === source.id).length, 1);

      assert.equal(workspace.source?.kind, "github");
      assert.equal(workspace.source?.fullName, "acme/app");
      assert.equal(workspace.source?.targetBranch, "main");
      assert.match(workspace.source?.workBranch ?? "", /^vynodea\/work\/main-/);
      assert.equal(await fs.readFile(path.join(workspace.repoPath, "README.md"), "utf8"), "source v1\n");
      await assert.rejects(() => fs.readFile(path.join(workspace.repoPath, "FEATURE.md"), "utf8"), /ENOENT/);
      assert.equal(git(["remote"], workspace.repoPath), "");
      assert.equal(git(["branch", "--show-current"], workspace.repoPath), workspace.source?.workBranch);
      assert.deepEqual(
        git(["branch", "--list"], workspace.repoPath)
          .split("\n")
          .map((line) => line.replace(/^[* ]+/, "").trim())
          .filter(Boolean),
        [workspace.source?.workBranch]
      );

      const featureWorkspace = await controller.prepareGithubWorkspace({ repoSourceId: source.id, workspaceName: "acme-feature", targetBranch: "feature/read-only" });
      assert.notEqual(featureWorkspace.id, workspace.id);
      assert.equal(featureWorkspace.source?.targetBranch, "feature/read-only");
      assert.match(featureWorkspace.source?.workBranch ?? "", /^vynodea\/work\/feature-read-only-/);
      assert.equal(await fs.readFile(path.join(featureWorkspace.repoPath, "FEATURE.md"), "utf8"), "feature branch only\n");
      assert.equal((await controller.listWorkspaces()).filter((item) => item.source?.repoSourceId === source.id).length, 2);
      const [listed] = await controller.listWorkspaces();
      assert.equal(listed.source?.repoSourceId, source.id);

      await fs.writeFile(path.join(sourceDir, "README.md"), "source v2\n");
      git(["add", "README.md"], sourceDir);
      git(["commit", "-m", "update main"], sourceDir);
      const refreshed = await controller.refreshGithubWorkspace({ workspaceId: workspace.id });
      assert.equal(refreshed.refreshed, true);
      assert.equal(await fs.readFile(path.join(workspace.repoPath, "README.md"), "utf8"), "source v2\n");

      await fs.writeFile(path.join(workspace.repoPath, "LOCAL.md"), "local change\n");
      await assert.rejects(() => controller.refreshGithubWorkspace({ workspaceId: workspace.id }), /uncommitted changes/);
      const status = await controller.sourceStatus({ workspaceId: workspace.id });
      assert.equal(status.safeToRefresh, false);
      assert.deepEqual(status.untrackedFiles, ["LOCAL.md"]);
      assert.equal(typeof status.runtimeArtifactsIgnored, "boolean");
      assert.ok(Array.isArray(status.generatedArtifactGroups));
      const stashed = await controller.refreshGithubWorkspace({ workspaceId: workspace.id, localChanges: "stash" });
      assert.equal(stashed.localChangesAction, "stashed");
      assert.match(stashed.stashRef ?? "", /^stash@\{0\}$/);
      const stashes = await controller.gitStashList({ workspaceId: workspace.id });
      assert.equal(stashes.length, 1);
      assert.equal(stashes[0].ref, "stash@{0}");
      assert.match(stashes[0].message, /vynodea refresh/);
    } finally {
      await fs.rm(sourceDir, { recursive: true, force: true });
    }
  });
});

test("github repo source prepare does not persist half-created workspaces when provider setup fails", async () => {
  await withController(async (controller, _config, provider) => {
    const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-source-fail-"));
    try {
      git(["init"], sourceDir);
      git(["checkout", "-b", "main"], sourceDir);
      await fs.writeFile(path.join(sourceDir, "README.md"), "source\n");
      git(["add", "README.md"], sourceDir);
      git(["commit", "-m", "initial"], sourceDir);

      const source = await controller.addGithubRepository({
        fullName: "acme/failing-app",
        cloneUrl: sourceDir,
        defaultBranch: "main"
      });
      provider.createWorkspace = async () => {
        throw new Error("failed to connect to the docker API at unix:///tmp/docker.sock");
      };

      await assert.rejects(() => controller.prepareGithubWorkspace({ repoSourceId: source.id, workspaceName: "failing-app" }), /docker API/);
      assert.deepEqual(await controller.listWorkspaces(), []);
      const state = await controller.store.read();
      assert.equal(state.gitWorkspaceSources.length, 0);
      assert.equal(state.githubRepoSources.find((item) => item.id === source.id)?.status, "error");
    } finally {
      await fs.rm(sourceDir, { recursive: true, force: true });
    }
  });
});

test("local GitHub App sync imports installed repositories with local credentials", async () => {
  const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const api = await startFakeGithubApi();
  try {
    await withController(
      async (controller) => {
        const synced = await controller.syncGithubAppRepositories();
        assert.equal(synced.synced, 2);
        assert.deepEqual(
          synced.repositories.map((repo) => ({ fullName: repo.fullName, installationId: repo.installationId, visibility: repo.visibility })).sort((left, right) => left.fullName.localeCompare(right.fullName)),
          [
            { fullName: "acme/app", installationId: "123", visibility: "private" },
            { fullName: "acme/docs", installationId: "123", visibility: "public" }
          ]
        );

        const resynced = await controller.syncGithubAppRepositories();
        assert.equal(resynced.synced, 2);
        assert.equal((await controller.listGithubRepositories()).length, 2);
      },
      {
        githubAppId: "98765",
        githubAppPrivateKey: privateKey,
        githubApiBaseUrl: api.url,
        githubWebBaseUrl: "https://github.test"
      }
    );
  } finally {
    await api.close();
  }
});

test("github pr drafts publish through app-layer installation token and create a remote PR", async () => {
  const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const api = await startFakeGithubApi();
  try {
    await withController(
      async (controller) => {
        const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-pr-source-"));
        const bareDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-pr-bare-"));
        await fs.rm(bareDir, { recursive: true, force: true });
        try {
          git(["init"], sourceDir);
          git(["checkout", "-b", "main"], sourceDir);
          await fs.writeFile(path.join(sourceDir, "README.md"), "source\n");
          git(["add", "README.md"], sourceDir);
          git(["commit", "-m", "initial"], sourceDir);
          git(["clone", "--bare", sourceDir, bareDir], path.dirname(bareDir));

          const source = await controller.addGithubRepository({
            fullName: "acme/app",
            cloneUrl: bareDir,
            defaultBranch: "main",
            installationId: "123"
          });
          const workspace = await controller.prepareGithubWorkspace({ repoSourceId: source.id });
          await controller.writeFile({ workspaceId: workspace.id, path: "README.md", content: "publish me\n" });
          const draft = await controller.draftPullRequest({ workspaceId: workspace.id,
            title: "Add publish feature",
            description: "Created through app-layer publishing.",
            branchName: "publish feature"
          });
          assert.equal(draft.baseSha, workspace.source.sourceHeadSha);

          await fs.writeFile(path.join(sourceDir, "README.md"), "remote moved\n");
          git(["add", "README.md"], sourceDir);
          git(["commit", "-m", "move target branch"], sourceDir);
          git(["push", bareDir, "main"], sourceDir);
          git(["--git-dir", path.join(workspace.rootPath, ".runtime", "git", "mirror.git"), "fetch", bareDir, "refs/heads/main:refs/heads/main"], path.dirname(bareDir));

          const published = await controller.publishPullRequestDraft({ draftId: draft.id });
          assert.equal(published.status, "published");
          assert.equal(published.number, 7);
          assert.equal(published.url, "https://github.test/acme/app/pull/7");
          assert.equal(published.branchName, "vynodea/publish-feature");
          assert.match(git(["--git-dir", bareDir, "rev-parse", "refs/heads/vynodea/publish-feature"], path.dirname(bareDir)), /^[0-9a-f]{40}$/);
          assert.equal(git(["--git-dir", bareDir, "show", "refs/heads/vynodea/publish-feature:README.md"], path.dirname(bareDir)), "publish me");

          const detail = await controller.getPullRequestDraft({ draftId: draft.id });
          assert.equal(detail.publishedUrl, "https://github.test/acme/app/pull/7");
          assert.equal(detail.publishedNumber, 7);

          assert.equal(api.requests.tokens.length, 1);
          assert.match(api.requests.tokens[0].authorization, /^Bearer /);
          assert.deepEqual(api.requests.tokens[0].body.repositories, ["app"]);
          assert.equal(api.requests.tokens[0].body.permissions.contents, "write");
          assert.equal(api.requests.tokens[0].body.permissions.pull_requests, "write");
          assert.equal(api.requests.pulls.length, 1);
          assert.equal(api.requests.pulls[0].body.title, "Add publish feature");
          assert.equal(api.requests.pulls[0].body.head, "vynodea/publish-feature");
          assert.equal(api.requests.pulls[0].body.base, "main");
          assert.equal(api.requests.pulls[0].body.draft, true);
          assert.equal(workspace.source.fullName, "acme/app");
        } finally {
          await fs.rm(sourceDir, { recursive: true, force: true });
          await fs.rm(bareDir, { recursive: true, force: true });
        }
      },
      {
        githubAppId: "98765",
        githubAppPrivateKey: privateKey,
        githubApiBaseUrl: api.url,
        githubWebBaseUrl: "https://github.test"
      }
    );
  } finally {
    await api.close();
  }
});

test("pull request drafts after restart use the source head when persisted base drifts", async () => {
  await withController(async (controller, config, provider) => {
    const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-pr-restart-source-"));
    const bareDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-pr-restart-bare-"));
    await fs.rm(bareDir, { recursive: true, force: true });
    try {
      git(["init"], sourceDir);
      git(["checkout", "-b", "main"], sourceDir);
      await fs.writeFile(path.join(sourceDir, "README.md"), "source\n");
      git(["add", "README.md"], sourceDir);
      git(["commit", "-m", "initial"], sourceDir);
      git(["clone", "--bare", sourceDir, bareDir], path.dirname(bareDir));

      const source = await controller.addGithubRepository({
        fullName: "acme/app",
        cloneUrl: bareDir,
        defaultBranch: "main",
        installationId: "123"
      });
      const workspace = await controller.prepareGithubWorkspace({ repoSourceId: source.id });
      const sourceHeadSha = workspace.source.sourceHeadSha;

      await fs.writeFile(path.join(workspace.repoPath, "README.md"), "workspace change\n");
      git(["add", "README.md"], workspace.repoPath);
      git(["commit", "-m", "workspace change"], workspace.repoPath);
      const workspaceHeadSha = git(["rev-parse", "HEAD"], workspace.repoPath);
      assert.notEqual(workspaceHeadSha, sourceHeadSha);

      await updateWorkspaceSourceBaseSha(config.dbPath, workspace.id, workspaceHeadSha);
      const restarted = new RuntimeController(config, provider);
      const draft = await restarted.draftPullRequest({
        workspaceId: workspace.id,
        title: "Restarted full draft",
        description: "Capture the full workspace change."
      });

      assert.equal(draft.baseSha, sourceHeadSha);
      assert.deepEqual(draft.warnings, []);
      assert.match(draft.diff, /workspace change/);
    } finally {
      await fs.rm(sourceDir, { recursive: true, force: true });
      await fs.rm(bareDir, { recursive: true, force: true });
    }
  });
});

test("pull request drafts capture normalized branch metadata and workspace diff", async () => {
  await withController(async (controller) => {
    const workspace = await controller.createWorkspace({ name: "pr-draft" });
    await controller.writeFile({ workspaceId: workspace.id, path: "src/feature.txt", content: "new feature\n" });
    await controller.writeFile({ workspaceId: workspace.id, path: "src/ignore.txt", content: "not in scoped draft\n" });

    const draft = await controller.draftPullRequest({ workspaceId: workspace.id,
      title: "Add Feature",
      description: "Implements the feature for review.",
      branchName: "add feature",
      targetBranch: "develop",
      sourceRepo: "acme/app",
      paths: ["src/feature.txt"]
    });

    assert.equal(draft.workspaceId, workspace.id);
    assert.equal(draft.branchName, "vynodea/add-feature");
    assert.equal(draft.targetBranch, "develop");
    assert.equal(draft.sourceRepo, "acme/app");
    assert.match(draft.diff, /src\/feature\.txt/);
    assert.doesNotMatch(draft.diff, /src\/ignore\.txt/);

    const listed = await controller.listPullRequestDrafts({ workspaceId: workspace.id });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, draft.id);

    const detail = await controller.getPullRequestDraft({ draftId: draft.id });
    assert.match(detail.diff, /new feature/);
    await controller.writeFile({ workspaceId: workspace.id, path: "src/feature.txt", content: "updated feature\n" });
    const updatedDraft = await controller.updatePullRequestDraft({ draftId: draft.id });
    assert.match(updatedDraft.diff, /updated feature/);
    assert.equal(updatedDraft.baseSha, draft.baseSha);
    assert.equal(updatedDraft.lifecycleStatus, "local_draft");

    const deleted = await controller.deletePullRequestDraft({ draftId: draft.id });
    assert.equal(deleted.ok, true);
    assert.equal(deleted.draftId, draft.id);
    assert.equal((await controller.listPullRequestDrafts({ workspaceId: workspace.id })).length, 0);
    await assert.rejects(() => controller.getPullRequestDraft({ draftId: draft.id }), /PR draft not found/);
    await assert.rejects(() => fs.access(draft.diffPath));

    await assert.rejects(() => controller.draftPullRequest({ workspaceId: workspace.id, title: "Bad", description: "", paths: ["../outside"] }), /Path traversal/);
  });
});

test("git branch checkout commit and restore approval flow", async () => {
  await withController(
    async (controller) => {
      const workspace = await controller.createWorkspace({ name: "git" });
      await controller.writeFile({ workspaceId: workspace.id, path: "one.txt", content: "one\n" });
      const commit = await controller.gitCommit({ workspaceId: workspace.id, message: "initial", includeUntracked: true });
      assert.match(commit, /initial|root-commit|\[.+\]/);

      await controller.gitCheckout({ workspaceId: workspace.id, branch: "feature/test", create: true });
      const branch = await controller.gitBranch({ workspaceId: workspace.id });
      assert.equal(branch.current, "feature/test");
      assert.ok(branch.branches.includes("feature/test"));

      await controller.writeFile({ workspaceId: workspace.id, path: "one.txt", content: "changed\n" });
      await assert.rejects(() => controller.gitRestore({ workspaceId: workspace.id, path: "one.txt" }), /Approval required/);
      const [approval] = await controller.listApprovals();
      await approve(controller, approval.id);
      await controller.gitRestore({ workspaceId: workspace.id, path: "one.txt", approvalId: approval.id });
      assert.equal((await controller.readFile({ workspaceId: workspace.id, path: "one.txt", maxBytes: 100 })).text, "one\n");
    },
    { actor: "agent", approvals: true }
  );
});

test("workspace archive and delete require approval for deletion", async () => {
  await withController(
    async (controller) => {
      const workspace = await controller.createWorkspace({ name: "delete-me" });
      await assert.rejects(() => controller.archiveWorkspace({ workspaceId: workspace.id }), /Approval required/);
      const [archiveApproval] = await controller.listApprovals();
      await approve(controller, archiveApproval.id);
      await controller.archiveWorkspace({ workspaceId: workspace.id, approvalId: archiveApproval.id });
      assert.equal((await controller.listWorkspaces()).length, 1);

      await assert.rejects(() => controller.deleteWorkspace({ workspaceId: workspace.id }), /Approval required/);
      const approval = (await controller.listApprovals()).find((item) => item.status === "pending");
      await approve(controller, approval.id);
      const result = await controller.deleteWorkspace({ workspaceId: workspace.id, approvalId: approval.id });
      assert.equal(result.deletedWorkspaceId, workspace.id);
      assert.equal((await controller.listWorkspaces()).length, 0);
    },
    { actor: "agent", approvals: true }
  );
});

async function waitForLogs(controller, processId, pattern) {
  const deadline = Date.now() + 5000;
  let logs = "";
  while (Date.now() < deadline) {
    logs = (await controller.processLogs({ processId, maxBytes: 1000 })).text;
    if (pattern.test(logs)) return logs;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return logs;
}

function git(args, cwd) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Vynodea Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Vynodea Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid"
    }
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

async function updateWorkspaceSourceBaseSha(dbPath, workspaceId, baseSha) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("update git_workspace_sources set base_sha = ? where workspace_id = ?").run(baseSha, workspaceId);
  } finally {
    db.close();
  }
}

function startFakeGithubApi() {
  const requests = {
    tokens: [],
    pulls: []
  };
  const server = http.createServer(async (req, res) => {
    const body = await readJson(req);
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/app/installations") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: 123 }]));
      return;
    }
    if (req.method === "POST" && req.url === "/app/installations/123/access_tokens") {
      requests.tokens.push({ authorization: req.headers.authorization ?? "", body });
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ token: "fake-installation-token", expires_at: new Date(Date.now() + 3600_000).toISOString() }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/installation/repositories") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        repositories: [
          {
            full_name: "acme/app",
            clone_url: "https://github.com/acme/app.git",
            default_branch: "main",
            private: true
          },
          {
            full_name: "acme/docs",
            clone_url: "https://github.com/acme/docs.git",
            default_branch: "trunk",
            private: false
          }
        ]
      }));
      return;
    }
    if (req.method === "POST" && req.url === "/repos/acme/app/pulls") {
      requests.pulls.push({ authorization: req.headers.authorization ?? "", body });
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ html_url: "https://github.test/acme/app/pull/7", number: 7 }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "not found" }));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address !== "object") {
        reject(new Error("fake GitHub API did not bind"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        requests,
        close: () => new Promise((resolveClose, rejectClose) => server.close((error) => (error ? rejectClose(error) : resolveClose())))
      });
    });
  });
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

test("approval policy categories block, allow, and ask as configured", async () => {
  const policy = {
    ...approvalPolicyPresets.recommended,
    categories: { ...approvalPolicyPresets.recommended.categories, secrets: "block", git_discard: "allow" }
  };
  await withController(
    async (controller) => {
      const workspace = await controller.createWorkspace({ name: "policy" });
      await assert.rejects(() => controller.setSecret({ workspaceId: workspace.id, name: "TOKEN", value: "x" }), /blocked by the approval policy/);
      await controller.writeFile({ workspaceId: workspace.id, path: "one.txt", content: "one\n" });
      await controller.gitCommit({ workspaceId: workspace.id, message: "initial", includeUntracked: true });
      await controller.writeFile({ workspaceId: workspace.id, path: "one.txt", content: "two\n" });
      await controller.gitRestore({ workspaceId: workspace.id, path: "one.txt" });
      await assert.rejects(() => controller.createWorkspace({ name: "host", runtimeProvider: "device", permissionMode: "full-access" }), /Approval required \(Folders and modes\)/);
      assert.equal((await controller.listApprovals()).length, 1);
    },
    { actor: "agent", approvals: policy }
  );
});

test("without a password the user answers approvals with none and agents cannot answer at all", async () => {
  await withController(
    async (controller, config) => {
      const workspace = await controller.createWorkspace({ name: "fresh" });
      await assert.rejects(() => controller.exec({ workspaceId: workspace.id, cmd: "git push" }), /Approve it in the Vynodea dashboard/);
      const [approval] = await controller.listApprovals();
      await assert.rejects(() => controller.respondApproval({ approvalId: approval.id, decision: "approved", password: "anything" }), /Agents cannot respond/);

      const state = completeOnboarding(config, { policy: { ...approvalPolicyPresets.recommended, agentsMayRespond: true } });
      assert.equal(state.completed, true);
      assert.equal(state.passwordSet, false);
      await assert.rejects(() => controller.respondApproval({ approvalId: approval.id, decision: "approved" }), /Agents cannot respond/);
      await assert.rejects(() => controller.respondApproval({ approvalId: approval.id, decision: "approved", password: "anything" }), /Agents cannot respond/);
      const resolved = await runAsOperator(() => controller.respondApproval({ approvalId: approval.id, decision: "approved" }));
      assert.equal(resolved.status, "approved");
      assert.equal(resolved.resolvedBy, "operator");
    },
    { actor: "agent" }
  );
});

test("denied and wrong-password approvals cannot be used", async () => {
  await withController(
    async (controller) => {
      const workspace = await controller.createWorkspace({ name: "deny" });
      await assert.rejects(() => controller.exec({ workspaceId: workspace.id, cmd: "git push" }), /Approval required/);
      const [approval] = await controller.listApprovals();
      await assert.rejects(() => runAsOperator(() => controller.respondApproval({ approvalId: approval.id, decision: "approved", password: "wrong" })), /Incorrect approval password/);
      await assert.rejects(() => runAsOperator(() => controller.respondApproval({ approvalId: approval.id, decision: "approved" })), /Incorrect approval password/);
      await approve(controller, approval.id, "denied");
      await assert.rejects(() => controller.exec({ workspaceId: workspace.id, cmd: "git push", approvalId: approval.id }), /is denied/);
      await assert.rejects(() => approve(controller, approval.id), /is denied/);
    },
    { actor: "agent", approvals: true }
  );
});

test("agents may respond only when the policy allows it and with the password", async () => {
  await withController(
    async (controller) => {
      const workspace = await controller.createWorkspace({ name: "agent-respond" });
      await assert.rejects(() => controller.exec({ workspaceId: workspace.id, cmd: "git push" }), /Approval required/);
      const [approval] = await controller.listApprovals();
      await assert.rejects(() => controller.respondApproval({ approvalId: approval.id, decision: "approved", password: "nope" }), /Incorrect approval password/);
      const resolved = await controller.respondApproval({ approvalId: approval.id, decision: "approved", password: APPROVAL_PASSWORD });
      assert.equal(resolved.resolvedBy, "agent");
    },
    { actor: "agent", approvals: { ...approvalPolicyPresets.recommended, agentsMayRespond: true } }
  );
});

test("the approval password can be added later and removing it needs the current one", async () => {
  const { updateApprovalPolicy } = await import("../apps/server/dist/policy/approvalSettings.js");
  await withController(async (_controller, config) => {
    const policy = approvalPolicyPresets.recommended;
    assert.equal(completeOnboarding(config, { policy }).passwordSet, false);
    assert.throws(() => updateApprovalPolicy(config, { newPassword: "short", policy }), /at least 8/);
    assert.equal(updateApprovalPolicy(config, { newPassword: "first-password", policy }).passwordSet, true);
    assert.throws(() => updateApprovalPolicy(config, { removePassword: true, policy }), /Incorrect/);
    assert.throws(() => updateApprovalPolicy(config, { currentPassword: "wrong-password", removePassword: true, policy }), /Incorrect/);
    const removed = updateApprovalPolicy(config, { currentPassword: "first-password", removePassword: true, policy });
    assert.equal(removed.passwordSet, false);
    assert.equal(removed.completed, true);
    const raw = JSON.parse(await fs.readFile(config.approvalSecretPath, "utf8"));
    assert.equal(raw.passwordHash, undefined);
  });
});

test("approval settings require the current password to change", async () => {
  const { updateApprovalPolicy, onboardingState } = await import("../apps/server/dist/policy/approvalSettings.js");
  await withController(
    async (_controller, config) => {
      assert.equal(onboardingState(config).completed, true);
      assert.throws(() => updateApprovalPolicy(config, { currentPassword: "wrong", policy: { ...approvalPolicyPresets.recommended, enabled: false } }), /Incorrect/);
      assert.throws(() => completeOnboarding(config, { password: "another-password", policy: approvalPolicyPresets.relaxed }), /incorrect/);
      assert.throws(() => completeOnboarding(config, { policy: approvalPolicyPresets.relaxed }), /incorrect/);
      assert.throws(() => updateApprovalPolicy(config, { policy: approvalPolicyPresets.relaxed }), /Incorrect/);
      const next = updateApprovalPolicy(config, { currentPassword: APPROVAL_PASSWORD, policy: approvalPolicyPresets.strict });
      assert.equal(next.policy.categories.host_access, "block");
      const raw = JSON.parse(await fs.readFile(config.approvalSecretPath, "utf8"));
      assert.match(raw.passwordHash, /^scrypt\$/);
      assert.doesNotMatch(JSON.stringify(raw), new RegExp(APPROVAL_PASSWORD));
      assert.equal((await fs.stat(config.approvalSecretPath)).mode & 0o777, 0o600);
    },
    { approvals: true }
  );
});

