// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { accessSync, constants as fsConstants } from "node:fs";
import { z } from "zod";
import { PolicyDeniedError, type JsonObject, type JsonValue, type RiskLevel } from "@vynodea/shared";
import { AuditLogger, riskForTool } from "../audit/auditLogger.js";
import { loadConfig } from "../config.js";
import type { Logger } from "../logging/logger.js";
import type { RuntimeController } from "../runtime/runtimeController.js";
import { classifyCommandRisk } from "../policy/riskClassifier.js";
import { ALL_SCOPES, TOOL_SCOPES, hasScope, type RuntimeScope } from "../policy/scopes.js";
import { describeContainerHardening } from "../runtime/providers/docker/hardening.js";
import { isDockerDaemonUnavailableMessage } from "../runtime/providers/docker/DockerProvider.js";
import { createSessionRuntimeController, mcpSessionWorkspaceId, type McpSessionState } from "./sessionController.js";

// Import categorized tool registers
import { registerWorkspaceTools } from "./tools/workspace.js";
import { registerFsTools } from "./tools/fs.js";
import { registerGitTools } from "./tools/git.js";
import { registerProcessTools } from "./tools/process.js";
import { registerSecretsTools } from "./tools/secrets.js";
import { registerBrowserTools } from "./tools/browser.js";
import { registerTaskTools } from "./tools/task.js";
import { registerApprovalTools } from "./tools/approval.js";

export type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType?: string; text: string } }
  | { type: "resource"; resource: { uri: string; mimeType?: string; blob: string } };

export type ToolResult = {
  content: ToolContent[];
  structuredContent?: JsonObject;
  isError?: boolean;
};

export type RegisteredToolResult = {
  toolResult: ToolResult;
  auditResult?: "success" | "error" | "denied";
  auditError?: string;
};

export interface McpAuthContext {
  scopes: string[];
}

interface McpServerContext {
  authContext: McpAuthContext;
  logger?: Logger;
  runtimeController?: RuntimeController;
  baseRuntimeController?: RuntimeController;
  mcpSessionState?: McpSessionState;
}

const serverContexts = new WeakMap<McpServer, McpServerContext>();

export function createMcpServer(controller: RuntimeController, auth: McpAuthContext = { scopes: [...ALL_SCOPES] }, logger?: Logger, session?: McpSessionState): McpServer {
  const config = loadConfig();
  const scopedController = session ? createSessionRuntimeController(controller, session) : controller;
  const server = new McpServer({
    name: "vynodea",
    version: JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../package.json"), "utf8")).version
  });
  serverContexts.set(server, {
    authContext: auth,
    logger,
    runtimeController: scopedController,
    baseRuntimeController: controller,
    mcpSessionState: session
  });
  const audit = new AuditLogger(config.auditLogPath);
  const toolProfile = (process.env.VYNODEA_TOOL_PROFILE ?? "compact").toLowerCase();
  const requireScope = (scope: RuntimeScope): void => {
    if (!hasScope(auth.scopes, scope)) {
      throw new PolicyDeniedError(`Tool action requires scope: ${scope}`);
    }
  };

  registerWorkspaceTools(server, audit, scopedController, config, requireScope, toolProfile);
  registerFsTools(server, audit, scopedController, config, requireScope, toolProfile);
  registerGitTools(server, audit, scopedController, config, requireScope, toolProfile);
  registerProcessTools(server, audit, scopedController, config, requireScope, toolProfile);
  registerSecretsTools(server, audit, scopedController, config, requireScope, toolProfile);
  registerBrowserTools(server, audit, scopedController, config, requireScope, toolProfile);
  registerTaskTools(server, audit, scopedController, config, requireScope, toolProfile);
  registerApprovalTools(server, audit, scopedController, config, requireScope, toolProfile);

  return server;
}

