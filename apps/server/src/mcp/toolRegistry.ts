// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { accessSync, constants as fsConstants } from "node:fs";
import { z } from "zod";
import { MissingArgumentError, NotFoundError, PolicyDeniedError, RuntimeError, type JsonObject, type JsonValue, type RiskLevel } from "@vynodea/shared";
import { AuditLogger } from "../audit/auditLogger.js";
import { loadConfig } from "../config.js";
import type { Logger } from "../logging/logger.js";
import type { RuntimeController } from "../runtime/runtimeController.js";
import { ALL_SCOPES, DEFAULT_AI_SCOPES, TOOL_SCOPES, hasScope, type RuntimeScope, type ToolName } from "../policy/scopes.js";
import { loadApprovalSettings } from "../policy/approvalSettings.js";
import { runAsAgent } from "../runtime/actorContext.js";
import { describeContainerHardening } from "../runtime/providers/docker/hardening.js";
import { isDockerDaemonUnavailableMessage } from "../runtime/providers/docker/DockerProvider.js";
import { headBytes, headChars } from "../runtime/helpers/text.js";
import { createSessionRuntimeController, mcpSessionWorkspaceId, type McpSessionState } from "./sessionController.js";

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
  clientId?: string;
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
  // The SDK reports schema failures as bare text with no next step. Skip its check so
  // registerTool can validate and answer with the usual error envelope.
  Reflect.set(server, "validateToolInput", async (_tool: unknown, args: unknown) => args);
  serverContexts.set(server, {
    authContext: auth,
    logger,
    runtimeController: scopedController,
    baseRuntimeController: controller,
    mcpSessionState: session
  });
  const audit = new AuditLogger(config.auditLogPath);
  const requireScope = (scope: RuntimeScope): void => {
    if (!hasScope(auth.scopes, scope)) {
      throw new PolicyDeniedError(`Tool action requires scope: ${scope}`);
    }
  };

  registerWorkspaceTools(server, audit, scopedController, requireScope);
  registerFsTools(server, audit, scopedController, requireScope);
  registerGitTools(server, audit, scopedController, requireScope);
  registerProcessTools(server, audit, scopedController, requireScope);
  registerSecretsTools(server, audit, scopedController, requireScope);
  registerBrowserTools(server, audit, scopedController, requireScope);
  registerTaskTools(server, audit, scopedController, requireScope);
  registerApprovalTools(server, audit, scopedController, config, requireScope);

  return server;
}

export function registerTool<TSchema extends Record<string, z.ZodTypeAny>>(
  server: McpServer,
  audit: AuditLogger,
  name: ToolName,
  description: string,
  inputSchema: TSchema,
  handler: (args: z.infer<z.ZodObject<TSchema>>) => Promise<ToolResult | RegisteredToolResult>,
  risk: (args: z.infer<z.ZodObject<TSchema>>) => RiskLevel = () => "safe"
): void {
  const context = serverContexts.get(server);
  const logger = context?.logger;
  const controller = context?.runtimeController;
  const session = context?.mcpSessionState;
  const requiredScope = TOOL_SCOPES[name];
  const authContext = context?.authContext ?? { scopes: [...ALL_SCOPES] };
  const authorized = requiredScope ? hasScope(authContext.scopes, requiredScope) : false;
  const outputSchema = outputSchemaForTool(name);
  const publicName = publicToolName(name);
  const toolInputSchema: z.ZodObject<TSchema> = z.object(inputSchema);

  const registeredTool = server.registerTool<z.ZodObject<z.ZodRawShape>, z.ZodObject<TSchema>>(
    publicName,
    {
      title: titleForTool(name),
      description,
      inputSchema: toolInputSchema,
      outputSchema,
      annotations: annotationsForTool(name)
    },
    async (input: unknown): Promise<ToolResult> => runAsAgent({ clientId: authContext.clientId, sessionId: session?.id }, async () => {
      const workspaceId = controller ? mcpSessionWorkspaceId(session, explicitWorkspaceId(input)) : undefined;
      const parsed = toolInputSchema.safeParse(input ?? {});
      if (!parsed.success) {
        const envelope = invalidArgumentsEnvelope(parsed.error, publicName);
        await audit.record({ tool: publicName, args: input, workspaceId, risk: "safe", result: "error", error: String(envelope.message) });
        logger?.warn("MCP tool rejected arguments", { tool: name, fields: envelope.fields });
        return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(envelope, null, 2) }], structuredContent: envelope };
      }
      const args = parsed.data;
      const computedRisk = risk(args);
      logger?.info("MCP tool call", { tool: name, risk: computedRisk });
      logger?.verbose("MCP tool args", { tool: name, args });
      try {
        const result = await handler(args);
        const normalized = "toolResult" in result ? result : { toolResult: result, auditResult: "success" as const };
        await audit.record({
          tool: publicName,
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
        const envelope = toolErrorEnvelope(error, name, args);
        await audit.record({ tool: publicName, args, workspaceId, risk: computedRisk, result: "error", error: message });
        logger?.warn("MCP tool error", { tool: name, risk: computedRisk, message, blockedBy: envelope.blockedBy });
        return {
          isError: true,
          content: [{ type: "text" as const, text: JSON.stringify(envelope, null, 2) }],
          structuredContent: envelope
        };
      }
    })
  );
  if (!authorized) {
    logger?.debug("Disabling MCP tool for scope mismatch", { tool: name, publicTool: publicName, requiredScope, grantedScopes: authContext.scopes });
    registeredTool.disable();
  }
}

