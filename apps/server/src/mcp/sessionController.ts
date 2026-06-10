// SPDX-License-Identifier: Apache-2.0
import { NotFoundError, PolicyDeniedError, type Workspace } from "@vynodea/shared";
import type { RuntimeController } from "../runtime/runtimeController.js";

export interface McpSessionState {
  id?: string;
  attachedWorkspaceId?: string;
}

type RuntimeControllerLike = RuntimeController & Record<string, any>;

const objectWorkspaceInputMethods = new Set([
  "archiveWorkspace",
  "applyPatch",
  "attachFile",
  "browserClick",
  "browserClose",
  "browserConsole",
  "browserNavigate",
  "browserNetwork",
  "browserOpen",
  "browserSnapshot",
  "browserScreenshot",
  "browserType",
  "clearWorkspaceSetupCache",
  "cleanupProcesses",
  "closePreview",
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
  "listPullRequestDrafts",
  "listPreviews",
  "listProcesses",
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
  "restoreSnapshot",
  "runWorkspaceMaintenance",
  "runWorkspaceSetup",
  "saveToolOutput",
  "search",
  "setNetworkPolicy",
  "setSecret",
  "sourceStatus",
  "snapshots",
  "startProcess",
  "startService",
  "statFile",
  "stopProcess",
  "stopService",
  "storageStatus",
  "tree",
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
  "startWorkspace",
  "status",
  "stopWorkspace"
]);

export function createSessionRuntimeController(controller: RuntimeController, session: McpSessionState): RuntimeController {
  const target = controller as RuntimeControllerLike;
  const resolveWorkspaceId = async (explicit?: string): Promise<string> => {
    if (explicit) return explicit;
    if (session.attachedWorkspaceId) return session.attachedWorkspaceId;
    throw new PolicyDeniedError("No workspace is attached to this MCP session. Call workspace_manage with action=attach and a workspace id/name, or pass workspaceId explicitly.");
  };

  const proxy = new Proxy(target, {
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
      if (prop === "createWorkspace") {
        return async (input: { name: string; projectName?: string; template?: string }) => {
          const workspace = await controller.createWorkspace(input);
          session.attachedWorkspaceId = workspace.id;
          return { ...workspace, attached: true };
        };
      }
      if (prop === "prepareGithubWorkspace") {
        return async (input: Record<string, unknown>) => {
          const workspace = await (original as RuntimeControllerLike).prepareGithubWorkspace(input);
          session.attachedWorkspaceId = workspace.id;
          return { ...workspace, attached: true };
        };
      }
      if (prop === "exec") {
        return async (input: Record<string, unknown>) => (original as RuntimeControllerLike).exec({ ...input, workspaceId: await resolveWorkspaceId(input.workspaceId as string | undefined) } as any);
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
        return async (input: Record<string, unknown> = {}) => (original as RuntimeControllerLike)[method]({ ...input, workspaceId: await resolveWorkspaceId(input.workspaceId as string | undefined) });
      }
      if (scalarWorkspaceIdMethods.has(String(prop))) {
        const method = String(prop);
        return async (workspaceId?: string) => (original as RuntimeControllerLike)[method](await resolveWorkspaceId(workspaceId));
      }
      return Reflect.get(original, prop, receiver);
    }
  });

  return proxy as RuntimeController;
}

export async function mcpSessionWorkspaceId(controller: RuntimeController, session?: McpSessionState, explicit?: string): Promise<string | undefined> {
  if (explicit) return explicit;
  return session?.attachedWorkspaceId;
}

async function findWorkspace(controller: RuntimeController, workspaceIdOrName: string): Promise<Workspace> {
  const workspaces = await controller.listWorkspaces();
  const workspace = workspaces.find((item) => item.id === workspaceIdOrName || item.name === workspaceIdOrName || item.slug === workspaceIdOrName);
  if (!workspace) throw new NotFoundError("Workspace not found.");
  return workspace;
}

function detachedWorkspaceStatus(): Record<string, unknown> {
  return {
    attached: false,
    workspaceId: null,
    message: "No workspace is attached to this MCP session. Call workspace_manage with action=attach and a workspace id/name, or pass workspaceId explicitly."
  };
}
