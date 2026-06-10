// SPDX-License-Identifier: Apache-2.0
import {
  type AdminRequestContext,
  sendJson,
  readJson,
} from "../dashboardServer.js";

export async function handleApprovalRoutes(ctx: AdminRequestContext): Promise<boolean> {
  const { req, res, url, controller } = ctx;

  if (req.method === "GET" && url.pathname === "/admin/approvals") {
    sendJson(res, 200, await controller.listApprovals());
    return true;
  }

  const approvalMatch = url.pathname.match(/^\/admin\/approvals\/([^/]+)\/respond$/);
  if (req.method === "POST" && approvalMatch) {
    const body = await readJson(req);
    sendJson(
      res,
      200,
      await controller.respondApproval({
        approvalId: decodeURIComponent(approvalMatch[1]),
        decision: body.decision === "denied" ? "denied" : "approved",
        secret: typeof body.secret === "string" ? body.secret : undefined
      })
    );
    return true;
  }

  return false;
}
