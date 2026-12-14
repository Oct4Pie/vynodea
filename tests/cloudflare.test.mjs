import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import timers from "node:timers/promises";
import { checkRemoteCapacity, doctorCloudProfile, loadCloudProfile, startCloudLogin, waitForCloudProfileReady } from "../apps/cli/dist/cloudProfile.js";
import {
  buildCloudflaredCommand,
  buildCloudflaredQuickCommand,
  createCloudflareTunnelConfig,
  deriveProjectTunnelName,
  extractQuickTunnelUrl,
  planProjectCloudflarePaths,
  pruneStaleVynodeaCloudflareTunnels,
  resolveCloudflareExposeOptions,
  startCloudflareExposure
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

test("Remote keeps the IPv6 bind host bare and brackets the tunnel origin", () => {
  const options = resolveCloudflareExposeOptions({ quick: true, localHost: "::1", bootstrapSecret: "test" });
  assert.equal(options.localHost, "::1");
  assert.equal(options.localUrl, "http://[::1]:3939");
  assert.equal(buildCloudflaredQuickCommand(options).args.at(-1), options.localUrl);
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
    publicUrl: "https://alice-rt.vynodea.dev",
    registerUrl: "https://vynodea.dev/",
    connectorToken: "vyn_rt_secret"
  });
  assert.equal(resolved.mode, "quick");
  assert.equal(resolved.authMode, "central");
  assert.equal(resolved.publicUrl, "https://alice-rt.vynodea.dev");
  assert.equal(resolved.registerUrl, "https://vynodea.dev");
  assert.equal(resolved.connectorToken, "vyn_rt_secret");
});

test("Cloudflare commands can force HTTP/2 transport for WARP compatibility", () => {
  const quick = resolveCloudflareExposeOptions({
    quick: true,
    localPort: 4949,
    bootstrapSecret: "secret-123",
    tunnelProtocol: "http2"
  });
  assert.deepEqual(buildCloudflaredQuickCommand(quick).args, ["tunnel", "--protocol", "http2", "--no-autoupdate", "--url", "http://127.0.0.1:4949"]);

  const named = resolveCloudflareExposeOptions({
    hostname: "runtime.example.com",
    tunnel: "my-tunnel",
    configPath: "/tmp/cloudflare.yml",
    bootstrapSecret: "secret-123",
    tunnelProtocol: "http2"
  });
  assert.deepEqual(buildCloudflaredCommand(named).args, ["--config", "/tmp/cloudflare.yml", "tunnel", "--protocol", "http2", "--no-autoupdate", "run", "my-tunnel"]);
});

test("CLI help separates Vynodea Remote from user-owned Cloudflare tunnels", () => {
  const cli = path.resolve("apps/cli/dist/index.js");
  const rootHelp = execFileSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
  assert.match(rootHelp, /remote\s+Manage Vynodea Remote hosted access/u);
  assert.match(rootHelp, /tunnel\s+Expose the local runtime through a user-owned tunnel/u);
  assert.doesNotMatch(rootHelp, /^\s+(cloud|expose|login|advanced)\s/mu);

  const remoteHelp = execFileSync(process.execPath, [cli, "remote", "--help"], { encoding: "utf8" });
  assert.match(remoteHelp, /connect\s+Start the local runtime and connect it/u);
  assert.match(remoteHelp, /not a Cloudflare account\s+login/u);

  const tunnelHelp = execFileSync(process.execPath, [cli, "tunnel", "cloudflare", "--help"], { encoding: "utf8" });
  assert.match(tunnelHelp, /user-owned Cloudflare Tunnel/u);
  assert.doesNotMatch(tunnelHelp, /connector-token|--register|--quick/u);
});

test("remote capacity preflight fails before starting a hosted connector", async () => {
  const control = await startHttpServer((req, res) => {
    if (req.url?.startsWith("/api/remote/capacity")) {
      return sendJson(res, 200, {
        available: false,
        active: 1000,
        max: 1000,
        reason: "global_limit",
        message: "Vynodea Remote is at capacity (1000/1000 remote slots in use).",
        fallbackCommand: "vynodea tunnel cloudflare --quick --bootstrap-secret <secret>"
      });
    }
    return sendJson(res, 404, { error: "not_found" });
  });
  try {
    await assert.rejects(
      () => checkRemoteCapacity({ controlUrl: control.url }),
      /Vynodea Remote is at capacity[\s\S]*vynodea tunnel cloudflare --quick/u
    );
  } finally {
    await control.close();
  }
});

