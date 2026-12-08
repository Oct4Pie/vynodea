// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AuditLogger } from "../../audit/auditLogger.js";
import { RuntimeController } from "../../runtime/runtimeController.js";
import { RuntimeScope } from "../../policy/scopes.js";
import { PolicyDeniedError } from "@vynodea/shared";
import { classifyCommandRisk } from "../../policy/riskClassifier.js";
import {
  registerTool,
  type ToolResult,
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
  requireScope: (scope: RuntimeScope) => void,
  toolProfile: string
): void {
  const readShape = {
    workspaceId: z.string().optional(),
    processId: z.string().optional(),
    all: z.boolean().default(false),
    maxOutputBytes: z.number().int().min(1024).optional(),
    maxOutputChars: z.number().int().min(1).optional()
  };
  type ReadArgs = z.infer<z.ZodObject<typeof readShape>> & { action: "list" | "logs" };

  const readProcesses = async (args: ReadArgs): Promise<ToolResult> => {
    requireScope("exec:long_running");
    if (args.action === "list") return json(await controller.listProcesses({ workspaceId: args.workspaceId, all: args.all }));
    return boundedText(controller, await controller.processLogs({ workspaceId: args.workspaceId, processId: required(args.processId, "processId"), maxBytes: args.maxOutputBytes }), { maxOutputChars: args.maxOutputChars, prefix: "process-logs" });
  };

  registerTool(
    server,
    audit,
    "exec.inspect",
    "Read-only view of tracked long-running processes: list them or read a process log. Clients that auto-approve read-only tools run this without asking. Use exec_manage to run, start or stop commands.",
    { action: z.enum(["list", "logs"]).describe("Read operation to perform."), ...readShape },
    readProcesses,
    () => "safe"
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
      ...readShape,
      service: z.string().optional(),
      approvalId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "run":
          requireScope("exec:run");
          return commandResult(controller, await controller.exec({ workspaceId: args.workspaceId, cmd: required(args.cmd, "cmd"), cwd: args.cwd, timeoutMs: args.timeoutMs, maxOutputBytes: args.maxOutputBytes, service: args.service, approvalId: args.approvalId }), { maxOutputChars: args.maxOutputChars, maxBytes: args.maxOutputBytes });
        case "start":
          requireScope("exec:long_running");
          return json(await controller.startProcess({ workspaceId: args.workspaceId, cmd: required(args.cmd, "cmd"), cwd: args.cwd, maxOutputBytes: args.maxOutputBytes, service: args.service, approvalId: args.approvalId }));
        case "list":
        case "logs":
          return readProcesses({ ...args, action: args.action });
        case "stop":
          requireScope("exec:long_running");
          return json(await controller.stopProcess({ workspaceId: args.workspaceId, processId: required(args.processId, "processId") }));
        case "cleanup":
          requireScope("exec:long_running");
          return json(await controller.cleanupProcesses({ workspaceId: args.workspaceId, processId: args.processId }));
      }
      throw new PolicyDeniedError(`Unsupported exec_manage action: ${args.action}`);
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
      throw new PolicyDeniedError(`Unsupported service_manage action: ${args.action}`);
    },
    (args) => (["start", "stop", "restart"].includes(args.action) ? "medium" : "safe")
  );

  registerTool(
    server,
    audit,
    "preview.manage",
    "Open, list, close, and verify local preview URLs for workspace services. Pass workspaceId explicitly or attach this MCP session first. Use port_status or verify when a dev server restarts, because host ports can change. Public previews are not created by this tool; it only exposes local runtime URLs.",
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
          return json(await controller.verifyPreview({ workspaceId: args.workspaceId, port: args.port, previewId: args.previewId, timeoutMs: args.timeoutMs }));
        case "open":
          requireScope("preview:open");
          return json(await controller.openPreview({ workspaceId: args.workspaceId, port: required(args.port, "port") }));
        case "close":
          requireScope("preview:open");
          return json(await controller.closePreview({ workspaceId: args.workspaceId, previewId: args.previewId, port: args.port }));
      }
      throw new PolicyDeniedError(`Unsupported preview_manage action: ${args.action}`);
    },
    (args) => (["open", "close"].includes(args.action) ? "medium" : "safe")
  );

  if (toolProfile !== "compact") {
    registerTool(
      server,
      audit,
      "exec.run",
      "Run a bounded command in a workspace container. Pass workspaceId explicitly or attach this MCP session first.",
      {
        cmd: z.string().min(1),
        cwd: z.string().default("."),
        timeoutMs: z.number().int().min(1000).max(300_000).default(120_000),
        maxOutputBytes: z.number().int().min(1024).optional(),
        maxOutputChars: z.number().int().min(1).optional(),
        workspaceId: z.string().optional(),
        service: z.string().optional(),
        approvalId: z.string().optional()
      },
      async (args) => commandResult(controller, await controller.exec(args), { maxOutputChars: args.maxOutputChars, maxBytes: args.maxOutputBytes }),
      (args) => classifyCommandRisk(args.cmd)
    );

    registerTool(
      server,
      audit,
      "exec.start",
      "Start a long-running command in a workspace container and write logs to the workspace runtime log directory. Pass workspaceId explicitly or attach this MCP session first.",
      {
        cmd: z.string().min(1),
        cwd: z.string().default("."),
        maxOutputBytes: z.number().int().min(1024).optional(),
        workspaceId: z.string().optional(),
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
      "List tracked long-running processes. Pass workspaceId explicitly or attach this MCP session first; set all to include every workspace.",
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
      "Reconcile and clean up tracked long-running processes for a workspace or a specific process id. Pass workspaceId explicitly or attach this MCP session first.",
      {
        workspaceId: z.string().optional(),
        processId: z.string().min(1).optional()
      },
      async (args) => json(await controller.cleanupProcesses(args)),
      () => "medium"
    );

    registerTool(
      server,
      audit,
      "service.list",
      "List services in a workspace. Pass workspaceId explicitly or attach this MCP session first.",
      { workspaceId: z.string().optional() },
      async (args) => json(await controller.listServices(args))
    );

    registerTool(
      server,
      audit,
      "service.logs",
      "Read logs for a workspace service.",
      {
        workspaceId: z.string().optional(),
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
        workspaceId: z.string().optional(),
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
        workspaceId: z.string().optional(),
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
        workspaceId: z.string().optional(),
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
        workspaceId: z.string().optional(),
        timeoutMs: z.number().int().min(100).max(10_000).default(2_000)
      },
      async (args) => json(await controller.detectDevServer(args))
    );

    registerTool(
      server,
      audit,
      "preview.list",
      "List previews for a workspace. Pass workspaceId explicitly or attach this MCP session first.",
      { workspaceId: z.string().optional() },
      async (args) => json(await controller.listPreviews(args))
    );

    registerTool(
      server,
      audit,
      "port.status",
      "Inspect the current runtime view of a container or host port, including preview and reachability details.",
      {
        workspaceId: z.string().optional(),
        port: z.number().int().min(1).max(65535),
        timeoutMs: z.number().int().min(100).max(10_000).default(2_000)
      },
      async (args) => json(await controller.portStatus(args))
    );

    registerTool(
      server,
      audit,
      "preview.verify",
      "Verify the current host URL and reachability for a workspace preview, by previewId or container port, using live service port mappings.",
      {
        workspaceId: z.string().optional(),
        previewId: z.string().optional(),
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
        workspaceId: z.string().optional(),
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
        workspaceId: z.string().optional(),
        previewId: z.string().optional(),
        port: z.number().int().min(1).max(65535).optional(),
        approvalId: z.string().optional()
      },
      async (args) => json(await controller.closePreview(args)),
      () => "medium"
    );

  }
}
