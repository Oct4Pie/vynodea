import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { accessSync, constants as fsConstants } from "node:fs";
import { z } from "zod";
import { PolicyDeniedError, type RiskLevel } from "@vynodea/shared";
import { AuditLogger, riskForTool } from "../audit/auditLogger.js";
import { loadConfig } from "../config.js";
import type { Logger } from "../logging/logger.js";
import type { RuntimeController } from "../runtime/runtimeController.js";
import { classifyCommandRisk } from "../policy/riskClassifier.js";
import { ALL_SCOPES, TOOL_SCOPES, hasScope, type RuntimeScope } from "../policy/scopes.js";
import { describeContainerHardening } from "../runtime/providers/docker/hardening.js";

type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType?: string; text: string } }
  | { type: "resource"; resource: { uri: string; mimeType?: string; blob: string } };

type ToolResult = {
  content: ToolContent[];
  structuredContent?: Record<string, unknown>;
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
    name: "vynodea",
    version: "0.1.0"
  });
  (server as unknown as { authContext: McpAuthContext }).authContext = auth;
  (server as unknown as { logger?: Logger }).logger = logger;
  (server as unknown as { runtimeController?: RuntimeController }).runtimeController = controller;
  const audit = new AuditLogger(config.auditLogPath);
  const toolProfile = (process.env.VYNODEA_TOOL_PROFILE ?? "compact").toLowerCase();
  const requireScope = (scope: RuntimeScope): void => {
    if (!hasScope(auth.scopes, scope)) {
      throw new PolicyDeniedError(`Tool action requires scope: ${scope}`);
    }
  };

  registerCompactTools(server, audit, controller, config, requireScope);
  if (toolProfile === "compact") return server;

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
    "Start the active or selected workspace container.",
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
    "Stop the active or selected workspace container.",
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
    "Recreate the active or selected dev container from the current workspace image/cache.",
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
    "Run the active or selected workspace setup script now.",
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
    "Clear the active or selected workspace setup cache image.",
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
    "Inspect or update the active or selected workspace runtime profile: image, network policy, runtime env, setup package presets, and setup secret names.",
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
      if (args.runtimeImage === undefined && args.runtimeEnv === undefined && args.networkPolicy === undefined && args.setupPackagePresets === undefined && args.setupPackages === undefined && args.setupSecretNames === undefined) {
        return json(await controller.status(args.workspaceId));
      }
      return json(
        await controller.updateWorkspaceProfile({
          workspaceId: args.workspaceId,
          runtimeImage: args.runtimeImage,
          runtimeEnv: args.runtimeEnv,
          networkPolicy: args.networkPolicy,
          setupPackagePresets: args.setupPackagePresets,
          setupPackages: args.setupPackages,
          setupSecretNames: args.setupSecretNames,
          approvalId: args.approvalId
        })
      );
    },
    (args) => (args.networkPolicy === "open" ? "high" : args.runtimeImage !== undefined || args.runtimeEnv !== undefined || args.networkPolicy !== undefined || args.setupPackagePresets !== undefined || args.setupPackages !== undefined || args.setupSecretNames !== undefined ? "medium" : "safe")
  );

  registerTool(
    server,
    audit,
    "workspace.archive",
    "Archive the active or selected workspace without deleting files.",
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
      maxBytes: z.number().int().min(1).optional(),
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
      maxOutputChars: z.number().int().min(1).optional()
    },
    async (args) => boundedText(controller, await controller.readFile(args), { maxOutputChars: args.maxOutputChars, prefix: "fs-read" })
  );

  registerTool(
    server,
    audit,
    "fs.attach",
    "Attach a workspace file as content. Images and audio are returned inline when supported; other files are returned as embedded resources.",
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
      content: z.string(),
      approvalId: z.string().optional()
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
      newText: z.string(),
      approvalId: z.string().optional()
    },
    async (args) => json(diffResult("fs.patch", args.path, await controller.patchFile(args))),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "fs.apply_patch",
    "Apply a unified diff patch inside the active workspace and return the resulting diff.",
    {
      patch: z.string().min(1),
      approvalId: z.string().optional()
    },
    async (args) => json(diffResult("fs.apply_patch", "unified diff", await controller.applyPatch(args))),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "fs.move",
    "Move or rename a workspace file or directory and return the resulting diff.",
    {
      from: z.string().min(1),
      to: z.string().min(1),
      approvalId: z.string().optional()
    },
    async (args) => json(diffResult("fs.move", `${args.from} -> ${args.to}`, await controller.moveFile(args))),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "fs.delete",
    "Delete a workspace file. Recursive directory delete is high risk and may require approval depending on the runtime approval policy.",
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
      query: z.string().min(1),
      path: z.string().optional(),
      maxResults: z.number().int().min(1).max(1000).default(100),
      timeoutMs: z.number().int().min(100).max(60_000).default(10_000),
      includeIgnored: z.boolean().default(false),
      literal: z.boolean().default(true),
      maxOutputChars: z.number().int().min(1).optional()
    },
    async (args) => boundedText(controller, await controller.search(args), { maxOutputChars: args.maxOutputChars, prefix: "fs-search", extension: "json" })
  );

  registerTool(
    server,
    audit,
    "exec.run",
    "Run a bounded command in the active workspace container.",
    {
      cmd: z.string().min(1),
      cwd: z.string().default("."),
      timeoutMs: z.number().int().min(1000).max(300_000).default(120_000),
      maxOutputBytes: z.number().int().min(1024).optional(),
      maxOutputChars: z.number().int().min(1).optional(),
      service: z.string().optional(),
      approvalId: z.string().optional()
    },
    async (args) => commandResult(controller, await controller.exec(args), args.maxOutputChars),
    (args) => classifyCommandRisk(args.cmd)
  );

  registerTool(
    server,
    audit,
    "exec.start",
    "Start a long-running command in the active workspace container and write logs to the workspace runtime log directory.",
    {
      cmd: z.string().min(1),
      cwd: z.string().default("."),
      maxOutputBytes: z.number().int().min(1024).optional(),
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
    "Set the active workspace network policy. The open policy is high risk and may require approval depending on the runtime approval policy.",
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
      port: z.number().int().min(1).max(65535),
      approvalId: z.string().optional()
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
      port: z.number().int().min(1).max(65535).optional(),
      approvalId: z.string().optional()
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
      previewId: z.string().optional(),
      port: z.number().int().min(1).max(65535).optional(),
      width: z.number().int().min(320).max(3840).default(1280),
      height: z.number().int().min(240).max(2160).default(800),
      timeoutMs: z.number().int().min(100).max(30_000).default(10_000),
      approvalId: z.string().optional()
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
      timeoutMs: z.number().int().min(100).max(30_000).default(10_000),
      approvalId: z.string().optional()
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
    "Capture a PNG screenshot of the current browser page and optionally attach it as image content. Set saveToRepo to also copy it into the repo so fs.attach/read/stat and git tools can access it.",
    {
      fullPage: z.boolean().default(false),
      attach: z.boolean().default(true),
      maxBytes: z.number().int().min(1).max(20_000_000).default(5_000_000),
      saveToRepo: z.boolean().default(false),
      path: z.string().optional()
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
      timeoutMs: z.number().int().min(100).max(30_000).default(5_000),
      approvalId: z.string().optional()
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
      timeoutMs: z.number().int().min(100).max(30_000).default(5_000),
      approvalId: z.string().optional()
    },
    async (args) => json(await controller.browserType(args)),
    () => "medium"
  );

  registerTool(server, audit, "browser.close", "Close the current browser session.", { approvalId: z.string().optional() }, async () => json(await controller.browserClose()), () => "medium");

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
    "Create or update a workspace secret. This is high risk and never returns the raw value.",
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
    "secrets.delete",
    "Delete a workspace secret by name. Secret values are never returned.",
    {
      workspaceId: z.string().optional(),
      name: z.string().min(1).max(64),
      approvalId: z.string().optional()
    },
    async (args) => json(await controller.deleteSecret(args)),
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
      maxOutputBytes: z.number().int().min(1).optional(),
      maxOutputChars: z.number().int().min(1).optional(),
      service: z.string().optional(),
      approvalId: z.string().optional()
    },
    async (args) => commandResult(controller, await controller.useSecret(args), args.maxOutputChars),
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
    async (args) => commandResult(controller, await controller.installDependencies(args)),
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
    async (args) => commandResult(controller, await controller.addDependency(args)),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "deps.run_script",
    "Run a package-manager script using the detected or specified package manager.",
    {
      script: z.string().min(1).max(120),
      args: z.array(z.string()).default([]),
      packageManager: z.enum(["pnpm", "npm", "yarn", "uv", "poetry", "pip", "cargo", "go", "maven"]).optional(),
      approvalId: z.string().optional()
    },
    async (args) => commandResult(controller, await controller.runPackageScript(args)),
    () => "medium"
  );

  registerTool(server, audit, "git.status", "Return git status for the active workspace.", {}, async () => text(await controller.gitStatus()));
  registerTool(
    server,
    audit,
    "git.diff",
    "Return git diff for the active workspace. Optional path limits the diff to one workspace-relative file or directory.",
    {
      path: z.string().optional(),
      maxOutputChars: z.number().int().min(1).optional()
    },
    async (args) => boundedText(controller, await controller.gitDiff(undefined, { path: args.path }), { maxOutputChars: args.maxOutputChars, prefix: "git-diff", extension: "diff" })
  );
  registerTool(server, audit, "git.branch", "Return the current branch and local branch list.", {}, async () => json(await controller.gitBranch()));

  registerTool(
    server,
    audit,
    "git.checkout",
    "Checkout an existing branch, or create and checkout a new local branch.",
    {
      branch: z.string().min(1).max(200),
      create: z.boolean().default(false),
      approvalId: z.string().optional()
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
      paths: z.array(z.string().min(1)).max(100).optional(),
      approvalId: z.string().optional()
    },
    async (args) => text(await controller.gitCommit(args)),
    () => "medium"
  );

  registerTool(
    server,
    audit,
    "git.restore",
    "Restore a workspace path from git. This is high risk because it discards changes.",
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
      risk: z.enum(["medium", "high", "blocked"]).default("high")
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
        message: "approval.respond requires VYNODEA_APPROVAL_SECRET. Actions that require approval must be rerun with an approved approvalId."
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

  return server;
}

