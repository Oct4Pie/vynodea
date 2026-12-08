import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startControlPlaneServer } from "../apps/control-plane/dist/server/index.js";

const PASSWORD = "correct-horse-battery-staple";

test("dashboard follows sign-out across tabs and after a 401", async (t) => {
  let playwright;
  try {
    playwright = await import("playwright");
  } catch (err) {
    t.skip(`Playwright package not available: ${err.message}`);
    return;
  }

  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-control-plane-ui-"));
  const port = await freePort();
  const handle = await startControlPlaneServer({ config: configFor(dataDir, port) });
  let browser;
  try {
    try {
      browser = await playwright.chromium.launch({ headless: true });
    } catch (err) {
      t.skip(`Playwright Chromium browser is not available: ${err.message}`);
      return;
    }

    const signup = await fetch(`${handle.url}/api/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "tabs@example.com", password: PASSWORD })
    });
    assert.equal(signup.status, 200);
    const [name, value] = signup.headers.get("set-cookie").split(";")[0].split("=");

    const context = await browser.newContext();
    await context.addCookies([{ name, value, url: handle.url }]);
    const first = await context.newPage();
    const second = await context.newPage();
    await first.goto(`${handle.url}/#/`);
    await second.goto(`${handle.url}/#/runtimes/new`);
    await first.getByRole("heading", { name: "Runtimes" }).waitFor();
    await second.getByRole("heading", { name: "Create a runtime" }).waitFor();

    await first.getByRole("button", { name: /tabs@example.com/ }).click();
    await first.getByRole("menuitem", { name: "Sign out" }).click();
    await first.getByRole("heading", { name: /Turn any MCP client/ }).waitFor();

    // The other tab hears about it and asks for sign-in, keeping its page.
    await second.getByRole("heading", { name: "Sign in to Vynodea" }).waitFor({ timeout: 10_000 });
    await second.getByText("You were signed out.").waitFor();
    assert.equal(new URL(second.url()).hash, "#/runtimes/new");

    await second.getByLabel("Email").fill("tabs@example.com");
    await second.getByLabel("Password").fill(PASSWORD);
    await second.getByRole("button", { name: "Sign in" }).click();
    await second.getByRole("heading", { name: "Create a runtime" }).waitFor();
    await first.getByRole("heading", { name: "Runtimes" }).waitFor({ timeout: 10_000 });

    // A session revoked on the server shows up as a 401 on the next API call.
    const cookies = await context.cookies(handle.url);
    const session = cookies.find((cookie) => cookie.name === name);
    await fetch(`${handle.url}/api/auth/logout`, { method: "POST", headers: { cookie: `${name}=${session.value}` } });
    // Hash navigation, not a reload, so only the Account page's API calls can notice.
    await second.evaluate(() => {
      window.location.hash = "#/account";
    });
    await second.getByRole("heading", { name: "Sign in to Vynodea" }).waitFor({ timeout: 10_000 });
    assert.equal(new URL(second.url()).hash, "#/account");
    assert.equal(await second.getByText("tabs@example.com").count(), 0);
    await context.close();
  } finally {
    await browser?.close();
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

function configFor(dataDir, port) {
  return {
    host: "127.0.0.1",
    port,
    publicBaseUrl: `http://127.0.0.1:${port}`,
    dataDir,
    statePath: path.join(dataDir, "state.json"),
    rootDomain: "vynodea.dev",
    runtimeLocalService: "http://127.0.0.1:3939",
    maxRuntimesPerUser: 3,
    maxRemoteRuntimes: 1000,
    mcpOAuth: { issuer: `http://127.0.0.1:${port}`, accessTokenTtlSeconds: 3600, refreshTokenTtlSeconds: 2592000 },
    auth: { mode: "password", sessionCookieName: "vynodea_session", sessionTtlSeconds: 2592000 },
    cloudflare: { mode: "mock", apiBaseUrl: "https://api.cloudflare.com/client/v4" },
    githubApp: { apiBaseUrl: "https://api.github.com", webBaseUrl: "https://github.com", customAppMode: "local-only" },
    skipConnectorHandshake: true
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}
