// SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import { normalizeApprovalRiskThreshold } from "../../policy/approvalPolicy.js";
import {
  type AdminRequestContext,
  sendJson,
  sendText,
  readJson,
  requiredString,
  optionalString,
  requiredPort,
  normalizeCloudControlUrl,
  base64Url,
  optionalValue,
  cloudGithubConfig,
  combineGithubStatus,
  runtimeSummary,
  saveApprovalSecret,
  saveApprovalSettings,
  optionalAuditResult,
  optionalRisk,
} from "../dashboardServer.js";

export async function handleGeneralRoutes(ctx: AdminRequestContext): Promise<boolean> {
  const { req, res, url, controller, audit, config, dashboardOrigin, pendingCloudSetups } = ctx;

  if (req.method === "GET" && url.pathname === "/admin/cloud/setup-url") {
    const controlUrl = normalizeCloudControlUrl(url.searchParams.get("controlUrl") ?? "https://vynodea.dev");
    const profileName = optionalString(url.searchParams.get("profile")) ?? "default";
    const runtimeSlug = url.searchParams.get("runtime") && /^[a-z0-9-]{3,63}$/u.test(url.searchParams.get("runtime") ?? "")
      ? url.searchParams.get("runtime")
      : undefined;
    const nonce = base64Url(crypto.randomBytes(24));
    const setupUrl = new URL("/cloud/configure", dashboardOrigin);
    setupUrl.searchParams.set("nonce", nonce);
    pendingCloudSetups.set(nonce, {
      nonce,
      allowedOrigin: controlUrl,
      profileName,
      expiresAt: Date.now() + 15 * 60_000
    });
    const redirectUrl = new URL(controlUrl);
    redirectUrl.searchParams.set("localSetup", setupUrl.href);
    redirectUrl.searchParams.set("nonce", nonce);
    redirectUrl.searchParams.set("profile", profileName);
    if (runtimeSlug) redirectUrl.searchParams.set("runtime", runtimeSlug);
    sendJson(res, 200, {
      url: redirectUrl.href,
      controlUrl,
      profileName,
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString()
    });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/admin/summary") {
    const [workspaces, approvals, auditEntries, prDrafts, githubRepos, githubStatus, processes, templates] = await Promise.all([
      controller.listWorkspaces(),
      controller.listApprovals(),
      audit.list({ limit: 25 }),
      controller.listPullRequestDrafts({ all: true }),
      controller.listGithubRepositories(),
      controller.githubStatus(),
      optionalValue(() => controller.listProcesses({ all: true }), []),
      controller.listTemplates()
    ]);
    const githubCloud = await cloudGithubConfig(config);
    sendJson(res, 200, {
      runtime: runtimeSummary(config),
      workspaces,
      approvals,
      prDrafts,
      githubRepos,
      githubStatus: combineGithubStatus(githubStatus, githubCloud, githubRepos),
      processes,
      storage: null,
      services: [],
      previews: [],
      templates,
      runtimeImagePresets: controller.listRuntimeImagePresets(),
      setupPackagePresets: controller.listSetupPackagePresets(),
      setupScriptTemplates: controller.listSetupScriptTemplates(),
      audit: auditEntries,
      pendingApprovals: approvals.filter((approval) => approval.status === "pending").length
    });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/admin/runtime") {
    sendJson(res, 200, runtimeSummary(config));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/admin/setup-package-presets") {
    sendJson(res, 200, controller.listSetupPackagePresets());
    return true;
  }

  if (req.method === "GET" && url.pathname === "/admin/runtime-image-presets") {
    sendJson(res, 200, controller.listRuntimeImagePresets());
    return true;
  }

  if (req.method === "GET" && url.pathname === "/admin/setup-script-templates") {
    sendJson(res, 200, controller.listSetupScriptTemplates());
    return true;
  }

  if (req.method === "POST" && url.pathname === "/admin/approval-secret") {
    const body = await readJson(req);
    const secret = requiredString(body.secret, "approval password").trim();
    await saveApprovalSecret(config, secret);
    sendJson(res, 200, { ok: true, approvalRespondEnabled: true });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/admin/approval-policy") {
    const body = await readJson(req);
    const riskThreshold = normalizeApprovalRiskThreshold(body.riskThreshold);
    await saveApprovalSettings(config, { riskThreshold });
    sendJson(res, 200, { ok: true, approvalRiskThreshold: riskThreshold });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/admin/templates") {
    sendJson(res, 200, await controller.listTemplates());
    return true;
  }

  if (req.method === "GET" && url.pathname === "/admin/storage") {
    sendJson(res, 200, await controller.storageStatus({ workspaceId: requiredString(url.searchParams.get("workspaceId"), "workspaceId") }));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/admin/audit") {
    const limit = Number(url.searchParams.get("limit") ?? "100");
    sendJson(res, 200, await audit.list({
      limit: Number.isFinite(limit) ? limit : 100,
      result: optionalAuditResult(url.searchParams.get("result")),
      risk: optionalRisk(url.searchParams.get("risk")),
      tool: optionalString(url.searchParams.get("tool")),
      workspaceId: optionalString(url.searchParams.get("workspaceId"))
    }));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/admin/services") {
    sendJson(res, 200, await controller.listServices({ workspaceId: requiredString(url.searchParams.get("workspaceId"), "workspaceId") }));
    return true;
  }

  const serviceActionMatch = url.pathname.match(/^\/admin\/services\/([^/]+)\/(start|stop|restart|logs)$/);
  if (serviceActionMatch) {
    const service = decodeURIComponent(serviceActionMatch[1]);
    const action = serviceActionMatch[2];
    if (req.method === "GET" && action === "logs") {
      const tail = Number(url.searchParams.get("tail") ?? "200");
      sendText(res, 200, await controller.serviceLogs({ workspaceId: requiredString(url.searchParams.get("workspaceId"), "workspaceId"), service, tail: Number.isFinite(tail) ? tail : 200 }), "text/plain; charset=utf-8");
      return true;
    }
    if (req.method === "POST" && action === "start") {
      sendJson(res, 200, await controller.startService({ workspaceId: requiredString(url.searchParams.get("workspaceId"), "workspaceId"), service }));
      return true;
    }
    if (req.method === "POST" && action === "stop") {
      sendJson(res, 200, await controller.stopService({ workspaceId: requiredString(url.searchParams.get("workspaceId"), "workspaceId"), service }));
      return true;
    }
    if (req.method === "POST" && action === "restart") {
      sendJson(res, 200, await controller.restartService({ workspaceId: requiredString(url.searchParams.get("workspaceId"), "workspaceId"), service }));
      return true;
    }
  }

  if (req.method === "GET" && url.pathname === "/admin/previews") {
    sendJson(res, 200, await controller.listPreviews({ workspaceId: requiredString(url.searchParams.get("workspaceId"), "workspaceId") }));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/admin/previews/open") {
    const body = await readJson(req);
    sendJson(res, 200, await controller.openPreview({ workspaceId: requiredString(body.workspaceId, "workspaceId"), port: requiredPort(body.port, "port") }));
    return true;
  }

  const previewCloseMatch = url.pathname.match(/^\/admin\/previews\/([^/]+)\/close$/);
  if (req.method === "POST" && previewCloseMatch) {
    const body = (await readJson(req).catch(() => ({}))) as Record<string, unknown>;
    sendJson(res, 200, await controller.closePreview({ workspaceId: requiredString(body.workspaceId ?? url.searchParams.get("workspaceId"), "workspaceId"), previewId: decodeURIComponent(previewCloseMatch[1]) }));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/admin/runtime-orphans") {
    sendJson(res, 200, await controller.listRuntimeOrphanResources());
    return true;
  }

  if (req.method === "POST" && url.pathname === "/admin/runtime-orphans/prune") {
    sendJson(res, 200, await controller.pruneRuntimeOrphanResources());
    return true;
  }

  return false;
}
