// SPDX-License-Identifier: Apache-2.0
import { buildWorkspaceProfileUpdateInput } from "../../runtime/workspaceProfileUpdate.js";
import {
  type AdminRequestContext,
  sendJson,
  sendText,
  readJson,
  requiredString,
  optionalString,
} from "../dashboardServer.js";

export async function handleWorkspaceRoutes(ctx: AdminRequestContext): Promise<boolean> {
  const { req, res, url, controller } = ctx;

  if (req.method === "GET" && url.pathname === "/admin/workspaces") {
    sendJson(res, 200, await controller.listWorkspaces());
    return true;
  }

  if (req.method === "POST" && url.pathname === "/admin/workspaces") {
    const body = await readJson(req);
    sendJson(
      res,
      200,
      await controller.createWorkspace({
        name: requiredString(body.name, "name"),
        projectName: optionalString(body.projectName),
        template: optionalString(body.template)
      })
    );
    return true;
  }

  const workspaceDeleteMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)$/);
  if (req.method === "DELETE" && workspaceDeleteMatch) {
    sendJson(
      res,
      200,
      await controller.deleteWorkspace({
        workspaceId: decodeURIComponent(workspaceDeleteMatch[1]),
        approvalId: optionalString(url.searchParams.get("approvalId"))
      })
    );
    return true;
  }

  const workspaceActionMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/(start|stop)$/);
  if (req.method === "POST" && workspaceActionMatch) {
    const workspaceId = decodeURIComponent(workspaceActionMatch[1]);
    const action = workspaceActionMatch[2];
    if (action === "start") sendJson(res, 200, await controller.startWorkspace(workspaceId));
    else sendJson(res, 200, await controller.stopWorkspace(workspaceId));
    return true;
  }

  const workspaceRecreateMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/recreate$/);
  if (req.method === "POST" && workspaceRecreateMatch) {
    sendJson(res, 200, await controller.recreateWorkspace({ workspaceId: decodeURIComponent(workspaceRecreateMatch[1]) }));
    return true;
  }

  const workspaceProfileMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/profile$/);
  if (req.method === "POST" && workspaceProfileMatch) {
    const body = await readJson(req);
    sendJson(res, 200, await controller.updateWorkspaceProfile(buildWorkspaceProfileUpdateInput({ ...body, workspaceId: decodeURIComponent(workspaceProfileMatch[1]) })));
    return true;
  }

  const workspaceSecretsMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/secrets$/);
  if (workspaceSecretsMatch) {
    const workspaceId = decodeURIComponent(workspaceSecretsMatch[1]);
    if (req.method === "GET") {
      sendJson(res, 200, await controller.listSecrets({ workspaceId }));
      return true;
    }
    if (req.method === "POST") {
      const body = await readJson(req);
      sendJson(
        res,
        200,
        await controller.setSecret({
          workspaceId,
          name: requiredString(body.name, "secret name"),
          value: requiredString(body.value, "secret value")
        })
      );
      return true;
    }
  }

  const workspaceSecretMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/secrets\/([^/]+)$/);
  if (req.method === "DELETE" && workspaceSecretMatch) {
    sendJson(
      res,
      200,
      await controller.deleteSecret({
        workspaceId: decodeURIComponent(workspaceSecretMatch[1]),
        name: decodeURIComponent(workspaceSecretMatch[2])
      })
    );
    return true;
  }

  const workspaceSetupMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/setup$/);
  if (req.method === "POST" && workspaceSetupMatch) {
    const body = await readJson(req);
    sendJson(
      res,
      200,
      await controller.updateWorkspaceSetup({
        workspaceId: decodeURIComponent(workspaceSetupMatch[1]),
        script: typeof body.script === "string" ? body.script : "",
        enabled: body.enabled === true,
        cacheEnabled: body.cacheEnabled !== false
      })
    );
    return true;
  }

  const workspaceSetupRunMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/setup\/run$/);
  if (req.method === "POST" && workspaceSetupRunMatch) {
    sendJson(res, 200, await controller.runWorkspaceSetup({ workspaceId: decodeURIComponent(workspaceSetupRunMatch[1]), force: true }));
    return true;
  }

  const workspaceSetupDoctorMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/setup\/doctor$/);
  if (req.method === "GET" && workspaceSetupDoctorMatch) {
    sendJson(res, 200, await controller.workspaceSetupDoctor({ workspaceId: decodeURIComponent(workspaceSetupDoctorMatch[1]) }));
    return true;
  }

  const workspaceSetupLogMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/setup\/log$/);
  if (req.method === "GET" && workspaceSetupLogMatch) {
    const maxBytes = Number(url.searchParams.get("maxBytes") ?? "200000");
    sendJson(
      res,
      200,
      await controller.workspaceSetupLog({
        workspaceId: decodeURIComponent(workspaceSetupLogMatch[1]),
        maxBytes: Number.isFinite(maxBytes) ? maxBytes : undefined
      })
    );
    return true;
  }

  const workspaceMaintenanceMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/maintenance$/);
  if (req.method === "POST" && workspaceMaintenanceMatch) {
    const body = await readJson(req);
    sendJson(
      res,
      200,
      await controller.updateWorkspaceMaintenance({
        workspaceId: decodeURIComponent(workspaceMaintenanceMatch[1]),
        script: typeof body.script === "string" ? body.script : "",
        enabled: body.enabled === true,
        failurePolicy: body.failurePolicy === "fail" ? "fail" : "continue"
      })
    );
    return true;
  }

  const workspaceMaintenanceRunMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/maintenance\/run$/);
  if (req.method === "POST" && workspaceMaintenanceRunMatch) {
    sendJson(res, 200, await controller.runWorkspaceMaintenance({ workspaceId: decodeURIComponent(workspaceMaintenanceRunMatch[1]), force: true }));
    return true;
  }

  const workspaceMaintenanceLogMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/maintenance\/log$/);
  if (req.method === "GET" && workspaceMaintenanceLogMatch) {
    const maxBytes = Number(url.searchParams.get("maxBytes") ?? "200000");
    sendJson(
      res,
      200,
      await controller.workspaceMaintenanceLog({
        workspaceId: decodeURIComponent(workspaceMaintenanceLogMatch[1]),
        maxBytes: Number.isFinite(maxBytes) ? maxBytes : 200_000
      })
    );
    return true;
  }

  const workspaceSetupCacheClearMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/setup\/cache\/clear$/);
  if (req.method === "POST" && workspaceSetupCacheClearMatch) {
    sendJson(res, 200, await controller.clearWorkspaceSetupCache({ workspaceId: decodeURIComponent(workspaceSetupCacheClearMatch[1]) }));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/admin/setup-caches") {
    sendJson(res, 200, await controller.listWorkspaceSetupCaches());
    return true;
  }

  if (req.method === "POST" && url.pathname === "/admin/setup-caches/prune") {
    const body = await readJson(req);
    sendJson(res, 200, await controller.pruneWorkspaceSetupCaches({ mode: body.mode === "all" ? "all" : "stale" }));
    return true;
  }

  const workspaceFileMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/files\/(.+)$/);
  if (req.method === "GET" && workspaceFileMatch) {
    const filePath = decodeURIComponent(workspaceFileMatch[2]);
    sendText(res, 200, await controller.readWorkspaceFile(decodeURIComponent(workspaceFileMatch[1]), filePath), "text/plain; charset=utf-8");
    return true;
  }

  return false;
}
