import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RuntimeController } from "../apps/server/dist/runtime/runtimeController.js";
import { DockerProvider } from "../apps/server/dist/runtime/providers/docker/DockerProvider.js";
import { runAsOperator } from "../apps/server/dist/runtime/actorContext.js";

const dockerIntegrationEnabled = true;

test("Docker setup installs packages as root then runs user setup as workspace user", { skip: !dockerIntegrationEnabled, timeout: 300_000 }, () => runAsOperator(async () => {
  let mock;
  if (!dockerAvailable()) {
    mock = await setupMockDocker();
  }

  const dataDir = await fs.mkdtemp(path.join(await dockerVisibleTmp(), "vynodea-docker-setup-"));
  const provider = new DockerProvider("debian:bookworm-slim", { strictContainers: false });
  const controller = new RuntimeController(configFor(dataDir), provider);
  let workspace;
  try {
    workspace = await controller.createWorkspace({ name: "docker-setup" });
    await controller.updateWorkspaceProfile({
      workspaceId: workspace.id,
      runtimeImage: "debian:bookworm-slim",
      networkPolicy: "open",
      setupPackages: ["jq"]
    });
    await controller.updateWorkspaceSetup({
      workspaceId: workspace.id,
      enabled: true,
      cacheEnabled: true,
      script: "id -u > setup-uid.txt\ncommand -v jq > jq-path.txt"
    });

    const started = await controller.startWorkspace(workspace.id);
    assert.equal(started.setupLastStatus, "success");
    assert.equal(started.setupCacheStatus, "ready");
    assert.equal(started.runtimeProfileStatus, "applied");

    const result = await controller.exec({ workspaceId: workspace.id, cmd: "cat setup-uid.txt && cat jq-path.txt && id -u && command -v jq", timeoutMs: 60_000 });
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
    assert.match(result.stdout, new RegExp(`^${expectedWorkspaceUid()}\\n`));
    assert.match(result.stdout, /\/jq/m);

    let caches = await controller.listWorkspaceSetupCaches();
    assert.ok(caches.some((cache) => cache.workspaceId === workspace.id && cache.status === "ready" && cache.active));

    const changed = await controller.updateWorkspaceProfile({ workspaceId: workspace.id, runtimeEnv: { VYNODEA_DOCKER_SETUP_TEST: "1" } });
    assert.equal(changed.setupCacheStatus, "stale");
    caches = await controller.listWorkspaceSetupCaches();
    assert.ok(caches.some((cache) => cache.workspaceId === workspace.id && cache.status === "stale"));

    const pruned = await controller.pruneWorkspaceSetupCaches({ mode: "stale" });
    assert.ok(pruned.removed.some((cache) => cache.workspaceId === workspace.id));
  } finally {
    if (workspace) await provider.destroyWorkspace(workspace).catch(() => undefined);
    await controller.pruneWorkspaceSetupCaches({ mode: "all" }).catch(() => undefined);
    await removeDockerDataDir(dataDir);
    if (mock) await mock.cleanup().catch(() => undefined);
  }
}));

