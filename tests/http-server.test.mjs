import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StreamableHTTPClientTransport } from "../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js";
import { exportJWK, generateKeyPair, SignJWT } from "../apps/server/node_modules/jose/dist/webapi/index.js";
import { startHttpServer } from "../apps/server/dist/mcp/httpServer.js";
import { RuntimeController } from "../apps/server/dist/runtime/runtimeController.js";
import { runAsOperator } from "../apps/server/dist/runtime/actorContext.js";
import { TOOL_SCOPES } from "../packages/shared/dist/index.js";

class FakeProvider {
  async createWorkspace() {}
  async destroyWorkspace() {}
  async startWorkspace() {}
  async recreateWorkspace() {}
  async stopWorkspace() {}
  async getWorkspaceStatus() {
    return "running";
  }
  async exec(input) {
    return {
      exitCode: 0,
      stdout: `ran:${input.cmd}`,
      stderr: "",
      timedOut: false,
      risk: "safe"
    };
  }
  async setupExec(input) {
    return {
      exitCode: 0,
      stdout: `setup:${input.cmd}`,
      stderr: "",
      timedOut: false,
      risk: "safe"
    };
  }
  async clearSetupCache() {}
  async listSetupCaches(workspaces) {
    return workspaces.map((workspace) => ({
      image: workspace.setupCacheImage ?? `vynodea-workspace-${workspace.id}:setup`,
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      status: workspace.setupCacheStatus ?? "missing",
      active: workspace.setupCacheStatus === "ready"
    }));
  }
  async pruneSetupCaches({ workspaces, mode }) {
    return (await this.listSetupCaches(workspaces)).filter((entry) => mode === "all" || entry.status !== "ready");
  }
  async listOrphanResources() {
    return [];
  }
  async pruneOrphanResources() {
    return [];
  }
  async startProcess(input) {
    const child = spawn("bash", ["-lc", input.cmd], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    return { child, signal: async (signal) => process.kill(-child.pid, signal) };
  }
  async listServices() {
    return [];
  }
  async getServiceLogs() {
    return "";
  }
  async applyNetworkPolicy() {}
  async restartService() {}
  async exposePort() {
    return { host: "127.0.0.1", hostPort: 39000, url: "http://127.0.0.1:39000" };
  }
  async closePort() {}
}

test("streamable HTTP exposes MCP tools and handles tool calls", async () => {
  await withHttpServer(async ({ url }) => {
    const client = new Client({ name: "http-test", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(url));
    await client.connect(transport);
    const tools = await client.listTools();
    assert.ok(tools.tools.every((tool) => /^[a-zA-Z0-9_-]{1,64}$/.test(tool.name)));
    assert.deepEqual(
      tools.tools.map((tool) => tool.name).sort(),
      [
        "approval_manage",
        "audit_list",
        "browser_manage",
        "exec_inspect",
        "exec_manage",
        "fs_inspect",
        "fs_manage",
        "git_inspect",
        "git_manage",
        "github_manage",
        "network_manage",
        "preview_manage",
        "runtime_status",
        "secrets_manage",
        "service_manage",
        "task_manage",
        "workspace_inspect",
        "workspace_manage"
      ]
    );
    assert.ok(tools.tools.some((tool) => tool.name === "workspace_manage"));
    assert.ok(tools.tools.some((tool) => tool.name === "fs_manage"));
    assert.ok(tools.tools.find((tool) => tool.name === "fs_manage")?.inputSchema?.properties?.action?.enum?.includes("apply_patch"));
    assert.equal(tools.tools.find((tool) => tool.name === "audit_list")?.annotations?.readOnlyHint, true);
    assert.equal(tools.tools.find((tool) => tool.name === "fs_manage")?.annotations?.destructiveHint, true);
    assert.equal(tools.tools.find((tool) => tool.name === "exec_manage")?.annotations?.openWorldHint, true);
    assert.ok(tools.tools.find((tool) => tool.name === "workspace_manage")?.outputSchema);
    assert.ok(!tools.tools.some((tool) => tool.name === "template_list"));
    const templates = await client.callTool({ name: "workspace_manage", arguments: { action: "templates" } });
    assert.match(templates.content[0].text, /blank-node/);
    assert.ok(Array.isArray(templates.structuredContent?.result));
    const imagePresets = await client.callTool({ name: "workspace_manage", arguments: { action: "runtime_image_presets" } });
    assert.match(imagePresets.content[0].text, /node:22-bookworm/);
    const setupTemplates = await client.callTool({ name: "workspace_manage", arguments: { action: "setup_script_templates" } });
    assert.match(setupTemplates.content[0].text, /pnpm install/);
    const status = await client.callTool({ name: "runtime_status", arguments: {} });
    assert.equal(status.structuredContent?.audit, "enabled");
    await transport.close();
  });
});

test("MCP tool calls are gated as agent calls even when the server starts in an operator context", async () => {
  await withHttpServer(async ({ url }) => {
    const client = new Client({ name: "http-approval-test", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(url));
    await client.connect(transport);
    const created = await client.callTool({ name: "workspace_manage", arguments: { action: "create", name: "gated" } });
    const workspaceId = created.structuredContent?.result?.id ?? JSON.parse(created.content[0].text).id;
    const risky = await client.callTool({ name: "exec_manage", arguments: { action: "run", workspaceId, cmd: "git push origin main" } });
    assert.equal(risky.isError, true);
    assert.match(risky.content[0].text, /Approval required \(Commands\)/);
    const respond = await client.callTool({ name: "approval_manage", arguments: { action: "list" } });
    const [approval] = respond.structuredContent?.result ?? JSON.parse(respond.content[0].text);
    assert.equal(approval.status, "pending");
    const selfApprove = await client.callTool({ name: "approval_manage", arguments: { action: "respond", approvalId: approval.id, decision: "approved", password: "guess" } });
    assert.equal(selfApprove.isError, true);
    await transport.close();
  }, { startAsOperator: true });
});

test("full tool profile also exposes legacy granular tools", async () => {
  const previous = process.env.VYNODEA_TOOL_PROFILE;
  process.env.VYNODEA_TOOL_PROFILE = "full";
  try {
    await withHttpServer(async ({ url }) => {
      const client = new Client({ name: "http-full-tools-test", version: "0.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(url));
      await client.connect(transport);
      const tools = await client.listTools();
      assert.ok(tools.tools.every((tool) => /^[a-zA-Z0-9_-]{1,64}$/.test(tool.name)));
      assert.ok(tools.tools.some((tool) => tool.name === "workspace_manage"));
      assert.ok(tools.tools.some((tool) => tool.name === "workspace_create"));
      assert.ok(tools.tools.some((tool) => tool.name === "fs_write"));
      assert.ok(tools.tools.some((tool) => tool.name === "fs_apply_patch"));
      const registered = new Set(tools.tools.map((tool) => tool.name));
      const unregistered = Object.keys(TOOL_SCOPES).map((name) => name.replaceAll(".", "_")).filter((name) => !registered.has(name));
      assert.deepEqual(unregistered, []);

      const created = await client.callTool({ name: "workspace_create", arguments: { name: "full-profile-explicit" } });
      const workspaceId = created.structuredContent.id;
      assert.ok(workspaceId);
      await transport.close();

      const detachedClient = new Client({ name: "http-full-tools-detached-test", version: "0.0.0" });
      const detachedTransport = new StreamableHTTPClientTransport(new URL(url));
      await detachedClient.connect(detachedTransport);
      try {
        const detached = await detachedClient.callTool({ name: "workspace_attached", arguments: {} });
        assert.equal(detached.structuredContent.attached, false);

        for (const call of [
          { name: "workspace_status", arguments: { workspaceId } },
          { name: "git_status", arguments: { workspaceId } },
          { name: "git_branch", arguments: { workspaceId } },
          { name: "fs_write", arguments: { workspaceId, path: "FULL.txt", content: "full-profile" } },
          { name: "fs_read", arguments: { workspaceId, path: "FULL.txt" } },
          { name: "exec_run", arguments: { workspaceId, cmd: "printf full-profile" } },
          { name: "service_list", arguments: { workspaceId } },
          { name: "preview_list", arguments: { workspaceId } },
          { name: "network_status", arguments: { workspaceId } },
          { name: "secrets_list", arguments: { workspaceId } }
        ]) {
          const result = await detachedClient.callTool(call);
          assert.equal(result.isError, undefined, `${call.name} should accept explicit workspaceId from a detached session: ${JSON.stringify(result.structuredContent ?? result.content)}`);
        }
      } finally {
        await detachedTransport.close();
      }
    });
  } finally {
    if (previous === undefined) delete process.env.VYNODEA_TOOL_PROFILE;
    else process.env.VYNODEA_TOOL_PROFILE = previous;
  }
});

test("streamable HTTP keeps attached workspace scoped per MCP session", async () => {
  await withHttpServer(async ({ url }) => {
    const clientA = new Client({ name: "http-session-a", version: "0.0.0" });
    const clientB = new Client({ name: "http-session-b", version: "0.0.0" });
    const transportA = new StreamableHTTPClientTransport(new URL(url));
    const transportB = new StreamableHTTPClientTransport(new URL(url));
    await clientA.connect(transportA);
    await clientB.connect(transportB);

    try {
      const detached = await clientA.callTool({ name: "workspace_manage", arguments: { action: "attached" } });
      assert.equal(detached.structuredContent.attached, false);
      assert.equal(detached.structuredContent.workspaceId, null);

      const unpinnedBeforeAttach = await clientA.callTool({ name: "fs_manage", arguments: { action: "read", path: "SESSION.txt" } });
      assert.equal(unpinnedBeforeAttach.isError, true);
      assert.equal(unpinnedBeforeAttach.structuredContent.blockedBy, "session_state");

      const workspaceA = await clientA.callTool({ name: "workspace_manage", arguments: { action: "create", name: "alpha" } });
      const workspaceB = await clientB.callTool({ name: "workspace_manage", arguments: { action: "create", name: "beta" } });
      const workspaceAId = workspaceA.structuredContent.id;
      const workspaceBId = workspaceB.structuredContent.id;
      assert.notEqual(workspaceAId, workspaceBId);

      await clientA.callTool({ name: "workspace_manage", arguments: { action: "attach", workspace: workspaceAId } });
      await clientB.callTool({ name: "workspace_manage", arguments: { action: "attach", workspace: workspaceBId } });

      const attachedA = await clientA.callTool({ name: "workspace_manage", arguments: { action: "attached" } });
      const attachedB = await clientB.callTool({ name: "workspace_manage", arguments: { action: "attached" } });
      assert.equal(attachedA.structuredContent.id, workspaceAId);
      assert.equal(attachedB.structuredContent.id, workspaceBId);

      await clientA.callTool({ name: "fs_manage", arguments: { action: "write", path: "SESSION.txt", content: "alpha" } });
      await clientB.callTool({ name: "fs_manage", arguments: { action: "write", path: "SESSION.txt", content: "beta" } });

      const readA = await clientA.callTool({ name: "fs_manage", arguments: { action: "read", path: "SESSION.txt" } });
      const readB = await clientB.callTool({ name: "fs_manage", arguments: { action: "read", path: "SESSION.txt" } });
      assert.equal(readA.structuredContent.text, "alpha");
      assert.equal(readB.structuredContent.text, "beta");

      const pinnedAFromB = await clientB.callTool({ name: "fs_manage", arguments: { action: "read", workspaceId: workspaceAId, path: "SESSION.txt" } });
      assert.equal(pinnedAFromB.structuredContent.text, "alpha");

      const processA = await clientA.callTool({ name: "exec_manage", arguments: { action: "start", cmd: "printf alpha-process; sleep 30" } });
      const processAId = processA.structuredContent.id;
      const logsAFromB = await clientB.callTool({ name: "exec_manage", arguments: { action: "logs", processId: processAId } });
      assert.equal(logsAFromB.isError, true);
      assert.match(logsAFromB.structuredContent.message, /Process not found in workspace/);
      const stopAFromB = await clientB.callTool({ name: "exec_manage", arguments: { action: "stop", processId: processAId } });
      assert.equal(stopAFromB.isError, true);
      assert.match(stopAFromB.structuredContent.message, /Process not found in workspace/);
      const stopA = await clientA.callTool({ name: "exec_manage", arguments: { action: "stop", processId: processAId } });
      assert.equal(stopA.isError, undefined, JSON.stringify(stopA.structuredContent ?? stopA.content));
      assert.equal(stopA.structuredContent.id, processAId);
      assert.equal(stopA.structuredContent.status, "stopped");

      const clientC = new Client({ name: "http-session-c", version: "0.0.0" });
      const transportC = new StreamableHTTPClientTransport(new URL(url));
      await clientC.connect(transportC);
      try {
        const detachedC = await clientC.callTool({ name: "workspace_manage", arguments: { action: "attached" } });
        assert.equal(detachedC.structuredContent.attached, false);

        const pinnedStatus = await clientC.callTool({ name: "git_manage", arguments: { action: "status", workspaceId: workspaceAId } });
        assert.equal(pinnedStatus.isError, undefined, JSON.stringify(pinnedStatus.structuredContent ?? pinnedStatus.content));

        const pinnedBranch = await clientC.callTool({ name: "git_manage", arguments: { action: "branch", workspaceId: workspaceAId } });
        assert.equal(pinnedBranch.isError, undefined, JSON.stringify(pinnedBranch.structuredContent ?? pinnedBranch.content));

        const pinnedRead = await clientC.callTool({ name: "fs_manage", arguments: { action: "read", workspaceId: workspaceAId, path: "SESSION.txt" } });
        assert.equal(pinnedRead.isError, undefined, JSON.stringify(pinnedRead.structuredContent ?? pinnedRead.content));
        assert.equal(pinnedRead.structuredContent.text, "alpha");

        const pinnedExec = await clientC.callTool({ name: "exec_manage", arguments: { action: "run", workspaceId: workspaceAId, cmd: "printf pinned" } });
        assert.equal(pinnedExec.isError, undefined, JSON.stringify(pinnedExec.structuredContent ?? pinnedExec.content));
        assert.equal(pinnedExec.structuredContent.stdout, "ran:printf pinned");

        for (const call of [
          { name: "workspace_manage", arguments: { action: "status", workspaceId: workspaceAId } },
          { name: "service_manage", arguments: { action: "list", workspaceId: workspaceAId } },
          { name: "preview_manage", arguments: { action: "list", workspaceId: workspaceAId } },
          { name: "network_manage", arguments: { action: "status", workspaceId: workspaceAId } }
        ]) {
          const result = await clientC.callTool(call);
          assert.equal(result.isError, undefined, `${call.name} should accept explicit workspaceId from a detached session: ${JSON.stringify(result.structuredContent ?? result.content)}`);
        }
      } finally {
        await transportC.close();
      }
    } finally {
      await transportA.close();
      await transportB.close();
    }
  });
});

test("streamable HTTP rejects missing bearer token when configured", async () => {
  await withHttpServer(
    async ({ url }) => {
      const unauthorizedClient = new Client({ name: "http-token-test", version: "0.0.0" });
      const unauthorizedTransport = new StreamableHTTPClientTransport(new URL(url));
      await assert.rejects(() => unauthorizedClient.connect(unauthorizedTransport), /Unauthorized|401/);

      const authorizedClient = new Client({ name: "http-token-test", version: "0.0.0" });
      const authorizedTransport = new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: "Bearer test-token" } }
      });
      await authorizedClient.connect(authorizedTransport);
      assert.ok((await authorizedClient.listTools()).tools.length > 0);
      await authorizedTransport.close();
    },
    { httpBearerToken: "test-token" }
  );
});

test("streamable HTTP rejects untrusted browser origins", async () => {
  await withHttpServer(async ({ url }) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example"
      },
      body: "{}"
    });
    assert.equal(response.status, 403);
  });
});

