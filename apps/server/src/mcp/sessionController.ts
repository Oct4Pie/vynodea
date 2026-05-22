import { NotFoundError, type Workspace } from "@vynodea/shared";
import type { RuntimeController } from "../runtime/runtimeController.js";

export interface McpSessionState {
  id?: string;
  currentWorkspaceId?: string;
}

type RuntimeControllerLike = RuntimeController & Record<string, any>;

const objectWorkspaceInputMethods = new Set([
  "archiveWorkspace",
  "addDependency",
  "applyPatch",
  "attachFile",
  "browserOpen",
  "browserScreenshot",
  "clearWorkspaceSetupCache",
  "cleanupProcesses",
  "closePreview",
  "createSnapshot",
  "deleteFile",
  "deleteSecret",
  "deleteWorkspace",
  "detectDevServer",
  "detectDependencies",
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
  "installDependencies",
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
  "readFile",
  "recreateWorkspace",
  "refreshGithubWorkspace",
  "replaceLines",
  "restoreSnapshot",
  "runPackageScript",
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

const optionalWorkspaceIdMethods = new Set([
  "networkStatus",
  "startWorkspace",
  "status",
  "stopWorkspace"
]);

export function createSessionRuntimeController(controller: RuntimeController, session: McpSessionState): RuntimeController {
  const target = controller as RuntimeControllerLike;
  const resolveWorkspaceId = async (explicit?: string): Promise<string> => {
    if (explicit) return explicit;
    if (session.currentWorkspaceId) return session.currentWorkspaceId;
    return (await controller.currentWorkspace()).id;
  };

  const proxy = new Proxy(target, {
    get(original, prop, receiver) {
      if (prop === "currentWorkspace") {
        return async () => controller.status(await resolveWorkspaceId());
      }
      if (prop === "switchWorkspace") {
        return async (workspaceIdOrName: string) => {
          const workspace = await findWorkspace(controller, workspaceIdOrName);
          session.currentWorkspaceId = workspace.id;
          return workspace;
        };
      }
      if (prop === "createWorkspace") {
        return async (input: { name: string; projectName?: string; template?: string }) => {
          const workspace = await controller.createWorkspace(input);
          session.currentWorkspaceId = workspace.id;
          return workspace;
        };
      }
      if (prop === "prepareGithubWorkspace") {
        return async (input: Record<string, unknown>) => {
          const workspace = await (original as RuntimeControllerLike).prepareGithubWorkspace(input);
          session.currentWorkspaceId = workspace.id;
          return workspace;
        };
      }
      if (prop === "exec") {
        return async (input: Record<string, unknown>) => (original as RuntimeControllerLike).exec({ ...input, workspaceId: await resolveWorkspaceId(input.workspaceId as string | undefined) } as any);
      }
      if (prop === "gitStatus") {
        return async () => controller.gitStatusForWorkspace(await resolveWorkspaceId());
      }
      if (prop === "gitBranch") {
        return async () => controller.gitBranchForWorkspace(await resolveWorkspaceId());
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
      if (optionalWorkspaceIdMethods.has(String(prop))) {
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
  if (session?.currentWorkspaceId) return session.currentWorkspaceId;
  return (await controller.currentWorkspace().catch(() => undefined))?.id;
}

async function findWorkspace(controller: RuntimeController, workspaceIdOrName: string): Promise<Workspace> {
  const workspaces = await controller.listWorkspaces();
  const workspace = workspaces.find((item) => item.id === workspaceIdOrName || item.name === workspaceIdOrName || item.slug === workspaceIdOrName);
  if (!workspace) throw new NotFoundError("Workspace not found.");
  return workspace;
}