function registerCompactTools(
  server: McpServer,
  audit: AuditLogger,
  controller: RuntimeController,
  config: ReturnType<typeof loadConfig>,
  requireScope: (scope: RuntimeScope) => void
): void {
  registerTool(
    server,
    audit,
    "workspace.manage",
    "Manage workspace lifecycle and recovery. Use this for creating or switching workspaces, checking the current workspace, starting/stopping containers, listing templates, and creating/restoring snapshots. Destructive actions such as delete and restore are high risk and may require approval depending on the runtime approval policy.",
    {
      action: z.enum(["list", "current", "create", "switch", "status", "profile", "update_profile", "source_status", "storage", "start", "stop", "recreate", "setup_run", "setup_log", "setup_doctor", "runtime_image_presets", "setup_package_presets", "setup_script_templates", "maintenance_update", "maintenance_run", "maintenance_log", "setup_clear_cache", "setup_cache_list", "setup_cache_prune", "runtime_orphans", "runtime_prune_orphans", "archive", "delete", "templates", "snapshots", "snapshot", "restore"]).describe("Workspace operation to perform."),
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
        case "current":
          requireScope("workspace:read");
          return json(await controller.currentWorkspace());
        case "create":
          requireScope("workspace:create");
          return json(await controller.createWorkspace({ name: required(args.name, "name"), projectName: args.projectName, template: args.template }));
        case "switch":
          requireScope("workspace:switch");
          return json(await controller.switchWorkspace(required(args.workspace ?? args.workspaceId, "workspace")));
        case "status":
          requireScope("workspace:read");
          return json(await controller.status(args.workspaceId));
        case "profile":
          requireScope("workspace:read");
          return json(await controller.status(args.workspaceId));
        case "update_profile":
          requireScope(args.networkPolicy ? "network:write" : "workspace:start");
          return json(
            await controller.updateWorkspaceProfile({
              workspaceId: args.workspaceId,
              runtimeImage: args.runtimeImage,
              runtimeEnv: args.runtimeEnv,
              networkPolicy: args.networkPolicy,
              setupPackagePresets: args.setupPackagePresets,
              setupPackages: args.setupPackages,
              setupSecretNames: args.setupSecretNames,
              approvalId: args.approvalId
            })
          );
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

  registerTool(
    server,
    audit,
    "fs.manage",
    "Read, search, attach, and edit files in the active workspace. All paths are workspace-relative and are checked against traversal and symlink escapes. Prefer search/tree before reading many files; write/patch/apply_patch/replace_lines/patch_regex/insert_before/insert_after/move/delete return bounded diffs when they change files.",
    {
      action: z.enum(["tree", "read", "attach", "write", "patch", "apply_patch", "replace_lines", "patch_regex", "insert_before", "insert_after", "move", "delete", "stat", "search"]).describe("Filesystem operation to perform."),
      path: z.string().optional().describe("Workspace-relative path. Absolute host paths and parent-directory escapes are rejected."),
      from: z.string().optional(),
      to: z.string().optional(),
      content: z.string().optional(),
      oldText: z.string().optional(),
      newText: z.string().optional(),
      pattern: z.string().optional(),
      replacement: z.string().optional(),
      flags: z.string().optional(),
      patch: z.string().optional().describe("Unified diff patch for apply_patch."),
      query: z.string().optional(),
      maxBytes: z.number().int().min(1).optional(),
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
      maxOutputChars: z.number().int().min(1).optional(),
      maxEntries: z.number().int().min(1).max(1000).optional(),
      maxResults: z.number().int().min(1).max(1000).optional(),
      timeoutMs: z.number().int().min(100).max(60_000).optional(),
      includeIgnored: z.boolean().default(false),
      literal: z.boolean().default(true),
      recursive: z.boolean().default(false),
      approvalId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "tree":
          requireScope("fs:read");
          return boundedText(controller, (await controller.tree(args)).join("\n"), { maxOutputChars: args.maxOutputChars, prefix: "fs-tree" });
        case "read":
          requireScope("fs:read");
          return boundedText(controller, await controller.readFile({ path: required(args.path, "path"), maxBytes: args.maxBytes, startLine: args.startLine, endLine: args.endLine }), { maxOutputChars: args.maxOutputChars, prefix: "fs-read" });
        case "attach":
          requireScope("fs:read");
          return attachedFileResult(await controller.attachFile({ path: required(args.path, "path"), maxBytes: args.maxBytes }));
        case "write":
          requireScope("fs:write");
          return json(diffResult("fs.write", required(args.path, "path"), await controller.writeFile({ path: required(args.path, "path"), content: args.content ?? "" })));
        case "patch":
          requireScope("fs:patch");
          return json(diffResult("fs.patch", required(args.path, "path"), await controller.patchFile({ path: required(args.path, "path"), oldText: required(args.oldText, "oldText"), newText: args.newText ?? "" })));
        case "apply_patch":
          requireScope("fs:patch");
          return json(diffResult("fs.apply_patch", "unified diff", await controller.applyPatch({ patch: required(args.patch, "patch") })));
        case "replace_lines":
          requireScope("fs:patch");
          return json(diffResult("fs.replace_lines", required(args.path, "path"), await controller.replaceLines({ path: required(args.path, "path"), startLine: requiredNumber(args.startLine, "startLine"), endLine: requiredNumber(args.endLine, "endLine"), content: args.content ?? "" })));
        case "patch_regex":
          requireScope("fs:patch");
          return json(diffResult("fs.patch_regex", required(args.path, "path"), await controller.patchRegex({ path: required(args.path, "path"), pattern: required(args.pattern, "pattern"), replacement: args.replacement ?? "", flags: args.flags })));
        case "insert_before":
          requireScope("fs:patch");
          return json(diffResult("fs.insert_before", required(args.path, "path"), await controller.insertAround({ path: required(args.path, "path"), pattern: required(args.pattern, "pattern"), content: args.content ?? "", position: "before", literal: args.literal })));
        case "insert_after":
          requireScope("fs:patch");
          return json(diffResult("fs.insert_after", required(args.path, "path"), await controller.insertAround({ path: required(args.path, "path"), pattern: required(args.pattern, "pattern"), content: args.content ?? "", position: "after", literal: args.literal })));
        case "move":
          requireScope("fs:write");
          return json(diffResult("fs.move", `${required(args.from, "from")} -> ${required(args.to, "to")}`, await controller.moveFile({ from: required(args.from, "from"), to: required(args.to, "to") })));
        case "delete":
          requireScope("fs:delete");
          return json(diffResult("fs.delete", required(args.path, "path"), await controller.deleteFile({ path: required(args.path, "path"), recursive: args.recursive, approvalId: args.approvalId })));
        case "stat":
          requireScope("fs:read");
          return json(await controller.statFile({ path: required(args.path, "path") }));
        case "search":
          requireScope("fs:search");
          return boundedText(controller, await controller.search({ query: required(args.query, "query"), path: args.path, maxResults: args.maxResults, timeoutMs: args.timeoutMs, includeIgnored: args.includeIgnored, literal: args.literal }), { maxOutputChars: args.maxOutputChars, prefix: "fs-search", extension: "json" });
      }
      throw new PolicyDeniedError(`Unsupported fs.manage action: ${args.action}`);
    },
    (args) => (args.action === "delete" && args.recursive ? "high" : ["write", "patch", "apply_patch", "replace_lines", "patch_regex", "insert_before", "insert_after", "move", "delete"].includes(args.action) ? "medium" : "safe")
  );

  registerTool(
    server,
    audit,
    "exec.manage",
    "Run commands or manage tracked long-running processes inside the workspace container. Use run for bounded commands like tests and builds; use start/logs/stop for dev servers. Commands are policy-checked, timed, audited, and high-risk commands require approval.",
    {
      action: z.enum(["run", "start", "list", "logs", "stop", "cleanup"]).describe("Command/process operation to perform."),
      cmd: z.string().optional().describe("Shell command to run inside the workspace service container."),
      cwd: z.string().default(".").describe("Workspace-relative working directory."),
      timeoutMs: z.number().int().min(1000).max(300_000).optional(),
      maxOutputBytes: z.number().int().min(1024).optional(),
      maxOutputChars: z.number().int().min(1).optional(),
      service: z.string().optional(),
      processId: z.string().optional(),
      workspaceId: z.string().optional(),
      all: z.boolean().default(false),
      approvalId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "run":
          requireScope("exec:run");
          return commandResult(controller, await controller.exec({ cmd: required(args.cmd, "cmd"), cwd: args.cwd, timeoutMs: args.timeoutMs, maxOutputBytes: args.maxOutputBytes, service: args.service, approvalId: args.approvalId }), args.maxOutputChars);
        case "start":
          requireScope("exec:long_running");
          return json(await controller.startProcess({ cmd: required(args.cmd, "cmd"), cwd: args.cwd, maxOutputBytes: args.maxOutputBytes, service: args.service, approvalId: args.approvalId }));
        case "list":
          requireScope("exec:long_running");
          return json(await controller.listProcesses({ workspaceId: args.workspaceId, all: args.all }));
        case "logs":
          requireScope("exec:long_running");
          return boundedText(controller, await controller.processLogs({ processId: required(args.processId, "processId"), maxBytes: args.maxOutputBytes }), { maxOutputChars: args.maxOutputChars, prefix: "process-logs" });
        case "stop":
          requireScope("exec:long_running");
          return json(await controller.stopProcess({ processId: required(args.processId, "processId") }));
        case "cleanup":
          requireScope("exec:long_running");
          return json(await controller.cleanupProcesses({ processId: args.processId }));
      }
      throw new PolicyDeniedError(`Unsupported exec.manage action: ${args.action}`);
    },
    (args) => (args.action === "run" || args.action === "start" ? classifyCommandRisk(args.cmd ?? "") : "safe")
  );

  registerTool(
    server,
    audit,
    "service.manage",
    "Inspect and control workspace services such as the dev container and template sidecars. Use list/logs to understand running services, restart when port mappings or dev servers become stale, and detect_devserver to find the currently reachable app URL. Lifecycle actions may change container state and are audited.",
    {
      action: z.enum(["list", "logs", "start", "stop", "restart", "detect_devserver"]).describe("Service operation to perform."),
      service: z.string().default("dev").describe("Workspace service name, usually dev unless a template defines sidecars."),
      tail: z.number().int().min(1).max(5000).default(200),
      timeoutMs: z.number().int().min(100).max(10_000).default(2_000),
      approvalId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "list":
          requireScope("service:read");
          return json(await controller.listServices());
        case "logs":
          requireScope("service:read");
          return text((await controller.serviceLogs(args)) || "No logs available for this service yet.");
        case "start":
          requireScope("service:lifecycle");
          return json(await controller.startService(args));
        case "stop":
          requireScope("service:lifecycle");
          return json(await controller.stopService(args));
        case "restart":
          requireScope("service:lifecycle");
          return json(await controller.restartService(args));
        case "detect_devserver":
          requireScope("service:read");
          return json(await controller.detectDevServer({ timeoutMs: args.timeoutMs }));
      }
      throw new PolicyDeniedError(`Unsupported service.manage action: ${args.action}`);
    },
    (args) => (["start", "stop", "restart"].includes(args.action) ? "medium" : "safe")
  );

  registerTool(
    server,
    audit,
    "preview.manage",
    "Open, list, close, and verify local preview URLs for services in the active workspace. Use port_status or verify when a dev server restarts, because host ports can change. Public previews are not created by this tool; it only exposes local runtime URLs.",
    {
      action: z.enum(["list", "port_status", "verify", "open", "close"]).describe("Preview operation to perform."),
      port: z.number().int().min(1).max(65535).optional().describe("Container port to map or inspect, for example 5173 for Vite."),
      previewId: z.string().optional(),
      timeoutMs: z.number().int().min(100).max(10_000).default(2_000),
      approvalId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "list":
          requireScope("preview:read");
          return json(await controller.listPreviews());
        case "port_status":
          requireScope("preview:read");
          return json(await controller.portStatus({ port: required(args.port, "port"), timeoutMs: args.timeoutMs }));
        case "verify":
          requireScope("preview:read");
          return json(await controller.verifyPreview({ port: args.port, timeoutMs: args.timeoutMs }));
        case "open":
          requireScope("preview:open");
          return json(await controller.openPreview({ port: required(args.port, "port") }));
        case "close":
          requireScope("preview:open");
          return json(await controller.closePreview({ previewId: args.previewId, port: args.port }));
      }
      throw new PolicyDeniedError(`Unsupported preview.manage action: ${args.action}`);
    },
    (args) => (["open", "close"].includes(args.action) ? "medium" : "safe")
  );

  registerTool(
    server,
    audit,
    "browser.manage",
    "Inspect and interact with a runtime-managed Playwright browser for local workspace previews. Use open with a previewId, preview URL, or port, then snapshot/console/network/screenshot to verify UI state. Set saveToRepo on screenshot when the image should also be accessible through fs_manage attach. Navigation is restricted to local preview URLs; click and type mutate only the browser/app session and are audited.",
    {
      action: z.enum(["open", "navigate", "snapshot", "screenshot", "console", "network", "click", "type", "close"]).describe("Browser operation to perform."),
      url: z.string().url().optional().describe("Local preview URL to open or navigate to."),
      previewId: z.string().optional().describe("Preview id returned by preview.manage open/list."),
      port: z.number().int().min(1).max(65535).optional(),
      width: z.number().int().min(320).max(3840).default(1280),
      height: z.number().int().min(240).max(2160).default(800),
      timeoutMs: z.number().int().min(100).max(30_000).default(10_000),
      maxTextBytes: z.number().int().min(1_000).max(100_000).default(20_000),
      fullPage: z.boolean().default(false),
      attach: z.boolean().default(true),
      maxBytes: z.number().int().min(1).max(20_000_000).default(5_000_000),
      saveToRepo: z.boolean().default(false),
      path: z.string().optional().describe("Optional workspace-relative PNG path when saving a screenshot into the repo."),
      level: z.enum(["log", "debug", "info", "warning", "error"]).optional(),
      maxEntries: z.number().int().min(1).max(500).default(100),
      failedOnly: z.boolean().default(false),
      selector: z.string().optional(),
      text: z.string().optional(),
      submit: z.boolean().default(false),
      approvalId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "open":
          requireScope("browser:interact");
          return json(await controller.browserOpen(args));
        case "navigate":
          requireScope("browser:interact");
          return json(await controller.browserNavigate({ url: required(args.url, "url"), timeoutMs: args.timeoutMs }));
        case "snapshot":
          requireScope("browser:read");
          return json(await controller.browserSnapshot({ maxTextBytes: args.maxTextBytes }));
        case "screenshot":
          requireScope("browser:read");
          return screenshotResult(await controller.browserScreenshot(args), args.attach);
        case "console":
          requireScope("browser:read");
          return json(await controller.browserConsole({ level: args.level, maxEntries: args.maxEntries }));
        case "network":
          requireScope("browser:read");
          return json(await controller.browserNetwork({ failedOnly: args.failedOnly, maxEntries: args.maxEntries }));
        case "click":
          requireScope("browser:interact");
          return json(await controller.browserClick({ selector: args.selector, text: args.text, timeoutMs: args.timeoutMs }));
        case "type":
          requireScope("browser:interact");
          return json(await controller.browserType({ selector: required(args.selector, "selector"), text: args.text ?? "", submit: args.submit, timeoutMs: args.timeoutMs }));
        case "close":
          requireScope("browser:interact");
          return json(await controller.browserClose());
      }
      throw new PolicyDeniedError(`Unsupported browser.manage action: ${args.action}`);
    },
    (args) => (["open", "navigate", "click", "type", "close"].includes(args.action) ? "medium" : "safe")
  );

  registerTool(
    server,
    audit,
    "deps.manage",
    "Detect, install, add dependencies, or run package scripts using the workspace package manager. The runtime prefers lockfiles, uses writable cache defaults, audits package changes, and returns command status separately from tool status. Use this instead of raw shell installs when you want dependency-aware behavior and consistent cache/network policy handling.",
    {
      action: z.enum(["detect", "install", "add", "run_script"]).describe("Dependency operation to perform."),
      packageManager: z.enum(["pnpm", "npm", "yarn", "uv", "poetry", "pip", "cargo", "go", "maven"]).optional().describe("Override detected package manager when needed."),
      name: z.string().optional().describe("Package name for add."),
      script: z.string().optional().describe("Package script name for run_script."),
      args: z.array(z.string()).default([]),
      dev: z.boolean().default(false),
      approvalId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "detect":
          requireScope("deps:read");
          return json(await controller.detectDependencies());
        case "install":
          requireScope("deps:install");
          return commandResult(controller, await controller.installDependencies({ packageManager: args.packageManager, approvalId: args.approvalId }));
        case "add":
          requireScope("deps:add");
          return commandResult(controller, await controller.addDependency({ name: required(args.name, "name"), dev: args.dev, packageManager: args.packageManager as any, approvalId: args.approvalId }));
        case "run_script":
          requireScope("exec:run");
          return commandResult(controller, await controller.runPackageScript({ script: required(args.script, "script"), packageManager: args.packageManager, args: args.args, approvalId: args.approvalId }));
      }
      throw new PolicyDeniedError(`Unsupported deps.manage action: ${args.action}`);
    },
    (args) => (["install", "add", "run_script"].includes(args.action) ? "medium" : "safe")
  );

  registerTool(
    server,
    audit,
    "git.manage",
    "Inspect and make local git changes inside the active workspace. Use status/diff/branch for read-only context and commit for local commits. Restore is destructive and high risk; push and remote-changing operations are intentionally not exposed here.",
    {
      action: z.enum(["status", "diff", "branch", "checkout", "commit", "restore", "stash", "stash_list", "stash_show", "stash_pop", "stash_drop", "log", "show"]).describe("Git operation to perform."),
      branch: z.string().optional().describe("Local branch name for checkout."),
      create: z.boolean().default(false),
      message: z.string().optional(),
      paths: z.array(z.string()).max(100).optional(),
      path: z.string().optional().describe("Optional workspace-relative path for diff or required path for restore."),
      staged: z.boolean().default(false),
      includeUntracked: z.boolean().default(false),
      forceRuntimeArtifacts: z.boolean().default(false),
      ref: z.string().optional(),
      maxCount: z.number().int().min(1).max(100).optional(),
      maxBytes: z.number().int().min(1).optional(),
      maxOutputChars: z.number().int().min(1).optional(),
      approvalId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "status":
          requireScope("git:read");
          return text(await controller.gitStatus());
        case "diff":
          requireScope("git:read");
          return boundedText(controller, await controller.gitDiff(undefined, { path: args.path }), { maxOutputChars: args.maxOutputChars, prefix: "git-diff", extension: "diff" });
        case "branch":
          requireScope("git:read");
          return json(await controller.gitBranch());
        case "checkout":
          requireScope("git:write");
          return text(await controller.gitCheckout({ branch: required(args.branch, "branch"), create: args.create }));
        case "commit":
          requireScope("git:commit");
          return text(await controller.gitCommit({ message: required(args.message, "message"), paths: args.paths, includeUntracked: args.includeUntracked, forceRuntimeArtifacts: args.forceRuntimeArtifacts }));
        case "restore":
          requireScope("git:write");
          return json(diffResult("git.restore", required(args.path, "path"), await controller.gitRestore({ path: required(args.path, "path"), staged: args.staged, approvalId: args.approvalId })));
        case "stash":
          requireScope("git:write");
          return json(await controller.gitStash({ message: args.message, includeUntracked: args.includeUntracked }));
        case "stash_list":
          requireScope("git:read");
          return json(await controller.gitStashList());
        case "stash_show":
          requireScope("git:read");
          return boundedText(controller, await controller.gitStashShow({ ref: args.ref, maxBytes: args.maxBytes }), { maxOutputChars: args.maxOutputChars, prefix: "git-stash-show", extension: "diff" });
        case "stash_pop":
          requireScope("git:write");
          return text(await controller.gitStashPop({ ref: args.ref }));
        case "stash_drop":
          requireScope("git:write");
          return text(await controller.gitStashDrop({ ref: args.ref }));
        case "log":
          requireScope("git:read");
          return json(await controller.gitLog({ maxCount: args.maxCount }));
        case "show":
          requireScope("git:read");
          return boundedText(controller, await controller.gitShow({ ref: required(args.ref, "ref"), maxBytes: args.maxBytes }), { maxOutputChars: args.maxOutputChars, prefix: "git-show", extension: "diff" });
      }
      throw new PolicyDeniedError(`Unsupported git.manage action: ${args.action}`);
    },
    (args) => (["restore", "stash_pop", "stash_drop"].includes(args.action) ? "high" : ["checkout", "commit", "stash"].includes(args.action) ? "medium" : "safe")
  );

  registerTool(
    server,
    audit,
    "github.manage",
    "Use GitHub-connected repository sources without exposing remotes or GitHub credentials to the agent. List dashboard-included repos, inspect remote branches read-only, prepare or refresh a single-branch local workspace, and manage local PR draft metadata/diffs. Publishing a draft to GitHub is a separate dashboard/API action.",
    {
      action: z
        .enum(["status", "source_status", "list_repos", "list_branches", "add_repo", "prepare_workspace", "refresh_workspace", "draft_pr", "update_pr_draft", "list_pr_drafts", "get_pr_draft", "delete_pr_draft"])
        .describe("GitHub integration operation to perform."),
      repoSourceId: z.string().optional().describe("ID of a GitHub repository included in this runtime."),
      workspaceId: z.string().optional(),
      fullName: z.string().max(200).optional().describe("GitHub repository full name, for example owner/repo."),
      cloneUrl: z.string().max(500).optional().describe("Admin-only clone URL. Usually https://github.com/owner/repo.git; local/file URLs are accepted for tests and imports."),
      defaultBranch: z.string().max(160).optional(),
      workspaceName: z.string().max(100).optional(),
      projectName: z.string().max(100).optional(),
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
        case "status":
          requireScope("github:read");
          return json(await controller.githubStatus());
        case "source_status":
          requireScope("github:read");
          return json(await controller.sourceStatus({ workspaceId: args.workspaceId }));
        case "list_repos":
          requireScope("github:read");
          return json(await controller.listGithubRepositories());
        case "list_branches":
          requireScope("github:read");
          return json(await controller.listGithubBranches({ repoSourceId: args.repoSourceId, fullName: args.fullName }));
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
              targetBranch: args.targetBranch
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
        case "list_pr_drafts":
          requireScope("github:read");
          return json(await controller.listPullRequestDrafts());
        case "get_pr_draft":
          requireScope("github:read");
          return json(await controller.getPullRequestDraft({ draftId: required(args.draftId, "draftId") }));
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
      throw new PolicyDeniedError(`Unsupported github.manage action: ${args.action}`);
    },
    (args) => (["add_repo", "prepare_workspace", "refresh_workspace", "draft_pr", "update_pr_draft", "delete_pr_draft"].includes(args.action) ? "medium" : "safe")
  );

  registerTool(
    server,
    audit,
    "secrets.manage",
    "List, set, delete, or use workspace secrets without exposing raw secret values to the model. Use list to discover secret names and use to inject one secret into a command environment. Raw secret reads are intentionally unavailable; setting or deleting secrets may require approval.",
    {
      action: z.enum(["list", "set", "delete", "use"]).describe("Secret operation to perform."),
      workspaceId: z.string().optional(),
      name: z.string().optional().describe("Secret name, such as DATABASE_URL."),
      value: z.string().optional(),
      envName: z.string().optional(),
      cmd: z.string().optional(),
      cwd: z.string().optional(),
      service: z.string().optional(),
      timeoutMs: z.number().int().min(1).max(3_600_000).optional(),
      maxOutputBytes: z.number().int().min(1).optional(),
      maxOutputChars: z.number().int().min(1).optional(),
      approvalId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "list":
          requireScope("secrets:list");
          return json(await controller.listSecrets({ workspaceId: args.workspaceId }));
        case "set":
          requireScope("secrets:use");
          return json(await controller.setSecret({ workspaceId: args.workspaceId, name: required(args.name, "name"), value: args.value ?? "", approvalId: args.approvalId }));
        case "delete":
          requireScope("secrets:use");
          return json(await controller.deleteSecret({ workspaceId: args.workspaceId, name: required(args.name, "name"), approvalId: args.approvalId }));
        case "use":
          requireScope("secrets:use");
          return commandResult(controller, await controller.useSecret({ workspaceId: args.workspaceId, name: required(args.name, "name"), envName: args.envName, cmd: required(args.cmd, "cmd"), cwd: args.cwd, timeoutMs: args.timeoutMs, maxOutputBytes: args.maxOutputBytes, service: args.service, approvalId: args.approvalId }), args.maxOutputChars);
      }
      throw new PolicyDeniedError(`Unsupported secrets.manage action: ${args.action}`);
    },
    (args) => (args.action === "set" || args.action === "delete" ? "high" : args.action === "use" ? "medium" : "safe")
  );

  registerTool(
    server,
    audit,
    "approval.manage",
    "Request, inspect, list, or respond to approvals for higher-risk runtime actions. Agents may request and check approvals, but responding requires the local approval secret so the model cannot approve its own risky action. Use approvalId returned here when retrying an action that requires approval.",
    {
      action: z.enum(["request", "list", "status", "respond"]).describe("Approval operation to perform."),
      approvalId: z.string().optional(),
      targetAction: z.string().optional().describe("Name of the action that needs approval, for example git.restore or network.set_policy."),
      decision: z.enum(["approved", "denied"]).optional(),
      secret: z.string().optional(),
      reason: z.string().optional(),
      risk: z.enum(["medium", "high", "blocked"]).default("high")
    },
    async (args) => {
      switch (args.action) {
        case "request":
          requireScope("approval:request");
          return json(await controller.requestApproval({ action: required(args.targetAction, "targetAction"), reason: required(args.reason, "reason"), risk: args.risk }));
        case "list":
          requireScope("approval:request");
          return json(await controller.listApprovals());
        case "status":
          requireScope("approval:request");
          return args.approvalId ? json(await controller.approvalStatus(args.approvalId)) : json({ enabled: true, respondRequiresSecret: true });
        case "respond":
          requireScope("approval:respond");
          return json(await controller.respondApproval({ approvalId: required(args.approvalId, "approvalId"), decision: required(args.decision, "decision") as "approved" | "denied", secret: args.secret }));
      }
      throw new PolicyDeniedError(`Unsupported approval.manage action: ${args.action}`);
    },
    (args) => (args.action === "respond" ? "high" : args.action === "request" ? "medium" : "safe")
  );

  registerTool(
    server,
    audit,
    "network.manage",
    "Inspect or update the active workspace network policy. Policies are offline, deps, dev, and open; offline blocks outbound work, deps allows dependency tools, dev allows normal local development, and open is high risk. Prefer status before changing policy.",
    {
      action: z.enum(["status", "set_policy"]).describe("Network policy operation to perform."),
      policy: z.enum(["offline", "deps", "dev", "open"]).optional().describe("Target network policy for set_policy."),
      approvalId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "status":
          requireScope("network:read");
          return json(await controller.networkStatus());
        case "set_policy":
          requireScope("network:write");
          return json(await controller.setNetworkPolicy({ policy: required(args.policy, "policy") as any, approvalId: args.approvalId }));
      }
      throw new PolicyDeniedError(`Unsupported network.manage action: ${args.action}`);
    },
    (args) => (args.action === "set_policy" && args.policy === "open" ? "high" : args.action === "set_policy" ? "medium" : "safe")
  );

  registerTool(
    server,
    audit,
    "audit.list",
    "List recent audit log entries for tool calls. Use this to inspect what clients did, which tools ran, their risk classification, whether they succeeded, and any approval linkage. Results are bounded by limit to avoid flooding context.",
    {
      limit: z.number().int().min(1).max(500).default(100).describe("Maximum audit entries to return."),
      result: z.enum(["success", "error", "denied"]).optional(),
      risk: z.enum(["safe", "medium", "high", "blocked"]).optional(),
      tool: z.string().optional(),
      workspaceId: z.string().optional()
    },
    async (args) => {
      requireScope("audit:read");
      return json(await audit.list(args));
    }
  );

  registerTool(
    server,
    audit,
    "runtime.status",
    "Return local runtime subsystem status and capability flags. Use this at the start of a session to learn which subsystems are enabled, how container hardening is configured, and where runtime state is stored. This is read-only.",
    {},
    async () => runtimeStatus(config)
  );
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
  const controller = (server as unknown as { runtimeController?: RuntimeController }).runtimeController;
  const requiredScope = TOOL_SCOPES[name];
  const authContext = (server as unknown as { authContext?: McpAuthContext }).authContext ?? { scopes: [...ALL_SCOPES] };
  const authorized = requiredScope ? hasScope(authContext.scopes, requiredScope) : false;
  const outputSchema = outputSchemaForTool(name);
  const publicName = publicToolName(name);
  const publicInputSchema = Object.keys(inputSchema).length ? inputSchema : z.object({}).strict();

  const registeredTool = server.registerTool(
    publicName,
    {
      title: titleForTool(name),
      description,
      inputSchema: publicInputSchema as any,
      outputSchema,
      annotations: annotationsForTool(name)
    },
    async (args: any): Promise<ToolResult> => {
      const computedRisk = risk(args);
      logger?.info("MCP tool call", { tool: name, risk: computedRisk });
      logger?.verbose("MCP tool args", { tool: name, args });
      try {
        if (controller && !controllerHandlesApproval(name, args) && !name.startsWith("approval.") && name !== "approval.manage") {
          await controller.requireApprovalForRisk({
            approvalId: typeof args?.approvalId === "string" ? args.approvalId : undefined,
            action: name,
            risk: computedRisk,
            workspaceId: typeof args?.workspaceId === "string" ? args.workspaceId : undefined,
            request: args && typeof args === "object" ? args : {}
          });
        }
        const result = await handler(args);
        const normalized = "toolResult" in result ? result : { toolResult: result, auditResult: "success" as const };
        await audit.record({
          tool: name,
          args,
          workspaceId: typeof args?.workspaceId === "string" ? args.workspaceId : undefined,
          risk: computedRisk,
          result: normalized.auditResult ?? "success",
          error: normalized.auditError
        });
        logger?.debug("MCP tool success", { tool: name, risk: computedRisk });
        return outputSchema ? ensureStructuredContent(normalized.toolResult) : normalized.toolResult;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const envelope = toolErrorEnvelope(error, name);
        await audit.record({ tool: name, args, workspaceId: typeof args?.workspaceId === "string" ? args.workspaceId : undefined, risk: computedRisk, result: "error", error: message });
        logger?.warn("MCP tool error", { tool: name, risk: computedRisk, message, blockedBy: envelope.blockedBy });
        return {
          isError: true,
          content: [{ type: "text" as const, text: JSON.stringify(envelope, null, 2) }],
          structuredContent: envelope
        };
      }
    }
  );
  if (!authorized) {
    logger?.debug("Disabling MCP tool for scope mismatch", { tool: name, publicTool: publicName, requiredScope, grantedScopes: authContext.scopes });
    registeredTool.disable();
  }
}

