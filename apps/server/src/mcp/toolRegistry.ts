import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { RiskLevel } from "@mcp-dev-runtime/shared";
import { AuditLogger, riskForTool } from "../audit/auditLogger.js";
import { loadConfig } from "../config.js";
import type { Logger } from "../logging/logger.js";
import type { RuntimeController } from "../runtime/runtimeController.js";
import { classifyCommandRisk } from "../policy/riskClassifier.js";
import { ALL_SCOPES, TOOL_SCOPES, hasScope } from "../policy/scopes.js";
import { describeContainerHardening } from "../runtime/providers/docker/hardening.js";

type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType?: string; text: string } }
  | { type: "resource"; resource: { uri: string; mimeType?: string; blob: string } };

type ToolResult = {
  content: ToolContent[];
  isError?: boolean;
};

type RegisteredToolResult = {
  toolResult: ToolResult;
  auditResult?: "success" | "error" | "denied";
  auditError?: string;
};

export interface McpAuthContext {
  scopes: string[];
}

export function createMcpServer(controller: RuntimeController, auth: McpAuthContext = { scopes: [...ALL_SCOPES] }, logger?: Logger): McpServer {
  const config = loadConfig();
  const server = new McpServer({
    name: "mcp-dev-runtime",
    version: "0.1.0"
  });
  (server as unknown as { authContext: McpAuthContext }).authContext = auth;
  (server as unknown as { logger?: Logger }).logger = logger;
  const audit = new AuditLogger(config.auditLogPath);

  registerTool(server, audit, "workspace.list", "List known workspaces.", {}, async () => {
    const workspaces = await controller.listWorkspaces();
    return json(workspaces);
  });

  registerTool(
    server,
    audit,
    "workspace.create",
    "Create a new Docker-backed workspace and make it active.",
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
    "workspace.switch",
    "Switch the active workspace by id, name, or slug.",
    {
      workspace: z.string().min(1)
    },
    async (args) => json(await controller.switchWorkspace(args.workspace))
  );

  registerTool(server, audit, "workspace.current", "Return the active workspace.", {}, async () => json(await controller.currentWorkspace()));

  registerTool(
    server,
    audit,
    "workspace.status",
    "Inspect the active or selected workspace runtime status.",
    {
      workspaceId: z.string().optional()
    },
    async (args) => json(await controller.status(args.workspaceId))
  );

  registerTool(
    server,
    audit,
    "workspace.storage",
    "Return workspace repo storage usage, snapshot usage, and quota status.",
    {
      workspaceId: z.string().optional()
    },
    async (args) => json(await controller.storageStatus(args))
  );

  registerTool(
    server,
    audit,
    "workspace.start",
    "Start the active or selected workspace container.",
    {
      workspaceId: z.string().optional()
    },
    async (args) => json(await controller.startWorkspace(args.workspaceId)),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "workspace.stop",
    "Stop the active or selected workspace container.",
    {
      workspaceId: z.string().optional()
    },
    async (args) => json(await controller.stopWorkspace(args.workspaceId)),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "workspace.archive",
    "Archive the active or selected workspace without deleting files.",
    {
      workspaceId: z.string().optional()
    },
    async (args) => json(await controller.archiveWorkspace(args)),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "workspace.delete",
    "Delete a workspace, including runtime files. Requires approval.",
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
    "List snapshots for the active or selected workspace.",
    {
      workspaceId: z.string().optional()
    },
    async (args) => json(await controller.snapshots(args))
  );

  registerTool(
    server,
    audit,
    "workspace.snapshot",
    "Create a filesystem snapshot for the active or selected workspace.",
    {
      workspaceId: z.string().optional(),
      label: z.string().min(1).max(120).optional()
    },
    async (args) => json(await controller.createSnapshot(args)),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "workspace.restore",
    "Restore a workspace from a snapshot. Defaults to the latest snapshot and requires approval.",
    {
      workspaceId: z.string().optional(),
      snapshotId: z.string().optional(),
      approvalId: z.string().optional()
    },
    async (args) => json(await controller.restoreSnapshot(args)),
    () => "high"
  );

  registerTool(server, audit, "template.list", "List available workspace templates.", {}, async () => json(await controller.listTemplates()));

  registerTool(
    server,
    audit,
    "fs.tree",
    "List files under the active workspace. Paths are workspace-relative.",
    {
      path: z.string().optional(),
      maxEntries: z.number().int().min(1).max(1000).default(200),
      includeIgnored: z.boolean().default(false)
    },
    async (args) => text((await controller.tree(args)).join("\n"))
  );

  registerTool(
    server,
    audit,
    "fs.read",
    "Read a text file from the active workspace. Path must be workspace-relative.",
    {
      path: z.string().min(1),
      maxBytes: z.number().int().min(1).max(200_000).default(50_000)
    },
    async (args) => text(await controller.readFile(args))
  );

  registerTool(
    server,
    audit,
    "fs.attach",
    "Attach a workspace file as MCP content. Images and audio are returned inline when supported; other files are returned as embedded resources.",
    {
      path: z.string().min(1),
      maxBytes: z.number().int().min(1).max(20_000_000).default(5_000_000)
    },
    async (args) => attachedFileResult(await controller.attachFile(args))
  );

  registerTool(
    server,
    audit,
    "fs.write",
    "Atomically write a text file in the active workspace and return the resulting diff.",
    {
      path: z.string().min(1),
      content: z.string().max(5_000_000)
    },
    async (args) => json(diffResult("fs.write", args.path, await controller.writeFile(args))),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "fs.patch",
    "Replace oldText with newText in a workspace file and return the resulting diff.",
    {
      path: z.string().min(1),
      oldText: z.string().min(1),
      newText: z.string()
    },
    async (args) => json(diffResult("fs.patch", args.path, await controller.patchFile(args))),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "fs.move",
    "Move or rename a workspace file or directory and return the resulting diff.",
    {
      from: z.string().min(1),
      to: z.string().min(1)
    },
    async (args) => json(diffResult("fs.move", `${args.from} -> ${args.to}`, await controller.moveFile(args))),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "fs.delete",
    "Delete a workspace file. Recursive directory delete requires approval.",
    {
      path: z.string().min(1),
      recursive: z.boolean().default(false),
      approvalId: z.string().optional()
    },
    async (args) => json(diffResult("fs.delete", args.path, await controller.deleteFile(args))),
    (args) => (args.recursive ? "high" : "medium")
  );

  registerTool(
    server,
    audit,
    "fs.stat",
    "Return metadata for a workspace path.",
    {
      path: z.string().min(1)
    },
    async (args) => json(await controller.statFile(args))
  );

  registerTool(
    server,
    audit,
    "fs.search",
    "Search text in the active workspace with ripgrep.",
    {
      query: z.string().min(1).max(500),
      path: z.string().optional(),
      maxResults: z.number().int().min(1).max(1000).default(100),
      timeoutMs: z.number().int().min(100).max(60_000).default(10_000),
      includeIgnored: z.boolean().default(false),
      literal: z.boolean().default(true)
    },
    async (args) => text(await controller.search(args))
  );

  registerTool(
    server,
    audit,
    "exec.run",
    "Run a bounded command in the active workspace container.",
    {
      cmd: z.string().min(1).max(4000),
      cwd: z.string().default("."),
      timeoutMs: z.number().int().min(1000).max(300_000).default(120_000),
      maxOutputBytes: z.number().int().min(1024).max(2_000_000).default(200_000),
      service: z.string().optional(),
      approvalId: z.string().optional()
    },
    async (args) => commandResult(await controller.exec(args)),
    (args) => classifyCommandRisk(args.cmd)
  );

  registerTool(
    server,
    audit,
    "exec.start",
    "Start a long-running command in the active workspace container and write logs to the workspace runtime log directory.",
    {
      cmd: z.string().min(1).max(4000),
      cwd: z.string().default("."),
      maxOutputBytes: z.number().int().min(1024).max(2_000_000).default(200_000),
      service: z.string().optional(),
      approvalId: z.string().optional()
    },
    async (args) => json(await controller.startProcess(args)),
    (args) => classifyCommandRisk(args.cmd)
  );

  registerTool(
    server,
    audit,
    "exec.list",
    "List tracked long-running processes. Defaults to the active workspace.",
    {
      workspaceId: z.string().optional(),
      all: z.boolean().default(false)
    },
    async (args) => json(await controller.listProcesses(args))
  );

  registerTool(
    server,
    audit,
    "exec.logs",
    "Read logs for a tracked long-running process.",
    {
      processId: z.string().min(1),
      maxBytes: z.number().int().min(1).max(1_000_000).default(100_000)
    },
    async (args) => text(await controller.processLogs(args))
  );

  registerTool(
    server,
    audit,
    "exec.stop",
    "Stop a tracked long-running process.",
    {
      processId: z.string().min(1)
    },
    async (args) => json(await controller.stopProcess(args)),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "exec.cleanup",
    "Reconcile and clean up tracked long-running processes for the active workspace or a specific process id.",
    {
      processId: z.string().min(1).optional()
    },
    async (args) => json(await controller.cleanupProcesses(args)),
    () => "medium"
  );

  registerTool(server, audit, "service.list", "List services in the active workspace.", {}, async () => json(await controller.listServices()));

  registerTool(
    server,
    audit,
    "service.logs",
    "Read logs for a workspace service.",
    {
      service: z.string().default("dev"),
      tail: z.number().int().min(1).max(5000).default(200)
    },
    async (args) => text((await controller.serviceLogs(args)) || "No logs available for this service yet.")
  );

  registerTool(
    server,
    audit,
    "service.start",
    "Start a workspace service.",
    {
      service: z.string().default("dev")
    },
    async (args) => json(await controller.startService(args)),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "service.stop",
    "Stop a workspace service.",
    {
      service: z.string().default("dev")
    },
    async (args) => json(await controller.stopService(args)),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "service.restart",
    "Restart a workspace service.",
    {
      service: z.string().default("dev")
    },
    async (args) => json(await controller.restartService(args)),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "devserver.detect",
    "Detect the likely active dev server, framework, mapped port, and reachable host URL.",
    {
      timeoutMs: z.number().int().min(100).max(10_000).default(2_000)
    },
    async (args) => json(await controller.detectDevServer(args))
  );

  registerTool(server, audit, "network.status", "Return the active workspace network policy and runtime status.", {}, async () => json(await controller.networkStatus()));

  registerTool(
    server,
    audit,
    "network.set_policy",
    "Set the active workspace network policy. The open policy requires approval.",
    {
      policy: z.enum(["offline", "deps", "dev", "open"]),
      approvalId: z.string().optional()
    },
    async (args) => json(await controller.setNetworkPolicy(args)),
    (args) => (args.policy === "open" ? "high" : "medium")
  );

  registerTool(server, audit, "preview.list", "List previews for the active workspace.", {}, async () => json(await controller.listPreviews()));

  registerTool(
    server,
    audit,
    "port.status",
    "Inspect the current runtime view of a container or host port, including preview and reachability details.",
    {
      port: z.number().int().min(1).max(65535),
      timeoutMs: z.number().int().min(100).max(10_000).default(2_000)
    },
    async (args) => json(await controller.portStatus(args))
  );

  registerTool(
    server,
    audit,
    "preview.verify",
    "Verify the current host URL and reachability for a workspace preview port using live service port mappings.",
    {
      port: z.number().int().min(1).max(65535).optional(),
      timeoutMs: z.number().int().min(100).max(10_000).default(2_000)
    },
    async (args) => json(await controller.verifyPreview(args))
  );

  registerTool(
    server,
    audit,
    "preview.open",
    "Open a local preview URL for a published workspace port.",
    {
      port: z.number().int().min(1).max(65535)
    },
    async (args) => json(await controller.openPreview(args)),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "preview.close",
    "Close preview tracking for a preview id or workspace port.",
    {
      previewId: z.string().optional(),
      port: z.number().int().min(1).max(65535).optional()
    },
    async (args) => json(await controller.closePreview(args)),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "browser.open",
    "Open a headless browser session against the active workspace preview or a local preview URL.",
    {
      url: z.string().url().optional(),
      port: z.number().int().min(1).max(65535).optional(),
      width: z.number().int().min(320).max(3840).default(1280),
      height: z.number().int().min(240).max(2160).default(800),
      timeoutMs: z.number().int().min(100).max(30_000).default(10_000)
    },
    async (args) => json(await controller.browserOpen(args)),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "browser.navigate",
    "Navigate the current browser session to another local workspace preview URL.",
    {
      url: z.string().url(),
      timeoutMs: z.number().int().min(100).max(30_000).default(10_000)
    },
    async (args) => json(await controller.browserNavigate(args)),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "browser.snapshot",
    "Return the current browser page URL, title, visible text, and common interactive controls.",
    {
      maxTextBytes: z.number().int().min(1_000).max(100_000).default(20_000)
    },
    async (args) => json(await controller.browserSnapshot(args))
  );

  registerTool(
    server,
    audit,
    "browser.screenshot",
    "Capture a PNG screenshot of the current browser page and optionally attach it as MCP image content.",
    {
      fullPage: z.boolean().default(false),
      attach: z.boolean().default(true),
      maxBytes: z.number().int().min(1).max(20_000_000).default(5_000_000)
    },
    async (args) => screenshotResult(await controller.browserScreenshot(args), args.attach ?? true)
  );

  registerTool(
    server,
    audit,
    "browser.console",
    "Return recent browser console messages for the current browser session.",
    {
      level: z.enum(["log", "debug", "info", "warning", "error"]).optional(),
      maxEntries: z.number().int().min(1).max(500).default(100)
    },
    async (args) => json(await controller.browserConsole(args))
  );

  registerTool(
    server,
    audit,
    "browser.network",
    "Return recent browser network requests for the current browser session without request bodies.",
    {
      failedOnly: z.boolean().default(false),
      maxEntries: z.number().int().min(1).max(500).default(100)
    },
    async (args) => json(await controller.browserNetwork(args))
  );

  registerTool(
    server,
    audit,
    "browser.click",
    "Click an element in the current browser session by CSS selector or visible text.",
    {
      selector: z.string().optional(),
      text: z.string().optional(),
      timeoutMs: z.number().int().min(100).max(30_000).default(5_000)
    },
    async (args) => json(await controller.browserClick(args)),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "browser.type",
    "Fill an input in the current browser session by CSS selector.",
    {
      selector: z.string().min(1),
      text: z.string(),
      submit: z.boolean().default(false),
      timeoutMs: z.number().int().min(100).max(30_000).default(5_000)
    },
    async (args) => json(await controller.browserType(args)),
    () => "medium"
  );

  registerTool(server, audit, "browser.close", "Close the current browser session.", {}, async () => json(await controller.browserClose()), () => "medium");

  registerTool(
    server,
    audit,
    "secrets.list",
    "List secret names available to the active or selected workspace. Secret values are never returned.",
    {
      workspaceId: z.string().optional()
    },
    async (args) => json(await controller.listSecrets(args))
  );

  registerTool(
    server,
    audit,
    "secrets.set",
    "Create or update a workspace secret. Requires approval and never returns the raw value.",
    {
      workspaceId: z.string().optional(),
      name: z.string().min(1).max(64),
      value: z.string().max(100_000),
      approvalId: z.string().optional()
    },
    async (args) => json(await controller.setSecret(args)),
    () => "high"
  );

  registerTool(
    server,
    audit,
    "secrets.use",
    "Run a command with a named workspace secret injected as an environment variable. Secret values are never returned.",
    {
      workspaceId: z.string().optional(),
      name: z.string().min(1).max(64),
      envName: z.string().min(1).max(64).optional(),
      cmd: z.string().min(1),
      cwd: z.string().optional(),
      timeoutMs: z.number().int().min(1).max(3_600_000).default(120_000),
      maxOutputBytes: z.number().int().min(1).max(2_000_000).default(200_000),
      service: z.string().optional(),
      approvalId: z.string().optional()
    },
    async (args) => commandResult(await controller.useSecret(args)),
    () => "medium"
  );

  registerTool(server, audit, "deps.detect", "Detect the active workspace dependency manager.", {}, async () => json(await controller.detectDependencies()));

  registerTool(
    server,
    audit,
    "deps.install",
    "Install dependencies using the detected or specified package manager.",
    {
      packageManager: z.enum(["pnpm", "npm", "yarn", "uv", "poetry", "pip", "cargo", "go", "maven"]).optional(),
      approvalId: z.string().optional()
    },
    async (args) => commandResult(await controller.installDependencies(args)),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "deps.add",
    "Add a dependency using the detected or specified package manager.",
    {
      name: z.string().min(1).max(200),
      dev: z.boolean().default(false),
      packageManager: z.enum(["pnpm", "npm", "yarn", "uv", "poetry", "pip", "cargo", "go"]).optional(),
      approvalId: z.string().optional()
    },
    async (args) => commandResult(await controller.addDependency(args)),
    () => "medium"
  );

  registerTool(server, audit, "git.status", "Return git status for the active workspace.", {}, async () => text(await controller.gitStatus()));
  registerTool(server, audit, "git.diff", "Return git diff for the active workspace.", {}, async () => text(await controller.gitDiff()));
  registerTool(server, audit, "git.branch", "Return the current branch and local branch list.", {}, async () => json(await controller.gitBranch()));

  registerTool(
    server,
    audit,
    "git.checkout",
    "Checkout an existing branch, or create and checkout a new local branch.",
    {
      branch: z.string().min(1).max(200),
      create: z.boolean().default(false)
    },
    async (args) => text(await controller.gitCheckout(args)),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "git.commit",
    "Create a local git commit for workspace changes.",
    {
      message: z.string().min(1).max(500),
      paths: z.array(z.string().min(1)).max(100).optional()
    },
    async (args) => text(await controller.gitCommit(args)),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "git.restore",
    "Restore a workspace path from git. Requires approval because it discards changes.",
    {
      path: z.string().min(1),
      staged: z.boolean().default(false),
      approvalId: z.string().optional()
    },
    async (args) => json(diffResult("git.restore", args.path, await controller.gitRestore(args))),
    () => "high"
  );

  registerTool(
    server,
    audit,
    "approval.request",
    "Create an approval request for a high-risk action.",
    {
      action: z.string().min(1),
      reason: z.string().min(1),
      risk: z.enum(["medium", "high"]).default("high")
    },
    async (args) => json(await controller.requestApproval({ action: args.action, reason: args.reason, risk: args.risk })),
    () => "medium"
  );

  registerTool(server, audit, "approval.list", "List approval requests.", {}, async () => json(await controller.listApprovals()));

  registerTool(
    server,
    audit,
    "approval.status",
    "Return approval subsystem or approval request status.",
    {
      approvalId: z.string().optional()
    },
    async (args) => {
      if (args.approvalId) return json(await controller.approvalStatus(args.approvalId));
      return json({
        enabled: true,
        respondRequiresSecret: true,
        message: "approval.respond requires DEVRUNTIME_APPROVAL_SECRET. High-risk actions must be rerun with an approved approvalId."
      });
    }
  );

  registerTool(
    server,
    audit,
    "approval.respond",
    "Approve or deny a pending approval request. Requires the local approval secret.",
    {
      approvalId: z.string().min(1),
      decision: z.enum(["approved", "denied"]),
      secret: z.string().optional()
    },
    async (args) => json(await controller.respondApproval(args)),
    () => "high"
  );

  registerTool(
    server,
    audit,
    "audit.list",
    "List recent audit log entries.",
    {
      limit: z.number().int().min(1).max(500).default(100)
    },
    async (args) => json(await audit.list(args))
  );

  registerTool(server, audit, "runtime.status", "Return local runtime subsystem status.", {}, async () =>
    json({
      approvals: "enabled",
      audit: "enabled",
      longRunningProcesses: "enabled",
      services: "enabled",
      previews: "enabled",
      browser: "enabled",
      secrets: "enabled",
      storage: "enabled",
      persistence: "sqlite",
      containerHardening: describeContainerHardening({ strictContainers: config.strictContainers }),
      rootlessDockerRequired: config.requireRootlessDocker
    })
  );

  return server;
}