export function registerTool<TSchema extends Record<string, z.ZodTypeAny>>(
  server: McpServer,
  audit: AuditLogger,
  name: string,
  description: string,
  inputSchema: TSchema,
  handler: (args: z.infer<z.ZodObject<TSchema>>) => Promise<ToolResult | RegisteredToolResult>,
  risk: (args: z.infer<z.ZodObject<TSchema>>) => RiskLevel = () => riskForTool(name)
): void {
  const context = serverContexts.get(server);
  const logger = context?.logger;
  const controller = context?.runtimeController;
  const baseController = context?.baseRuntimeController ?? controller;
  const session = context?.mcpSessionState;
  const requiredScope = TOOL_SCOPES[name];
  const authContext = context?.authContext ?? { scopes: [...ALL_SCOPES] };
  const authorized = requiredScope ? hasScope(authContext.scopes, requiredScope) : false;
  const outputSchema = outputSchemaForTool(name);
  const publicName = publicToolName(name);
  const toolInputSchema = z.object(inputSchema);

  const registeredTool = server.registerTool(
    publicName,
    {
      title: titleForTool(name),
      description,
      inputSchema: toolInputSchema,
      outputSchema,
      annotations: annotationsForTool(name)
    },
    async (args): Promise<ToolResult> => {
      const computedRisk = risk(args);
      logger?.info("MCP tool call", { tool: name, risk: computedRisk });
      logger?.verbose("MCP tool args", { tool: name, args });
      const workspaceId = controller ? await mcpSessionWorkspaceId(baseController ?? controller, session, typeof args?.workspaceId === "string" ? args.workspaceId : undefined) : undefined;
      try {
        if (controller && !controllerHandlesApproval(name, args) && !name.startsWith("approval.") && name !== "approval.manage") {
          await controller.requireApprovalForRisk({
            approvalId: typeof args?.approvalId === "string" ? args.approvalId : undefined,
            action: name,
            risk: computedRisk,
            workspaceId,
            request: args
          });
        }
        const result = await handler(args);
        const normalized = "toolResult" in result ? result : { toolResult: result, auditResult: "success" as const };
        await audit.record({
          tool: name,
          args,
          workspaceId,
          risk: computedRisk,
          result: normalized.auditResult ?? "success",
          error: normalized.auditError
        });
        logger?.debug("MCP tool success", { tool: name, risk: computedRisk });
        return outputSchema ? ensureStructuredContent(normalized.toolResult) : normalized.toolResult;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const envelope = toolErrorEnvelope(error, name);
        await audit.record({ tool: name, args, workspaceId, risk: computedRisk, result: "error", error: message });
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

function toolErrorEnvelope(error: unknown, tool: string): JsonObject {
  const message = error instanceof Error ? error.message : String(error);
  const blockedBy =
    message.includes("Approval required") || message.includes("Approval ") ? "vynodea_policy" :
    message.includes("No workspace is attached to this MCP session") ? "session_state" :
    isDockerDaemonUnavailableMessage(message) ? "runtime_os" :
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
    message,
    nextAction: nextActionForError(message, blockedBy)
  };
}

function nextActionForError(message: string, blockedBy: string): string {
  if (blockedBy === "session_state") {
    return "call workspace_manage with action=attach and a workspace id/name, or pass workspaceId explicitly";
  }
  if (blockedBy === "vynodea_policy") {
    if (message.includes("Approval required")) {
      const match = message.match(/approvalId: ([a-z0-9-]+)/i);
      return match ? `request approval or retry command with approvalId: ${match[1]}` : "request approval using approval_request";
    }
    return "check policy limits or request admin policy exception";
  }
  if (isDockerDaemonUnavailableMessage(message)) {
    return "start Docker Desktop or restore access to the Docker socket, then retry the workspace action";
  }
  return "diagnose files, logs, or command options and retry";
}

function controllerHandlesApproval(name: string, args: unknown): boolean {
  if (!isJsonObject(args)) return false;
  const action = typeof args.action === "string" ? args.action : undefined;
  if (name === "workspace.manage" && action && ["delete", "restore"].includes(action)) return true;
  if (name === "workspace.delete" || name === "workspace.restore") return true;
  if (name === "git.restore" || (name === "git.manage" && action === "restore")) return true;
  if (name === "network.set_policy" || (name === "network.manage" && action === "set_policy")) return true;
  if (name === "fs.delete" && args.recursive === true) return true;
  if (name === "fs.manage" && action === "delete" && args.recursive === true) return true;
  return false;
}

function publicToolName(name: string): string {
  return name.replace(/\./g, "_");
}

function titleForTool(name: string): string {
  const parts = name.split(".");
  return parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(" ");
}

function annotationsForTool(name: string): ToolAnnotations {
  const title = titleForTool(name);
  const readOnlyTools = new Set([
    "workspace.list",
    "workspace.attached",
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
    return { title, readOnlyHint: false, destructiveHint: ["fs.write", "fs.move", "fs.patch", "fs.delete"].includes(name), idempotentHint: false, openWorldHint: false };
  }

  if (name.startsWith("workspace.")) {
    return { title, readOnlyHint: false, destructiveHint: ["workspace.delete", "workspace.restore"].includes(name), idempotentHint: false, openWorldHint: false };
  }

  if (name.startsWith("git.")) {
    return { title, readOnlyHint: false, destructiveHint: name === "git.restore", idempotentHint: false, openWorldHint: false };
  }

  if (name.startsWith("fs.delete") || name.startsWith("workspace.delete") || name.startsWith("workspace.restore") || name.startsWith("git.restore")) {
    return { title, readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
  }

  if (name === "exec.manage" || name.startsWith("exec.")) {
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

function outputSchemaForTool(name: string): z.ZodObject<z.ZodRawShape> | undefined {
  const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
    z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(jsonValueSchema), z.record(jsonValueSchema)])
  );
  const outputObject = <TShape extends z.ZodRawShape>(shape: TShape) => z.object(shape).catchall(jsonValueSchema);
  const commandOutput = outputObject({
      toolStatus: z.string().optional(),
      commandStatus: z.enum(["succeeded", "failed"]).optional(),
      exitCode: z.number().nullable().optional(),
      stdout: z.string().optional(),
      stderr: z.string().optional()
    });
  const mutationOutput = outputObject({
      ok: z.boolean().optional(),
      operation: z.string().optional(),
      path: z.string().optional(),
      diff: z.string().optional(),
      diffTruncated: z.boolean().optional(),
      warnings: z.array(z.string()).optional()
    });
  const textOutput = outputObject({
      text: z.string().optional(),
      result: jsonValueSchema.optional()
    });
  const workspaceOutput = outputObject({
      id: z.string().optional(),
      name: z.string().optional(),
      status: z.string().optional(),
      result: jsonValueSchema.optional()
    });
  const previewOutput = outputObject({
      url: z.string().optional(),
      port: z.number().optional(),
      hostPort: z.number().optional(),
      reachable: z.boolean().optional(),
      httpStatus: z.number().optional(),
      result: jsonValueSchema.optional()
    });
  const browserOutput = outputObject({
      url: z.string().optional(),
      title: z.string().optional(),
      text: z.string().optional(),
      path: z.string().optional(),
      mimeType: z.string().optional(),
      contentTypes: z.array(z.string()).optional(),
      result: jsonValueSchema.optional()
    });

  if (name === "exec.manage" || name.startsWith("exec.") || name === "secrets.use") return commandOutput;
  if (name.startsWith("fs.write") || name.startsWith("fs.patch") || name.startsWith("fs.move") || name.startsWith("fs.delete") || name === "git.restore") return mutationOutput;
  if (name === "workspace.manage" || name.startsWith("workspace.") || name === "template.list") return workspaceOutput;
  if (name === "preview.manage" || name.startsWith("preview.") || name === "port.status" || name === "service.manage" || name.startsWith("service.") || name === "devserver.detect") return previewOutput;
  if (name === "browser.manage" || name.startsWith("browser.") || name === "fs.attach") return browserOutput;
  if (name === "fs.manage" || name.startsWith("fs.") || name === "git.manage" || name.startsWith("git.") || name === "approval.manage" || name.startsWith("approval.") || name === "network.manage" || name.startsWith("network.") || name === "secrets.manage" || name.startsWith("secrets.") || name === "audit.list" || name === "runtime.status") return textOutput;
  return undefined;
}

function ensureStructuredContent(result: ToolResult): ToolResult {
  if (result.structuredContent || result.isError) return result;
  return {
    ...result,
    structuredContent: structuredFromContent(result.content)
  };
}

function structuredFromContent(content: ToolContent[]): JsonObject {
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

function structuredFromValue(value: unknown): JsonObject {
  const object = jsonObjectFrom(value);
  if (object) return object;
  return { result: jsonValueFrom(value) ?? String(value) };
}

function tryParseJsonObject(value: string): JsonObject | undefined {
  try {
    return structuredFromValue(JSON.parse(value));
  } catch {
    return undefined;
  }
}

export function text(value: string): ToolResult {
  return {
    content: [{ type: "text" as const, text: value }]
  };
}

export async function boundedText(
  controller: RuntimeController,
  value: string,
  opts: { maxOutputChars?: number; prefix: string; extension?: string }
): Promise<ToolResult> {
  const max = opts.maxOutputChars ?? 120_000;
  if (value.length <= max) return text(value);
  const saved = await controller.saveToolOutput({ content: value, prefix: opts.prefix, extension: opts.extension ?? "txt" });
  const truncatedText = `${value.slice(0, max)}\n\n[Warning: Output truncated to ${max} characters. Full output saved to ${saved.path}]`;
  return {
    content: [{ type: "text" as const, text: truncatedText }],
    structuredContent: { text: value, truncated: true, savedTo: saved.path }
  };
}

export function json(value: unknown): ToolResult {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
    structuredContent: structuredFromValue(value)
  };
}

export function screenshotResult(value: JsonObject, attach: boolean): ToolResult {
  const metadata = { url: value.url, title: value.title, screenshotPath: value.screenshotPath };
  const content: ToolContent[] = [];
  if (attach && typeof value.screenshotBase64 === "string") {
    content.push({ type: "image", data: value.screenshotBase64, mimeType: "image/png" });
  } else if (typeof value.screenshotPath === "string") {
    content.push({ type: "text", text: `Screenshot saved to repo: ${value.screenshotPath}` });
  }
  return { content, structuredContent: metadata };
}

export function attachedFileResult(value: JsonObject): ToolResult {
  const { path: relativePath, data, text: fileText, mimeType, ...metadata } = value;
  const uri = `workspace://${relativePath}`;
  const content: ToolContent[] = [];
  const mime = typeof mimeType === "string" ? mimeType : undefined;
  switch (mimeType) {
    case "image/png":
    case "image/jpeg":
    case "image/webp":
    case "image/gif":
      if (typeof data === "string") content.push({ type: "image", data, mimeType: mime ?? "image/png" });
      break;
    case "audio/mpeg":
    case "audio/wav":
    case "audio/ogg":
      if (typeof data === "string") content.push({ type: "audio", data, mimeType: mime ?? "audio/mpeg" });
      break;
    default:
      if (typeof fileText === "string") {
        content.push({ type: "resource", resource: { uri, mimeType: mime, text: fileText } });
      } else if (typeof data === "string") {
        content.push({ type: "resource", resource: { uri, mimeType: mime, blob: data } });
      }
      break;
  }
  return { content, structuredContent: { ...metadata, contentTypes: content.map((item) => item.type) } };
}

function isJsonObject(value: unknown): value is JsonObject {
  return jsonObjectFrom(value) !== undefined;
}

function jsonValueFrom(value: unknown): JsonValue | undefined {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    const items = value.map(jsonValueFrom).filter((item) => item !== undefined);
    return items;
  }
  return jsonObjectFrom(value);
}

function jsonObjectFrom(value: unknown): JsonObject | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const entries: Array<[string, JsonValue]> = [];
  for (const [key, item] of Object.entries(value)) {
    const jsonValue = jsonValueFrom(item);
    if (jsonValue !== undefined) entries.push([key, jsonValue]);
  }
  return Object.fromEntries(entries);
}

export function runtimeStatus(config: ReturnType<typeof loadConfig>): ToolResult {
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

export async function commandResult<T extends { exitCode: number; stderr: string; stdout: string }>(controller: RuntimeController, value: T, maxOutputChars?: number): Promise<RegisteredToolResult> {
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

export function diffResult(operation: string, pathValue: string, diff: string): JsonObject {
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

export function required<T>(value: T | undefined | null, name: string): T {
  if (value === undefined || value === null || value === "") {
    throw new PolicyDeniedError(`${name} is required for this action.`);
  }
  return value;
}

export function requiredNumber(value: number | undefined | null, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new PolicyDeniedError(`${name} is required for this action.`);
  }
  return value;
}
