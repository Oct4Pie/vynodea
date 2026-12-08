// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AuditLogger } from "../../audit/auditLogger.js";
import { RuntimeController } from "../../runtime/runtimeController.js";
import { RuntimeScope } from "../../policy/scopes.js";
import { PolicyDeniedError } from "@vynodea/shared";
import {
  registerTool,
  type ToolResult,
  json,
  text,
  boundedText,
  diffResult,
  required,
  maxBytesArg,
  maxCharsArg
} from "../toolRegistry.js";

export function registerGitTools(
  server: McpServer,
  audit: AuditLogger,
  controller: RuntimeController,
  requireScope: (scope: RuntimeScope) => void
): void {
  const readShape = {
    path: z.string().optional().describe("Optional workspace-relative path for diff."),
    ref: z.string().optional(),
    workspaceId: z.string().optional(),
    maxCount: z.number().int().min(1).max(100).optional(),
    maxBytes: maxBytesArg,
    maxChars: maxCharsArg
  };
  const readActions = ["status", "diff", "branch", "log", "show", "stash_list", "stash_show"] as const;
  type ReadArgs = z.infer<z.ZodObject<typeof readShape>> & { action: (typeof readActions)[number] };

  const readGit = async (args: ReadArgs): Promise<ToolResult> => {
    requireScope("git:read");
    switch (args.action) {
      case "status":
        return text(await controller.gitStatus({ workspaceId: args.workspaceId }));
      case "diff":
        return boundedText(controller, await controller.gitDiff(args.workspaceId ? await controller.status(args.workspaceId) : undefined, { path: args.path }), { workspaceId: args.workspaceId, maxChars: args.maxChars, maxBytes: args.maxBytes, prefix: "git-diff", extension: "diff" });
      case "branch":
        return json(await controller.gitBranch({ workspaceId: args.workspaceId }));
      case "log":
        return json(await controller.gitLog({ workspaceId: args.workspaceId, maxCount: args.maxCount }));
      case "show":
        return boundedText(controller, await controller.gitShow({ workspaceId: args.workspaceId, ref: required(args.ref, "ref") }), { workspaceId: args.workspaceId, maxChars: args.maxChars, maxBytes: args.maxBytes, prefix: "git-show", extension: "diff" });
      case "stash_list":
        return json(await controller.gitStashList({ workspaceId: args.workspaceId }));
      case "stash_show":
        return boundedText(controller, await controller.gitStashShow({ workspaceId: args.workspaceId, ref: args.ref }), { workspaceId: args.workspaceId, maxChars: args.maxChars, maxBytes: args.maxBytes, prefix: "git-stash-show", extension: "diff" });
    }
  };

  registerTool(
    server,
    audit,
    "git.inspect",
    "Read-only git in a workspace: status, diff, branch, log, show, stash_list and stash_show. Clients that auto-approve read-only tools run this without asking. Use git_manage for commits, branches and stashes. Pass workspaceId or attach this MCP session first.",
    { action: z.enum(readActions).describe("Read operation to perform."), ...readShape },
    readGit,
    () => "safe",
    {
      status: [],
      diff: ["path", "maxBytes", "maxChars"],
      branch: [],
      log: ["maxCount"],
      show: ["ref", "maxBytes", "maxChars"],
      stash_list: [],
      stash_show: ["ref", "maxBytes", "maxChars"]
    }
  );

  registerTool(
    server,
    audit,
    "git.manage",
    "Make local git changes inside a workspace: checkout, commit, restore and stashes. Use git_inspect for status, diff and history. Pass workspaceId explicitly or attach this MCP session first. Restore, stash_pop and stash_drop are high risk; push and remote-changing operations are intentionally not exposed here.",
    {
      action: z.enum(["checkout", "commit", "restore", "stash", "stash_pop", "stash_drop"]).describe("Git operation to perform."),
      branch: z.string().optional().describe("Local branch name for checkout."),
      create: z.boolean().default(false),
      message: z.string().optional(),
      paths: z.array(z.string()).max(100).optional(),
      staged: z.boolean().default(false),
      includeUntracked: z.boolean().default(false),
      forceRuntimeArtifacts: z.boolean().default(false),
      path: z.string().optional().describe("Workspace-relative path to restore."),
      ref: z.string().optional().describe("Stash ref for stash_pop and stash_drop."),
      workspaceId: z.string().optional(),
      approvalId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "checkout":
          requireScope("git:write");
          return text(await controller.gitCheckout({ workspaceId: args.workspaceId, branch: required(args.branch, "branch"), create: args.create }));
        case "commit":
          requireScope("git:commit");
          return text(await controller.gitCommit({ workspaceId: args.workspaceId, message: required(args.message, "message"), paths: args.paths, includeUntracked: args.includeUntracked, forceRuntimeArtifacts: args.forceRuntimeArtifacts }));
        case "restore":
          requireScope("git:write");
          return json(await diffResult(controller, args.workspaceId, "git.restore", required(args.path, "path"), await controller.gitRestore({ workspaceId: args.workspaceId, path: required(args.path, "path"), staged: args.staged, approvalId: args.approvalId })));
        case "stash":
          requireScope("git:write");
          return json(await controller.gitStash({ workspaceId: args.workspaceId, message: args.message, includeUntracked: args.includeUntracked }));
        case "stash_pop":
          requireScope("git:write");
          return text(await controller.gitStashPop({ workspaceId: args.workspaceId, ref: args.ref, approvalId: args.approvalId }));
        case "stash_drop":
          requireScope("git:write");
          return text(await controller.gitStashDrop({ workspaceId: args.workspaceId, ref: args.ref, approvalId: args.approvalId }));
      }
      throw new PolicyDeniedError(`Unsupported git_manage action: ${args.action}`);
    },
    (args) => (["restore", "stash_pop", "stash_drop"].includes(args.action) ? "high" : "medium"),
    {
      checkout: ["branch", "create"],
      commit: ["message", "paths", "includeUntracked", "forceRuntimeArtifacts"],
      restore: ["path", "staged", "approvalId"],
      stash: ["message", "includeUntracked"],
      stash_pop: ["ref", "approvalId"],
      stash_drop: ["ref", "approvalId"]
    }
  );

  registerTool(
    server,
    audit,
    "github.inspect",
    "Read-only GitHub: connection status, a workspace's source status, repos included in this runtime, remote branches, and local PR drafts. Use github_manage to prepare workspaces and draft PRs.",
    {
      action: z.enum(["status", "source_status", "list_repos", "list_branches", "list_pr_drafts", "get_pr_draft"]).describe("Read operation to perform."),
      repoSourceId: z.string().optional().describe("ID of a GitHub repository included in this runtime."),
      fullName: z.string().max(200).optional().describe("GitHub repository full name, for example owner/repo."),
      workspaceId: z.string().optional(),
      draftId: z.string().optional()
    },
    async (args) => {
      requireScope("github:read");
      switch (args.action) {
        case "status":
          return json(await controller.githubStatus());
        case "source_status":
          return json(await controller.sourceStatus({ workspaceId: args.workspaceId }));
        case "list_repos":
          return json(await controller.listGithubRepositories());
        case "list_branches":
          return json(await controller.listGithubBranches({ repoSourceId: args.repoSourceId, fullName: args.fullName }));
        case "list_pr_drafts":
          return json(await controller.listPullRequestDrafts());
        case "get_pr_draft":
          return json(await controller.getPullRequestDraft({ draftId: required(args.draftId, "draftId") }));
      }
    },
    () => "safe",
    {
      status: [],
      source_status: [],
      list_repos: [],
      list_branches: ["repoSourceId", "fullName"],
      list_pr_drafts: [],
      get_pr_draft: ["draftId"]
    }
  );

  registerTool(
    server,
    audit,
    "github.manage",
    "Change GitHub-connected work without exposing remotes or GitHub credentials to the agent: add a repo, prepare or refresh a single-branch workspace, and create, update or delete local PR drafts. Use github_inspect for reads. Publishing a draft to GitHub is a separate dashboard action.",
    {
      action: z
        .enum(["add_repo", "prepare_workspace", "refresh_workspace", "draft_pr", "update_pr_draft", "delete_pr_draft"])
        .describe("GitHub integration operation to perform."),
      repoSourceId: z.string().optional().describe("ID of a GitHub repository included in this runtime."),
      workspaceId: z.string().optional(),
      fullName: z.string().max(200).optional().describe("GitHub repository full name, for example owner/repo."),
      cloneUrl: z.string().max(500).optional().describe("Admin-only clone URL. Usually https://github.com/owner/repo.git; local/file URLs are accepted for tests and imports."),
      defaultBranch: z.string().max(160).optional(),
      workspaceName: z.string().max(100).optional(),
      projectName: z.string().max(100).optional(),
      runtimeProvider: z.enum(["docker", "podman", "containerd", "device"]).optional(),
      permissionMode: z.enum(["read-only", "workspace-write", "full-access"]).optional(),
      title: z.string().min(1).optional(),
      description: z.string().optional(),
      branchName: z.string().max(160).optional().describe("Suggested PR branch name. The runtime normalizes it to vynodea/*."),
      targetBranch: z.string().max(160).optional().describe("Target branch for the future PR, usually main or develop."),
      sourceRepo: z.string().max(300).optional().describe("Optional GitHub repo label such as owner/repo until source metadata is connected."),
      paths: z.array(z.string()).optional().describe("Optional workspace-relative paths to include in the draft diff."),
      localChanges: z.enum(["fail", "stash", "discard", "draft"]).default("fail").describe("How refresh_workspace should handle local changes."),
      draftId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "add_repo":
          requireScope("github:admin");
          return json(
            await controller.addGithubRepository({
              fullName: required(args.fullName, "fullName"),
              cloneUrl: args.cloneUrl,
              defaultBranch: args.defaultBranch,
              targetBranch: args.targetBranch
            })
          );
        case "prepare_workspace":
          requireScope("github:workspace");
          requireScope("workspace:create");
          return json(
            await controller.prepareGithubWorkspace({
              repoSourceId: args.repoSourceId,
              fullName: args.fullName,
              workspaceName: args.workspaceName,
              projectName: args.projectName,
              targetBranch: args.targetBranch,
              runtimeProvider: args.runtimeProvider,
              permissionMode: args.permissionMode
            })
          );
        case "refresh_workspace":
          requireScope("github:workspace");
          return json(await controller.refreshGithubWorkspace({ workspaceId: args.workspaceId, localChanges: args.localChanges }));
        case "draft_pr":
          requireScope("github:pr_draft");
          return json(
            await controller.draftPullRequest({
              workspaceId: args.workspaceId,
              title: required(args.title, "title"),
              description: args.description ?? "",
              branchName: args.branchName,
              targetBranch: args.targetBranch,
              sourceRepo: args.sourceRepo,
              paths: args.paths
            })
          );
        case "update_pr_draft":
          requireScope("github:pr_draft");
          return json(await controller.updatePullRequestDraft({
            draftId: required(args.draftId, "draftId"),
            title: args.title,
            description: args.description,
            branchName: args.branchName,
            targetBranch: args.targetBranch,
            paths: args.paths
          }));
        case "delete_pr_draft":
          requireScope("github:pr_draft");
          return json(await controller.deletePullRequestDraft({ draftId: required(args.draftId, "draftId") }));
      }
      throw new PolicyDeniedError(`Unsupported github_manage action: ${args.action}`);
    },
    (args) => (args.action === "prepare_workspace" && args.runtimeProvider === "device" && args.permissionMode === "full-access" ? "high" : "medium"),
    {
      add_repo: ["fullName", "cloneUrl", "defaultBranch", "targetBranch"],
      prepare_workspace: ["repoSourceId", "fullName", "workspaceName", "projectName", "targetBranch", "runtimeProvider", "permissionMode"],
      refresh_workspace: ["localChanges"],
      draft_pr: ["title", "description", "branchName", "targetBranch", "sourceRepo", "paths"],
      update_pr_draft: ["draftId", "title", "description", "branchName", "targetBranch", "paths"],
      delete_pr_draft: ["draftId"]
    }
  );
}
