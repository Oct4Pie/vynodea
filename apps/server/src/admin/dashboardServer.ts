import crypto from "node:crypto";
import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RuntimeError, type GitHubRepoSource, type PullRequestDraft } from "@vynodea/shared";
import { AuditLogger } from "../audit/auditLogger.js";
import type { RuntimeConfig } from "../config.js";
import type { Logger } from "../logging/logger.js";
import { normalizeApprovalRiskThreshold } from "../policy/approvalPolicy.js";
import type { RuntimeController } from "../runtime/runtimeController.js";

type CloudGithubTokenPurpose = "clone" | "pull_request";

interface DashboardCloudProfile {
  name: string;
  controlUrl: string;
  publicUrl: string;
  mcpUrl: string;
  registerUrl: string;
  connectorToken: string;
  createdAt: string;
  updatedAt: string;
}

interface DashboardCloudGithubConfig {
  configured: boolean;
  profileName?: string;
  controlUrl?: string;
  publicUrl?: string;
  mcpUrl?: string;
  installUrl?: string;
  githubAppUrl?: string;
  error?: string;
}

interface PendingCloudSetup {
  nonce: string;
  allowedOrigin: string;
  profileName: string;
  expiresAt: number;
}

export interface DashboardServerHandle {
  url: string;
  close(): Promise<void>;
}