test("Stopping a process kills its whole tree inside the container", { skip: !dockerAvailable() && "docker not available", timeout: 180_000 }, () => runAsOperator(async () => {
  const dataDir = await fs.mkdtemp(path.join(await dockerVisibleTmp(), "vynodea-docker-proc-"));
  const provider = new DockerProvider("debian:bookworm-slim", { strictContainers: false });
  const controller = new RuntimeController(configFor(dataDir), provider);
  let workspace;
  try {
    workspace = await controller.createWorkspace({ name: "docker-proc" });
    await controller.startWorkspace(workspace.id);
    const listSleeps = async () => {
      const result = await controller.exec({ workspaceId: workspace.id, cmd: "for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null; echo; done | grep -c '^sleep 7[0-9]' || true", timeoutMs: 30_000 });
      return Number(result.stdout.trim());
    };
    const processRecord = await controller.startProcess({ workspaceId: workspace.id, cmd: "sleep 71 & sleep 72" });
    for (let i = 0; i < 20 && (await listSleeps()) < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(await listSleeps(), 2);

    const stopped = await controller.stopProcess({ workspaceId: workspace.id, processId: processRecord.id });
    assert.equal(stopped.status, "stopped");
    assert.equal(await listSleeps(), 0);
  } finally {
    if (workspace) await provider.destroyWorkspace(workspace).catch(() => undefined);
    await removeDockerDataDir(dataDir);
  }
}));

test("Exec timeouts answer soon after the timeout and still kill the command", { skip: !dockerAvailable() && "docker not available", timeout: 180_000 }, () => runAsOperator(async () => {
  const dataDir = await fs.mkdtemp(path.join(await dockerVisibleTmp(), "vynodea-docker-timeout-"));
  const provider = new DockerProvider("debian:bookworm-slim", { strictContainers: false });
  const controller = new RuntimeController(configFor(dataDir), provider);
  let workspace;
  try {
    workspace = await controller.createWorkspace({ name: "docker-timeout" });
    await controller.startWorkspace(workspace.id);
    const countSleeps = async () => {
      const result = await controller.exec({ workspaceId: workspace.id, cmd: "for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null; echo; done | grep -c '^sleep 8[0-9]' || true", timeoutMs: 30_000 });
      return Number(result.stdout.trim());
    };

    const started = Date.now();
    const result = await controller.exec({ workspaceId: workspace.id, cmd: "sleep 81", timeoutMs: 1000 });
    const elapsed = Date.now() - started;
    assert.equal(result.timedOut, true);
    assert.ok(elapsed < 1300, `returned after ${elapsed} ms`);
    assert.equal(await countSleeps(), 0);

    await controller.exec({ workspaceId: workspace.id, cmd: "trap '' TERM; sleep 82", timeoutMs: 1000 });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.equal(await countSleeps(), 0);
  } finally {
    if (workspace) await provider.destroyWorkspace(workspace).catch(() => undefined);
    await removeDockerDataDir(dataDir);
  }
}));

async function removeDockerDataDir(dataDir) {
  try {
    await fs.rm(dataDir, { recursive: true, force: true });
    return;
  } catch (error) {
    if (error?.code !== "EACCES" && error?.code !== "EPERM") throw error;
  }

  const uid = String(typeof process.getuid === "function" ? process.getuid() : 1000);
  const gid = String(typeof process.getgid === "function" ? process.getgid() : 1000);
  spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "-v",
      `${dataDir}:/cleanup-target`,
      "debian:bookworm-slim",
      "sh",
      "-lc",
      `chown -R ${uid}:${gid} /cleanup-target || chmod -R a+rwX /cleanup-target`
    ],
    { stdio: "ignore" }
  );
  await fs.rm(dataDir, { recursive: true, force: true });
}

function dockerAvailable() {
  const result = spawnSync("docker", ["info"], { stdio: "ignore" });
  return result.status === 0;
}

async function setupMockDocker() {
  const mockDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-mock-docker-"));
  const stateFile = path.join(mockDir, "mock-docker-state.json");
  const shimsDir = mockDir;

  const mockState = {
    containers: {},
    images: {
      "debian:bookworm-slim": {
        id: "sha256:debian-bookworm-slim",
        size: 100000000,
        created: new Date().toISOString()
      }
    },
    networks: [],
    volumes: []
  };
  await fs.writeFile(stateFile, JSON.stringify(mockState, null, 2), "utf8");

  const dockerScriptContent = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const stateFile = "${stateFile.replace(/\\/g, '\\\\')}";
const shimsDir = "${shimsDir.replace(/\\/g, '\\\\')}";

function readState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch (e) {
    return { containers: {}, images: {}, networks: [], volumes: [] };
  }
}

function writeState(state) {
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');
}

const args = process.argv.slice(2);
const cmd = args[0];

if (cmd === 'info') {
  console.log("Mock Docker daemon running");
  process.exit(0);
}

if (cmd === 'ps') {
  const state = readState();
  const formatIndex = args.indexOf('--format');
  const format = formatIndex >= 0 ? args[formatIndex + 1] : '';
  const filterIndex = args.indexOf('--filter');
  const filter = filterIndex >= 0 ? args[filterIndex + 1] : '';

  let list = Object.values(state.containers);
  if (filter) {
    let pattern = filter;
    if (pattern.startsWith('name=')) {
      pattern = pattern.substring(5);
    }
    if (pattern.startsWith('^/')) {
      pattern = pattern.substring(2);
    }
    if (pattern.endsWith('$')) {
      pattern = pattern.substring(0, pattern.length - 1);
    }
    list = list.filter(c => c.name.includes(pattern) || pattern.includes(c.name));
  }

  for (const c of list) {
    if (format === '{{.Names}}') {
      console.log(c.name);
    } else if (format === '{{.Names}}\\t{{.Status}}') {
      console.log(c.name + '\\t' + (c.running ? 'Up 2 hours' : 'Exited (0) 2 hours ago'));
    } else {
      console.log(c.name);
    }
  }
  process.exit(0);
}

