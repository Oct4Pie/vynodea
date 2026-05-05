import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadCloudProfile, startCloudLogin } from "../apps/cli/dist/cloudProfile.js";
import {
  buildCloudflaredCommand,
  buildCloudflaredQuickCommand,
  createCloudflareTunnelConfig,
  deriveProjectTunnelName,
  extractQuickTunnelUrl,
  planProjectCloudflarePaths,
  resolveCloudflareExposeOptions
} from "../apps/cli/dist/cloudflare.js";

test("Cloudflare quick mode builds a trycloudflare command", () => {
  const resolved = resolveCloudflareExposeOptions({
    quick: true,
    localPort: 4949,
    bootstrapSecret: "secret-123"
  });
  assert.equal(resolved.mode, "quick");
  assert.equal(resolved.publicUrl, "https://pending.trycloudflare.invalid");

  const command = buildCloudflaredQuickCommand(resolved);
  assert.deepEqual(command, {
    bin: "cloudflared",
    args: ["tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:4949"]
  });
});

test("Cloudflare expose still supports BYO token tunnel mode", () => {
  const resolved = resolveCloudflareExposeOptions({
    hostname: "runtime.example.com",
    token: "token-123"
  });
  assert.equal(resolved.mode, "token");
  assert.equal(resolved.authMode, "central");
  assert.equal(resolved.publicUrl, "https://runtime.example.com");
  assert.equal(resolved.localUrl, "http://127.0.0.1:3939");
  assert.equal(resolved.noAutoupdate, true);

  const command = buildCloudflaredCommand(resolved);
  assert.deepEqual(command, {
    bin: "cloudflared",
    args: ["tunnel", "--no-autoupdate", "run", "--token", "token-123"]
  });
});

test("Cloudflare quick mode supports hosted connector registration", () => {
  const resolved = resolveCloudflareExposeOptions({
    quick: true,
    publicUrl: "https://alice.rt.vynodea.dev",
    registerUrl: "https://vynodea.dev/",
    connectorToken: "vyn_rt_secret"
  });
  assert.equal(resolved.mode, "quick");
  assert.equal(resolved.authMode, "central");
  assert.equal(resolved.publicUrl, "https://alice.rt.vynodea.dev");
  assert.equal(resolved.registerUrl, "https://vynodea.dev");
  assert.equal(resolved.connectorToken, "vyn_rt_secret");
});