interface ErrorClassification {
  code: string;
  blockedBy: string;
  retryable: boolean;
  nextAction: string;
  missingScope?: string;
  missingArgument?: string;
}

function invalidArgumentsEnvelope(error: z.ZodError, publicName: string): JsonObject {
  const fields = [...new Set(error.issues.map((issue) => issue.path.join(".")).filter(Boolean))];
  return {
    toolStatus: "error",
    code: "INVALID_ARGUMENTS",
    blockedBy: "invalid_arguments",
    retryable: false,
    tool: publicName,
    message: error.issues.map((issue) => (issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message)).join("; "),
    fields,
    nextAction: `call ${publicName} again with ${fields.length ? fields.join(", ") : "the arguments"} fixed to match its input schema`
  };
}

function toolErrorEnvelope(error: unknown, tool: string, args: unknown = {}): JsonObject {
  const message = error instanceof Error ? error.message : String(error);
  const { code, blockedBy, retryable, nextAction, missingScope, missingArgument } = classifyToolError(error, message, tool, args);
  const envelope: JsonObject = {
    toolStatus: "error",
    code,
    blockedBy,
    retryable,
    tool: publicToolName(tool),
    message,
    nextAction
  };
  if (missingScope) envelope.missingScope = missingScope;
  if (missingArgument) envelope.missingArgument = missingArgument;
  return envelope;
}