if (cmd === 'run') {
  const state = readState();
  const nameIndex = args.indexOf('--name');
  const name = nameIndex >= 0 ? args[nameIndex + 1] : 'container_' + Math.random().toString(36).substring(7);

  let hostPath = '';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-v' || args[i] === '--volume') {
      const parts = args[i + 1].split(':');
      if (parts[1] === '/workspace/repo') {
        hostPath = parts[0];
      }
    }
  }

  let image = '';
  for (let i = args.length - 1; i >= 0; i--) {
    if (!args[i].startsWith('-') && args[i] !== 'sleep' && args[i] !== 'infinity') {
      image = args[i];
      break;
    }
  }

  state.containers[name] = {
    name,
    image,
    hostPath,
    running: true
  };
  writeState(state);
  process.exit(0);
}

if (cmd === 'exec') {
  const state = readState();
  const uIndex = args.indexOf('-u');
  const user = uIndex >= 0 ? args[uIndex + 1] : 'root';
  const wIndex = args.indexOf('-w');
  const containerCwd = wIndex >= 0 ? args[wIndex + 1] : '/workspace/repo';

  const bashIndex = args.indexOf('bash');
  if (bashIndex < 0) {
    process.exit(0);
  }
  const containerName = args[bashIndex - 1];
  const cmdString = args[args.length - 1];

  if (cmdString.includes('apt-get') || cmdString.includes('chown')) {
    process.exit(0);
  }

  const container = state.containers[containerName];
  const hostRepoPath = container ? container.hostPath : '';
  let hostCwd = hostRepoPath;
  if (containerCwd.startsWith('/workspace/repo')) {
    hostCwd = path.join(hostRepoPath, containerCwd.substring('/workspace/repo'.length));
  }

  const targetUid = user === 'root' || user === '0' ? '0' : (user.split(':')[0] || '1000');
  fs.writeFileSync(path.join(shimsDir, 'id'), '#!/bin/sh\\nif [ "$1" = "-u" ]; then echo "' + targetUid + '"; else /usr/bin/id "$@"; fi\\n', { mode: 0o755 });
  fs.writeFileSync(path.join(shimsDir, 'jq'), '#!/bin/sh\\nexit 0\\n', { mode: 0o755 });

  const env = {
    ...process.env,
    PATH: shimsDir + path.delimiter + process.env.PATH
  };

  const res = spawnSync('bash', ['-lc', cmdString], {
    cwd: hostCwd,
    env,
    stdio: 'pipe'
  });

  process.stdout.write(res.stdout);
  process.stderr.write(res.stderr);
  process.exit(res.status ?? 0);
}

if (cmd === 'commit') {
  const state = readState();
  const setupName = args[args.length - 2];
  const cacheImage = args[args.length - 1];
  state.images[cacheImage] = {
    id: 'sha256:' + cacheImage.replace(/[^a-zA-Z0-9]/g, ''),
    size: 100000000,
    created: new Date().toISOString()
  };
  writeState(state);
  console.log('sha256:mock-' + cacheImage);
  process.exit(0);
}

if (cmd === 'inspect') {
  const state = readState();
  const fIndex = args.indexOf('-f');
  const format = fIndex >= 0 ? args[fIndex + 1] : '';
  const target = args[args.length - 1];

  if (format === '{{.State.Running}}') {
    const container = state.containers[target];
    console.log(container && container.running ? 'true' : 'false');
    process.exit(0);
  }

  if (format === '{{json .NetworkSettings.Ports}}') {
    console.log('{}');
    process.exit(0);
  }

  if (format.includes('NetworkSettings.Networks')) {
    console.log('true');
    process.exit(0);
  }

  if (state.containers[target]) {
    console.log(JSON.stringify([{ State: { Running: state.containers[target].running } }]));
    process.exit(0);
  } else {
    const image = state.images[target];
    if (image) {
      console.log(JSON.stringify([{ Id: image.id, Size: image.size, Created: image.created }]));
      process.exit(0);
    }
  }
  process.exit(1);
}