test("Cloudflare expose rejects unsupported tunnel protocols", async () => {
  await assert.rejects(
    () =>
      startCloudflareExposure({
        quick: true,
        bootstrapSecret: "secret-123",
        tunnelProtocol: "bogus"
      }),
    /protocol must be one of/
  );
});

test("Cloudflare quick registration reports invalid connector tokens without masking the error", async () => {
  const cloudflaredBin = await createFakeCloudflared();
  const localPort = await freePort();
  const register = await startHttpServer((req, res) => {
    if (req.url === "/api/connectors/alice/target" && req.method === "POST") {
      return sendJson(res, 401, { error: "Invalid connector token." });
    }
    sendJson(res, 404, { error: "not_found" });
  });
  try {
    await assert.rejects(
      () =>
        startCloudflareExposure({
          quick: true,
          authMode: "central",
          publicUrl: "https://alice-rt.vynodea.dev",
          registerUrl: register.url,
          connectorToken: "stale-token",
          cloudflaredBin,
          localPort
        }),
      /Vynodea rejected the saved connector token[\s\S]*vynodea remote login/
    );
  } finally {
    await register.close();
    await fs.rm(path.dirname(cloudflaredBin), { recursive: true, force: true });
  }
});

async function waitUntil(condition) {
  for (let i = 0; i < 250; i++) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("timed out waiting for fake cloudflared");
}