function registerTool(
  server: McpServer,
  audit: AuditLogger,
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: (args: any) => Promise<ToolResult | RegisteredToolResult>,
  risk: (args: any) => RiskLevel = () => riskForTool(name)
): void {
  const logger = (server as unknown as { logger?: Logger }).logger;
  const requiredScope = TOOL_SCOPES[name];
  const authContext = (server as unknown as { authContext?: McpAuthContext }).authContext ?? { scopes: [...ALL_SCOPES] };
  const authorized = requiredScope ? hasScope(authContext.scopes, requiredScope) : false;

  const registeredTool = server.registerTool(
    name,
    {
      description,
      inputSchema
    },
    async (args) => {
      const computedRisk = risk(args);
      logger?.info("MCP tool call", { tool: name, risk: computedRisk });
      logger?.verbose("MCP tool args", { tool: name, args });
      try {
        const result = await handler(args);
        const normalized = "toolResult" in result ? result : { toolResult: result, auditResult: "success" as const };
        await audit.record({
          tool: name,
          args,
          risk: computedRisk,
          result: normalized.auditResult ?? "success",
          error: normalized.auditError
        });
        logger?.debug("MCP tool success", { tool: name, risk: computedRisk });
        return normalized.toolResult;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await audit.record({ tool: name, args, risk: computedRisk, result: computedRisk === "blocked" ? "denied" : "error", error: message });
        logger?.warn("MCP tool error", { tool: name, risk: computedRisk, message });
        return {
          isError: true,
          content: [{ type: "text", text: message }]
        };
      }
    }
  );
  if (!authorized) {
    logger?.debug("Disabling MCP tool for scope mismatch", { tool: name, requiredScope, grantedScopes: authContext.scopes });
    registeredTool.disable();
  }
}