const policyHints: Array<{ pattern: RegExp; code: string; blockedBy: string; nextAction: string }> = [
  {
    pattern: /^cwd must be relative/,
    code: "INVALID_CWD",
    blockedBy: "invalid_arguments",
    nextAction: 'call {call} again with cwd relative to the workspace root, e.g. "." or "src"'
  },
  {
    pattern: /^(Absolute paths are not allowed|Path traversal outside|Resolved path leaves the workspace|cwd must stay inside)/,
    code: "PATH_OUTSIDE_WORKSPACE",
    blockedBy: "invalid_arguments",
    nextAction: 'call {call} again with a workspace-relative path, e.g. "src/index.ts"'
  },
  {
    pattern: /^Access to \S+ is denied/,
    code: "PATH_DENIED",
    blockedBy: "vynodea_policy",
    nextAction: "this path is off limits; use git_inspect for history and secrets_manage for secrets"
  },
  {
    pattern: /^Network policy is/,
    code: "NETWORK_POLICY_BLOCKED",
    blockedBy: "vynodea_policy",
    nextAction: "check network_manage action=status; ask the user before changing it with network_manage action=set_policy"
  },
  {
    pattern: /^File is too large/,
    code: "FILE_TOO_LARGE",
    blockedBy: "invalid_arguments",
    nextAction: "read a slice with startLine and endLine, or pass a larger maxBytes"
  },
  {
    pattern: /^Binary files cannot be read/,
    code: "BINARY_FILE",
    blockedBy: "invalid_arguments",
    nextAction: "use fs_inspect action=attach for binary files"
  },
  {
    pattern: /^Folders cannot be/,
    code: "IS_DIRECTORY",
    blockedBy: "invalid_arguments",
    nextAction: "use fs_inspect action=tree to list the folder, then pass a file path"
  },
  {
    pattern: /^browser (tools are limited|URLs must)/,
    code: "BROWSER_URL_NOT_ALLOWED",
    blockedBy: "vynodea_policy",
    nextAction: "open the app with preview_manage action=open, then pass its previewId or port to browser_manage action=open"
  },
  {
    pattern: /^Approval \S+ is pending/,
    code: "APPROVAL_PENDING",
    blockedBy: "vynodea_policy",
    nextAction: "ask the user to approve it in the Vynodea dashboard, then retry the same call"
  },
  {
    pattern: /^Approval \S+ (is \w+|was granted for a different request)/,
    code: "APPROVAL_UNUSABLE",
    blockedBy: "vynodea_policy",
    nextAction: "retry {call} without approvalId to request a new approval; approvals only cover identical arguments"
  },
  {
    pattern: /are blocked by the approval policy/,
    code: "APPROVAL_POLICY_BLOCKED",
    blockedBy: "vynodea_policy",
    nextAction: "this runtime never allows this action; ask the user to do it or to change the approval policy"
  }
];