export async function startDashboardServer(
  controller: RuntimeController,
  config: RuntimeConfig,
  input: { host?: string; port?: number } = {},
  logger?: Logger
): Promise<DashboardServerHandle> {
  const host = input.host ?? "127.0.0.1";
  if (!isLoopbackHost(host) && !config.dashboardToken) {
    throw new Error("Dashboard host must be loopback unless VYNODEA_DASHBOARD_TOKEN is configured.");
  }
  const port = input.port ?? 3941;
  const audit = new AuditLogger(config.auditLogPath);
  const staticRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../web");
  const tokenHash = config.dashboardToken ? sha256(config.dashboardToken) : undefined;
  const secureCookie = host !== "127.0.0.1" && host !== "localhost" && host !== "::1";
  const dashboardOrigin = setupOriginForDashboard(host, port);
  const pendingCloudSetups = new Map<string, PendingCloudSetup>();

  const server = http.createServer(async (req, res) => {
    try {
      if (!req.url) {
        sendText(res, 400, "Missing URL");
        return;
      }
      const url = new URL(req.url, `http://${req.headers.host ?? `${host}:${port}`}`);
      logger?.debug("Dashboard request", { method: req.method, path: url.pathname });
      if (url.pathname === "/health") {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (url.pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (url.pathname === "/cloud/configure") {
        await handleCloudConfigure({ req, res, url, config, pendingCloudSetups });
        return;
      }

      if (req.method === "GET" && url.pathname === "/login") {
        sendText(res, 200, loginHtml(), "text/html; charset=utf-8");
        return;
      }

      if (req.method === "POST" && url.pathname === "/login") {
        const body = await readForm(req);
        if (!tokenHash || sha256(String(body.token ?? "")) !== tokenHash) {
          sendText(res, 401, "Invalid dashboard token.");
          return;
        }
        res.writeHead(303, {
          location: "/",
          "set-cookie": sessionCookie(tokenHash, secureCookie)
        });
        res.end();
        return;
      }

      const authenticated = isAuthenticated(req, tokenHash);
      if (url.pathname.startsWith("/admin/")) {
        if (!authenticated) {
          sendJson(res, 401, { error: "unauthorized" }, { "www-authenticate": 'Bearer realm="vynodea-dashboard"' });
          return;
        }
        await handleAdminRequest({ req, res, url, controller, audit, config, dashboardOrigin, pendingCloudSetups });
        return;
      }

      if (tokenHash && !authenticated) {
        if (wantsHtml(req)) {
          res.writeHead(303, { location: "/login" });
          res.end();
        } else {
          sendText(res, 401, "Unauthorized");
        }
        return;
      }

      await serveStatic({ res, url, staticRoot });
    } catch (error) {
      if (!res.headersSent) sendJson(res, statusForError(error), { error: error instanceof Error ? error.message : String(error) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  logger?.info("Dashboard server listening", { host, port });

  return {
    url: `http://${host}:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      })
  };
}

async function handleAdminRequest(input: {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  controller: RuntimeController;
  audit: AuditLogger;
  config: RuntimeConfig;
  dashboardOrigin: string;
  pendingCloudSetups: Map<string, PendingCloudSetup>;
}): Promise<void> {
  if (input.req.method === "GET" && input.url.pathname === "/admin/cloud/setup-url") {
    const controlUrl = normalizeCloudControlUrl(input.url.searchParams.get("controlUrl") ?? "https://vynodea.dev");
    const profileName = optionalString(input.url.searchParams.get("profile")) ?? "default";
    const runtimeSlug = optionalRuntimeSlug(input.url.searchParams.get("runtime"));
    const nonce = base64Url(crypto.randomBytes(24));
    const setupUrl = new URL("/cloud/configure", input.dashboardOrigin);
    setupUrl.searchParams.set("nonce", nonce);
    input.pendingCloudSetups.set(nonce, {
      nonce,
      allowedOrigin: controlUrl,
      profileName,
      expiresAt: Date.now() + 15 * 60_000
    });
    const url = new URL(controlUrl);
    url.searchParams.set("localSetup", setupUrl.href);
    url.searchParams.set("nonce", nonce);
    url.searchParams.set("profile", profileName);
    if (runtimeSlug) url.searchParams.set("runtime", runtimeSlug);
    sendJson(input.res, 200, {
      url: url.href,
      controlUrl,
      profileName,
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString()
    });
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/summary") {
    const [workspaces, approvals, auditEntries, prDrafts, githubRepos, githubStatus, processes, storage, services, previews, templates, activeWorkspace] = await Promise.all([
      input.controller.listWorkspaces(),
      input.controller.listApprovals(),
      input.audit.list({ limit: 25 }),
      input.controller.listPullRequestDrafts({ all: true }),
      input.controller.listGithubRepositories(),
      input.controller.githubStatus(),
      optionalValue(() => input.controller.listProcesses({ all: true }), []),
      optionalValue(() => input.controller.storageStatus(), null),
      optionalValue(() => input.controller.listServices(), []),
      optionalValue(() => input.controller.listPreviews(), []),
      input.controller.listTemplates(),
      optionalValue(() => input.controller.currentWorkspace(), null)
    ]);
    const githubCloud = await cloudGithubConfig(input.config);
    sendJson(input.res, 200, {
      runtime: runtimeSummary(input.config),
      workspaces,
      activeWorkspace,
      approvals,
      prDrafts,
      githubRepos,
      githubStatus: combineGithubStatus(githubStatus, githubCloud, githubRepos),
      processes,
      storage,
      services,
      previews,
      templates,
      runtimeImagePresets: input.controller.listRuntimeImagePresets(),
      setupPackagePresets: input.controller.listSetupPackagePresets(),
      setupScriptTemplates: input.controller.listSetupScriptTemplates(),
      audit: auditEntries,
      pendingApprovals: approvals.filter((approval) => approval.status === "pending").length
    });
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/runtime") {
    sendJson(input.res, 200, runtimeSummary(input.config));
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/setup-package-presets") {
    sendJson(input.res, 200, input.controller.listSetupPackagePresets());
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/runtime-image-presets") {
    sendJson(input.res, 200, input.controller.listRuntimeImagePresets());
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/setup-script-templates") {
    sendJson(input.res, 200, input.controller.listSetupScriptTemplates());
    return;
  }

  if (input.req.method === "POST" && input.url.pathname === "/admin/approval-secret") {
    const body = await readJson(input.req);
    const secret = requiredString(body.secret, "approval password").trim();
    await saveApprovalSecret(input.config, secret);
    sendJson(input.res, 200, { ok: true, approvalRespondEnabled: true });
    return;
  }

  if (input.req.method === "POST" && input.url.pathname === "/admin/approval-policy") {
    const body = await readJson(input.req);
    const riskThreshold = normalizeApprovalRiskThreshold(body.riskThreshold);
    await saveApprovalSettings(input.config, { riskThreshold });
    sendJson(input.res, 200, { ok: true, approvalRiskThreshold: riskThreshold });
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/templates") {
    sendJson(input.res, 200, await input.controller.listTemplates());
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/workspaces") {
    sendJson(input.res, 200, await input.controller.listWorkspaces());
    return;
  }

  if (input.req.method === "POST" && input.url.pathname === "/admin/workspaces") {
    const body = await readJson(input.req);
    sendJson(
      input.res,
      200,
      await input.controller.createWorkspace({
        name: requiredString(body.name, "name"),
        projectName: optionalString(body.projectName),
        template: optionalString(body.template)
      })
    );
    return;
  }

  const workspaceActionMatch = input.url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/(switch|start|stop)$/);
  if (input.req.method === "POST" && workspaceActionMatch) {
    const workspaceId = decodeURIComponent(workspaceActionMatch[1]);
    const action = workspaceActionMatch[2];
    if (action === "switch") sendJson(input.res, 200, await input.controller.switchWorkspace(workspaceId));
    else if (action === "start") sendJson(input.res, 200, await input.controller.startWorkspace(workspaceId));
    else sendJson(input.res, 200, await input.controller.stopWorkspace(workspaceId));
    return;
  }

  const workspaceRecreateMatch = input.url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/recreate$/);
  if (input.req.method === "POST" && workspaceRecreateMatch) {
    sendJson(input.res, 200, await input.controller.recreateWorkspace({ workspaceId: decodeURIComponent(workspaceRecreateMatch[1]) }));
    return;
  }

  const workspaceProfileMatch = input.url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/profile$/);
  if (input.req.method === "POST" && workspaceProfileMatch) {
    const body = await readJson(input.req);
    sendJson(
      input.res,
      200,
      await input.controller.updateWorkspaceProfile({
        workspaceId: decodeURIComponent(workspaceProfileMatch[1]),
        runtimeImage: typeof body.runtimeImage === "string" ? body.runtimeImage : undefined,
        runtimeEnv: isRecord(body.runtimeEnv) ? stringRecord(body.runtimeEnv) : {},
        networkPolicy: typeof body.networkPolicy === "string" ? (body.networkPolicy as any) : undefined,
        setupPackagePresets: Array.isArray(body.setupPackagePresets) ? body.setupPackagePresets.filter((item): item is string => typeof item === "string") : [],
        setupPackages: Array.isArray(body.setupPackages) ? body.setupPackages.filter((item): item is string => typeof item === "string") : [],
        setupSecretNames: Array.isArray(body.setupSecretNames) ? body.setupSecretNames.filter((item): item is string => typeof item === "string") : []
      })
    );
    return;
  }

  const workspaceSecretsMatch = input.url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/secrets$/);
  if (workspaceSecretsMatch) {
    const workspaceId = decodeURIComponent(workspaceSecretsMatch[1]);
    if (input.req.method === "GET") {
      sendJson(input.res, 200, await input.controller.listSecrets({ workspaceId }));
      return;
    }
    if (input.req.method === "POST") {
      const body = await readJson(input.req);
      sendJson(
        input.res,
        200,
        await input.controller.setSecret({
          workspaceId,
          name: requiredString(body.name, "secret name"),
          value: requiredString(body.value, "secret value")
        })
      );
      return;
    }
  }

  const workspaceSecretMatch = input.url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/secrets\/([^/]+)$/);
  if (input.req.method === "DELETE" && workspaceSecretMatch) {
    sendJson(
      input.res,
      200,
      await input.controller.deleteSecret({
        workspaceId: decodeURIComponent(workspaceSecretMatch[1]),
        name: decodeURIComponent(workspaceSecretMatch[2])
      })
    );
    return;
  }

  const workspaceSetupMatch = input.url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/setup$/);
  if (input.req.method === "POST" && workspaceSetupMatch) {
    const body = await readJson(input.req);
    sendJson(
      input.res,
      200,
      await input.controller.updateWorkspaceSetup({
        workspaceId: decodeURIComponent(workspaceSetupMatch[1]),
        script: typeof body.script === "string" ? body.script : "",
        enabled: body.enabled === true,
        cacheEnabled: body.cacheEnabled !== false
      })
    );
    return;
  }

  const workspaceSetupRunMatch = input.url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/setup\/run$/);
  if (input.req.method === "POST" && workspaceSetupRunMatch) {
    sendJson(input.res, 200, await input.controller.runWorkspaceSetup({ workspaceId: decodeURIComponent(workspaceSetupRunMatch[1]), force: true }));
    return;
  }

  const workspaceSetupDoctorMatch = input.url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/setup\/doctor$/);
  if (input.req.method === "GET" && workspaceSetupDoctorMatch) {
    sendJson(input.res, 200, await input.controller.workspaceSetupDoctor({ workspaceId: decodeURIComponent(workspaceSetupDoctorMatch[1]) }));
    return;
  }

  const workspaceSetupLogMatch = input.url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/setup\/log$/);
  if (input.req.method === "GET" && workspaceSetupLogMatch) {
    const maxBytes = Number(input.url.searchParams.get("maxBytes") ?? "200000");
    sendJson(
      input.res,
      200,
      await input.controller.workspaceSetupLog({
        workspaceId: decodeURIComponent(workspaceSetupLogMatch[1]),
        maxBytes: Number.isFinite(maxBytes) ? maxBytes : undefined
      })
    );
    return;
  }

  const workspaceMaintenanceMatch = input.url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/maintenance$/);
  if (input.req.method === "POST" && workspaceMaintenanceMatch) {
    const body = await readJson(input.req);
    sendJson(
      input.res,
      200,
      await input.controller.updateWorkspaceMaintenance({
        workspaceId: decodeURIComponent(workspaceMaintenanceMatch[1]),
        script: typeof body.script === "string" ? body.script : "",
        enabled: body.enabled === true,
        failurePolicy: body.failurePolicy === "fail" ? "fail" : "continue"
      })
    );
    return;
  }

  const workspaceMaintenanceRunMatch = input.url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/maintenance\/run$/);
  if (input.req.method === "POST" && workspaceMaintenanceRunMatch) {
    sendJson(input.res, 200, await input.controller.runWorkspaceMaintenance({ workspaceId: decodeURIComponent(workspaceMaintenanceRunMatch[1]), force: true }));
    return;
  }

  const workspaceMaintenanceLogMatch = input.url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/maintenance\/log$/);
  if (input.req.method === "GET" && workspaceMaintenanceLogMatch) {
    const maxBytes = Number(input.url.searchParams.get("maxBytes") ?? "200000");
    sendJson(
      input.res,
      200,
      await input.controller.workspaceMaintenanceLog({
        workspaceId: decodeURIComponent(workspaceMaintenanceLogMatch[1]),
        maxBytes: Number.isFinite(maxBytes) ? maxBytes : 200_000
      })
    );
    return;
  }

  const workspaceSetupCacheClearMatch = input.url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/setup\/cache\/clear$/);
  if (input.req.method === "POST" && workspaceSetupCacheClearMatch) {
    sendJson(input.res, 200, await input.controller.clearWorkspaceSetupCache({ workspaceId: decodeURIComponent(workspaceSetupCacheClearMatch[1]) }));
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/setup-caches") {
    sendJson(input.res, 200, await input.controller.listWorkspaceSetupCaches());
    return;
  }

  if (input.req.method === "POST" && input.url.pathname === "/admin/setup-caches/prune") {
    const body = await readJson(input.req);
    sendJson(input.res, 200, await input.controller.pruneWorkspaceSetupCaches({ mode: body.mode === "all" ? "all" : "stale" }));
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/storage") {
    sendJson(input.res, 200, await input.controller.storageStatus());
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/audit") {
    const limit = Number(input.url.searchParams.get("limit") ?? "100");
    sendJson(input.res, 200, await input.audit.list({
      limit: Number.isFinite(limit) ? limit : 100,
      result: optionalAuditResult(input.url.searchParams.get("result")),
      risk: optionalRisk(input.url.searchParams.get("risk")),
      tool: optionalString(input.url.searchParams.get("tool")),
      workspaceId: optionalString(input.url.searchParams.get("workspaceId"))
    }));
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/approvals") {
    sendJson(input.res, 200, await input.controller.listApprovals());
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/pr-drafts") {
    sendJson(input.res, 200, await input.controller.listPullRequestDrafts({ all: true }));
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/github/status") {
    const [status, repos, cloud] = await Promise.all([input.controller.githubStatus(), input.controller.listGithubRepositories(), cloudGithubConfig(input.config)]);
    sendJson(input.res, 200, combineGithubStatus(status, cloud, repos));
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/github/repos") {
    sendJson(input.res, 200, await input.controller.listGithubRepositories());
    return;
  }

  if (input.req.method === "POST" && input.url.pathname === "/admin/github/repos") {
    const body = await readJson(input.req);
    sendJson(
      input.res,
      200,
      await input.controller.addGithubRepository({
        fullName: requiredString(body.fullName, "fullName"),
        cloneUrl: optionalString(body.cloneUrl),
        defaultBranch: optionalString(body.defaultBranch),
        targetBranch: optionalString(body.targetBranch),
        installationId: optionalString(body.installationId),
        visibility: optionalGithubVisibility(body.visibility)
      })
    );
    return;
  }

  const githubWorkspaceMatch = input.url.pathname.match(/^\/admin\/github\/repos\/([^/]+)\/workspace$/);
  if (input.req.method === "POST" && githubWorkspaceMatch) {
    const body = await readJson(input.req);
    const repoSourceId = decodeURIComponent(githubWorkspaceMatch[1]);
    const repoSource = await findGithubRepoSource(input.controller, repoSourceId);
    const authToken = optionalString(body.authToken) ?? (await cloudGithubTokenForRepo(input.config, repoSource, "clone"));
    sendJson(
      input.res,
      200,
      await input.controller.prepareGithubWorkspace({
        repoSourceId,
        workspaceName: optionalString(body.workspaceName),
        projectName: optionalString(body.projectName),
        targetBranch: optionalString(body.targetBranch),
        authToken
      })
    );
    return;
  }

  const githubWorkspaceRefreshMatch = input.url.pathname.match(/^\/admin\/github\/workspaces\/([^/]+)\/refresh$/);
  if (input.req.method === "POST" && githubWorkspaceRefreshMatch) {
    const body = await readJson(input.req);
    const workspaceId = decodeURIComponent(githubWorkspaceRefreshMatch[1]);
    const repoSource = await findGithubRepoSourceForWorkspace(input.controller, workspaceId);
    const authToken = optionalString(body.authToken) ?? (repoSource ? await cloudGithubTokenForRepo(input.config, repoSource, "clone") : undefined);
    sendJson(
      input.res,
      200,
    await input.controller.refreshGithubWorkspace({
      workspaceId,
      authToken,
      localChanges: optionalLocalChangesMode(body.localChanges)
    })
  );
  return;
}

  if (input.req.method === "GET" && input.url.pathname === "/admin/github/app-config") {
    const status = await input.controller.githubStatus();
    const cloud = await cloudGithubConfig(input.config);
    sendJson(input.res, 200, {
      appId: input.config.githubAppId,
      slug: input.config.githubAppSlug,
      configured: status.appConfigured,
      installUrl: status.installUrl,
      cloud,
      custom: {
        configured: status.appConfigured,
        installUrl: status.installUrl
      }
    });
    return;
  }

  if (input.req.method === "POST" && input.url.pathname === "/admin/github/app-config") {
    const body = await readJson(input.req);
    sendJson(
      input.res,
      200,
      await input.controller.saveGithubAppConfig({
        appId: optionalString(body.appId),
        privateKey: optionalString(body.privateKey),
        slug: optionalString(body.slug),
        installationToken: optionalString(body.installationToken)
      })
    );
    return;
  }

  if (input.req.method === "POST" && input.url.pathname === "/admin/github/app-config/test") {
    sendJson(input.res, 200, await input.controller.testGithubAppConnection());
    return;
  }

  const githubRepoDeleteMatch = input.url.pathname.match(/^\/admin\/github\/repos\/([^/]+)$/);
  if (input.req.method === "DELETE" && githubRepoDeleteMatch) {
    await input.controller.removeGithubRepository(decodeURIComponent(githubRepoDeleteMatch[1]));
    sendJson(input.res, 200, { ok: true });
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/github/app-repos") {
    if (input.url.searchParams.get("provider") === "custom") {
      sendJson(input.res, 200, (await input.controller.listGithubAppRepositories()).map((repo) => ({ ...repo, source: "custom-github-app" })));
      return;
    }
    const cloudRepos = await listCloudGithubRepositories(input.config);
    sendJson(input.res, 200, cloudRepos ?? (await input.controller.listGithubAppRepositories()).map((repo) => ({ ...repo, source: "custom-github-app" })));
    return;
  }

  if (input.req.method === "POST" && input.url.pathname === "/admin/pr-drafts") {
    const body = await readJson(input.req);
    sendJson(
      input.res,
      200,
      await input.controller.createPullRequestDraft({
        workspaceId: requiredString(body.workspaceId, "workspaceId"),
        title: requiredString(body.title, "title"),
        description: optionalString(body.description),
        branchName: optionalString(body.branchName),
        targetBranch: optionalString(body.targetBranch)
      })
    );
    return;
  }

  const prDraftMatch = input.url.pathname.match(/^\/admin\/pr-drafts\/([^/]+)$/);
  if (input.req.method === "GET" && prDraftMatch) {
    sendJson(input.res, 200, await input.controller.getPullRequestDraft({ draftId: decodeURIComponent(prDraftMatch[1]) }));
    return;
  }
  if (input.req.method === "DELETE" && prDraftMatch) {
    sendJson(input.res, 200, await input.controller.deletePullRequestDraft({ draftId: decodeURIComponent(prDraftMatch[1]) }));
    return;
  }

  const prDraftUpdateMatch = input.url.pathname.match(/^\/admin\/pr-drafts\/([^/]+)\/update$/);
  if (input.req.method === "POST" && prDraftUpdateMatch) {
    const body = await readJson(input.req);
    sendJson(
      input.res,
      200,
      await input.controller.updatePullRequestDraft({
        draftId: decodeURIComponent(prDraftUpdateMatch[1]),
        title: optionalString(body.title),
        description: optionalString(body.description),
        branchName: optionalString(body.branchName),
        targetBranch: optionalString(body.targetBranch),
        paths: Array.isArray(body.paths) ? body.paths.filter((item): item is string => typeof item === "string") : undefined
      })
    );
    return;
  }

  const prDraftPublishMatch = input.url.pathname.match(/^\/admin\/pr-drafts\/([^/]+)\/publish$/);
  if (input.req.method === "POST" && prDraftPublishMatch) {
    const body = await readJson(input.req);
    const draftId = decodeURIComponent(prDraftPublishMatch[1]);
    const installationToken = optionalString(body.installationToken) ?? (await cloudGithubTokenForPrDraft(input.config, input.controller, draftId));
    sendJson(
      input.res,
      200,
      await input.controller.publishPullRequestDraft({
        draftId,
        githubDraft: body.githubDraft !== false,
        installationToken
      })
    );
    return;
  }

  const workspaceGitStatusMatch = input.url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/git-status$/);
  if (input.req.method === "GET" && workspaceGitStatusMatch) {
    sendJson(input.res, 200, { status: await input.controller.gitStatusForWorkspace(decodeURIComponent(workspaceGitStatusMatch[1])) });
    return;
  }

  const workspaceSourceStatusMatch = input.url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/source-status$/);
  if (input.req.method === "GET" && workspaceSourceStatusMatch) {
    sendJson(input.res, 200, await input.controller.sourceStatus({ workspaceId: decodeURIComponent(workspaceSourceStatusMatch[1]) }));
    return;
  }

  const workspaceGitBranchMatch = input.url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/git-branch$/);
  if (input.req.method === "GET" && workspaceGitBranchMatch) {
    sendJson(input.res, 200, await input.controller.gitBranchForWorkspace(decodeURIComponent(workspaceGitBranchMatch[1])));
    return;
  }

  const workspaceGitStashesMatch = input.url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/git-stashes$/);
  if (workspaceGitStashesMatch) {
    const workspaceId = decodeURIComponent(workspaceGitStashesMatch[1]);
    if (input.req.method === "GET") {
      sendJson(input.res, 200, await input.controller.gitStashList({ workspaceId }));
      return;
    }
    if (input.req.method === "POST") {
      const body = await readJson(input.req);
      sendJson(input.res, 200, await input.controller.gitStash({ workspaceId, message: optionalString(body.message), includeUntracked: body.includeUntracked === true }));
      return;
    }
  }

  const workspaceGitStashShowMatch = input.url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/git-stashes\/show$/);
  if (input.req.method === "GET" && workspaceGitStashShowMatch) {
    const maxBytes = Number(input.url.searchParams.get("maxBytes") ?? "1000000");
    sendText(input.res, 200, await input.controller.gitStashShow({
      workspaceId: decodeURIComponent(workspaceGitStashShowMatch[1]),
      ref: optionalString(input.url.searchParams.get("ref")),
      maxBytes: Number.isFinite(maxBytes) ? maxBytes : undefined
    }), "text/plain; charset=utf-8");
    return;
  }

  const workspaceGitStashActionMatch = input.url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/git-stashes\/(pop|drop)$/);
  if (input.req.method === "POST" && workspaceGitStashActionMatch) {
    const body = await readJson(input.req);
    const workspaceId = decodeURIComponent(workspaceGitStashActionMatch[1]);
    const ref = optionalString(body.ref);
    const output = workspaceGitStashActionMatch[2] === "pop"
      ? await input.controller.gitStashPop({ workspaceId, ref })
      : await input.controller.gitStashDrop({ workspaceId, ref });
    sendJson(input.res, 200, { output });
    return;
  }

  const workspaceGitCommitMatch = input.url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/git-commit$/);
  if (input.req.method === "POST" && workspaceGitCommitMatch) {
    const body = await readJson(input.req);
    sendJson(
      input.res,
      200,
      await input.controller.gitCommitForWorkspace(
        decodeURIComponent(workspaceGitCommitMatch[1]),
        requiredString(body.message, "message"),
        Array.isArray(body.paths) ? body.paths.filter((p: unknown) => typeof p === "string") : undefined,
        body.includeUntracked === true,
        body.forceRuntimeArtifacts === true
      )
    );
    return;
  }

  const workspaceFileMatch = input.url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/files\/(.+)$/);
  if (input.req.method === "GET" && workspaceFileMatch) {
    const filePath = decodeURIComponent(workspaceFileMatch[2]);
    sendText(input.res, 200, await input.controller.readWorkspaceFile(decodeURIComponent(workspaceFileMatch[1]), filePath), "text/plain; charset=utf-8");
    return;
  }

  const approvalMatch = input.url.pathname.match(/^\/admin\/approvals\/([^/]+)\/respond$/);
  if (input.req.method === "POST" && approvalMatch) {
    const body = await readJson(input.req);
    sendJson(
      input.res,
      200,
      await input.controller.respondApproval({
        approvalId: decodeURIComponent(approvalMatch[1]),
        decision: body.decision === "denied" ? "denied" : "approved",
        secret: typeof body.secret === "string" ? body.secret : undefined
      })
    );
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/diff") {
    sendText(input.res, 200, await input.controller.gitDiff(), "text/plain; charset=utf-8");
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/services") {
    sendJson(input.res, 200, await input.controller.listServices());
    return;
  }

  const serviceActionMatch = input.url.pathname.match(/^\/admin\/services\/([^/]+)\/(start|stop|restart|logs)$/);
  if (serviceActionMatch) {
    const service = decodeURIComponent(serviceActionMatch[1]);
    const action = serviceActionMatch[2];
    if (input.req.method === "GET" && action === "logs") {
      const tail = Number(input.url.searchParams.get("tail") ?? "200");
      sendText(input.res, 200, await input.controller.serviceLogs({ service, tail: Number.isFinite(tail) ? tail : 200 }), "text/plain; charset=utf-8");
      return;
    }
    if (input.req.method === "POST" && action === "start") {
      sendJson(input.res, 200, await input.controller.startService({ service }));
      return;
    }
    if (input.req.method === "POST" && action === "stop") {
      sendJson(input.res, 200, await input.controller.stopService({ service }));
      return;
    }
    if (input.req.method === "POST" && action === "restart") {
      sendJson(input.res, 200, await input.controller.restartService({ service }));
      return;
    }
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/previews") {
    sendJson(input.res, 200, await input.controller.listPreviews());
    return;
  }

  if (input.req.method === "POST" && input.url.pathname === "/admin/previews/open") {
    const body = await readJson(input.req);
    sendJson(input.res, 200, await input.controller.openPreview({ port: requiredPort(body.port, "port") }));
    return;
  }

  const previewCloseMatch = input.url.pathname.match(/^\/admin\/previews\/([^/]+)\/close$/);
  if (input.req.method === "POST" && previewCloseMatch) {
    sendJson(input.res, 200, await input.controller.closePreview({ previewId: decodeURIComponent(previewCloseMatch[1]) }));
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/processes") {
    const all = input.url.searchParams.get("all") !== "false";
    sendJson(input.res, 200, await input.controller.listProcesses({ all }));
    return;
  }

  if (input.req.method === "POST" && input.url.pathname === "/admin/processes/cleanup") {
    const body = (await readJson(input.req).catch(() => ({}))) as Record<string, unknown>;
    sendJson(input.res, 200, await input.controller.cleanupProcesses({ processId: typeof body.processId === "string" ? body.processId : undefined }));
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/runtime-orphans") {
    sendJson(input.res, 200, await input.controller.listRuntimeOrphanResources());
    return;
  }

  if (input.req.method === "POST" && input.url.pathname === "/admin/runtime-orphans/prune") {
    sendJson(input.res, 200, await input.controller.pruneRuntimeOrphanResources());
    return;
  }

  const processLogsMatch = input.url.pathname.match(/^\/admin\/processes\/([^/]+)\/logs$/);
  if (input.req.method === "GET" && processLogsMatch) {
    const maxBytes = Number(input.url.searchParams.get("maxBytes") ?? "100000");
    sendText(
      input.res,
      200,
      await input.controller.processLogs({ processId: decodeURIComponent(processLogsMatch[1]), maxBytes: Number.isFinite(maxBytes) ? maxBytes : 100_000 }),
      "text/plain; charset=utf-8"
    );
    return;
  }

  const processStopMatch = input.url.pathname.match(/^\/admin\/processes\/([^/]+)\/stop$/);
  if (input.req.method === "POST" && processStopMatch) {
    sendJson(input.res, 200, await input.controller.stopProcess({ processId: decodeURIComponent(processStopMatch[1]) }));
    return;
  }

  sendJson(input.res, 404, { error: "not_found" });
}

async function handleCloudConfigure(input: {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  config: RuntimeConfig;
  pendingCloudSetups: Map<string, PendingCloudSetup>;
}): Promise<void> {
  const nonce = input.url.searchParams.get("nonce") ?? "";
  const setup = input.pendingCloudSetups.get(nonce);
  const corsHeaders = cloudSetupCorsHeaders(input.req, setup);
  if (input.req.method === "OPTIONS") {
    input.res.writeHead(setup ? 204 : 404, corsHeaders);
    input.res.end();
    return;
  }
  if (input.req.method !== "POST") {
    sendJson(input.res, 405, { error: "method_not_allowed" }, corsHeaders);
    return;
  }
  if (!setup || setup.expiresAt < Date.now()) {
    sendJson(input.res, 400, { error: "Local setup link expired. Start setup again from the Vynodea Local dashboard." }, corsHeaders);
    return;
  }
  const origin = input.req.headers.origin;
  if (origin && origin !== setup.allowedOrigin) {
    sendJson(input.res, 403, { error: "Local setup origin mismatch." }, corsHeaders);
    return;
  }
  const body = await readJson(input.req);
  if (optionalString(body.nonce) !== setup.nonce) {
    sendJson(input.res, 400, { error: "Local setup nonce mismatch." }, corsHeaders);
    return;
  }
  const now = new Date().toISOString();
  const profile: DashboardCloudProfile = {
    name: optionalString(body.profileName) ?? setup.profileName,
    controlUrl: requiredString(body.controlUrl, "controlUrl"),
    publicUrl: requiredString(body.publicUrl, "publicUrl"),
    mcpUrl: requiredString(body.mcpUrl, "mcpUrl"),
    registerUrl: requiredString(body.registerUrl, "registerUrl"),
    connectorToken: requiredString(body.connectorToken, "connectorToken"),
    createdAt: now,
    updatedAt: now
  };
  await saveCloudProfile(input.config, profile);
  input.pendingCloudSetups.delete(nonce);
  sendJson(input.res, 200, { ok: true, profileName: profile.name, mcpUrl: profile.mcpUrl }, corsHeaders);
}

function cloudSetupCorsHeaders(req: IncomingMessage, setup: PendingCloudSetup | undefined): Record<string, string> {
  const origin = req.headers.origin;
  const headers: Record<string, string> = {
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "600"
  };
  if (setup && origin === setup.allowedOrigin) headers["access-control-allow-origin"] = origin;
  return headers;
}

function combineGithubStatus(
  status: Awaited<ReturnType<RuntimeController["githubStatus"]>>,
  cloud: DashboardCloudGithubConfig,
  repos: GitHubRepoSource[]
): Awaited<ReturnType<RuntimeController["githubStatus"]>> & { cloud: DashboardCloudGithubConfig } {
  const cloudCanPublish = cloud.configured && repos.some((repo) => Boolean(repo.installationId));
  return {
    ...status,
    mode: cloud.configured ? "vynodea_cloud" : status.mode,
    createsRemotePr: status.createsRemotePr || cloudCanPublish,
    appConfigured: status.appConfigured || cloudCanPublish,
    installUrl: status.installUrl ?? cloud.installUrl,
    cloud
  };
}

async function cloudGithubConfig(config: RuntimeConfig): Promise<DashboardCloudGithubConfig> {
  try {
    const profile = await loadSavedCloudProfile(config);
    if (!profile) {
      return {
        configured: false,
        error: "This machine is not connected to Vynodea Cloud yet."
      };
    }
    return {
      configured: true,
      profileName: profile.name,
      controlUrl: profile.controlUrl,
      publicUrl: profile.publicUrl,
      mcpUrl: profile.mcpUrl,
      installUrl: cloudGithubInstallUrl(profile),
      githubAppUrl: "https://github.com/apps/vynodea/installations/new"
    };
  } catch (error) {
    return {
      configured: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

async function listCloudGithubRepositories(config: RuntimeConfig): Promise<
  | Array<{
      fullName: string;
      cloneUrl: string;
      defaultBranch: string;
      installationId: string;
      private: boolean;
      htmlUrl?: string;
      source: "vynodea-cloud";
    }>
  | undefined
> {
  const profile = await loadSavedCloudProfile(config);
  if (!profile) return undefined;
  const slug = runtimeSlugFromPublicUrl(profile.publicUrl);
  if (!slug) throw new Error(`Could not infer the runtime slug from ${profile.publicUrl}. Run \`vynodea login --cloud\` again.`);
  const url = new URL(`/api/connectors/${encodeURIComponent(slug)}/github/repositories`, profile.controlUrl);
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${profile.connectorToken}` },
    signal: AbortSignal.timeout(10_000)
  });
  const body = await responseJson(response);
  if (!response.ok) throw new Error(cloudApiError(response, body, "Could not check repositories from the Vynodea GitHub App."));
  const repositories = Array.isArray(body.repositories) ? body.repositories : [];
  return repositories.map(cloudGithubRepoFromRecord).filter((repo): repo is NonNullable<ReturnType<typeof cloudGithubRepoFromRecord>> => Boolean(repo));
}

async function cloudGithubTokenForPrDraft(config: RuntimeConfig, controller: RuntimeController, draftId: string): Promise<string | undefined> {
  const draft = await controller.getPullRequestDraft({ draftId });
  const repo = await findGithubRepoSourceForDraft(controller, draft);
  return repo ? cloudGithubTokenForRepo(config, repo, "pull_request") : undefined;
}

async function cloudGithubTokenForRepo(config: RuntimeConfig, repoSource: GitHubRepoSource, purpose: CloudGithubTokenPurpose): Promise<string | undefined> {
  if (!repoSource.installationId) return undefined;
  const profile = await loadSavedCloudProfile(config);
  if (!profile) return undefined;
  const slug = runtimeSlugFromPublicUrl(profile.publicUrl);
  if (!slug) throw new Error(`Could not infer the runtime slug from ${profile.publicUrl}. Run \`vynodea login --cloud\` again.`);
  const url = new URL(`/api/connectors/${encodeURIComponent(slug)}/github/installations/${encodeURIComponent(repoSource.installationId)}/access-token`, profile.controlUrl);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${profile.connectorToken}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({ fullName: repoSource.fullName, purpose }),
    signal: AbortSignal.timeout(10_000)
  });
  const body = await responseJson(response);
  if (response.status === 403 || response.status === 404) return undefined;
  if (!response.ok || typeof body.token !== "string") throw new Error(cloudApiError(response, body, `Could not create a GitHub token for ${repoSource.fullName}.`));
  return body.token;
}

async function findGithubRepoSource(controller: RuntimeController, repoSourceId: string): Promise<GitHubRepoSource> {
  const repo = (await controller.listGithubRepositories()).find((item) => item.id === repoSourceId);
  if (!repo) throw new Error("GitHub repo source not found.");
  return repo;
}

async function findGithubRepoSourceForWorkspace(controller: RuntimeController, workspaceId: string): Promise<GitHubRepoSource | undefined> {
  const workspace = (await controller.listWorkspaces()).find((item) => item.id === workspaceId);
  const repoSourceId = workspace?.source?.repoSourceId;
  if (!repoSourceId) return undefined;
  return findGithubRepoSource(controller, repoSourceId);
}

async function findGithubRepoSourceForDraft(controller: RuntimeController, draft: PullRequestDraft): Promise<GitHubRepoSource | undefined> {
  const repos = await controller.listGithubRepositories();
  if (draft.sourceRepo) {
    const repo = repos.find((item) => item.fullName.toLowerCase() === draft.sourceRepo?.toLowerCase());
    if (repo) return repo;
  }
  const workspace = (await controller.listWorkspaces()).find((item) => item.id === draft.workspaceId);
  const repoSourceId = workspace?.source?.repoSourceId;
  return repoSourceId ? repos.find((item) => item.id === repoSourceId) : undefined;
}

async function loadSavedCloudProfile(config: RuntimeConfig): Promise<DashboardCloudProfile | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(path.join(config.dataDir, "cloud.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!isRecord(parsed)) return undefined;
  const profiles = isRecord(parsed.profiles) ? parsed.profiles : {};
  const current = typeof parsed.current === "string" && parsed.current ? parsed.current : Object.keys(profiles)[0];
  const profile = current ? profiles[current] : undefined;
  return cloudProfileFromRecord(profile);
}

async function saveCloudProfile(config: RuntimeConfig, profile: DashboardCloudProfile): Promise<void> {
  const target = path.join(config.dataDir, "cloud.json");
  let store: { current?: string; profiles: Record<string, DashboardCloudProfile> } = { profiles: {} };
  try {
    const parsed = JSON.parse(await fs.readFile(target, "utf8"));
    if (isRecord(parsed)) {
      store = {
        current: typeof parsed.current === "string" ? parsed.current : undefined,
        profiles: isRecord(parsed.profiles) ? (parsed.profiles as Record<string, DashboardCloudProfile>) : {}
      };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const existing = cloudProfileFromRecord(store.profiles[profile.name]);
  store.current = profile.name;
  store.profiles[profile.name] = {
    ...profile,
    createdAt: existing?.createdAt ?? profile.createdAt,
    updatedAt: new Date().toISOString()
  };
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await fs.writeFile(target, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
}

function cloudProfileFromRecord(input: unknown): DashboardCloudProfile | undefined {
  if (!isRecord(input)) return undefined;
  const name = stringField(input, "name");
  const controlUrl = stringField(input, "controlUrl");
  const publicUrl = stringField(input, "publicUrl");
  const mcpUrl = stringField(input, "mcpUrl");
  const registerUrl = stringField(input, "registerUrl");
  const connectorToken = stringField(input, "connectorToken");
  if (!name || !controlUrl || !publicUrl || !mcpUrl || !registerUrl || !connectorToken) return undefined;
  return {
    name,
    controlUrl,
    publicUrl,
    mcpUrl,
    registerUrl,
    connectorToken,
    createdAt: stringField(input, "createdAt") ?? "",
    updatedAt: stringField(input, "updatedAt") ?? ""
  };
}

function cloudGithubRepoFromRecord(input: unknown):
  | {
      fullName: string;
      cloneUrl: string;
      defaultBranch: string;
      installationId: string;
      private: boolean;
      htmlUrl?: string;
      source: "vynodea-cloud";
    }
  | undefined {
  if (!isRecord(input)) return undefined;
  const fullName = stringField(input, "fullName");
  const installationId = stringField(input, "installationId");
  if (!fullName || !installationId) return undefined;
  return {
    fullName,
    cloneUrl: stringField(input, "cloneUrl") ?? `https://github.com/${fullName}.git`,
    defaultBranch: stringField(input, "defaultBranch") ?? "main",
    installationId,
    private: input.private === true,
    htmlUrl: stringField(input, "htmlUrl"),
    source: "vynodea-cloud"
  };
}

async function responseJson(response: Response): Promise<Record<string, any>> {
  const text = await response.text();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return { error: text.slice(0, 300) };
  }
}

function cloudApiError(response: Response, body: Record<string, any>, fallback: string): string {
  const detail = typeof body.error === "string" && body.error ? body.error : `HTTP ${response.status}`;
  const recovery = [401, 403, 404].includes(response.status) ? " Reconnect Vynodea Cloud from the GitHub screen." : "";
  const normalizedDetail = detail.endsWith(".") ? detail : `${detail}.`;
  return `${fallback} ${normalizedDetail}${recovery}`;
}

function cloudGithubInstallUrl(profile: DashboardCloudProfile): string {
  const url = new URL("/api/github/install/start", profile.controlUrl);
  url.searchParams.set("returnTo", "/");
  return url.href;
}

function normalizeCloudControlUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" && !isLoopbackHost(url.hostname)) throw new Error("Cloud control URL must use HTTPS.");
  return url.origin;
}

function optionalRuntimeSlug(input: string | null): string | undefined {
  return input && /^[a-z0-9-]{3,63}$/u.test(input) ? input : undefined;
}

function runtimeSlugFromPublicUrl(publicUrl: string): string | undefined {
  try {
    const [label] = new URL(publicUrl).hostname.split(".");
    const slug = label?.endsWith("-rt") ? label.slice(0, -"rt".length - 1) : label?.startsWith("rt-") ? label.slice("rt-".length) : label;
    return slug || undefined;
  } catch {
    return undefined;
  }
}

function stringField(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function setupOriginForDashboard(host: string, port: number): string {
  if (host === "::1") return `http://[::1]:${port}`;
  if (host === "localhost") return `http://localhost:${port}`;
  return `http://127.0.0.1:${port}`;
}

function base64Url(buffer: Buffer): string {
  return buffer.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

async function serveStatic(input: { res: ServerResponse; url: URL; staticRoot: string }): Promise<void> {
  const pathname = input.url.pathname === "/" ? "/index.html" : input.url.pathname;
  const relative = pathname.replace(/^\/+/, "");
  if (relative.includes("..")) {
    sendText(input.res, 403, "Forbidden");
    return;
  }
  const filePath = path.join(input.staticRoot, relative);
  const root = await fs.realpath(input.staticRoot);
  const resolved = await fs.realpath(filePath).catch(() => undefined);
  if (!resolved || !isPathInside(root, resolved)) {
    sendText(input.res, 404, "Not found");
    return;
  }
  const body = await fs.readFile(resolved);
  sendBuffer(input.res, 200, body, contentType(resolved));
}

async function readJson(req: IncomingMessage): Promise<Record<string, any>> {
  const body = await readBody(req, 100_000);
  if (!body) return {};
  return JSON.parse(body) as Record<string, any>;
}

function requiredString(input: unknown, name: string): string {
  if (typeof input !== "string" || !input.trim()) throw new Error(`${name} is required.`);
  return input;
}

function optionalString(input: unknown): string | undefined {
  return typeof input === "string" && input.trim() ? input : undefined;
}

function stringRecord(input: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(input).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function requiredPort(input: unknown, name: string): number {
  const port = typeof input === "number" ? input : typeof input === "string" ? Number(input.trim()) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`${name} must be a TCP port between 1 and 65535.`);
  return port;
}

function optionalGithubVisibility(input: unknown): GitHubRepoSource["visibility"] | undefined {
  return input === "public" || input === "private" || input === "internal" || input === "unknown" ? input : undefined;
}

function optionalLocalChangesMode(input: unknown): "fail" | "stash" | "discard" | "draft" | undefined {
  return input === "fail" || input === "stash" || input === "discard" || input === "draft" ? input : undefined;
}

function optionalAuditResult(input: unknown): "success" | "error" | "denied" | undefined {
  return input === "success" || input === "error" || input === "denied" ? input : undefined;
}

function optionalRisk(input: unknown): "safe" | "medium" | "high" | "blocked" | undefined {
  return input === "safe" || input === "medium" || input === "high" || input === "blocked" ? input : undefined;
}

async function optionalValue<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn();
  } catch {
    return fallback;
  }
}

function runtimeSummary(config: RuntimeConfig): Record<string, unknown> {
  const localOrigin = `http://${config.httpHost}:${config.httpPort}`;
  return {
    dataDir: config.dataDir,
    workspaceRoot: config.workspaceRoot,
    runtimeLogPath: config.runtimeLogPath,
    auditLogPath: config.auditLogPath,
    mcpUrl: `${localOrigin}/mcp`,
    httpHost: config.httpHost,
    httpPort: config.httpPort,
    publicUrl: config.publicUrl,
    oauthEnabled: config.oauthEnabled,
    oauthMode: config.oauthMode,
    githubAppConfigured: Boolean(config.githubInstallationToken || (config.githubAppId && (config.githubAppPrivateKey || config.githubAppPrivateKeyPath))),
    approvalRespondEnabled: Boolean(config.approvalSecret),
    approvalRiskThreshold: config.approvalRiskThreshold ?? "never"
  };
}

async function saveApprovalSecret(config: RuntimeConfig, secret: string): Promise<void> {
  await saveApprovalSettings(config, { secret });
}

async function saveApprovalSettings(config: RuntimeConfig, input: { secret?: string; riskThreshold?: RuntimeConfig["approvalRiskThreshold"] }): Promise<void> {
  const target = config.approvalSecretPath ?? path.join(config.dataDir, "approval.json");
  await fs.mkdir(path.dirname(target), { recursive: true });
  const existing = await fs.readFile(target, "utf8").then((raw) => JSON.parse(raw) as Record<string, unknown>).catch(() => ({}));
  const next = {
    ...existing,
    ...(input.secret !== undefined ? { secret: input.secret } : {}),
    ...(input.riskThreshold !== undefined ? { riskThreshold: input.riskThreshold } : {}),
    updatedAt: new Date().toISOString()
  };
  await fs.writeFile(target, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  await fs.chmod(target, 0o600).catch(() => undefined);
  if (input.secret !== undefined) config.approvalSecret = input.secret;
  if (input.riskThreshold !== undefined) config.approvalRiskThreshold = input.riskThreshold;
}

async function readForm(req: IncomingMessage): Promise<Record<string, string>> {
  const body = await readBody(req, 20_000);
  const params = new URLSearchParams(body);
  return Object.fromEntries(params.entries());
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error("Request body too large.");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function statusForError(error: unknown): number {
  if (error instanceof RuntimeError) {
    if (error.code === "NOT_FOUND") return 404;
    if (error.code === "POLICY_DENIED") return 403;
  }
  return 500;
}

function sendText(res: ServerResponse, status: number, body: string, contentTypeValue = "text/plain; charset=utf-8", headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": contentTypeValue, ...headers });
  res.end(body);
}

function sendBuffer(res: ServerResponse, status: number, body: Buffer, contentTypeValue: string): void {
  res.writeHead(status, { "content-type": contentTypeValue });
  res.end(body);
}

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function contentType(filePath: string): string {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (filePath.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

function wantsHtml(req: IncomingMessage): boolean {
  const accept = req.headers.accept ?? "";
  return accept.includes("text/html") || accept.includes("*/*");
}

function isAuthenticated(req: IncomingMessage, tokenHash: string | undefined): boolean {
  if (!tokenHash) return true;
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) {
    return timingSafeEqual(sha256(header.slice("Bearer ".length)), tokenHash);
  }
  const cookie = parseCookies(req.headers.cookie ?? "").vynodea_dashboard_session;
  if (!cookie) return false;
  return timingSafeEqual(cookie, tokenHash);
}

function parseCookies(header: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (!key) continue;
    cookies[key] = decodeURIComponent(rest.join("="));
  }
  return cookies;
}

function sessionCookie(tokenHash: string, secure: boolean): string {
  const parts = [
    `vynodea_dashboard_session=${encodeURIComponent(tokenHash)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax"
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function timingSafeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  if (leftBuffer.length !== rightBuffer.length) return false;
  return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function loginHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Dashboard Login — Vynodea</title>
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500&family=Outfit:wght@400;600;700&display=swap" rel="stylesheet">
    <style>
      :root {
        --bg: #faf9f7;
        --surface: #ffffff;
        --surface-hover: #f5f5f4;
        --text-primary: #1c1917;
        --text-secondary: #78716c;
        --text-tertiary: #a8a29e;
        --border: #e7e5e4;
        --border-focus: #0f766e;
        --primary: #0f766e;
        --primary-hover: #115e59;
        --primary-soft: #ccfbf1;
        --shadow-md: 0 4px 12px -2px rgb(0 0 0 / 0.06);
        --shadow-lg: 0 12px 24px -4px rgb(0 0 0 / 0.08);
        --radius-md: 10px;
        --radius-sm: 6px;
        --font-display: "Outfit", ui-sans-serif, system-ui, sans-serif;
        --font-body: "DM Sans", ui-sans-serif, system-ui, sans-serif;
      }
      * { box-sizing: border-box; margin: 0; }
      body {
        font-family: var(--font-body);
        font-size: 0.875rem;
        line-height: 1.6;
        color: var(--text-primary);
        background: var(--bg);
        min-height: 100vh;
        display: grid;
        place-items: center;
        padding: 1.5rem;
        -webkit-font-smoothing: antialiased;
        -moz-osx-font-smoothing: grayscale;
      }
      .card {
        width: min(26rem, 100%);
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: var(--radius-md);
        box-shadow: var(--shadow-lg);
        padding: 2rem;
        display: flex;
        flex-direction: column;
        gap: 1.5rem;
        animation: fade-up 0.5s ease forwards;
      }
      .brand {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 0.75rem;
        text-align: center;
      }
      .brand-mark {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 3rem;
        height: 3rem;
        border-radius: var(--radius-md);
        background: linear-gradient(135deg, var(--primary) 0%, var(--primary-hover) 100%);
        color: #fff;
        font-family: var(--font-display);
        font-weight: 700;
        font-size: 1.5rem;
        box-shadow: 0 2px 8px rgba(15, 118, 110, 0.25);
      }
      .brand h1 {
        font-family: var(--font-display);
        font-size: 1.25rem;
        font-weight: 600;
        letter-spacing: -0.01em;
      }
      .brand p {
        color: var(--text-secondary);
        font-size: 0.85rem;
      }
      form {
        display: flex;
        flex-direction: column;
        gap: 1rem;
      }
      label {
        display: flex;
        flex-direction: column;
        gap: 0.35rem;
        font-size: 0.82rem;
        font-weight: 500;
        color: var(--text-secondary);
      }
      input {
        width: 100%;
        min-height: 2.5rem;
        padding: 0.65rem 0.85rem;
        font-family: var(--font-body);
        font-size: 0.9rem;
        color: var(--text-primary);
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
        outline: none;
        transition: all 0.15s ease;
      }
      input::placeholder { color: var(--text-tertiary); }
      input:focus {
        border-color: var(--border-focus);
        box-shadow: 0 0 0 3px var(--primary-soft);
      }
      button[type="submit"] {
        width: 100%;
        min-height: 2.5rem;
        padding: 0.6rem 1rem;
        font-family: var(--font-body);
        font-size: 0.9rem;
        font-weight: 500;
        color: #fff;
        background: var(--primary);
        border: 1px solid var(--primary);
        border-radius: var(--radius-sm);
        cursor: pointer;
        transition: all 0.15s ease;
        box-shadow: 0 1px 3px rgba(15, 118, 110, 0.2);
      }
      button[type="submit"]:hover {
        background: var(--primary-hover);
        border-color: var(--primary-hover);
        box-shadow: 0 4px 10px rgba(15, 118, 110, 0.25);
        transform: translateY(-1px);
      }
      @keyframes fade-up {
        from { opacity: 0; transform: translateY(12px); }
        to { opacity: 1; transform: translateY(0); }
      }
    </style>
  </head>
  <body>
    <div class="card">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">V</span>
        <div>
          <h1>Vynodea</h1>
          <p>Dashboard access token required.</p>
        </div>
      </div>
      <form method="post" action="/login">
        <label>
          Dashboard token
          <input required type="password" name="token" autocomplete="current-password" placeholder="Enter your dashboard token">
        </label>
        <button type="submit">Sign in</button>
      </form>
    </div>
  </body>
</html>`;
}