test("OAuth mode exposes metadata, supports DCR PKCE, and accepts issued bearer tokens", async () => {
  await withHttpServer(
    async ({ url, config }) => {
      const missingToken = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}"
      });
      assert.equal(missingToken.status, 401);
      assert.match(missingToken.headers.get("www-authenticate") ?? "", /Bearer/);

      const metadataBaseUrl = url.replace(/\/mcp$/, "");
      assert.equal(missingToken.headers.get("www-authenticate"), `Bearer resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource"`);
      const resourceMetadata = await fetch(`${metadataBaseUrl}/.well-known/oauth-protected-resource`).then((response) => response.json());
      assert.equal(resourceMetadata.resource, config.mcpResource);
      assert.deepEqual(resourceMetadata.authorization_servers, [config.oauthIssuer]);
      assert.ok(resourceMetadata.scopes_supported.includes("workspace:read"));

      const authMetadata = await fetch(`${metadataBaseUrl}/.well-known/oauth-authorization-server`).then((response) => response.json());
      assert.equal(authMetadata.issuer, config.oauthIssuer);
      assert.equal(authMetadata.registration_endpoint, `${config.publicUrl}/oauth/register`);
      assert.equal(authMetadata.token_endpoint, `${config.publicUrl}/oauth/token`);
      assert.equal(authMetadata.authorization_endpoint, `${config.publicUrl}/oauth/authorize`);
      assert.equal(authMetadata.jwks_uri, `${config.publicUrl}/oauth/jwks`);
      assert.ok(authMetadata.code_challenge_methods_supported.includes("S256"));

      const registered = await fetch(`${metadataBaseUrl}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "MCP OAuth test",
          grant_types: ["authorization_code"],
          response_types: ["code"],
          redirect_uris: ["http://127.0.0.1/callback"],
          token_endpoint_auth_method: "none"
        })
      }).then(async (response) => {
        if (response.status !== 201) assert.fail(await response.text());
        return response.json();
      });
      assert.ok(registered.client_id);

      const verifier = base64Url(randomBytes(32));
      const challenge = base64Url(createHash("sha256").update(verifier).digest());
      const authorizationUrl = new URL(`${metadataBaseUrl}/oauth/authorize`);
      authorizationUrl.searchParams.set("client_id", registered.client_id);
      authorizationUrl.searchParams.set("redirect_uri", "http://127.0.0.1/callback");
      authorizationUrl.searchParams.set("response_type", "code");
      authorizationUrl.searchParams.set("scope", "openid workspace:read fs:read git:read");
      authorizationUrl.searchParams.set("resource", config.mcpResource);
      authorizationUrl.searchParams.set("state", "state-123");
      authorizationUrl.searchParams.set("code_challenge", challenge);
      authorizationUrl.searchParams.set("code_challenge_method", "S256");

      const redirectLocation = await completeAuthorization(authorizationUrl, config.oauthBootstrapSecret);
      const callbackUrl = new URL(redirectLocation);
      assert.equal(callbackUrl.origin + callbackUrl.pathname, "http://127.0.0.1/callback");
      assert.equal(callbackUrl.searchParams.get("state"), "state-123");
      const code = callbackUrl.searchParams.get("code");
      assert.ok(code);

      const token = await fetch(`${metadataBaseUrl}/oauth/token`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: registered.client_id,
          code,
          code_verifier: verifier,
          redirect_uri: "http://127.0.0.1/callback",
          resource: config.mcpResource,
        })
      }).then(async (response) => {
        if (response.status !== 200) assert.fail(await response.text());
        return response.json();
      });
      assert.equal(token.token_type, "Bearer");
      assert.ok(token.access_token);

      const client = new Client({ name: "http-oauth-test", version: "0.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: `Bearer ${token.access_token}` } }
      });
      await client.connect(transport);
      const tools = await client.listTools();
      assert.ok(tools.tools.some((tool) => tool.name === "workspace_manage"));
      assert.ok(tools.tools.some((tool) => tool.name === "fs_manage"));
      assert.ok(!tools.tools.some((tool) => tool.name === "fs_write"));
      const writeResult = await client.callTool({ name: "fs_manage", arguments: { action: "write", path: "blocked.txt", content: "nope" } });
      assert.equal(writeResult.isError, true);
      assert.match(writeResult.content[0].text, /fs:write/);
      await transport.close();
    },
    (port) => ({
      oauthEnabled: true,
      publicUrl: `https://runtime.example.test`,
      oauthIssuer: `https://runtime.example.test`,
      mcpResource: `https://runtime.example.test/mcp`,
      oauthBootstrapSecret: "test-secret"
    })
  );
});

