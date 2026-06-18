#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";

const options = parseArgs(process.argv.slice(2));
const baseUrl = normalizeOrigin(options.baseUrl ?? "https://vynodea.dev");
const port = Number(options.port ?? (await freePort(3988)));
const state = randomBytes(24).toString("base64url");
const owner = options.owner;
const appName = options.name ?? "Vynodea Remote";
const repoRoot = new URL("../", import.meta.url).pathname;
const callbackUrl = `http://127.0.0.1:${port}/callback`;
const setupUrl = `${baseUrl}/api/github/install/callback`;

const manifest = {
  name: appName,
  url: baseUrl,
  description: "Central Vynodea GitHub App for repository import, safe workspace preparation, and PR publishing.",
  redirect_url: callbackUrl,
  callback_urls: [setupUrl],
  setup_url: setupUrl,
  public: true,
  request_oauth_on_install: false,
  default_permissions: {
    contents: "write",
    pull_requests: "write"
  },
  default_events: []
};

let done;
const donePromise = new Promise((resolve, reject) => {
  done = { resolve, reject };
});

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    if (url.pathname === "/") {
      sendHtml(res, 200, landingPage());
      return;
    }
    if (url.pathname === "/callback") {
      const code = url.searchParams.get("code");
      const returnedState = url.searchParams.get("state");
      if (!code) throw new Error("GitHub did not return an app manifest code.");
      if (returnedState !== state) throw new Error("GitHub App manifest state did not match.");
      const app = await convertManifest(code);
      if (!app.pem || !app.id || !app.slug) {
        throw new Error("GitHub manifest conversion did not return id, slug, and private key.");
      }
      await putCloudflareSecret(String(app.pem));
      sendHtml(res, 200, successPage(app));
      done.resolve(app);
      server.close();
      return;
    }
    sendText(res, 404, "Not found");
  } catch (error) {
    sendHtml(res, 500, errorPage(error));
    done.reject(error);
    server.close();
  }
});

server.listen(port, "127.0.0.1", async () => {
  const url = `http://127.0.0.1:${port}/`;
  console.log(`Central GitHub App setup helper listening at ${url}`);
  console.log("Opening your browser. Create the GitHub App, then this helper will set the Cloudflare private-key secret.");
  await openUrl(url);
});

const app = await donePromise;
console.log("");
console.log("GitHub App created and private key stored in Cloudflare.");
console.log(`VYNODEA_GITHUB_APP_ID=${app.id}`);
console.log(`VYNODEA_GITHUB_APP_SLUG=${app.slug}`);
console.log(`GitHub App URL=${app.html_url ?? ""}`);

