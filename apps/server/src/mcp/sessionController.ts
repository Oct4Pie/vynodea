// SPDX-License-Identifier: Apache-2.0
import { NotFoundError, PolicyDeniedError, type JsonObject, type Workspace } from "@vynodea/shared";
import type { RuntimeController } from "../runtime/runtimeController.js";

export interface McpSessionState {
  id?: string;
  agentId?: string;
  attachedWorkspaceId?: string;
}

type WorkspaceScopedInput = { [key: string]: unknown; workspaceId?: string };

const objectWorkspaceInputMethods = new Set([
  "applyPatch",
  "archiveWorkspace",
  "attachFile",
  "browserClick",
  "browserClose",
  "browserConsole",
  "browserEvaluate",
  "browserNavigate",
  "browserNetwork",
  "browserOpen",
  "browserScreenshot",
  "browserSnapshot",
  "browserType",
  "cleanupProcesses",
  "clearWorkspaceSetupCache",
  "closePreview",
  "createCheckpoint",
  "createSnapshot",
  "deleteFile",
  "deleteSecret",
  "deleteWorkspace",
  "detectDevServer",
  "draftPullRequest",
  "gitCheckout",
  "gitCommit",
  "gitLog",
  "gitRestore",
  "gitShow",
  "gitStash",
  "gitStashDrop",
  "gitStashList",
  "gitStashPop",
  "gitStashShow",
  "insertAround",
  "listAgents",
  "listCheckpoints",
  "listPreviews",
  "listProcesses",
  "listPullRequestDrafts",
  "listSecrets",
  "listServices",
  "moveFile",
  "openPreview",
  "patchFile",
  "patchRegex",
  "portStatus",
  "processLogs",
  "readFile",
  "recreateWorkspace",
  "refreshGithubWorkspace",
  "replaceLines",
  "restartService",
  "restoreCheckpoint",
  "restoreSnapshot",
  "runWorkspaceMaintenance",
  "runWorkspaceSetup",
  "saveToolOutput",
  "search",
  "serviceLogs",
  "setNetworkPolicy",
  "setSecret",
  "snapshots",
  "sourceStatus",
  "startProcess",
  "startService",
  "statFile",
  "stopProcess",
  "stopService",
  "storageStatus",
  "taskClaim",
  "taskComplete",
  "taskCreate",
  "taskDelete",
  "taskList",
  "taskUpdate",
  "tree",
  "updateWorkspaceAccess",
  "updateWorkspaceMaintenance",
  "updateWorkspaceProfile",
  "updateWorkspaceSetup",
  "useSecret",
  "verifyPreview",
  "workspaceMaintenanceLog",
  "workspaceSetupDoctor",
  "workspaceSetupLog",
  "writeFile"
]);

const scalarWorkspaceIdMethods = new Set([
  "networkStatus",
  "workspaceAccess",
  "startWorkspace",
  "status",
  "stopWorkspace"
]);