test("cloud login callback saves a local hosted connector profile", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-cloud-login-"));
  const previousHome = process.env.VYNODEA_HOME;
  const previousLog = console.log;
  const logs = [];
  process.env.VYNODEA_HOME = home;
  console.log = (...args) => logs.push(args.join(" "));
  try {
    const callbackPort = await freePort();
    const loginPromise = startCloudLogin({
      controlUrl: "http://127.0.0.1:8787",
      callbackPort,
      openBrowser: false
    });
    const onboardingUrl = await waitForLoggedUrl(logs);
    const nonce = new URL(onboardingUrl).searchParams.get("nonce");
    assert.ok(nonce);

    const response = await fetch(`http://127.0.0.1:${callbackPort}/configure`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:8787" },
      body: JSON.stringify({
        nonce,
        controlUrl: "http://127.0.0.1:8787",
        publicUrl: "https://alice.rt.vynodea.dev",
        mcpUrl: "https://alice.rt.vynodea.dev/mcp",
        registerUrl: "http://127.0.0.1:8787",
        connectorToken: "vyn_rt_alice_secret"
      })
    });
    assert.equal(response.status, 200);

    const profile = await loginPromise;
    assert.equal(profile.mcpUrl, "https://alice.rt.vynodea.dev/mcp");
    assert.equal(profile.connectorToken, "vyn_rt_alice_secret");
    assert.equal((await loadCloudProfile()).publicUrl, "https://alice.rt.vynodea.dev");
  } finally {
    console.log = previousLog;
    if (previousHome === undefined) delete process.env.VYNODEA_HOME;
    else process.env.VYNODEA_HOME = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("Cloudflare expose builds a local tunnel config when credentials are provided", () => {
  const resolved = resolveCloudflareExposeOptions({
    hostname: "runtime.example.com",
    tunnel: "my-tunnel",
    credentialsFile: "/Users/me/.cloudflared/uuid.json",
    localPort: 4949,
    bootstrapSecret: "secret-123"
  });
  assert.equal(resolved.mode, "generated-config");

  const config = createCloudflareTunnelConfig({ ...resolved, configPath: "/tmp/runtime.yml" });
  assert.match(config, /tunnel: my-tunnel/);
  assert.match(config, /credentials-file: \/Users\/me\/\.cloudflared\/uuid\.json/);
  assert.match(config, /hostname: runtime\.example\.com/);
  assert.match(config, /service: http:\/\/127\.0\.0\.1:4949/);

  const command = buildCloudflaredCommand({ ...resolved, configPath: "/tmp/runtime.yml" });
  assert.deepEqual(command, {
    bin: "cloudflared",
    args: ["--config", "/tmp/runtime.yml", "tunnel", "--no-autoupdate", "run", "my-tunnel"]
  });
});

test("Cloudflare expose supports an existing cloudflared config file", () => {
  const resolved = resolveCloudflareExposeOptions({
    hostname: "runtime.example.com",
    tunnel: "my-tunnel",
    configPath: "/Users/me/.cloudflared/config-runtime.yml",
    bootstrapSecret: "secret-123"
  });
  assert.equal(resolved.mode, "existing-config");

  const command = buildCloudflaredCommand(resolved);
  assert.deepEqual(command, {
    bin: "cloudflared",
    args: ["--config", "/Users/me/.cloudflared/config-runtime.yml", "tunnel", "--no-autoupdate", "run", "my-tunnel"]
  });
});

test("project-local Cloudflare paths live under $PWD/.cloudflared", () => {
  const cwd = "/Users/dev/work/demo-app";
  const tunnelName = deriveProjectTunnelName(cwd);
  const planned = planProjectCloudflarePaths({ cwd });
  assert.equal(planned.baseDir, path.join(cwd, ".cloudflared"));
  assert.equal(planned.tunnelName, tunnelName);
  assert.equal(planned.configPath, path.join(cwd, ".cloudflared", "config.yml"));
  assert.equal(planned.certPath, path.join(cwd, ".cloudflared", "cert.pem"));
  assert.equal(planned.credentialsFile, path.join(cwd, ".cloudflared", `${tunnelName}.json`));
  assert.equal(planned.metadataPath, path.join(cwd, ".cloudflared", "vynodea.json"));
});

test("project-local tunnel name is stable for a given working directory", () => {
  const cwd = "/Users/dev/work/demo-app";
  assert.equal(deriveProjectTunnelName(cwd), deriveProjectTunnelName(cwd));
  assert.notEqual(deriveProjectTunnelName(cwd), deriveProjectTunnelName("/Users/dev/work/another-app"));
});

test("Cloudflare quick mode extracts the random trycloudflare URL from logs", () => {
  const url = extractQuickTunnelUrl("INF +--------------------------------------------------------------------------------------------+\nINF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable): |\nINF |  https://bold-hall-example.trycloudflare.com                                              |\nINF +--------------------------------------------------------------------------------------------+");
  assert.equal(url, "https://bold-hall-example.trycloudflare.com");
});

test("Cloudflare expose rejects incomplete or conflicting options", () => {
  assert.throws(
    () =>
      resolveCloudflareExposeOptions({
        quick: true
      }),
    /Local OAuth mode requires/
  );
  assert.throws(
    () =>
      resolveCloudflareExposeOptions({
        quick: true,
        authMode: "central"
      }),
    /requires --public-url/
  );
  assert.throws(
    () =>
      resolveCloudflareExposeOptions({
        quick: true,
        authMode: "central",
        publicUrl: "https://alice.rt.vynodea.dev"
      }),
    /requires --register and --connector-token/
  );
  assert.throws(
    () =>
      resolveCloudflareExposeOptions({
        quick: true,
        hostname: "runtime.example.com",
        bootstrapSecret: "secret-123"
      }),
    /cannot be combined/
  );
  assert.throws(
    () =>
      resolveCloudflareExposeOptions({
        hostname: "runtime.example.com",
        token: "token-123",
        tunnel: "my-tunnel",
        credentialsFile: "/tmp/creds.json",
        bootstrapSecret: "secret-123"
      }),
    /Choose either Cloudflare Tunnel token mode/
  );
  assert.throws(
    () =>
      resolveCloudflareExposeOptions({
        hostname: "runtime.example.com",
        tunnel: "my-tunnel",
        bootstrapSecret: "secret-123"
      }),
    /Provide either --token/
  );
  assert.throws(
    () =>
      resolveCloudflareExposeOptions({
        hostname: "runtime.example.com",
        configPath: "/tmp/cloudflare.yml",
        bootstrapSecret: "secret-123"
      }),
    /requires --tunnel/
  );
  assert.throws(
    () =>
      resolveCloudflareExposeOptions({
        hostname: "runtime.example.com",
        tunnel: "my-tunnel",
        configPath: "/tmp/cloudflare.yml",
        credentialsFile: "/tmp/creds.json",
        bootstrapSecret: "secret-123"
      }),
    /Do not also pass --credentials-file/
  );
  assert.throws(
    () =>
      resolveCloudflareExposeOptions({
        publicUrl: "http://runtime.example.com",
        token: "token-123",
        bootstrapSecret: "secret-123"
      }),
    /must use https/
  );
});

function waitForLoggedUrl(logs) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      const text = logs.join("\n");
      const match = text.match(/https?:\/\/[^\s]+/u);
      if (match) {
        resolve(match[0]);
        return;
      }
      if (Date.now() - startedAt > 5000) {
        reject(new Error("Timed out waiting for onboarding URL."));
        return;
      }
      setTimeout(check, 25);
    };
    check();
  });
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