async function supervised(t, { replacement = "normal", respond, interval } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-supervisor-"));
  const home = process.env.VYNODEA_HOME;
  process.env.VYNODEA_HOME = dir;
  const cloudflaredBin = path.join(dir, "cloudflared");
  const file = path.join(dir, "pids");
  await fs.writeFile(cloudflaredBin, `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv.includes("--version")) process.exit(0);
const file = ${JSON.stringify(file)};
fs.appendFileSync(file, process.pid + "\\n");
const n = fs.readFileSync(file, "utf8").trim().split("\\n").length;
const mode = n === 1 ? "normal" : ${JSON.stringify(replacement)};
if (mode === "fail") process.exit(1);
if (mode === "split") {
  process.stderr.write("INF |  https://fake-" + n + ".trycloud");
  setTimeout(() => {
    console.log("INF unrelated stdout");
    process.stderr.write("flare.com  |\\nINF Registered tunnel ");
    setTimeout(() => console.error("connection"), 100);
  }, 100);
} else if (mode !== "silent") console.error("INF |  https://fake-" + n + ".trycloudflare.com  |");
if (mode === "normal") console.error("INF Registered tunnel connection");
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  const targets = [];
  const register = await startHttpServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { targetUrl } = JSON.parse(raw);
    targets.push(targetUrl);
    if (respond?.(res, targets.length)) return;
    const runtime = { runtimeId: "rt_1", slug: "alice", publicUrl: "https://alice-rt.vynodea.dev", mcpUrl: "https://alice-rt.vynodea.dev/mcp", status: "connected" };
    sendJson(res, 200, { ok: true, targetUrl, runtime, heartbeatIntervalMs: interval });
  });
  let handle;
  t.after(async () => {
    await handle?.close();
    await register.close();
    if (home === undefined) delete process.env.VYNODEA_HOME;
    else process.env.VYNODEA_HOME = home;
    await fs.rm(dir, { recursive: true, force: true });
  });
  handle = await startCloudflareExposure({
    quick: true, authMode: "central", publicUrl: "https://alice-rt.vynodea.dev", registerUrl: register.url,
    connectorToken: "test", cloudflaredBin, localPort: await freePort(), tunnelProtocol: "http2"
  });
  const pids = async () => (await fs.readFile(file, "utf8")).trim().split("\n").map(Number);
  const homes = async () => (await fs.readdir(dir)).filter((name) => name.startsWith("cloudflare-quick-home-"));
  const crash = async () => process.kill((await pids()).at(-1), "SIGKILL");
  return { handle, targets, pids, homes, crash, cloudflaredBin };
}

test("remote connect replaces a dead tunnel, reclaims its home and backs off a second crash", async (t) => {
  const { handle, targets, pids, homes, crash } = await supervised(t);
  await crash();
  await waitUntil(() => handle.tunnel.publicUrl === "https://fake-2.trycloudflare.com");
  assert.deepEqual(targets, ["https://fake-1.trycloudflare.com", "https://fake-2.trycloudflare.com"]);
  assert.equal(handle.publicUrl, "https://alice-rt.vynodea.dev");
  assert.equal((await homes()).length, 1);
  let settled = false;
  void handle.tunnel.exited.then(() => (settled = true));
  await crash();
  await waitUntil(async () => (await homes()).length === 0);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal((await pids()).length, 2);
  assert.equal(settled, false);
  await handle.close();
  await handle.tunnel.exited;
});

test("a replacement can report its URL and readiness across separate writes", async (t) => {
  const { handle, targets, crash } = await supervised(t, { replacement: "split" });
  await crash();
  await waitUntil(() => handle.tunnel.publicUrl === "https://fake-2.trycloudflare.com");
  assert.deepEqual(targets, ["https://fake-1.trycloudflare.com", "https://fake-2.trycloudflare.com"]);
});

for (const replacement of ["silent", "connecting", "registering", "pending", "fail"]) {
  test(`closing remote connect cancels a ${replacement} replacement`, { timeout: 12_000 }, async (t) => {
    let waiting = false;
    const realTimeout = timers.setTimeout;
    t.mock.method(timers, "setTimeout", (ms, ...args) => {
      if (ms === 5_000) waiting = true;
      return realTimeout(ms, ...args);
    });
    const { handle, pids, homes, crash, targets } = await supervised(t, {
      replacement: ["pending", "registering"].includes(replacement) ? "normal" : replacement,
      respond(res, count) {
        if (count === 1) return false;
        if (replacement === "registering") sendJson(res, 400, { error: "Connector target health check failed" });
        return true;
      }
    });
    await crash();
    await waitUntil(async () => (await pids()).length === 2);
    if (replacement === "fail" || replacement === "registering") await waitUntil(() => waiting);
    if (replacement === "pending") await waitUntil(() => targets.length === 2);
    if (replacement === "connecting") await new Promise((resolve) => setTimeout(resolve, 200));
    const second = (await pids())[1];
    const start = Date.now();
    await handle.close();
    await handle.tunnel.exited;
    assert.ok(Date.now() - start < 4000);
    assert.throws(() => process.kill(second, 0), { code: "ESRCH" });
    assert.deepEqual(await homes(), []);
    if (replacement === "fail") {
      await new Promise((resolve) => setTimeout(resolve, 5100));
      assert.equal((await pids()).length, 2);
    }
  });
}

for (const interval of [undefined, 300_000]) {
  test(`heartbeat uses ${interval ?? "legacy"} timing, tolerates outages and stops on rejection`, { timeout: 8000 }, async (t) => {
    const realTimeout = timers.setTimeout;
    const waits = [];
    t.mock.method(timers, "setTimeout", (ms, ...args) => {
      if (ms >= 60_000) {
        waits.push(ms);
        return realTimeout(20, ...args);
      }
      return realTimeout(ms, ...args);
    });
    const { handle, pids, homes, targets } = await supervised(t, {
      interval,
      respond(res, count) {
        if (count === 1) return false;
        sendJson(res, count === 2 ? 503 : 401, { error: "test response" });
        return true;
      }
    });
    await assert.rejects(handle.tunnel.exited, { name: "ConnectorTokenRejectedError" });
    assert.deepEqual(waits, [interval ?? 60_000, interval ?? 60_000]);
    assert.equal(targets.length, 3);
    assert.equal((await pids()).length, 1);
    assert.deepEqual(await homes(), []);
  });
}

test("a suspended connector stops without asking for a new token", { timeout: 8000 }, async (t) => {
  const realTimeout = timers.setTimeout;
  t.mock.method(timers, "setTimeout", (ms, ...args) => realTimeout(ms >= 60_000 ? 20 : ms, ...args));
  const { handle, homes, targets } = await supervised(t, {
    respond(res, count) {
      if (count === 1) return false;
      sendJson(res, 403, { error: "This account is suspended." });
      return true;
    }
  });
  await assert.rejects(handle.tunnel.exited, /denied the connector update/);
  assert.equal(targets.length, 2);
  assert.deepEqual(await homes(), []);
});

test("losing the cloudflared executable stops automatic restarts", { timeout: 8000 }, async (t) => {
  const { handle, crash, cloudflaredBin, homes } = await supervised(t);
  await fs.unlink(cloudflaredBin);
  await crash();
  await assert.rejects(handle.tunnel.exited, /Cannot start cloudflared/);
  assert.deepEqual(await homes(), []);
});

// A control plane that knows one setup code per runtime and lets each be used once.
async function fakeSetupControlPlane(codes, { delayMs = 0 } = {}) {
  const unused = new Map(Object.entries(codes));
  const exchanges = [];
  exchanges.verifiers = [];
  const server = await startHttpServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/api/local-setup/exchange") return sendJson(res, 404, { error: "not found" });
    exchanges.push(Date.now());
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    exchanges.verifiers.push(body.verifier);
    const code = body.code.replace(/[\s-]/g, "").toUpperCase();
    const slug = unused.get(code);
    if (!slug) return sendJson(res, 400, { error: "That setup code is not valid or has expired." });
    unused.delete(code);
    sendJson(res, 200, {
      runtimeId: `rt_${slug}`,
      slug,
      publicUrl: `https://${slug}-rt.vynodea.dev`,
      mcpUrl: `https://${slug}-rt.vynodea.dev/mcp`,
      connectorToken: `vyn_rt_${slug}_secret`
    });
  });
  return { ...server, exchanges };
}