function landingPage() {
  const action = owner
    ? `https://github.com/organizations/${encodeURIComponent(owner)}/settings/apps/new?state=${encodeURIComponent(state)}`
    : `https://github.com/settings/apps/new?state=${encodeURIComponent(state)}`;
  const hiddenManifest = escapeHtml(JSON.stringify(manifest));
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Create Vynodea GitHub App</title>
    <style>
      body { margin: 0; font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #1c1917; background: #faf9f7; }
      main { max-width: 720px; margin: 8vh auto; padding: 24px; background: white; border: 1px solid #e7e5e4; border-radius: 10px; }
      h1 { margin: 0 0 8px; font-size: 24px; }
      p { color: #57534e; }
      code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; }
      button { min-height: 40px; padding: 0 16px; border: 0; border-radius: 6px; background: #0f766e; color: white; font-weight: 650; cursor: pointer; }
      dl { display: grid; grid-template-columns: 150px minmax(0, 1fr); gap: 8px 12px; margin: 20px 0; }
      dt { color: #78716c; }
      dd { margin: 0; overflow-wrap: anywhere; }
    </style>
  </head>
  <body>
    <main>
      <h1>Create the central Vynodea GitHub App</h1>
      <p>GitHub will show the app settings before creating it. After creation, GitHub redirects back here and this helper stores the generated private key as a Cloudflare Worker secret.</p>
      <dl>
        <dt>Name</dt><dd>${escapeHtml(appName)}</dd>
        <dt>Owner</dt><dd>${owner ? escapeHtml(owner) : "your personal GitHub account"}</dd>
        <dt>Setup URL</dt><dd><code>${escapeHtml(setupUrl)}</code></dd>
        <dt>Permissions</dt><dd>Contents write, Pull requests write, Metadata read (automatic)</dd>
      </dl>
      <form action="${action}" method="post">
        <input type="hidden" name="manifest" value="${hiddenManifest}">
        <button type="submit">Create GitHub App</button>
      </form>
    </main>
  </body>
</html>`;
}

function successPage(app) {
  return `<!doctype html><meta charset="utf-8"><title>GitHub App Created</title>
<body style="font: 15px/1.5 ui-sans-serif, system-ui; max-width: 720px; margin: 8vh auto;">
  <h1>GitHub App created</h1>
  <p>The private key was stored as <code>VYNODEA_GITHUB_APP_PRIVATE_KEY</code> in Cloudflare.</p>
  <p><code>VYNODEA_GITHUB_APP_ID=${escapeHtml(String(app.id))}</code></p>
  <p><code>VYNODEA_GITHUB_APP_SLUG=${escapeHtml(String(app.slug))}</code></p>
  <p>You can close this tab.</p>
</body>`;
}

function errorPage(error) {
  const message = error instanceof Error ? error.message : String(error);
  return `<!doctype html><meta charset="utf-8"><title>GitHub App Error</title>
<body style="font: 15px/1.5 ui-sans-serif, system-ui; max-width: 720px; margin: 8vh auto;">
  <h1>GitHub App setup failed</h1>
  <pre>${escapeHtml(message)}</pre>
</body>`;
}

async function convertManifest(code) {
  const response = await fetch(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: "POST",
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "vynodea"
    }
  });
  if (!response.ok) {
    throw new Error(`GitHub manifest conversion failed: HTTP ${response.status} ${await response.text()}`);
  }
  return response.json();
}

async function putCloudflareSecret(pem) {
  await new Promise((resolve, reject) => {
    const child = spawn(
      "pnpm",
      ["--filter", "@vynodea/control-plane", "exec", "wrangler", "secret", "put", "VYNODEA_GITHUB_APP_PRIVATE_KEY"],
      {
        cwd: repoRoot,
        stdio: ["pipe", "inherit", "inherit"]
      }
    );
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`wrangler secret put exited with code ${code}`));
    });
    child.stdin.end(pem);
  });
}

function parseArgs(args) {
  const parsed = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--owner") parsed.owner = args[++index];
    else if (arg === "--name") parsed.name = args[++index];
    else if (arg === "--base-url") parsed.baseUrl = args[++index];
    else if (arg === "--port") parsed.port = args[++index];
    else if (arg === "--help") {
      console.log("Usage: node scripts/create-central-github-app.mjs [--owner ORG] [--name NAME] [--base-url URL] [--port PORT]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return parsed;
}

async function openUrl(url) {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  await new Promise((resolve) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.once("error", resolve);
    child.once("exit", resolve);
    child.unref();
  });
}

function normalizeOrigin(input) {
  const url = new URL(input);
  if (!["https:", "http:"].includes(url.protocol)) throw new Error("Base URL must be http or https.");
  url.pathname = "";
  url.search = "";
  url.hash = "";
  return url.href.replace(/\/$/, "");
}

function sendHtml(res, status, body) {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
  res.end(body);
}

function sendText(res, status, body) {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  res.end(body);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

async function freePort(start) {
  for (let port = start; port < start + 30; port += 1) {
    if (await canBind(port)) return port;
  }
  throw new Error(`Could not find a free setup port near ${start}.`);
}

function canBind(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}
