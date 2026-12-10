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
  commandResult,
  required,
  maxBytesArg,
  maxCharsArg
} from "../toolRegistry.js";

export function registerProcessTools(
  server: McpServer,
  audit: AuditLogger,
  controller: RuntimeController,
  requireScope: (scope: RuntimeScope) => void
): void {
  const readShape = {
    workspaceId: z.string().optional(),
    processId: z.string().optional(),
    maxBytes: maxBytesArg.describe("Byte cap on the log, kept from its end. 100000 by default."),
    maxChars: maxCharsArg
  };
  type ReadArgs = z.infer<z.ZodObject<typeof readShape>> & { action: "list" | "logs" };

  const readProcesses = async (args: ReadArgs): Promise<ToolResult> => {
    requireScope("exec:long_running");
    if (args.action === "list") return json(await controller.listProcesses({ workspaceId: args.workspaceId }));
    const log = await controller.processLogs({ workspaceId: args.workspaceId, processId: required(args.processId, "processId"), maxBytes: args.maxBytes, saveTruncated: true });
    return boundedText(controller, log, { workspaceId: args.workspaceId, maxChars: args.maxChars, keep: "tail", prefix: "process-logs" });
  };

  registerTool(
    server,
    audit,
    "exec.inspect",
    "Read-only view of tracked long-running processes: list them or read a process log. Clients that auto-approve read-only tools run this without asking. Use exec_manage to run, start or stop commands.",
    { action: z.enum(["list", "logs"]).describe("Read operation to perform."), ...readShape },
    readProcesses,
    () => "safe",
    { list: [], logs: ["processId", "maxBytes", "maxChars"] }
  );

  registerTool(
    server,
    audit,
    "exec.manage",
    "Run a shell command in a workspace, or start and stop a long-running process such as a dev server. Commands run as the user in the workspace folder on their machine, or in the workspace's Docker container, within that workspace's mode, folder limits and network setting. Use run for bounded commands like tests and builds, start and stop for servers, and exec_inspect to list processes or read their logs. Every command is checked against the user's permission rules, timed and audited; a rule set to ask waits for the user's approval.",
    {
      action: z.enum(["run", "start", "stop", "cleanup"]).describe("Command/process operation to perform."),
      command: z.string().optional().describe("Shell command to run in the workspace."),
      cwd: z.string().default(".").describe("Working directory relative to the workspace root, e.g. \".\" or \"packages/app\"."),
      timeoutMs: z.number().int().min(1000).max(300_000).optional(),
      workspaceId: readShape.workspaceId,
      processId: readShape.processId,
      maxBytes: maxBytesArg,
      maxChars: maxCharsArg,
      service: z.string().optional(),
      approvalId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "run": {
          requireScope("exec:run");
          const result = await controller.exec({ workspaceId: args.workspaceId, cmd: required(args.command, "command"), cwd: args.cwd, timeoutMs: args.timeoutMs, service: args.service, approvalId: args.approvalId });
          return commandResult(controller, result, { maxChars: args.maxChars, maxBytes: args.maxBytes, workspaceId: args.workspaceId });
        }
        case "start":
          requireScope("exec:long_running");
          return json(await controller.startProcess({ workspaceId: args.workspaceId, cmd: required(args.command, "command"), cwd: args.cwd, service: args.service, approvalId: args.approvalId }));
        case "stop":
          requireScope("exec:long_running");
          return json(await controller.stopProcess({ workspaceId: args.workspaceId, processId: required(args.processId, "processId") }));
        case "cleanup":
          requireScope("exec:long_running");
          return json(await controller.cleanupProcesses({ workspaceId: args.workspaceId, processId: args.processId }));
      }
      throw new PolicyDeniedError(`Unsupported exec_manage action: ${args.action}`);
    },
    undefined,
    {
      run: ["command", "cwd", "timeoutMs", "service", "approvalId", "maxBytes", "maxChars"],
      start: ["command", "cwd", "service", "approvalId"],
      stop: ["processId"],
      cleanup: ["processId"]
    }
  );

  registerTool(
    server,
    audit,
    "service.inspect",
    "See the workspace's containers: the dev container and any sidecars its template defines, such as a database. list shows container state, logs reads a container's log, and detect_devserver finds the reachable app URL. Use service_manage to start, stop or restart them.",
    {
      action: z.enum(["list", "logs", "detect_devserver"]).describe("Read operation to perform."),
      service: z.string().default("dev").describe("Container name from list, usually dev."),
      workspaceId: z.string().optional(),
      maxBytes: maxBytesArg.describe("Byte cap on the log, kept from its end. 100000 by default."),
      maxChars: maxCharsArg,
      timeoutMs: z.number().int().min(100).max(10_000).default(2_000)
    },
    async (args) => {
      requireScope("service:read");
      switch (args.action) {
        case "list":
          return json(await controller.listServices({ workspaceId: args.workspaceId }));
        case "logs": {
          const logs = await controller.serviceLogs({ workspaceId: args.workspaceId, service: args.service });
          if (!logs) return text("No logs available for this service yet.");
          return boundedText(controller, logs, { workspaceId: args.workspaceId, maxBytes: args.maxBytes ?? 100_000, maxChars: args.maxChars, keep: "tail", prefix: "service-logs", extension: "log" });
        }
        case "detect_devserver":
          return json(await controller.detectDevServer({ workspaceId: args.workspaceId, timeoutMs: args.timeoutMs }));
      }
      throw new PolicyDeniedError(`Unsupported service_inspect action: ${String(args.action)}`);
    },
    () => "safe",
    { list: [], logs: ["service", "maxBytes", "maxChars"], detect_devserver: ["timeoutMs"] }
  );

  registerTool(
    server,
    audit,
    "service.manage",
    "Start, stop or restart the workspace's containers: the dev container and any sidecars its template defines. It does not run app processes; start a dev server or any other command with exec_manage action=start. Restart when port mappings go stale. Use service_inspect for state and logs.",
    {
      action: z.enum(["start", "stop", "restart"]).describe("Service operation to perform."),
      service: z.string().default("dev").describe("Container name from service_inspect list, usually dev."),
      workspaceId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "start":
          requireScope("service:lifecycle");
          return json(await controller.startService({ workspaceId: args.workspaceId, service: args.service }));
        case "stop":
          requireScope("service:lifecycle");
          return json(await controller.stopService({ workspaceId: args.workspaceId, service: args.service }));
        case "restart":
          requireScope("service:lifecycle");
          return json(await controller.restartService({ workspaceId: args.workspaceId, service: args.service }));
      }
      throw new PolicyDeniedError(`Unsupported service_manage action: ${String(args.action)}`);
    },
    () => "medium",
    { start: ["service"], stop: ["service"], restart: ["service"] }
  );

  registerTool(
    server,
    audit,
    "preview.inspect",
    "List and check local preview URLs for workspace services. list probes each open preview and reports reachable and checkedAt. Use port_status or verify when a dev server restarts, because host ports can change. Use preview_manage to open or close one. Pass workspaceId explicitly or attach this MCP session first.",
    {
      action: z.enum(["list", "port_status", "verify"]).describe("Read operation to perform."),
      port: z.number().int().min(1).max(65535).optional().describe("Port to check, for example 5173 for Vite."),
      previewId: z.string().optional(),
      workspaceId: z.string().optional(),
      timeoutMs: z.number().int().min(100).max(10_000).default(2_000)
    },
    async (args) => {
      requireScope("preview:read");
      switch (args.action) {
        case "list":
          return json(await controller.listPreviews({ workspaceId: args.workspaceId, probeTimeoutMs: args.timeoutMs }));
        case "port_status":
          return json(await controller.portStatus({ workspaceId: args.workspaceId, port: required(args.port, "port"), timeoutMs: args.timeoutMs }));
        case "verify":
          return json(await controller.verifyPreview({ workspaceId: args.workspaceId, port: args.port, previewId: args.previewId, timeoutMs: args.timeoutMs }));
      }
      throw new PolicyDeniedError(`Unsupported preview_inspect action: ${String(args.action)}`);
    },
    () => "safe",
    { list: ["timeoutMs"], port_status: ["port", "timeoutMs"], verify: ["port", "previewId", "timeoutMs"] }
  );

  registerTool(
    server,
    audit,
    "preview.manage",
    "Open or close a local preview URL for a workspace port. Public previews are not created by this tool; it only exposes local runtime URLs. Use preview_inspect to list and check them. Pass workspaceId explicitly or attach this MCP session first.",
    {
      action: z.enum(["open", "close"]).describe("Preview operation to perform."),
      port: z.number().int().min(1).max(65535).optional().describe("Port to open, for example 5173 for Vite."),
      previewId: z.string().optional(),
      workspaceId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "open":
          requireScope("preview:open");
          return json(await controller.openPreview({ workspaceId: args.workspaceId, port: required(args.port, "port") }));
        case "close":
          requireScope("preview:open");
          return json(await controller.closePreview({ workspaceId: args.workspaceId, previewId: args.previewId, port: args.port }));
      }
      throw new PolicyDeniedError(`Unsupported preview_manage action: ${String(args.action)}`);
    },
    () => "medium",
    { open: ["port"], close: ["previewId", "port"] }
  );
}