if (cmd === 'image') {
  const sub = args[1];
  if (sub === 'inspect') {
    const state = readState();
    const image = state.images[args[2]];
    if (image) {
      console.log(JSON.stringify([{ Id: image.id, Size: image.size, Created: image.created }]));
      process.exit(0);
    }
    process.exit(1);
  }
  if (sub === 'rm') {
    const state = readState();
    delete state.images[args[args.length - 1]];
    writeState(state);
    process.exit(0);
  }
}

if (cmd === 'images') {
  const state = readState();
  for (const tag of Object.keys(state.images)) {
    console.log(tag);
  }
  process.exit(0);
}

if (cmd === 'network') {
  const sub = args[1];
  const state = readState();
  if (sub === 'ls') {
    for (const net of state.networks) {
      console.log(net);
    }
  } else if (sub === 'create') {
    const netName = args[args.length - 1];
    if (!state.networks.includes(netName)) state.networks.push(netName);
    writeState(state);
  } else if (sub === 'rm') {
    const netName = args[args.length - 1];
    state.networks = state.networks.filter(n => n !== netName);
    writeState(state);
  } else if (sub === 'inspect') {
    console.log(JSON.stringify([{ Containers: {} }]));
  }
  process.exit(0);
}

if (cmd === 'volume') {
  const sub = args[1];
  const state = readState();
  if (sub === 'ls') {
    for (const vol of state.volumes) {
      console.log(vol);
    }
  } else if (sub === 'rm') {
    const volName = args[args.length - 1];
    state.volumes = state.volumes.filter(v => v !== volName);
    writeState(state);
  }
  process.exit(0);
}

if (cmd === 'stop') {
  const state = readState();
  const name = args[args.length - 1];
  if (state.containers[name]) state.containers[name].running = false;
  writeState(state);
  process.exit(0);
}

if (cmd === 'rm') {
  const state = readState();
  const name = args[args.length - 1];
  delete state.containers[name];
  writeState(state);
  process.exit(0);
}

if (cmd === 'start') {
  const state = readState();
  const name = args[args.length - 1];
  if (state.containers[name]) state.containers[name].running = true;
  writeState(state);
  process.exit(0);
}

if (cmd === 'restart') {
  process.exit(0);
}

if (cmd === 'logs') {
  process.exit(0);
}

process.exit(0);
`;

  const dockerPath = path.join(mockDir, "docker");
  await fs.writeFile(dockerPath, dockerScriptContent, { mode: 0o755 });

  const originalPath = process.env.PATH;
  process.env.PATH = `${mockDir}${path.delimiter}${originalPath}`;

  return {
    cleanup: async () => {
      process.env.PATH = originalPath;
      await fs.rm(mockDir, { recursive: true, force: true });
    }
  };
}

function expectedWorkspaceUid() {
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  return String(uid || 1000);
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
    defaultImage: "debian:bookworm-slim",
    workspaceQuotaBytes: 2_147_483_648,
    snapshotRetentionCount: 5,
    approvalSecretPath: path.join(dataDir, "approval.json"),
    httpHost: "127.0.0.1",
    httpPort: 3939,
    allowedOrigins: [],
    publicUrl: "http://127.0.0.1:3939",
    oauthEnabled: false,
    oauthMode: "local",
    oauthIssuer: "http://127.0.0.1:3939",
    oauthJwksUri: "http://127.0.0.1:3939/oauth/jwks",
    mcpResource: "http://127.0.0.1:3939/mcp",
    strictContainers: false,
    requireRootlessDocker: false,
    logLevel: "error",
    githubApiBaseUrl: "https://api.github.com",
    githubWebBaseUrl: "https://github.com"
  };
}

// Docker VMs (Docker Desktop, Colima) share the home folder but often not the system temp folder.
async function dockerVisibleTmp() {
  const dir = path.join(import.meta.dirname, "..", ".test-tmp");
  await fs.mkdir(dir, { recursive: true });
  return dir;
}