function toolErrorEnvelope(error: unknown, tool: string): Record<string, unknown> {
  const message = error instanceof Error ? error.message : String(error);
  const blockedBy =
    message.includes("Approval required") || message.includes("Approval ") ? "vynodea_policy" :
    message.includes("Network policy") || message.includes("Path traversal") || message.includes("Unsafe") || error instanceof PolicyDeniedError ? "vynodea_policy" :
    message.includes("ENOENT") || message.includes("no such file") || message.includes("not found") ? "runtime_os" :
    message.toLowerCase().includes("git ") || tool.startsWith("git.") || tool === "git.manage" ? "git" :
    "command";
  const retryable = blockedBy === "runtime_os" || message.includes("Approval required") || message.includes("not found");
  return {
    toolStatus: "error",
    blockedBy,
    retryable,
    tool,
    error: message,
    nextAction: nextActionForError(message, String(blockedBy))
  };
}

function nextActionForError(message: string, blockedBy: string): string {
  if (message.includes("Approval required")) return "Submit the returned approvalId, or lower the runtime approval threshold in settings if appropriate.";
  if (message.includes("Cannot refresh") && message.includes("uncommitted changes")) return "Use source_status, then refresh with localChanges=stash, draft, discard, or commit first.";
  if (message.includes("File is too large")) return "Read a bounded slice with startLine/endLine or use fs.attach for binary/media files.";
  if (message.includes("not found")) return "Check the current workspace, path, draft id, process id, or service name and retry.";
  if (blockedBy === "vynodea_policy") return "Adjust the request to satisfy runtime policy, or use the explicit approval/configuration path.";
  if (blockedBy === "git") return "Inspect git status/log/source_status, then retry with an explicit ref or path.";
  return "Inspect the command/tool output and retry after fixing the reported issue.";
}

