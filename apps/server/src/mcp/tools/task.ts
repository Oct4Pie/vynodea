// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AuditLogger } from "../../audit/auditLogger.js";
import { RuntimeController } from "../../runtime/runtimeController.js";
import { loadConfig } from "../../config.js";
import { RuntimeScope } from "../../policy/scopes.js";
import { PolicyDeniedError } from "@vynodea/shared";
import {
  registerTool,
  json,
  required
} from "../toolRegistry.js";

export function registerTaskTools(
  server: McpServer,
  audit: AuditLogger,
  controller: RuntimeController,
  config: ReturnType<typeof loadConfig>,
  requireScope: (scope: RuntimeScope) => void,
  toolProfile: string
): void {
  registerTool(
    server,
    audit,
    "task.manage",
    "Manage workspace-level tasks for tracking work. Tasks are stored per-workspace as todo/in_progress/done items visible in both the MCP session and the dashboard. Pass workspaceId explicitly or attach this MCP session first.",
    {
      action: z.enum(["create", "list", "update", "complete", "delete"]).describe("Task operation to perform."),
      workspaceId: z.string().optional(),
      taskId: z.string().optional(),
      title: z.string().min(1).max(500).optional(),
      description: z.string().max(5000).optional(),
      status: z.enum(["todo", "in_progress", "done"]).optional()
    },
    async (args) => {
      switch (args.action) {
        case "create":
          requireScope("workspace:start");
          return json(await controller.taskCreate({
            workspaceId: required(args.workspaceId, "workspaceId"),
            title: required(args.title, "title"),
            description: args.description
          }));
        case "list":
          requireScope("workspace:read");
          return json(await controller.taskList({
            workspaceId: required(args.workspaceId, "workspaceId"),
            status: args.status
          }));
        case "update":
          requireScope("workspace:start");
          return json(await controller.taskUpdate({
            workspaceId: required(args.workspaceId, "workspaceId"),
            taskId: required(args.taskId, "taskId"),
            title: args.title,
            description: args.description,
            status: args.status
          }));
        case "complete":
          requireScope("workspace:start");
          return json(await controller.taskComplete({
            workspaceId: required(args.workspaceId, "workspaceId"),
            taskId: required(args.taskId, "taskId")
          }));
        case "delete":
          requireScope("workspace:start");
          return json(await controller.taskDelete({
            workspaceId: required(args.workspaceId, "workspaceId"),
            taskId: required(args.taskId, "taskId")
          }));
      }
      throw new PolicyDeniedError(`Unsupported task.manage action: ${args.action}`);
    },
    (args) => (args.action === "delete" ? "high" : "safe")
  );

  if (toolProfile !== "compact") {
    registerTool(
      server,
      audit,
      "task.create",
      "Create a new task in a workspace.",
      {
        workspaceId: z.string().min(1),
        title: z.string().min(1).max(500),
        description: z.string().max(5000).optional()
      },
      async (args) => json(await controller.taskCreate(args))
    );

    registerTool(
      server,
      audit,
      "task.list",
      "List tasks in a workspace. Optionally filter by status.",
      {
        workspaceId: z.string().min(1),
        status: z.enum(["todo", "in_progress", "done"]).optional()
      },
      async (args) => json(await controller.taskList(args))
    );

    registerTool(
      server,
      audit,
      "task.update",
      "Update a task title, description, or status.",
      {
        workspaceId: z.string().min(1),
        taskId: z.string().min(1),
        title: z.string().min(1).max(500).optional(),
        description: z.string().max(5000).optional(),
        status: z.enum(["todo", "in_progress", "done"]).optional()
      },
      async (args) => json(await controller.taskUpdate(args))
    );

    registerTool(
      server,
      audit,
      "task.complete",
      "Mark a task as done.",
      {
        workspaceId: z.string().min(1),
        taskId: z.string().min(1)
      },
      async (args) => json(await controller.taskComplete(args))
    );

    registerTool(
      server,
      audit,
      "task.delete",
      "Delete a task from a workspace.",
      {
        workspaceId: z.string().min(1),
        taskId: z.string().min(1),
        approvalId: z.string().optional()
      },
      async (args) => json(await controller.taskDelete(args)),
      () => "high"
    );
  }
}