test("central OAuth mode delegates authorization endpoints and accepts central JWT bearer tokens", async () => {
  await withJwksServer(async (jwks) => {
    await withHttpServer(
      async ({ url, config }) => {
        const metadataBaseUrl = url.replace(/\/mcp$/, "");
        const resourceMetadata = await fetch(`${metadataBaseUrl}/.well-known/oauth-protected-resource`).then((response) => response.json());
        assert.equal(resourceMetadata.resource, config.mcpResource);
        assert.deepEqual(resourceMetadata.authorization_servers, [config.oauthIssuer]);

        const authMetadata = await fetch(`${metadataBaseUrl}/.well-known/oauth-authorization-server`).then((response) => response.json());
        assert.equal(authMetadata.issuer, config.oauthIssuer);
        assert.equal(authMetadata.registration_endpoint, `${config.oauthIssuer}/oauth/register`);
        assert.equal(authMetadata.jwks_uri, jwks.url);

        const localRegister = await fetch(`${metadataBaseUrl}/oauth/register`, { method: "POST", redirect: "manual" });
        assert.equal(localRegister.status, 307);
        assert.equal(localRegister.headers.get("location"), `${config.oauthIssuer}/oauth/register`);

        const missingToken = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}"
        });
        assert.equal(missingToken.status, 401);
        assert.equal(missingToken.headers.get("www-authenticate"), `Bearer resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource"`);

        const invalidToken = await fetch(url, {
          method: "POST",
          headers: {
            authorization: "Bearer invalid-token",
            "content-type": "application/json"
          },
          body: "{}"
        });
        assert.equal(invalidToken.status, 401);
        assert.equal(invalidToken.headers.get("www-authenticate"), `Bearer resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource"`);

        const accessToken = await new SignJWT({
          client_id: "client_central_test",
          scope: "workspace:read fs:read"
        })
          .setProtectedHeader({ alg: "RS256", kid: jwks.kid })
          .setIssuer(config.oauthIssuer)
          .setSubject("user_test")
          .setAudience(config.mcpResource)
          .setIssuedAt()
          .setExpirationTime("1h")
          .sign(jwks.privateKey);

        const client = new Client({ name: "http-central-oauth-test", version: "0.0.0" });
        const transport = new StreamableHTTPClientTransport(new URL(url), {
          requestInit: { headers: { Authorization: `Bearer ${accessToken}` } }
        });
        await client.connect(transport);
        const tools = await client.listTools();
        assert.ok(tools.tools.some((tool) => tool.name === "workspace_manage"));
        assert.ok(tools.tools.some((tool) => tool.name === "fs_manage"));
        const writeResult = await client.callTool({ name: "fs_manage", arguments: { action: "write", path: "blocked.txt", content: "nope" } });
        assert.equal(writeResult.isError, true);
        assert.match(writeResult.content[0].text, /fs:write/);
        await transport.close();
      },
      {
        oauthEnabled: true,
        oauthMode: "central",
        publicUrl: "https://runtime.example.test",
        oauthIssuer: "https://vynodea.dev",
        oauthJwksUri: jwks.url,
        mcpResource: "https://runtime.example.test/mcp"
      }
    );
  });
});