export function createSessionRuntimeController(controller: RuntimeController, session: McpSessionState): RuntimeController {
  const resolveWorkspaceId = async (explicit?: string): Promise<string> => {
    // Agents pass the name they attached with, so accept a name or slug as well as an id.
    if (explicit) return (await findWorkspace(controller, explicit)).id;
    if (session.attachedWorkspaceId) return session.attachedWorkspaceId;
    throw new PolicyDeniedError("No workspace is attached to this MCP session. Call workspace_manage with action=attach and a workspace id/name, or pass workspaceId explicitly.");
  };

  const proxy = new Proxy(controller, {
    get(original, prop, receiver) {
      if (prop === "workspaceAttachmentStatus") {
        return async () => {
          if (!session.attachedWorkspaceId) return detachedWorkspaceStatus();
          return {
            ...(await controller.status(session.attachedWorkspaceId)),
            attached: true
          };
        };
      }
      if (prop === "attachWorkspace") {
        return async (workspaceIdOrName: string) => {
          const workspace = await findWorkspace(controller, workspaceIdOrName);
          session.attachedWorkspaceId = workspace.id;
          return { ...workspace, attached: true };
        };
      }
      if (prop === "detachWorkspace") {
        return async () => {
          session.attachedWorkspaceId = undefined;
          if (session.agentId) await controller.agents.leave(session.agentId);
          return detachedWorkspaceStatus();
        };
      }
      if (prop === "createWorkspace") {
        return async (input: { name: string; projectName?: string; template?: string }) => {
          const workspace = await controller.createWorkspace(input);
          session.attachedWorkspaceId = workspace.id;
          return { ...workspace, attached: true };
        };
      }
      if (prop === "openFolder") {
        return async (input: WorkspaceScopedInput) => {
          const workspace = await callControllerMethod<Workspace>(original, "openFolder", input);
          session.attachedWorkspaceId = workspace.id;
          return { ...workspace, attached: true };
        };
      }
      if (prop === "prepareGithubWorkspace") {
        return async (input: WorkspaceScopedInput) => {
          const workspace = await callControllerMethod<Workspace>(original, "prepareGithubWorkspace", input);
          session.attachedWorkspaceId = workspace.id;
          return { ...workspace, attached: true };
        };
      }
      if (prop === "exec") {
        return async (input: WorkspaceScopedInput) => callControllerMethod(original, "exec", { ...input, workspaceId: await resolveWorkspaceId(stringField(input, "workspaceId")) });
      }
      if (prop === "gitStatus") {
        return async (input: { workspaceId?: string } = {}) => controller.gitStatusForWorkspace(await resolveWorkspaceId(input.workspaceId));
      }
      if (prop === "gitBranch") {
        return async (input: { workspaceId?: string } = {}) => controller.gitBranchForWorkspace(await resolveWorkspaceId(input.workspaceId));
      }
      if (prop === "gitDiff") {
        return async (workspace?: Workspace, input: { path?: string; baseRef?: string } = {}) => {
          const current = workspace ?? await controller.status(await resolveWorkspaceId());
          return controller.gitDiff(current, input);
        };
      }
      if (objectWorkspaceInputMethods.has(String(prop))) {
        const method = String(prop);
        return async (input: WorkspaceScopedInput = {}) => callControllerMethod(original, method, { ...input, workspaceId: await resolveWorkspaceId(stringField(input, "workspaceId")) });
      }
      if (scalarWorkspaceIdMethods.has(String(prop))) {
        const method = String(prop);
        return async (workspaceId?: string) => callControllerMethod(original, method, await resolveWorkspaceId(workspaceId));
      }
      return Reflect.get(original, prop, receiver);
    }
  });

  return proxy;
}

export function mcpSessionWorkspaceId(session?: McpSessionState, explicit?: string): string | undefined {
  if (explicit) return explicit;
  return session?.attachedWorkspaceId;
}

async function findWorkspace(controller: RuntimeController, workspaceIdOrName: string): Promise<Workspace> {
  const workspaces = await controller.listWorkspaces();
  const workspace = workspaces.find((item) => item.id === workspaceIdOrName || item.name === workspaceIdOrName || item.slug === workspaceIdOrName);
  if (!workspace) throw new NotFoundError("Workspace not found.");
  return workspace;
}

function detachedWorkspaceStatus(): JsonObject {
  return {
    attached: false,
    workspaceId: null,
    message: "No workspace is attached to this MCP session. Call workspace_manage with action=attach and a workspace id/name, or pass workspaceId explicitly."
  };
}

function stringField(input: WorkspaceScopedInput, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" ? value : undefined;
}

async function callControllerMethod<T>(controller: RuntimeController, method: string, input: unknown): Promise<T> {
  const value = Reflect.get(controller, method);
  if (typeof value !== "function") throw new Error(`Runtime controller method is not callable: ${method}`);
  return Reflect.apply(value, controller, [input]);
}
