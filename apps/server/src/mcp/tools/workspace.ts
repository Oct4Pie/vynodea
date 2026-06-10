// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AuditLogger } from "../../audit/auditLogger.js";
import { RuntimeController } from "../../runtime/runtimeController.js";
import { loadConfig } from "../../config.js";
import { RuntimeScope } from "../../policy/scopes.js";
import { PolicyDeniedError } from "@vynodea/shared";
import { buildWorkspaceProfileUpdateInput, hasWorkspaceProfileUpdateFields } from "../../runtime/workspaceProfileUpdate.js";
import {
  registerTool,
  json,
  boundedText,
  commandResult,
  required,
  requiredNumber
} from "../toolRegistry.js";

export function registerWorkspaceTools(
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
    "workspace.manage",
    "Manage workspace lifecycle and recovery. Use this for creating workspaces, attaching this MCP session to a workspace, checking the session attachment, starting/stopping containers, listing templates, and creating/restoring snapshots. Destructive actions such as delete and restore are high risk and may require approval depending on the runtime approval policy.",
    {
      action: z.enum(["list", "attached", "create", "attach", "status", "profile", "update_profile", "source_status", "storage", "start", "stop", "recreate", "setup_run", "setup_log", "setup_doctor", "runtime_image_presets", "setup_package_presets", "setup_script_templates", "maintenance_update", "maintenance_run", "maintenance_log", "setup_clear_cache", "setup_cache_list", "setup_cache_prune", "runtime_orphans", "runtime_prune_orphans", "archive", "delete", "templates", "snapshots", "snapshot", "restore"]).describe("Workspace operation to perform."),
      workspace: z.string().optional(),
      workspaceId: z.string().optional(),
      name: z.string().min(1).max(80).optional(),
      projectName: z.string().min(1).max(80).optional(),
      template: z.string().min(1).max(80).optional(),
      snapshotId: z.string().optional(),
      label: z.string().min(1).max(120).optional(),
      maxBytes: z.number().int().min(1).max(1_000_000).optional(),
      maxOutputChars: z.number().int().min(1).optional(),
      runtimeImage: z.string().optional(),
      runtimeEnv: z.record(z.string()).optional(),
      networkPolicy: z.enum(["offline", "deps", "dev", "open"]).optional(),
      setupPackagePresets: z.array(z.string()).optional(),
      setupPackages: z.array(z.string()).optional(),
      setupSecretNames: z.array(z.string()).optional(),
      maintenanceScript: z.string().optional(),
      maintenanceEnabled: z.boolean().optional(),
      maintenanceFailurePolicy: z.enum(["continue", "fail"]).optional(),
      setupCachePruneMode: z.enum(["stale", "all"]).default("stale"),
      approvalId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "list":
          requireScope("workspace:read");
          return json(await controller.listWorkspaces());
        case "attached":
          requireScope("workspace:read");
          return json(await controller.workspaceAttachmentStatus());
        case "create":
          requireScope("workspace:create");
          return json(await controller.createWorkspace({ name: required(args.name, "name"), projectName: args.projectName, template: args.template }));
        case "attach":
          requireScope("workspace:attach");
          return json(await controller.attachWorkspace(required(args.workspace ?? args.workspaceId, "workspace")));
        case "status":
          requireScope("workspace:read");
          return json(await controller.status(args.workspaceId));
        case "profile":
          requireScope("workspace:read");
          return json(await controller.status(args.workspaceId));
        case "update_profile":
          requireScope(args.networkPolicy ? "network:write" : "workspace:start");
          {
            const update = buildWorkspaceProfileUpdateInput(args);
            return json(hasWorkspaceProfileUpdateFields(update) ? await controller.updateWorkspaceProfile(update) : await controller.status(args.workspaceId));
          }
        case "source_status":
          requireScope("github:read");
          return json(await controller.sourceStatus({ workspaceId: args.workspaceId }));
        case "storage":
          requireScope("workspace:read");
          return json(await controller.storageStatus({ workspaceId: args.workspaceId }));
        case "start":
          requireScope("workspace:start");
          return json(await controller.startWorkspace(args.workspaceId));
        case "stop":
          requireScope("workspace:stop");
          return json(await controller.stopWorkspace(args.workspaceId));
        case "recreate":
          requireScope("workspace:start");
          return json(await controller.recreateWorkspace({ workspaceId: args.workspaceId }));
        case "setup_run":
          requireScope("workspace:start");
          return commandResult(controller, await controller.runWorkspaceSetup({ workspaceId: args.workspaceId, force: true }));
        case "setup_log":
          requireScope("workspace:read");
          return boundedText(controller, (await controller.workspaceSetupLog({ workspaceId: args.workspaceId, maxBytes: args.maxBytes })).content, { maxOutputChars: args.maxOutputChars, prefix: "workspace-setup-log", extension: "log" });
        case "setup_doctor":
          requireScope("workspace:read");
          return json(await controller.workspaceSetupDoctor({ workspaceId: args.workspaceId }));
        case "runtime_image_presets":
          requireScope("workspace:read");
          return json(controller.listRuntimeImagePresets());
        case "setup_package_presets":
          requireScope("workspace:read");
          return json(controller.listSetupPackagePresets());
        case "setup_script_templates":
          requireScope("workspace:read");
          return json(controller.listSetupScriptTemplates());
        case "maintenance_update":
          requireScope("workspace:start");
          return json(await controller.updateWorkspaceMaintenance({ workspaceId: args.workspaceId, script: args.maintenanceScript ?? "", enabled: args.maintenanceEnabled, failurePolicy: args.maintenanceFailurePolicy }));
        case "maintenance_run":
          requireScope("workspace:start");
          return commandResult(controller, await controller.runWorkspaceMaintenance({ workspaceId: args.workspaceId, force: true }));
        case "maintenance_log":
          requireScope("workspace:read");
          return boundedText(controller, (await controller.workspaceMaintenanceLog({ workspaceId: args.workspaceId, maxBytes: args.maxBytes })).content, { maxOutputChars: args.maxOutputChars, prefix: "workspace-maintenance-log", extension: "log" });
        case "setup_clear_cache":
          requireScope("workspace:start");
          return json(await controller.clearWorkspaceSetupCache({ workspaceId: args.workspaceId }));
        case "setup_cache_list":
          requireScope("workspace:read");
          return json(await controller.listWorkspaceSetupCaches());
        case "setup_cache_prune":
          requireScope("workspace:start");
          return json(await controller.pruneWorkspaceSetupCaches({ mode: args.setupCachePruneMode }));
        case "runtime_orphans":
          requireScope("workspace:read");
          return json(await controller.listRuntimeOrphanResources());
        case "runtime_prune_orphans":
          requireScope("workspace:start");
          return json(await controller.pruneRuntimeOrphanResources());
        case "archive":
          requireScope("workspace:delete");
          return json(await controller.archiveWorkspace({ workspaceId: args.workspaceId }));
        case "delete":
          requireScope("workspace:delete");
          return json(await controller.deleteWorkspace({ workspaceId: args.workspaceId, approvalId: args.approvalId }));
        case "templates":
          requireScope("workspace:read");
          return json(await controller.listTemplates());
        case "snapshots":
          requireScope("workspace:read");
          return json(await controller.snapshots({ workspaceId: args.workspaceId }));
        case "snapshot":
          requireScope("workspace:read");
          return json(await controller.createSnapshot({ workspaceId: args.workspaceId, label: args.label }));
        case "restore":
          requireScope("workspace:delete");
          return json(await controller.restoreSnapshot({ workspaceId: args.workspaceId, snapshotId: args.snapshotId, approvalId: args.approvalId }));
      }
      throw new PolicyDeniedError(`Unsupported workspace.manage action: ${args.action}`);
    },
    (args) => (["delete", "restore"].includes(args.action) || (args.action === "update_profile" && args.networkPolicy === "open") ? "high" : ["start", "stop", "recreate", "setup_run", "maintenance_update", "maintenance_run", "setup_clear_cache", "setup_cache_prune", "runtime_prune_orphans", "archive", "snapshot", "update_profile"].includes(args.action) ? "medium" : "safe")
  );

  if (toolProfile !== "compact") {
    registerTool(server, audit, "workspace.list", "List known workspaces.", {}, async () => {
      const workspaces = await controller.listWorkspaces();
      return json(workspaces);
    });

    registerTool(
      server,
      audit,
      "workspace.create",
      "Create a new Docker-backed workspace and attach this MCP session to it.",
      {
        name: z.string().min(1).max(80),
        projectName: z.string().min(1).max(80).optional(),
        template: z.string().min(1).max(80).optional()
      },
      async (args) => json(await controller.createWorkspace(args))
    );

    registerTool(
      server,
      audit,
      "workspace.attach",
      "Attach a workspace by id, name, or slug.",
      {
        workspace: z.string().min(1)
      },
      async (args) => json(await controller.attachWorkspace(args.workspace))
    );

    registerTool(server, audit, "workspace.attached", "Return the workspace attached to this MCP session, or detached status.", {}, async () => json(await controller.workspaceAttachmentStatus()));

    registerTool(
      server,
      audit,
      "workspace.status",
      "Inspect workspace runtime status. Pass workspaceId or attach this MCP session first.",
      {
        workspaceId: z.string().optional(),
        approvalId: z.string().optional()
      },
      async (args) => json(await controller.status(args.workspaceId))
    );

    registerTool(
      server,
      audit,
      "workspace.storage",
      "Return workspace repo storage usage, snapshot usage, and quota status.",
      {
        workspaceId: z.string().optional(),
        approvalId: z.string().optional()
      },
      async (args) => json(await controller.storageStatus(args))
    );

    registerTool(
      server,
      audit,
      "workspace.start",
      "Start a workspace container. Pass workspaceId or attach this MCP session first.",
      {
        workspaceId: z.string().optional(),
        approvalId: z.string().optional()
      },
      async (args) => json(await controller.startWorkspace(args.workspaceId)),
      () => "medium"
    );

    registerTool(
      server,
      audit,
      "workspace.stop",
      "Stop a workspace container. Pass workspaceId or attach this MCP session first.",
      {
        workspaceId: z.string().optional(),
        approvalId: z.string().optional()
      },
      async (args) => json(await controller.stopWorkspace(args.workspaceId)),
      () => "medium"
    );

    registerTool(
      server,
      audit,
      "workspace.recreate",
      "Recreate a dev container from the workspace image/cache. Pass workspaceId or attach this MCP session first.",
      {
        workspaceId: z.string().optional(),
        approvalId: z.string().optional()
      },
      async (args) => json(await controller.recreateWorkspace({ workspaceId: args.workspaceId })),
      () => "medium"
    );

    registerTool(
      server,
      audit,
      "workspace.setup_run",
      "Run a workspace setup script now. Pass workspaceId explicitly or attach this MCP session first.",
      {
        workspaceId: z.string().optional(),
        approvalId: z.string().optional()
      },
      async (args) => commandResult(controller, await controller.runWorkspaceSetup({ workspaceId: args.workspaceId, force: true })),
      () => "medium"
    );

    registerTool(
      server,
      audit,
      "workspace.setup_log",
      "Return the latest workspace setup log.",
      {
        workspaceId: z.string().optional(),
        maxBytes: z.number().int().min(1).max(1_000_000).optional(),
        maxOutputChars: z.number().int().min(1).optional()
      },
      async (args) => boundedText(controller, (await controller.workspaceSetupLog({ workspaceId: args.workspaceId, maxBytes: args.maxBytes })).content, { maxOutputChars: args.maxOutputChars, prefix: "workspace-setup-log", extension: "log" })
    );

    registerTool(
      server,
      audit,
      "workspace.setup_clear_cache",
      "Clear a workspace setup cache image. Pass workspaceId explicitly or attach this MCP session first.",
      {
        workspaceId: z.string().optional(),
        approvalId: z.string().optional()
      },
      async (args) => json(await controller.clearWorkspaceSetupCache({ workspaceId: args.workspaceId })),
      () => "medium"
    );

    registerTool(
      server,
      audit,
      "workspace.setup_cache_list",
      "List Docker setup cache images known to this runtime, including stale and orphaned images.",
      {},
      async () => json(await controller.listWorkspaceSetupCaches())
    );

    registerTool(
      server,
      audit,
      "workspace.setup_cache_prune",
      "Prune stale/orphaned setup cache images, or all setup cache images when mode is all.",
      {
        mode: z.enum(["stale", "all"]).default("stale")
      },
      async (args) => json(await controller.pruneWorkspaceSetupCaches({ mode: args.mode })),
      () => "medium"
    );

    registerTool(
      server,
      audit,
      "workspace.profile",
      "Inspect or update a workspace runtime profile: image, network policy, runtime env, setup package presets, and setup secret names. Pass workspaceId explicitly or attach this MCP session first.",
      {
        workspaceId: z.string().optional(),
        runtimeImage: z.string().optional(),
        runtimeEnv: z.record(z.string()).optional(),
        networkPolicy: z.enum(["offline", "deps", "dev", "open"]).optional(),
        setupPackagePresets: z.array(z.string()).optional(),
        setupPackages: z.array(z.string()).optional(),
        setupSecretNames: z.array(z.string()).optional(),
        approvalId: z.string().optional()
      },
      async (args) => {
        const update = buildWorkspaceProfileUpdateInput(args);
        if (!hasWorkspaceProfileUpdateFields(update)) {
          return json(await controller.status(args.workspaceId));
        }
        return json(await controller.updateWorkspaceProfile(update));
      },
      (args) => {
        const update = buildWorkspaceProfileUpdateInput(args);
        if (update.networkPolicy === "open") return "high";
        return hasWorkspaceProfileUpdateFields(update) ? "medium" : "safe";
      }
    );

    registerTool(
      server,
      audit,
      "workspace.archive",
      "Archive a workspace without deleting files. Pass workspaceId explicitly or attach this MCP session first.",
      {
        workspaceId: z.string().optional(),
        approvalId: z.string().optional()
      },
      async (args) => json(await controller.archiveWorkspace(args)),
      () => "medium"
    );

    registerTool(
      server,
      audit,
      "workspace.delete",
      "Delete a workspace, including runtime files. May require approval depending on the runtime approval policy.",
      {
        workspaceId: z.string().optional(),
        approvalId: z.string().optional()
      },
      async (args) => json(await controller.deleteWorkspace(args)),
      () => "high"
    );

    registerTool(
      server,
      audit,
      "workspace.snapshots",
      "List snapshots for a workspace. Pass workspaceId explicitly or attach this MCP session first.",
      {
        workspaceId: z.string().optional()
      },
      async (args) => json(await controller.snapshots(args))
    );

    registerTool(
      server,
      audit,
      "workspace.snapshot",
      "Create a filesystem snapshot for a workspace. Pass workspaceId explicitly or attach this MCP session first.",
      {
        workspaceId: z.string().optional(),
        label: z.string().min(1).max(120).optional(),
        approvalId: z.string().optional()
      },
      async (args) => json(await controller.createSnapshot(args)),
      () => "medium"
    );

    registerTool(
      server,
      audit,
      "workspace.restore",
      "Restore a workspace from a snapshot. Defaults to the latest snapshot and may require approval depending on the runtime approval policy.",
      {
        workspaceId: z.string().optional(),
        snapshotId: z.string().optional(),
        approvalId: z.string().optional()
      },
      async (args) => json(await controller.restoreSnapshot(args)),
      () => "high"
    );

    registerTool(server, audit, "template.list", "List available workspace templates.", {}, async () => json(await controller.listTemplates()));
  }
}
