// SPDX-License-Identifier: Apache-2.0
import {
  type AdminRequestContext,
  sendJson,
  sendText,
  readJson,
  requiredString,
} from "../dashboardServer.js";

export async function handleProcessRoutes(ctx: AdminRequestContext): Promise<boolean> {
  const { req, res, url, controller } = ctx;

  if (req.method === "GET" && url.pathname === "/admin/processes") {
    const all = url.searchParams.get("all") !== "false";
    sendJson(res, 200, await controller.listProcesses({ all }));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/admin/processes/cleanup") {
    const body = (await readJson(req).catch(() => ({}))) as Record<string, unknown>;
    sendJson(res, 200, await controller.cleanupProcesses({ workspaceId: requiredString(body.workspaceId ?? url.searchParams.get("workspaceId"), "workspaceId"), processId: typeof body.processId === "string" ? body.processId : undefined }));
    return true;
  }

  const processLogsMatch = url.pathname.match(/^\/admin\/processes\/([^/]+)\/logs$/);
  if (req.method === "GET" && processLogsMatch) {
    const maxBytes = Number(url.searchParams.get("maxBytes") ?? "100000");
    sendText(
      res,
      200,
      await controller.processLogs({ workspaceId: requiredString(url.searchParams.get("workspaceId"), "workspaceId"), processId: decodeURIComponent(processLogsMatch[1]), maxBytes: Number.isFinite(maxBytes) ? maxBytes : 100_000 }),
      "text/plain; charset=utf-8"
    );
    return true;
  }

  const processStopMatch = url.pathname.match(/^\/admin\/processes\/([^/]+)\/stop$/);
  if (req.method === "POST" && processStopMatch) {
    const body = (await readJson(req).catch(() => ({}))) as Record<string, unknown>;
    sendJson(res, 200, await controller.stopProcess({ workspaceId: requiredString(body.workspaceId ?? url.searchParams.get("workspaceId"), "workspaceId"), processId: decodeURIComponent(processStopMatch[1]) }));
    return true;
  }

  return false;
}