function text(value: string): ToolResult {
  return {
    content: [{ type: "text", text: value || "" }]
  };
}

function json(value: unknown): ToolResult {
  return text(JSON.stringify(value, null, 2));
}

function screenshotResult(value: Record<string, unknown>, attach: boolean): ToolResult {
  const metadata = { ...value };
  const data = typeof metadata.data === "string" ? metadata.data : undefined;
  delete metadata.data;
  const content: ToolContent[] = [{ type: "text", text: JSON.stringify(metadata, null, 2) }];
  if (attach && data) {
    content.push({ type: "image", data, mimeType: String(metadata.mimeType ?? "image/png") });
  }
  return { content };
}

function attachedFileResult(value: Record<string, unknown>): ToolResult {
  const metadata = { ...value };
  const data = typeof metadata.data === "string" ? metadata.data : undefined;
  const fileText = typeof metadata.text === "string" ? metadata.text : undefined;
  delete metadata.data;
  delete metadata.text;

  const content: ToolContent[] = [{ type: "text", text: JSON.stringify(metadata, null, 2) }];
  const mimeType = String(metadata.mimeType ?? "application/octet-stream");
  const uri = String(metadata.uri ?? `workspace://unknown/${metadata.path ?? "file"}`);
  switch (metadata.kind) {
    case "image":
      if (data) content.push({ type: "image", data, mimeType });
      break;
    case "audio":
      if (data) content.push({ type: "audio", data, mimeType });
      break;
    case "text":
      content.push({ type: "resource", resource: { uri, mimeType, text: fileText ?? "" } });
      break;
    default:
      if (data) content.push({ type: "resource", resource: { uri, mimeType, blob: data } });
      break;
  }
  return { content };
}

function commandResult<T extends { exitCode: number; stderr: string; stdout: string }>(value: T): RegisteredToolResult {
  const commandStatus = value.exitCode === 0 ? "succeeded" : "failed";
  return {
    toolResult: json({
      toolStatus: "success",
      commandStatus,
      ...value
    }),
    auditResult: value.exitCode === 0 ? "success" : "error",
    auditError: value.exitCode === 0 ? undefined : value.stderr || `Command exited with code ${value.exitCode}`
  };
}

function diffResult(operation: string, pathValue: string, diff: string): Record<string, unknown> {
  const trimmed = diff.trim();
  const diffTruncated = trimmed.length > 120_000;
  return {
    ok: true,
    operation,
    path: pathValue,
    diff: diffTruncated ? `${trimmed.slice(0, 120_000)}\n... diff truncated ...` : trimmed,
    diffTruncated,
    warnings: trimmed ? [] : ["No visible git diff was produced. The file may be ignored, unchanged, or only metadata moved."]
  };
}