async function withLoginHome(prefix, run) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const previousHome = process.env.VYNODEA_HOME;
  const previousLog = console.log;
  const logs = [];
  process.env.VYNODEA_HOME = home;
  console.log = (...args) => logs.push(args.join(" "));
  try {
    await run(logs);
  } finally {
    console.log = previousLog;
    if (previousHome === undefined) delete process.env.VYNODEA_HOME;
    else process.env.VYNODEA_HOME = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  }
}

const ALICE_CODE = "A1B2-C3D4-E5F6-G7H8-J9K0-MNPQ";

test("remote login takes the setup code from the browser redirect", async () => {
  const control = await fakeSetupControlPlane({ [ALICE_CODE.replaceAll("-", "")]: "alice" });
  try {
    await withLoginHome("vynodea-cloud-login-", async (logs) => {
      const callbackPort = await freePort();
      const loginPromise = startCloudLogin({ controlUrl: control.url, callbackPort, openBrowser: false });
      const onboarding = new URL(await waitForLoggedUrl(logs));
      const nonce = onboarding.searchParams.get("nonce");
      const callback = new URL(onboarding.searchParams.get("localSetup"));
      assert.equal(callback.href, `http://127.0.0.1:${callbackPort}/callback`);

      // A redirect from anywhere else carries the wrong state and is turned away.
      const forged = await fetch(`${callback.href}?code=${ALICE_CODE}&state=attacker`);
      assert.equal(forged.status, 400);
      assert.match(await forged.text(), /isn't for this login/);

      // A code the control plane rejects leaves the login waiting.
      const bad = await fetch(`${callback.href}?code=ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ&state=${nonce}`);
      assert.equal(bad.status, 400);
      assert.match(await bad.text(), /not valid or has expired/);

      const page = await fetch(`${callback.href}?code=${ALICE_CODE}&state=${nonce}`);
      assert.equal(page.status, 200);
      assert.match(page.headers.get("content-type"), /text\/html/);
      assert.match(await page.text(), /linked to alice/);

      const profile = await loginPromise;
      // The CLI proves it started this login: the verifier hashes to the challenge in the link.
      const verifier = control.exchanges.verifiers.at(-1);
      assert.equal(createHash("sha256").update(verifier).digest("base64url"), onboarding.searchParams.get("challenge"));
      assert.equal(profile.mcpUrl, "https://alice-rt.vynodea.dev/mcp");
      assert.equal(profile.connectorToken, "vyn_rt_alice_secret");
      assert.equal(profile.runtimeId, "rt_alice");
      assert.equal(profile.controlUrl, control.url);
      assert.equal((await loadCloudProfile()).publicUrl, "https://alice-rt.vynodea.dev");
      await assert.rejects(() => fetch(`http://127.0.0.1:${callbackPort}/health`));
    });
  } finally {
    await control.close();
  }
});

test("remote login accepts a pasted setup code", async () => {
  const control = await fakeSetupControlPlane({ A1B2C3D4E5F6G7H8J9K0MNPQ: "paste" });
  const codeInput = new PassThrough();
  try {
    await withLoginHome("vynodea-cloud-login-code-", async (logs) => {
      const loginPromise = startCloudLogin({ controlUrl: control.url, callbackPort: await freePort(), openBrowser: false, codeInput });
      await waitForLoggedUrl(logs);

      codeInput.write("not-a-code\n");
      codeInput.write("ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ\n");
      // A code from any setup page works here, whatever this CLI's own nonce is.
      codeInput.write("  a1b2 c3d4-e5f6 g7h8 j9k0 mnpq  \n");

      const profile = await loginPromise;
      assert.equal(profile.connectorToken, "vyn_rt_paste_secret");
      assert.equal((await loadCloudProfile()).mcpUrl, "https://paste-rt.vynodea.dev/mcp");
      assert.ok(logs.some((line) => line.includes("doesn't look like a setup code")));
      assert.ok(logs.some((line) => line.includes("not valid or has expired")));
    });
  } finally {
    await control.close();
  }
});

test("remote login checks one setup code at a time and says so when saving fails", async () => {
  const control = await fakeSetupControlPlane(
    { A1B2C3D4E5F6G7H8J9K0MNPQ: "first", B1B2C3D4E5F6G7H8J9K0MNPQ: "second", C1B2C3D4E5F6G7H8J9K0MNPQ: "third" },
    { delayMs: 200 }
  );
  const codeInput = new PassThrough();
  try {
    await withLoginHome("vynodea-cloud-login-busy-", async (logs) => {
      const home = process.env.VYNODEA_HOME;
      const loginPromise = startCloudLogin({ controlUrl: control.url, callbackPort: await freePort(), openBrowser: false, codeInput });
      const onboarding = new URL(await waitForLoggedUrl(logs));
      const callback = `${onboarding.searchParams.get("localSetup")}?state=${onboarding.searchParams.get("nonce")}`;

      // The profile can't be written: the browser hears it failed, and the login keeps waiting.
      const blocker = path.join(home, "not-a-folder");
      await fs.writeFile(blocker, "");
      process.env.VYNODEA_HOME = path.join(blocker, "home");
      const failed = await fetch(`${callback}&code=C1B2C3D4E5F6G7H8J9K0MNPQ`);
      assert.equal(failed.status, 400);
      assert.match(await failed.text(), /Couldn&#39;t link|Couldn't link/);
      process.env.VYNODEA_HOME = home;

      // A second code while one is being checked is turned away without spending it.
      const pending = fetch(`${callback}&code=A1B2C3D4E5F6G7H8J9K0MNPQ`);
      await new Promise((resolve) => setTimeout(resolve, 50));
      codeInput.write("B1B2C3D4E5F6G7H8J9K0MNPQ\n");
      assert.equal((await pending).status, 200);
      const profile = await loginPromise;
      assert.equal(profile.slug, "first");
      assert.equal((await loadCloudProfile()).slug, "first");
      assert.equal(control.exchanges.length, 2);
      assert.ok(logs.some((line) => line.includes("Another setup code is being checked")));
    });
  } finally {
    await control.close();
  }
});

test("remote login falls back when the default callback port is busy", async () => {
  const control = await fakeSetupControlPlane({ A1B2C3D4E5F6G7H8J9K0MNPQ: "fallback" });
  const occupied = await listenOnPort(3950);
  try {
    await withLoginHome("vynodea-cloud-login-port-", async (logs) => {
      const loginPromise = startCloudLogin({ controlUrl: control.url, openBrowser: false });
      const onboarding = new URL(await waitForLoggedUrl(logs));
      const callback = new URL(onboarding.searchParams.get("localSetup"));
      assert.notEqual(callback.port, "3950");
      const page = await fetch(`${callback.href}?code=${ALICE_CODE}&state=${onboarding.searchParams.get("nonce")}`);
      assert.equal(page.status, 200);
      assert.equal((await loginPromise).publicUrl, "https://fallback-rt.vynodea.dev");
    });
  } finally {
    await occupied.close();
    await control.close();
  }
});

test("remote doctor checks profile, local runtime, hosted route, and MCP challenge", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-cloud-doctor-"));
  const previousHome = process.env.VYNODEA_HOME;
  process.env.VYNODEA_HOME = home;
  const control = await startHttpServer((req, res) => {
    if (req.url === "/health") return sendJson(res, 200, { ok: true });
    if (req.url === "/api/connectors/127") return sendJson(res, 200, { runtimeId: "rt_1", slug: "127", publicUrl: remote.url, mcpUrl: `${remote.url}/mcp`, status: "connected" });
    sendJson(res, 404, { error: "not_found" });
  });
  const remote = await startHttpServer((req, res) => {
    if (req.url === "/.well-known/oauth-protected-resource") {
      return sendJson(res, 200, { resource: `${remote.url}/mcp`, authorization_servers: [control.url] });
    }
    if (req.url === "/mcp") {
      res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${remote.url}/.well-known/oauth-protected-resource"` });
      res.end("Missing bearer token");
      return;
    }
    sendJson(res, 404, { error: "not_found" });
  });
  const local = await startHttpServer((req, res) => {
    if (req.url === "/health") return sendJson(res, 200, { ok: true });
    sendJson(res, 404, { error: "not_found" });
  });
  try {
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(
      path.join(home, "cloud.json"),
      JSON.stringify(
        {
          current: "default",
          profiles: {
            default: {
              name: "default",
              controlUrl: control.url,
              publicUrl: remote.url,
              mcpUrl: `${remote.url}/mcp`,
              registerUrl: control.url,
              connectorToken: "vyn_rt_secret",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            }
          }
        },
        null,
        2
      )
    );
    const checks = await doctorCloudProfile({ localPort: local.port });
    assert.deepEqual(checks.map((check) => `${check.level}:${check.label}`), [
      "ok:Remote profile",
      "ok:Remote capacity",
      "ok:Connector token",
      "ok:Control plane",
      "ok:Local runtime",
      "ok:Remote runtime route",
      "ok:MCP auth challenge"
    ]);
    await t.test("remote doctor reaches an IPv6 loopback runtime", async (t) => {
      let ipv6;
      try {
        ipv6 = await startHttpServer((req, res) => sendJson(res, 200, { ok: req.url === "/health" }), "::1");
      } catch (error) {
        if (["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes(error.code)) return t.skip("no IPv6 loopback");
        throw error;
      }
      t.after(() => ipv6.close());
      const checks = await doctorCloudProfile({ localHost: "::1", localPort: ipv6.port });
      assert.equal(checks.find((item) => item.label === "Local runtime")?.level, "ok");
    });
  } finally {
    if (previousHome === undefined) delete process.env.VYNODEA_HOME;
    else process.env.VYNODEA_HOME = previousHome;
    await Promise.all([control.close(), remote.close(), local.close()]);
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("remote connect readiness waits for the hosted route before declaring ready", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-cloud-ready-"));
  const previousHome = process.env.VYNODEA_HOME;
  process.env.VYNODEA_HOME = home;
  let remoteHealthAttempts = 0;
  const control = await startHttpServer((req, res) => {
    if (req.url === "/health") return sendJson(res, 200, { ok: true });
    if (req.url === "/api/connectors/127") return sendJson(res, 200, { runtimeId: "rt_1", slug: "127", publicUrl: remote.url, mcpUrl: `${remote.url}/mcp`, status: "connected" });
    sendJson(res, 404, { error: "not_found" });
  });
  const remote = await startHttpServer((req, res) => {
    if (req.url === "/.well-known/oauth-protected-resource") {
      remoteHealthAttempts += 1;
      if (remoteHealthAttempts < 3) return sendJson(res, 530, { error: "edge_not_ready" });
      return sendJson(res, 200, { resource: `${remote.url}/mcp`, authorization_servers: [control.url] });
    }
    if (req.url === "/mcp") {
      res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${remote.url}/.well-known/oauth-protected-resource"` });
      res.end("Missing bearer token");
      return;
    }
    sendJson(res, 404, { error: "not_found" });
  });
  const local = await startHttpServer((req, res) => {
    if (req.url === "/health") return sendJson(res, 200, { ok: true });
    sendJson(res, 404, { error: "not_found" });
  });
  try {
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(
      path.join(home, "cloud.json"),
      JSON.stringify(
        {
          current: "default",
          profiles: {
            default: {
              name: "default",
              controlUrl: control.url,
              publicUrl: remote.url,
              mcpUrl: `${remote.url}/mcp`,
              registerUrl: control.url,
              connectorToken: "vyn_rt_secret",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            }
          }
        },
        null,
        2
      )
    );
    const readiness = await waitForCloudProfileReady({ localPort: local.port, timeoutMs: 2_000, intervalMs: 10 });
    assert.equal(readiness.ready, true);
    assert.equal(remoteHealthAttempts, 3);
  } finally {
    if (previousHome === undefined) delete process.env.VYNODEA_HOME;
    else process.env.VYNODEA_HOME = previousHome;
    await Promise.all([control.close(), remote.close(), local.close()]);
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
  const cwd = "/tmp/work/demo-app";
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
  const cwd = "/tmp/work/demo-app";
  assert.equal(deriveProjectTunnelName(cwd), deriveProjectTunnelName(cwd));
  assert.notEqual(deriveProjectTunnelName(cwd), deriveProjectTunnelName("/tmp/work/another-app"));
  assert.match(deriveProjectTunnelName(cwd), /^vynodea-demo-app-[a-f0-9]{8}$/u);
});

test("Cloudflare prune deletes only stale inactive Vynodea tunnels", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-prune-cloudflared-"));
  const callsPath = path.join(dir, "calls.jsonl");
  const cloudflaredBin = path.join(dir, "cloudflared");
  const tunnels = [
    {
      id: "tun_stale",
      name: "vynodea-old-runtime",
      created_at: "2026-01-01T00:00:00Z",
      conns_inactive_at: "2026-01-02T00:00:00Z",
      connections: []
    },
    {
      id: "tun_active",
      name: "vynodea-active-runtime",
      created_at: "2026-01-01T00:00:00Z",
      status: "healthy",
      connections: [{ id: "conn_1" }]
    },
    {
      id: "tun_fresh",
      name: "vynodea-fresh-runtime",
      created_at: "2026-06-15T00:00:00Z",
      connections: []
    }
  ];
  await fs.writeFile(
    cloudflaredBin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + "\\n");
if (args.includes("--version")) {
  console.log("cloudflared version fake");
  process.exit(0);
}
if (args.includes("list")) {
  console.log(${JSON.stringify(JSON.stringify(tunnels))});
  process.exit(0);
}
if (args.includes("delete")) {
  process.exit(0);
}
process.exit(1);
`,
    { mode: 0o755 }
  );
  try {
    const result = await pruneStaleVynodeaCloudflareTunnels({
      cloudflaredBin,
      certPath: "/tmp/cert.pem",
      staleDays: 30,
      now: new Date("2026-06-17T00:00:00Z")
    });
    assert.equal(result.inspected, 3);
    assert.deepEqual(result.deleted.map((tunnel) => tunnel.name), ["vynodea-old-runtime"]);
    assert.deepEqual(
      result.skipped.map((tunnel) => tunnel.reason).sort(),
      ["active connections", "inactive for less than 30 days"]
    );
    const calls = (await fs.readFile(callsPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(calls.at(-1), ["tunnel", "--origincert", "/tmp/cert.pem", "delete", "tun_stale"]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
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
    /Local authentication mode requires/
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
        publicUrl: "https://alice-rt.vynodea.dev"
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

function startHttpServer(handler, host = "127.0.0.1") {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (!address || typeof address !== "object") {
        reject(new Error("server did not bind"));
        return;
      }
      resolve({
        port: address.port,
        url: `http://${host === "::1" ? "[::1]" : host}:${address.port}`,
        close: () => new Promise((resolveClose, rejectClose) => server.close((error) => (error ? rejectClose(error) : resolveClose())))
      });
    });
  });
}

function listenOnPort(port) {
  const server = net.createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      resolve({
        close: () => new Promise((resolveClose, rejectClose) => server.close((error) => (error ? rejectClose(error) : resolveClose())))
      });
    });
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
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

async function createFakeCloudflared() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-fake-cloudflared-"));
  const file = path.join(dir, "cloudflared");
  await fs.writeFile(
    file,
    `#!/usr/bin/env node
if (process.argv.includes("--version")) {
  console.log("cloudflared version fake");
  process.exit(0);
}
console.error("INF |  https://fake-quick.trycloudflare.com  |");
console.error("INF Registered tunnel connection");
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
    { mode: 0o755 }
  );
  return file;
}