function classifyToolError(error: unknown, message: string, tool: string, args: unknown): ErrorClassification {
  const publicTool = publicToolName(tool);
  const actionValue: unknown = typeof args === "object" && args !== null ? Reflect.get(args, "action") : undefined;
  const call = typeof actionValue === "string" ? `${publicTool} with action=${actionValue}` : publicTool;

  const argument = error instanceof MissingArgumentError ? error.argument : /^(\w+) is required for this action/.exec(message)?.[1];
  if (argument && argument !== "workspaceId") {
    return {
      code: "MISSING_ARGUMENT",
      blockedBy: "invalid_arguments",
      retryable: false,
      nextAction: `call ${call} again and include ${argument}`,
      missingArgument: argument
    };
  }
  const scope = /requires scope: (\S+)/.exec(message)?.[1];
  if (scope) {
    return {
      code: "MISSING_SCOPE",
      blockedBy: "auth_scope",
      retryable: false,
      nextAction: DEFAULT_AI_SCOPES.some((item) => item === scope)
        ? `this connection was not granted ${scope}; ask the user to reconnect the MCP client and approve ${scope}`
        : `${scope} is not offered to OAuth clients; ask the user to do this step in the Vynodea dashboard or CLI`,
      missingScope: scope
    };
  }
  if (message.includes("No workspace is attached to this MCP session") || message.startsWith("workspaceId is required")) {
    return {
      code: "WORKSPACE_NOT_ATTACHED",
      blockedBy: "session_state",
      retryable: false,
      nextAction: "call workspace_manage with action=attach and a workspace id/name, or pass workspaceId explicitly"
    };
  }
  if (message.startsWith("Workspace not found")) {
    return {
      code: "WORKSPACE_NOT_FOUND",
      blockedBy: "not_found",
      retryable: false,
      nextAction: "call workspace_inspect with action=list to find a valid workspace id, then attach it or pass it as workspaceId"
    };
  }
  if (message.startsWith("No browser session is open")) {
    return {
      code: "BROWSER_SESSION_REQUIRED",
      blockedBy: "session_state",
      retryable: false,
      nextAction: "call browser_manage with action=open (and a previewId, url or port) first, then retry"
    };
  }
  if (message.startsWith("Approval not found")) {
    return {
      code: "APPROVAL_NOT_FOUND",
      blockedBy: "not_found",
      retryable: false,
      nextAction: "call approval_manage with action=list to find the right approvalId, or retry the original call without approvalId to request a new approval"
    };
  }
  if (message.includes("Approval required")) {
    const approvalId = /approvalId[=:] ?([\w-]+)/i.exec(message)?.[1];
    return {
      code: "APPROVAL_REQUIRED",
      blockedBy: "vynodea_policy",
      retryable: true,
      nextAction: approvalId
        ? `ask the user to approve ${approvalId} in the Vynodea dashboard or with \`vynodea approvals\`, then retry the same call with approvalId=${approvalId}`
        : "ask the user to approve the request in the Vynodea dashboard, then retry with the approvalId"
    };
  }
  if (isDockerDaemonUnavailableMessage(message)) {
    return {
      code: "RUNTIME_UNAVAILABLE",
      blockedBy: "runtime_os",
      retryable: true,
      nextAction: "start Docker Desktop or restore access to the Docker socket, then retry the workspace action"
    };
  }
  if (message.startsWith("Workspace is not running")) {
    return {
      code: "WORKSPACE_NOT_RUNNING",
      blockedBy: "session_state",
      retryable: false,
      nextAction: "call workspace_manage with action=start, then retry"
    };
  }
  if (/timed out|timeout \d+ ?ms exceeded/i.test(message)) {
    return {
      code: "TIMED_OUT",
      blockedBy: "timeout",
      retryable: true,
      nextAction: `retry ${call} with a larger timeoutMs, or check service_manage action=logs if a server is slow to respond`
    };
  }
  const policyHint = policyHints.find((hint) => hint.pattern.test(message));
  if (policyHint) {
    return {
      code: policyHint.code,
      blockedBy: policyHint.blockedBy,
      retryable: policyHint.code === "APPROVAL_PENDING",
      nextAction: policyHint.nextAction.replace("{call}", call)
    };
  }
  if (error instanceof PolicyDeniedError) {
    return {
      code: "POLICY_DENIED",
      blockedBy: "vynodea_policy",
      retryable: false,
      nextAction: "read the message and change the arguments; if the policy itself is in the way, ask the user"
    };
  }
  if (error instanceof NotFoundError || message.includes("ENOENT") || message.includes("no such file") || message.includes("not found")) {
    return {
      code: "NOT_FOUND",
      blockedBy: "not_found",
      retryable: false,
      nextAction: `check the id or path passed to ${call}; list what exists first, then retry with a valid one`
    };
  }
  const code = error instanceof RuntimeError ? error.code : "TOOL_ERROR";
  if (message.toLowerCase().includes("git ") || tool.startsWith("git.")) {
    return { code, blockedBy: "git", retryable: false, nextAction: "check git status and the command options, then retry" };
  }
  return { code, blockedBy: "command", retryable: false, nextAction: "diagnose files, logs, or command options and retry" };
}

function publicToolName(name: string): string {
  return name.replace(/\./g, "_");
}

function titleForTool(name: string): string {
  const parts = name.split(".");
  return parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(" ");
}

const READ_ONLY_TOOLS = new Set<string>(["workspace.inspect", "fs.inspect", "git.inspect", "exec.inspect", "github.inspect", "audit.list", "runtime.status"]);

// Can lose data: overwrites or deletes files, discards git work, removes workspaces or tasks.
const DESTRUCTIVE_TOOLS = new Set<string>(["workspace.manage", "fs.manage", "git.manage", "github.manage", "task.manage"]);

// Runs arbitrary commands, which can reach the network and change anything in the workspace.
const COMMAND_TOOLS = new Set<string>(["exec.manage", "secrets.manage"]);

