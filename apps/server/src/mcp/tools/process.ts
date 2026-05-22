import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AuditLogger } from "../../audit/auditLogger.js";
import { RuntimeController } from "../../runtime/runtimeController.js";
import { loadConfig } from "../../config.js";
import { RuntimeScope } from "../../policy/scopes.js";
import { PolicyDeniedError } from "@vynodea/shared";
import { classifyCommandRisk } from "../../policy/riskClassifier.js";
import {
  registerTool,
  json,
  text,
  boundedText,
  commandResult,
  required
} from "../toolRegistry.js";

export function registerProcessTools(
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
          return commandResult(controller, await controller.exec({ workspaceId: args.workspaceId, cmd: required(args.cmd, "cmd"), cwd: args.cwd, timeoutMs: args.timeoutMs, maxOutputBytes: args.maxOutputBytes, service: args.service, approvalId: args.approvalId }), args.maxOutputChars);
        case "start":
          requireScope("exec:long_running");
          return json(await controller.startProcess({ workspaceId: args.workspaceId, cmd: required(args.cmd, "cmd"), cwd: args.cwd, maxOutputBytes: args.maxOutputBytes, service: args.service, approvalId: args.approvalId }));
        case "list":
          requireScope("exec:long_running");
          return json(await controller.listProcesses({ workspaceId: args.workspaceId, all: args.all }));
        case "logs":
          requireScope("exec:long_running");
          return boundedText(controller, await controller.processLogs({ workspaceId: args.workspaceId, processId: required(args.processId, "processId"), maxBytes: args.maxOutputBytes }), { maxOutputChars: args.maxOutputChars, prefix: "process-logs" });
        case "stop":
          requireScope("exec:long_running");
          return json(await controller.stopProcess({ workspaceId: args.workspaceId, processId: required(args.processId, "processId") }));
        case "cleanup":
          requireScope("exec:long_running");
          return json(await controller.cleanupProcesses({ workspaceId: args.workspaceId, processId: args.processId }));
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
      workspaceId: z.string().optional(),
      tail: z.number().int().min(1).max(5000).default(200),
      timeoutMs: z.number().int().min(100).max(10_000).default(2_000),
      approvalId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "list":
          requireScope("service:read");
          return json(await controller.listServices({ workspaceId: args.workspaceId }));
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
          return json(await controller.detectDevServer({ workspaceId: args.workspaceId, timeoutMs: args.timeoutMs }));
      }
      throw new PolicyDeniedError(`Unsupported service.manage action: ${args.action}`);
    },
    (args) => (["start", "stop", "restart"].includes(args.action) ? "medium" : "safe")
  );

  registerTool(
    server,
    audit,
    "preview.manage",
    "Open, list, close, and verify local preview URLs for services in the attached workspace. Use port_status or verify when a dev server restarts, because host ports can change. Public previews are not created by this tool; it only exposes local runtime URLs.",
    {
      action: z.enum(["list", "port_status", "verify", "open", "close"]).describe("Preview operation to perform."),
      port: z.number().int().min(1).max(65535).optional().describe("Container port to map or inspect, for example 5173 for Vite."),
      previewId: z.string().optional(),
      workspaceId: z.string().optional(),
      timeoutMs: z.number().int().min(100).max(10_000).default(2_000),
      approvalId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "list":
          requireScope("preview:read");
          return json(await controller.listPreviews({ workspaceId: args.workspaceId }));
        case "port_status":
          requireScope("preview:read");
          return json(await controller.portStatus({ workspaceId: args.workspaceId, port: required(args.port, "port"), timeoutMs: args.timeoutMs }));
        case "verify":
          requireScope("preview:read");
          return json(await controller.verifyPreview({ workspaceId: args.workspaceId, port: args.port, timeoutMs: args.timeoutMs }));
        case "open":
          requireScope("preview:open");
          return json(await controller.openPreview({ workspaceId: args.workspaceId, port: required(args.port, "port") }));
        case "close":
          requireScope("preview:open");
          return json(await controller.closePreview({ workspaceId: args.workspaceId, previewId: args.previewId, port: args.port }));
      }
      throw new PolicyDeniedError(`Unsupported preview.manage action: ${args.action}`);
    },
    (args) => (["open", "close"].includes(args.action) ? "medium" : "safe")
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
      workspaceId: z.string().optional(),
      approvalId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "detect":
          requireScope("deps:read");
          return json(await controller.detectDependencies({ workspaceId: args.workspaceId }));
        case "install":
          requireScope("deps:install");
          return commandResult(controller, await controller.installDependencies({ workspaceId: args.workspaceId, packageManager: args.packageManager, approvalId: args.approvalId }));
        case "add":
          requireScope("deps:add");
          return commandResult(controller, await controller.addDependency({ workspaceId: args.workspaceId, name: required(args.name, "name"), dev: args.dev, packageManager: args.packageManager, approvalId: args.approvalId }));
        case "run_script":
          requireScope("exec:run");
          return commandResult(controller, await controller.runPackageScript({ workspaceId: args.workspaceId, script: required(args.script, "script"), packageManager: args.packageManager, args: args.args, approvalId: args.approvalId }));
      }
      throw new PolicyDeniedError(`Unsupported deps.manage action: ${args.action}`);
    },
    (args) => (["install", "add", "run_script"].includes(args.action) ? "medium" : "safe")
  );

  if (toolProfile !== "compact") {
    registerTool(
      server,
      audit,
      "exec.run",
      "Run a bounded command in the attached workspace container.",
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
      "Start a long-running command in the attached workspace container and write logs to the workspace runtime log directory.",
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
      "List tracked long-running processes. Uses the attached workspace.",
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
        workspaceId: z.string().optional(),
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
        processId: z.string().min(1),
        workspaceId: z.string().optional()
      },
      async (args) => json(await controller.stopProcess(args)),
      () => "medium"
    );

    registerTool(
      server,
      audit,
      "exec.cleanup",
      "Reconcile and clean up tracked long-running processes for the attached workspace or a specific process id.",
      {
        processId: z.string().min(1).optional()
      },
      async (args) => json(await controller.cleanupProcesses(args)),
      () => "medium"
    );

    registerTool(server, audit, "service.list", "List services in the attached workspace.", {}, async () => json(await controller.listServices()));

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

    registerTool(server, audit, "preview.list", "List previews for the attached workspace.", {}, async () => json(await controller.listPreviews()));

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

    registerTool(server, audit, "deps.detect", "Detect the attached workspace dependency manager.", {}, async () => json(await controller.detectDependencies()));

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
  }
}