async function completeAuthorization(authorizationUrl, bootstrapSecret) {
  const jar = [];
  let response = await fetch(authorizationUrl, { redirect: "manual" });
  collectCookies(response, jar);

  for (let i = 0; i < 8; i += 1) {
    const location = response.headers.get("location");
    assert.ok(location, `OAuth response ${response.status} did not include Location`);
    const nextUrl = new URL(location, authorizationUrl);
    if (nextUrl.origin === "http://127.0.0.1" && nextUrl.pathname === "/callback") {
      return nextUrl.href;
    }

    if (nextUrl.pathname.startsWith("/interaction/")) {
      const body = new URLSearchParams();
      if (bootstrapSecret) body.set("bootstrap_secret", bootstrapSecret);
      response = await fetch(nextUrl, {
        method: "POST",
        redirect: "manual",
        headers: {
          cookie: cookieHeader(jar),
          "content-type": "application/x-www-form-urlencoded"
        },
        body
      });
      collectCookies(response, jar);
      continue;
    }

    response = await fetch(nextUrl, {
      redirect: "manual",
      headers: { cookie: cookieHeader(jar) }
    });
    collectCookies(response, jar);
  }

  assert.fail("OAuth authorization did not complete.");
}

function base64Url(buffer) {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function collectCookies(response, jar) {
  const setCookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : splitSetCookie(response.headers.get("set-cookie"));
  for (const setCookie of setCookies) {
    const cookie = setCookie.split(";")[0];
    const name = cookie.split("=")[0];
    const existingIndex = jar.findIndex((entry) => entry.startsWith(`${name}=`));
    if (existingIndex >= 0) jar.splice(existingIndex, 1, cookie);
    else jar.push(cookie);
  }
}

function splitSetCookie(value) {
  if (!value) return [];
  return value.split(/,(?=[^;]+?=)/g);
}

function cookieHeader(jar) {
  return jar.join("; ");
}

async function withHttpServer(fn, configOverrides = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-http-test-"));
  const port = await freePort();
  const resolvedOverrides = typeof configOverrides === "function" ? configOverrides(port) : configOverrides;
  const config = {
    dataDir,
    statePath: path.join(dataDir, "state.json"),
    dbPath: path.join(dataDir, "runtime.sqlite"),
    auditLogPath: path.join(dataDir, "audit.log"),
    secretsPath: path.join(dataDir, "secrets.json"),
    workspaceRoot: path.join(dataDir, "workspaces"),
    templatesDir: path.resolve("templates"),
    defaultImage: "fake",
    workspaceQuotaBytes: 2_147_483_648,
    snapshotRetentionCount: 5,
    httpHost: "127.0.0.1",
    httpPort: port,
    allowedOrigins: [],
    publicUrl: `http://127.0.0.1:${port}`,
    oauthEnabled: false,
    oauthMode: "local",
    oauthIssuer: `http://127.0.0.1:${port}`,
    oauthJwksUri: `http://127.0.0.1:${port}/oauth/jwks`,
    mcpResource: `http://127.0.0.1:${port}/mcp`,
    ...resolvedOverrides
  };
  const controller = new RuntimeController(config, new FakeProvider());
  const handle = await (resolvedOverrides.startAsOperator ? runAsOperator(() => startHttpServer(controller, config)) : startHttpServer(controller, config));
  try {
    await fn({ ...handle, config });
  } finally {
    await handle.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

async function withJwksServer(fn) {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const kid = "central-test-key";
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = kid;
  publicJwk.alg = "RS256";
  publicJwk.use = "sig";

  const httpServer = http.createServer((req, res) => {
    if (req.url === "/oauth/jwks") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys: [publicJwk] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", resolve);
  });
  const address = httpServer.address();
  assert.ok(address && typeof address === "object");
  try {
    await fn({ url: `http://127.0.0.1:${address.port}/oauth/jwks`, privateKey, kid });
  } finally {
    await new Promise((resolve, reject) => httpServer.close((error) => (error ? reject(error) : resolve())));
  }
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
