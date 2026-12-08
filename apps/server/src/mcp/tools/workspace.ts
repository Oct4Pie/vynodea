// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AuditLogger } from "../../audit/auditLogger.js";
import { RuntimeController } from "../../runtime/runtimeController.js";
import { RuntimeScope } from "../../policy/scopes.js";
import { PolicyDeniedError } from "@vynodea/shared";
import { buildWorkspaceProfileUpdateInput, hasWorkspaceProfileUpdateFields } from "../../runtime/workspaceProfileUpdate.js";
import { bypassUserOnly } from "../../policy/permissions.js";
import { currentActor } from "../../runtime/actorContext.js";
import {
  registerTool,
  type ToolResult,
  json,
  boundedText,
  required,
  maxCharsArg
} from "../toolRegistry.js";

export function registerWorkspaceTools(
  server: McpServer,
  audit: AuditLogger,
  controller: RuntimeController,
  requireScope: (scope: RuntimeScope) => void
): void {
  const readActions = ["list", "attached", "agents", "status", "storage", "snapshots", "templates", "setup_log", "maintenance_log", "setup_doctor", "setup_cache_list", "runtime_capabilities", "runtime_image_presets", "setup_package_presets", "setup_script_templates", "runtime_orphans", "access", "checkpoints"] as const;
  const readShape = {
    workspaceId: z.string().optional(),
    maxBytes: z.number().int().min(1).max(1_000_000).optional().describe("Byte cap on the log, kept from its end. 200000 by default, at most 1000000."),
    maxChars: maxCharsArg
  };
  type ReadArgs = z.infer<z.ZodObject<typeof readShape>> & { action: (typeof readActions)[number] };

  const readWorkspace = async (args: ReadArgs): Promise<ToolResult> => {
    requireScope("workspace:read");
    switch (args.action) {
      case "list":
        return json(await controller.listWorkspaces());
      case "attached":
        return json(await controller.workspaceAttachmentStatus());
      case "agents": {
        const actor = currentActor();
        return json({ you: actor.kind === "agent" ? actor.agentId : null, agents: await controller.listAgents({ workspaceId: args.workspaceId }) });
      }
      case "status":
        return json(await controller.status(args.workspaceId));
      case "storage":
        return json(await controller.storageStatus({ workspaceId: args.workspaceId }));
      case "snapshots":
        return json(await controller.snapshots({ workspaceId: args.workspaceId }));
      case "templates":
        return json(await controller.listTemplates());
      case "setup_log":
      case "maintenance_log": {
        const input = { workspaceId: args.workspaceId, maxBytes: args.maxBytes, saveTruncated: true };
        const log = args.action === "setup_log" ? await controller.workspaceSetupLog(input) : await controller.workspaceMaintenanceLog(input);
        return boundedText(controller, { text: log.content, truncation: log.truncation }, { workspaceId: args.workspaceId, maxChars: args.maxChars, keep: "tail", prefix: `workspace-${args.action}`, extension: "log" });
      }
      case "setup_doctor":
        return json(await controller.workspaceSetupDoctor({ workspaceId: args.workspaceId }));
      case "setup_cache_list":
        return json(await controller.listWorkspaceSetupCaches());
      case "runtime_capabilities":
        return json(await controller.runtimeCapabilities());
      case "runtime_image_presets":
        return json(controller.listRuntimeImagePresets());
      case "setup_package_presets":
        return json(controller.listSetupPackagePresets());
      case "setup_script_templates":
        return json(controller.listSetupScriptTemplates());
      case "runtime_orphans":
        return json(await controller.listRuntimeOrphanResources());
      case "access":
        return json(await controller.workspaceAccess(args.workspaceId));
      case "checkpoints":
        return json(await controller.listCheckpoints({ workspaceId: args.workspaceId }));
    }
  };

  registerTool(
    server,
    audit,
    "workspace.inspect",
    "Read-only workspace information: list, attached, agents (agents active in the workspace in the last 10 minutes, with their task, recent files and processes), status, access (environment, mode, network, folder, writable roots, sandbox, bypass), checkpoints, storage, snapshots, templates, setup and maintenance logs, setup_doctor, caches, runtime capabilities and presets. Clients that auto-approve read-only tools run this without asking. Use workspace_manage to create, attach, start, stop or change workspaces.",
    { action: z.enum(readActions).describe("Read operation to perform."), ...readShape },
    readWorkspace,
    () => "safe",
    {
      list: [],
      attached: [],
      agents: [],
      status: [],
      storage: [],
      snapshots: [],
      templates: [],
      setup_log: ["maxBytes", "maxChars"],
      maintenance_log: ["maxBytes", "maxChars"],
      setup_doctor: [],
      setup_cache_list: [],
      runtime_capabilities: [],
      runtime_image_presets: [],
      setup_package_presets: [],
      setup_script_templates: [],
      runtime_orphans: [],
      access: [],
      checkpoints: []
    }
  );

  registerTool(
    server,
    audit,
    "workspace.manage",
    "Create, attach, detach, start, stop, recreate, archive, delete, snapshot and restore workspaces, and update a workspace profile. attach, open and create list other agents active in the workspace as otherAgents. open works in an existing folder in place, on this machine or with docker=true in a container: pass an absolute path; folders outside the user's allowed folders need approval. permissionMode (read-only, workspace-write, full-access) means the same on the machine and in a container. update_access changes the mode, approval policy, network or extra folders; in a container a mode or network change replaces the container and keeps the files. Opened folders get a checkpoint before the first write of each session; restore_checkpoint rolls the folder back. Use workspace_inspect for reads. Delete and restore are high risk and may require approval depending on the runtime approval policy.",
    {
      action: z.enum(["create", "open", "attach", "detach", "update_profile", "update_access", "start", "stop", "recreate", "runtime_prune_orphans", "archive", "delete", "snapshot", "restore", "checkpoint", "restore_checkpoint"]).describe("Workspace operation to perform."),
      path: z.string().min(1).optional().describe("open: absolute path of an existing folder."),
      approvalMode: z.enum(["rules-only", "ask-writes"]).optional().describe("When to ask the user: rules-only (default) or ask-writes, where every edit and command asks."),
      network: z.boolean().optional().describe("open, update_access: let commands use the network."),
      docker: z.boolean().optional().describe("open: run commands in a container with the folder mounted."),
      readableDirs: z.array(z.string()).optional().describe("update_access: extra absolute folders agents may read. Replaces the list."),
      writableDirs: z.array(z.string()).optional().describe("update_access: extra absolute folders agents may write. Replaces the list."),
      checkpointId: z.string().optional(),
      workspace: z.string().optional(),
      name: z.string().min(1).max(80).optional(),
      projectName: z.string().min(1).max(80).optional(),
      template: z.string().min(1).max(80).optional(),
      snapshotId: z.string().optional(),
      label: z.string().min(1).max(120).optional(),
      workspaceId: z.string().optional(),
      runtimeProvider: z.enum(["docker", "podman", "containerd", "device"]).optional(),
      permissionMode: z.enum(["read-only", "workspace-write", "full-access", "bypass"]).optional().describe("bypass is listed so asking for it gets a clear refusal: only the user can turn it on."),
      runtimeImage: z.string().optional(),
      runtimeEnv: z.record(z.string(), z.string()).optional(),
      networkPolicy: z.enum(["offline", "open"]).optional(),
      setupPackagePresets: z.array(z.string()).optional(),
      setupPackages: z.array(z.string()).optional(),
      setupSecretNames: z.array(z.string()).optional(),
      approvalId: z.string().optional()
    },
    async (args) => {
      if (args.permissionMode === "bypass") {
        const workspace = args.action === "create" || args.action === "open" ? undefined : await controller.status(args.workspaceId).catch(() => undefined);
        throw bypassUserOnly(workspace);
      }
      switch (args.action) {
        case "create":
          requireScope("workspace:create");
          return json(await controller.createWorkspace({ name: required(args.name, "name"), projectName: args.projectName, template: args.template, runtimeProvider: args.runtimeProvider, permissionMode: args.permissionMode }));
        case "open":
          requireScope("workspace:create");
          return json(await controller.openFolder({ path: required(args.path, "path"), name: args.name, permissionMode: args.permissionMode, approvalMode: args.approvalMode, network: args.network, docker: args.docker, approvalId: args.approvalId }));
        case "update_access":
          requireScope(args.network ? "network:write" : "workspace:start");
          return json(await controller.updateWorkspaceAccess({ workspaceId: args.workspaceId, permissionMode: args.permissionMode, approvalMode: args.approvalMode, network: args.network, readableDirs: args.readableDirs, writableDirs: args.writableDirs, approvalId: args.approvalId }));
        case "checkpoint":
          requireScope("workspace:read");
          return json(await controller.createCheckpoint({ workspaceId: args.workspaceId }));
        case "restore_checkpoint":
          requireScope("workspace:delete");
          return json(await controller.restoreCheckpoint({ workspaceId: args.workspaceId, checkpointId: required(args.checkpointId, "checkpointId"), approvalId: args.approvalId }));
        case "attach":
          requireScope("workspace:attach");
          return json(await controller.attachWorkspace(required(args.workspace ?? args.workspaceId, "workspace")));
        case "detach":
          return json(await controller.detachWorkspace());
        case "update_profile":
          requireScope(args.networkPolicy ? "network:write" : "workspace:start");
          {
            const update = buildWorkspaceProfileUpdateInput(args);
            return json(hasWorkspaceProfileUpdateFields(update) ? await controller.updateWorkspaceProfile(update) : await controller.status(args.workspaceId));
          }
        case "start":
          requireScope("workspace:start");
          return json(await controller.startWorkspace(args.workspaceId));
        case "stop":
          requireScope("workspace:stop");
          return json(await controller.stopWorkspace(args.workspaceId));
        case "recreate":
          requireScope("workspace:start");
          return json(await controller.recreateWorkspace({ workspaceId: args.workspaceId }));
        case "runtime_prune_orphans":
          requireScope("workspace:start");
          return json(await controller.pruneRuntimeOrphanResources());
        case "archive":
          requireScope("workspace:delete");
          return json(await controller.archiveWorkspace({ workspaceId: args.workspaceId }));
        case "delete":
          requireScope("workspace:delete");
          return json(await controller.deleteWorkspace({ workspaceId: args.workspaceId, approvalId: args.approvalId }));
        case "snapshot":
          requireScope("workspace:read");
          return json(await controller.createSnapshot({ workspaceId: args.workspaceId, label: args.label }));
        case "restore":
          requireScope("workspace:delete");
          return json(await controller.restoreSnapshot({ workspaceId: args.workspaceId, snapshotId: args.snapshotId, approvalId: args.approvalId }));
      }
      throw new PolicyDeniedError(`Unsupported workspace_manage action: ${args.action}`);
    },
    (args) => (["delete", "restore", "restore_checkpoint", "open", "update_access"].includes(args.action) || (args.action === "create" && args.permissionMode === "full-access") || (args.action === "update_profile" && (args.networkPolicy === "open" || args.runtimeProvider || args.permissionMode === "full-access")) ? "high" : ["start", "stop", "recreate", "runtime_prune_orphans", "archive", "snapshot", "update_profile"].includes(args.action) ? "medium" : "safe"),
    {
      create: ["name", "projectName", "template", "runtimeProvider", "permissionMode"],
      open: ["path", "name", "permissionMode", "approvalMode", "network", "docker", "approvalId"],
      update_access: ["permissionMode", "approvalMode", "network", "readableDirs", "writableDirs", "approvalId"],
      checkpoint: [],
      restore_checkpoint: ["checkpointId", "approvalId"],
      attach: ["workspace"],
      detach: [],
      update_profile: ["approvalId", "runtimeProvider", "permissionMode", "runtimeImage", "runtimeEnv", "networkPolicy", "setupPackagePresets", "setupPackages", "setupSecretNames"],
      start: [],
      stop: [],
      recreate: [],
      runtime_prune_orphans: [],
      archive: [],
      delete: ["approvalId"],
      snapshot: ["label"],
      restore: ["snapshotId", "approvalId"]
    }
  );
}