function controllerHandlesApproval(name: string, args: any): boolean {
  if (name === "exec.run" || name === "exec.start" || name === "exec.manage") return true;
  if (name === "deps.install" || name === "deps.add" || name === "deps.manage") return true;
  if (name === "secrets.use") return true;
  if (name === "secrets.set" || name === "secrets.delete" || (name === "secrets.manage" && ["set", "delete"].includes(String(args?.action ?? "")))) return true;
  if (name === "network.set_policy" || name === "network.manage") return true;
  if (name === "workspace.delete" || name === "workspace.restore") return true;
  if (name === "workspace.manage" && ["delete", "restore"].includes(String(args?.action ?? ""))) return true;
  if (name === "git.restore" || (name === "git.manage" && args?.action === "restore")) return true;
  if (name === "fs.delete" && args?.recursive) return true;
  if (name === "fs.manage" && args?.action === "delete" && args?.recursive) return true;
  return false;
}

function publicToolName(name: string): string {
  const publicName = name.replaceAll(".", "_");
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(publicName)) {
    throw new Error(`Invalid tool name after normalization: ${name}`);
  }
  return publicName;
}

function titleForTool(name: string): string {
  return name
    .split(/[._-]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function annotationsForTool(name: string): ToolAnnotations {
  const title = titleForTool(name);
  const readOnlyTools = new Set([
    "workspace.list",
    "workspace.current",
    "workspace.status",
    "workspace.storage",
    "workspace.snapshots",
    "template.list",
    "runtime.status",
    "fs.tree",
    "fs.read",
    "fs.attach",
    "fs.stat",
    "fs.search",
    "exec.list",
    "exec.logs",
    "service.list",
    "service.logs",
    "devserver.detect",
    "network.status",
    "preview.list",
    "port.status",
    "preview.verify",
    "browser.snapshot",
    "browser.screenshot",
    "browser.console",
    "browser.network",
    "secrets.list",
    "git.status",
    "git.diff",
    "git.branch",
    "approval.status",
    "approval.list",
    "audit.list"
  ]);
  if (readOnlyTools.has(name)) {
    return { title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  }

  if (name === "fs.manage" || name === "workspace.manage" || name === "git.manage") {
    return { title, readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
  }

  if (name.startsWith("fs.")) {
    return { title, readOnlyHint: false, destructiveHint: ["fs.write", "fs.move", "fs.patch", "fs.apply_patch", "fs.delete"].includes(name), idempotentHint: false, openWorldHint: false };
  }

  if (name.startsWith("workspace.")) {
    return { title, readOnlyHint: false, destructiveHint: ["workspace.delete", "workspace.restore"].includes(name), idempotentHint: false, openWorldHint: false };
  }

  if (name.startsWith("git.")) {
    return { title, readOnlyHint: false, destructiveHint: name === "git.restore", idempotentHint: false, openWorldHint: false };
  }

  if (name === "github.manage") {
    return { title, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
  }

  if (name.startsWith("fs.delete") || name.startsWith("workspace.delete") || name.startsWith("workspace.restore") || name.startsWith("git.restore")) {
    return { title, readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
  }

  if (name === "exec.manage" || name.startsWith("exec.") || name === "deps.manage" || name.startsWith("deps.")) {
    return { title, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
  }

  if (name === "browser.manage" || name.startsWith("browser.")) {
    return { title, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  }

  if (name === "network.manage" || name.startsWith("network.")) {
    return { title, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
  }

  if (name === "secrets.manage" || name.startsWith("secrets.")) {
    return { title, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  }

  if (name === "approval.manage" || name.startsWith("approval.")) {
    return { title, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  }

  if (name === "service.manage" || name.startsWith("service.") || name === "preview.manage" || name.startsWith("preview.")) {
    return { title, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  }

  return { title, readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
}

function outputSchemaForTool(name: string): z.ZodObject<any> | undefined {
  const commandOutput = z
    .object({
      toolStatus: z.string().optional(),
      commandStatus: z.enum(["succeeded", "failed"]).optional(),
      exitCode: z.number().optional(),
      stdout: z.string().optional(),
      stderr: z.string().optional()
    })
    .passthrough();
  const mutationOutput = z
    .object({
      ok: z.boolean().optional(),
      operation: z.string().optional(),
      path: z.string().optional(),
      diff: z.string().optional(),
      diffTruncated: z.boolean().optional(),
      warnings: z.array(z.string()).optional()
    })
    .passthrough();
  const textOutput = z
    .object({
      text: z.string().optional(),
      result: z.unknown().optional()
    })
    .passthrough();
  const workspaceOutput = z
    .object({
      id: z.string().optional(),
      name: z.string().optional(),
      status: z.string().optional(),
      result: z.unknown().optional()
    })
    .passthrough();
  const previewOutput = z
    .object({
      url: z.string().optional(),
      port: z.number().optional(),
      hostPort: z.number().optional(),
      reachable: z.boolean().optional(),
      httpStatus: z.number().optional(),
      result: z.unknown().optional()
    })
    .passthrough();
  const browserOutput = z
    .object({
      url: z.string().optional(),
      title: z.string().optional(),
      text: z.string().optional(),
      path: z.string().optional(),
      mimeType: z.string().optional(),
      contentTypes: z.array(z.string()).optional(),
      result: z.unknown().optional()
    })
    .passthrough();

  if (name === "exec.manage" || name.startsWith("exec.") || name === "deps.manage" || name.startsWith("deps.") || name === "secrets.use") return commandOutput;
  if (name.startsWith("fs.write") || name.startsWith("fs.patch") || name === "fs.apply_patch" || name.startsWith("fs.move") || name.startsWith("fs.delete") || name === "git.restore") return mutationOutput;
  if (name === "workspace.manage" || name.startsWith("workspace.") || name === "template.list") return workspaceOutput;
  if (name === "preview.manage" || name.startsWith("preview.") || name === "port.status" || name === "service.manage" || name.startsWith("service.") || name === "devserver.detect") return previewOutput;
  if (name === "browser.manage" || name.startsWith("browser.") || name === "fs.attach") return browserOutput;
  if (name === "fs.manage" || name.startsWith("fs.") || name === "git.manage" || name.startsWith("git.") || name === "github.manage" || name === "approval.manage" || name.startsWith("approval.") || name === "network.manage" || name.startsWith("network.") || name === "secrets.manage" || name.startsWith("secrets.") || name === "audit.list" || name === "runtime.status") return textOutput;
  return undefined;
}

function ensureStructuredContent(result: ToolResult): ToolResult {
  if (result.structuredContent || result.isError) return result;
  return {
    ...result,
    structuredContent: structuredFromContent(result.content)
  };
}

function structuredFromContent(content: ToolContent[]): Record<string, unknown> {
  const textBlocks = content.filter((item): item is Extract<ToolContent, { type: "text" }> => item.type === "text").map((item) => item.text);
  if (textBlocks.length === 1) {
    const parsed = tryParseJsonObject(textBlocks[0]);
    if (parsed) return parsed;
  }
  return {
    text: textBlocks.join("\n"),
    contentTypes: content.map((item) => item.type)
  };
}

function structuredFromValue(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return { result: value };
}

function tryParseJsonObject(value: string): Record<string, unknown> | undefined {
  try {
    return structuredFromValue(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function text(value: string): ToolResult {
  return {
    content: [{ type: "text", text: value || "" }]
  };
}

async function boundedText(
  controller: RuntimeController,
  value: string,
  options: { maxOutputChars?: number; prefix?: string; extension?: string } = {}
): Promise<ToolResult> {
  const maxOutputChars = options.maxOutputChars ?? 120_000;
  if (value.length <= maxOutputChars) return text(value);
  const saved = await controller.saveToolOutput({
    content: value,
    prefix: options.prefix ?? "tool-output",
    extension: options.extension ?? "txt"
  });
  return json({
    text: value.slice(0, maxOutputChars),
    outputTruncated: true,
    outputChars: value.length,
    savedTo: saved.path,
    savedBytes: saved.bytes,
    readWith: `fs.manage action=read path=${saved.path}`
  });
}

function json(value: unknown): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    structuredContent: structuredFromValue(value)
  };
}

function screenshotResult(value: Record<string, unknown>, attach: boolean): ToolResult {
  const metadata = { ...value };
  const data = typeof metadata.data === "string" ? metadata.data : undefined;
  delete metadata.data;
  const content: ToolContent[] = [{ type: "text", text: JSON.stringify(metadata, null, 2) }];
  if (attach && data) {
    content.push({ type: "image", data, mimeType: String(metadata.mimeType ?? "image/png") });
  }
  return { content, structuredContent: { ...metadata, contentTypes: content.map((item) => item.type) } };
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
  return { content, structuredContent: { ...metadata, contentTypes: content.map((item) => item.type) } };
}

function runtimeStatus(config: ReturnType<typeof loadConfig>): ToolResult {
  return json({
    approvals: "enabled",
    audit: "enabled",
    approvalRiskThreshold: config.approvalRiskThreshold ?? "never",
    longRunningProcesses: "enabled",
    services: "enabled",
    previews: "enabled",
    browser: "enabled",
    secrets: "enabled",
    storage: "enabled",
    persistence: "sqlite",
    tmpExecution: canExecutePath("/tmp") ? "enabled" : "noexec",
    tmpExecutionHint: canExecutePath("/tmp") ? undefined : "/tmp appears to be mounted noexec. Use workspace-local scripts or direct node/corepack invocation.",
    toolProfile: process.env.VYNODEA_TOOL_PROFILE ?? "compact",
    containerHardening: describeContainerHardening({ strictContainers: config.strictContainers }),
    rootlessDockerRequired: config.requireRootlessDocker
  });
}

function canExecutePath(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function commandResult<T extends { exitCode: number; stderr: string; stdout: string }>(controller: RuntimeController, value: T, maxOutputChars?: number): Promise<RegisteredToolResult> {
  const commandStatus = value.exitCode === 0 ? "succeeded" : "failed";
  const stdout = await boundedCommandOutput(controller, value.stdout, "stdout", maxOutputChars);
  const stderr = await boundedCommandOutput(controller, value.stderr, "stderr", maxOutputChars);
  return {
    toolResult: json({
      toolStatus: "success",
      commandStatus,
      summary: `tool call succeeded, command ${commandStatus}`,
      failureKind: value.exitCode === 0 ? undefined : classifyCommandFailure(`${value.stderr}\n${value.stdout}`),
      ...value,
      stdout: stdout.text,
      stderr: stderr.text,
      stdoutTruncated: stdout.truncated,
      stderrTruncated: stderr.truncated,
      stdoutSavedTo: stdout.savedTo,
      stderrSavedTo: stderr.savedTo,
      stdoutChars: stdout.chars,
      stderrChars: stderr.chars
    }),
    auditResult: value.exitCode === 0 ? "success" : "error",
    auditError: value.exitCode === 0 ? undefined : value.stderr || `Command exited with code ${value.exitCode}`
  };
}

async function boundedCommandOutput(controller: RuntimeController, value: string, streamName: "stdout" | "stderr", maxOutputChars = 120_000): Promise<{ text: string; truncated: boolean; savedTo?: string; chars: number }> {
  if (value.length <= maxOutputChars) return { text: value, truncated: false, chars: value.length };
  const saved = await controller.saveToolOutput({ content: value, prefix: `command-${streamName}`, extension: "txt" });
  return {
    text: value.slice(0, maxOutputChars),
    truncated: true,
    savedTo: saved.path,
    chars: value.length
  };
}

function classifyCommandFailure(output: string): string {
  const text = output.toLowerCase();
  if (text.includes("playwright") && (text.includes("install") || text.includes("chromium"))) return "environment_missing_browser";
  if (text.includes("enoent") || text.includes("no such file or directory") || text.includes("missing template") || text.includes("fixture")) return "missing_fixture";
  if (text.includes("permission denied") || text.includes("operation not permitted") || text.includes("noexec")) return "permission/noexec";
  if (text.includes("assert") || text.includes("expected") || text.includes("not ok") || text.includes("failed")) return "actual_assertion_failure";
  if (text.includes("test")) return "test_failure";
  return "command_failure";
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

function required<T>(value: T | undefined | null, name: string): T {
  if (value === undefined || value === null || value === "") {
    throw new PolicyDeniedError(`${name} is required for this action.`);
  }
  return value;
}

function requiredNumber(value: number | undefined | null, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new PolicyDeniedError(`${name} is required for this action.`);
  }
  return value;
}