function annotationsForTool(name: string): ToolAnnotations {
  const title = titleForTool(name);
  if (READ_ONLY_TOOLS.has(name)) {
    return { title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: name === "github.inspect" };
  }
  if (COMMAND_TOOLS.has(name)) {
    return { title, readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
  }
  return {
    title,
    readOnlyHint: false,
    destructiveHint: DESTRUCTIVE_TOOLS.has(name),
    idempotentHint: false,
    openWorldHint: name === "github.manage"
  };
}

function explicitWorkspaceId(args: unknown): string | undefined {
  const value: unknown = typeof args === "object" && args !== null ? Reflect.get(args, "workspaceId") : undefined;
  return typeof value === "string" ? value : undefined;
}

function outputSchemaForTool(name: string): z.ZodObject<z.ZodRawShape> | undefined {
  const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
    z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(jsonValueSchema), z.record(z.string(), jsonValueSchema)])
  );
  const outputObject = <TShape extends z.ZodRawShape>(shape: TShape) => z.object(shape).catchall(jsonValueSchema);
  const commandOutput = outputObject({
      toolStatus: z.string().optional(),
      commandStatus: z.enum(["succeeded", "failed", "timed_out"]).optional(),
      exitCode: z.number().nullable().optional(),
      stdout: z.string().optional(),
      stderr: z.string().optional()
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
      url: z.string().nullable().optional(),
      port: z.number().nullable().optional(),
      hostPort: z.number().nullable().optional(),
      reachable: z.boolean().optional(),
      httpStatus: z.number().nullable().optional(),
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

  if (name.startsWith("exec.")) return commandOutput;
  if (name.startsWith("workspace.")) return workspaceOutput;
  if (name === "preview.manage" || name === "service.manage") return previewOutput;
  if (name === "browser.manage") return browserOutput;
  if (name === "task.manage" || name === "github.manage") return undefined;
  return textOutput;
}

function ensureStructuredContent(result: ToolResult): ToolResult {
  if (result.isError) return result;
  return {
    ...result,
    // Output schemas reject undefined values, so drop them the same way JSON serialization would.
    structuredContent: result.structuredContent ? structuredFromValue(result.structuredContent) : structuredFromContent(result.content)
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

export interface OutputLimits {
  maxOutputChars?: number;
  maxBytes?: number;
}

const defaultMaxOutputChars = 120_000;

function clipOutput(value: string, limits: OutputLimits): { text: string; sizes?: JsonObject } {
  const maxChars = limits.maxOutputChars ?? defaultMaxOutputChars;
  const originalBytes = Buffer.byteLength(value);
  if (value.length <= maxChars && (limits.maxBytes === undefined || originalBytes <= limits.maxBytes)) {
    return { text: value };
  }
  let kept = headChars(value, maxChars);
  if (limits.maxBytes !== undefined) kept = headBytes(kept, limits.maxBytes);
  return {
    text: kept,
    sizes: {
      originalChars: value.length,
      keptChars: kept.length,
      originalBytes,
      keptBytes: Buffer.byteLength(kept)
    }
  };
}

export async function boundedText(
  controller: RuntimeController,
  value: string,
  opts: OutputLimits & { prefix: string; extension?: string; workspaceId?: string }
): Promise<ToolResult> {
  const clipped = clipOutput(value, opts);
  if (!clipped.sizes) return text(value);
  const saved = await controller.saveToolOutput({ workspaceId: opts.workspaceId, content: value, prefix: opts.prefix, extension: opts.extension ?? "txt" });
  const notice = `[Truncated: kept ${clipped.sizes.keptChars} of ${clipped.sizes.originalChars} characters. Full output saved to ${saved.path}]`;
  return {
    content: [{ type: "text" as const, text: `${clipped.text}\n\n${notice}` }],
    structuredContent: { text: clipped.text, truncated: true, savedTo: saved.path, ...clipped.sizes }
  };
}

export function json(value: unknown): ToolResult {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
    structuredContent: structuredFromValue(value)
  };
}

export function screenshotResult(value: JsonObject): ToolResult {
  const { data, ...metadata } = value;
  const screenshotPath = typeof value.path === "string" ? value.path : value.runtimePath;
  const content: ToolContent[] = [];
  if (typeof data === "string") {
    content.push({ type: "image", data, mimeType: "image/png" });
  }
  if (typeof value.path === "string") {
    content.push({ type: "text", text: `Screenshot saved to repo: ${value.path}` });
  } else if (!content.length) {
    content.push({ type: "text", text: `Screenshot saved to ${String(value.runtimePath)}` });
  }
  return { content, structuredContent: { ...metadata, screenshotPath: screenshotPath ?? null } };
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
  const approvals = loadApprovalSettings(config);
  return json({
    approvals: approvals.policy.enabled ? "enabled" : "disabled",
    approvalPolicy: approvals.policy,
    audit: "enabled",
    longRunningProcesses: "enabled",
    services: "enabled",
    previews: "enabled",
    browser: "enabled",
    secrets: "enabled",
    storage: "enabled",
    persistence: "sqlite",
    tmpExecution: canExecutePath("/tmp") ? "enabled" : "noexec",
    tmpExecutionHint: canExecutePath("/tmp") ? undefined : "/tmp appears to be mounted noexec. Use workspace-local scripts or direct node/corepack invocation.",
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

export async function commandResult<T extends { exitCode: number | null; timedOut?: boolean; stderr: string; stdout: string }>(
  controller: RuntimeController,
  value: T,
  limits: OutputLimits = {}
): Promise<RegisteredToolResult> {
  const commandStatus = value.timedOut ? "timed_out" : value.exitCode === 0 ? "succeeded" : "failed";
  const stdout = await boundedCommandOutput(controller, value.stdout, "stdout", limits);
  const stderr = await boundedCommandOutput(controller, value.stderr, "stderr", limits);
  const truncation: JsonObject = {};
  if (stdout.sizes) truncation.stdout = stdout.sizes;
  if (stderr.sizes) truncation.stderr = stderr.sizes;
  const output = {
    commandStatus,
    ...value,
    stdout: stdout.text,
    stderr: stderr.text,
    stdoutTruncated: stdout.truncated,
    stderrTruncated: stderr.truncated,
    stdoutSavedTo: stdout.savedTo,
    stderrSavedTo: stderr.savedTo,
    stdoutChars: value.stdout.length,
    stderrChars: value.stderr.length,
    truncation: Object.keys(truncation).length ? truncation : undefined
  };
  // A timeout means the tool could not finish the job, so it is an MCP error. A
  // non-zero exit is a normal answer (a failing test run), so it stays a result.
  if (value.timedOut) {
    const envelope = structuredFromValue({
      toolStatus: "error",
      code: "TIMED_OUT",
      blockedBy: "timeout",
      retryable: true,
      message: "Command timed out and was killed. Output so far is included.",
      nextAction: "retry with a larger timeoutMs (up to 300000), or run it with exec_manage action=start and read exec_inspect logs",
      ...output
    });
    return {
      toolResult: { isError: true, content: [{ type: "text", text: JSON.stringify(envelope, null, 2) }], structuredContent: envelope },
      auditResult: "error",
      auditError: "Command timed out"
    };
  }
  const ok = value.exitCode === 0;
  return {
    toolResult: json({
      toolStatus: "success",
      ok,
      summary: ok ? "command succeeded" : `command exited with code ${value.exitCode}`,
      failureKind: ok ? undefined : classifyCommandFailure(`${value.stderr}\n${value.stdout}`),
      ...output
    }),
    auditResult: ok ? "success" : "error",
    auditError: ok ? undefined : value.stderr || `Command exited with code ${value.exitCode}`
  };
}

async function boundedCommandOutput(
  controller: RuntimeController,
  value: string,
  streamName: "stdout" | "stderr",
  limits: OutputLimits
): Promise<{ text: string; truncated: boolean; savedTo?: string; sizes?: JsonObject }> {
  const clipped = clipOutput(value, limits);
  if (!clipped.sizes) return { text: value, truncated: false };
  const saved = await controller.saveToolOutput({ content: value, prefix: `command-${streamName}`, extension: "txt" });
  return { text: clipped.text, truncated: true, savedTo: saved.path, sizes: clipped.sizes };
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
    diff: diffTruncated ? `${headChars(trimmed, 120_000)}\n... diff truncated ...` : trimmed,
    diffTruncated,
    warnings: trimmed ? [] : ["No visible git diff was produced. The file may be ignored, unchanged, or only metadata moved."]
  };
}

export function required<T>(value: T | undefined | null, name: string): T {
  if (value === undefined || value === null || value === "") {
    throw new MissingArgumentError(name);
  }
  return value;
}

export function requiredNumber(value: number | undefined | null, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new MissingArgumentError(name);
  }
  return value;
}
