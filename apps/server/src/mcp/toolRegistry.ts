// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { accessSync, constants as fsConstants } from "node:fs";
import { z } from "zod";
import { MissingArgumentError, NotFoundError, PolicyDeniedError, RuntimeError, type AuditResult, type JsonObject, type JsonValue, type PermissionMode, type RiskLevel } from "@vynodea/shared";
import type { RuntimeConfig } from "../config.js";
import { AuditLogger } from "../audit/auditLogger.js";
import type { Logger } from "../logging/logger.js";
import type { RuntimeController } from "../runtime/runtimeController.js";
import { ALL_SCOPES, DEFAULT_AI_SCOPES, TOOL_SCOPES, hasScope, type RuntimeScope, type ToolName } from "../policy/scopes.js";
import { loadApprovalSettings } from "../policy/approvalSettings.js";
import { currentActor, runAsAgent } from "../runtime/actorContext.js";
import { effectiveMode, grantActive, runtimeBypassGrant } from "../policy/permissions.js";
import { describeContainerHardening } from "../runtime/providers/docker/hardening.js";
import { isDockerDaemonUnavailableMessage } from "../runtime/providers/docker/DockerProvider.js";
import { clipText, type ClippedText, type KeptEnd, type Truncation } from "../runtime/helpers/text.js";
import { createSessionRuntimeController, mcpSessionWorkspaceId, type McpSessionState } from "./sessionController.js";
import { newAgentId, type AgentIdentity } from "../runtime/managers/agentManager.js";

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
  auditResult?: AuditResult;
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
  agent: { id: string; startedAt: string };
}

const serverContexts = new WeakMap<McpServer, McpServerContext>();

export function createMcpServer(controller: RuntimeController, auth: McpAuthContext = { scopes: [...ALL_SCOPES] }, logger?: Logger, session?: McpSessionState): McpServer {
  const config = controller.config;
  const agent = { id: session?.agentId ?? newAgentId(), startedAt: new Date().toISOString() };
  if (session) session.agentId = agent.id;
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
    mcpSessionState: session,
    agent
  });
  const audit = new AuditLogger(config.auditLogPath);
  const requireScope = (scope: RuntimeScope): void => {
    if (!hasScope(auth.scopes, scope)) {
      throw new PolicyDeniedError(`Tool action requires scope: ${scope}`);
    }
  };

  if (auth.clientId) {
    const clientId = auth.clientId;
    server.server.oninitialized = () => {
      void controller.apps.seen(clientId, server.server.getClientVersion()?.name).catch((error: unknown) => logger?.warn("Could not record app", { message: String(error) }));
    };
  }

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

// The arguments each action reads. Anything else is rejected, so a misnamed or misplaced
// argument fails loudly instead of being ignored.
export type ActionFields<TSchema> = Record<string, ReadonlyArray<Extract<keyof TSchema, string>>>;

export function registerTool<TSchema extends Record<string, z.ZodTypeAny>>(
  server: McpServer,
  audit: AuditLogger,
  name: ToolName,
  description: string,
  inputSchema: TSchema,
  handler: (args: z.infer<z.ZodObject<TSchema>>) => Promise<ToolResult | RegisteredToolResult>,
  risk: (args: z.infer<z.ZodObject<TSchema>>) => RiskLevel = () => "safe",
  actionFields?: ActionFields<TSchema>
): void {
  const context = serverContexts.get(server);
  const logger = context?.logger;
  const controller = context?.runtimeController;
  const session = context?.mcpSessionState;
  const requiredScope = TOOL_SCOPES[name];
  const authContext = context?.authContext ?? { scopes: [...ALL_SCOPES] };
  const agent = context?.agent ?? { id: newAgentId(), startedAt: new Date().toISOString() };
  const identity = (): AgentIdentity => {
    const client = server.server.getClientVersion();
    return { ...agent, clientName: client?.name, clientVersion: client?.version, clientId: authContext.clientId };
  };
  const agentFields = { agentId: agent.id, clientId: authContext.clientId };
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
    async (input: unknown): Promise<ToolResult> => runAsAgent({ clientId: authContext.clientId, sessionId: session?.id ?? agent.id, agentId: agent.id }, async () => {
      const workspaceId = controller ? mcpSessionWorkspaceId(session, explicitWorkspaceId(input)) : undefined;
      await controller?.agents.touch(identity(), workspaceId);
      if (authContext.clientId) await controller?.apps.seen(authContext.clientId, identity().clientName);
      const checked = checkArguments(toolInputSchema, actionFields, input, publicName);
      if ("envelope" in checked) {
        const { envelope } = checked;
        await audit.record({ tool: publicName, args: input, workspaceId, risk: "safe", result: "error", error: String(envelope.message), ...agentFields });
        logger?.warn("MCP tool rejected arguments", { tool: name, fields: envelope.fields });
        return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(envelope, null, 2) }], structuredContent: envelope };
      }
      const { args } = checked;
      const computedRisk = risk(args);
      logger?.info("MCP tool call", { tool: name, risk: computedRisk });
      logger?.verbose("MCP tool args", { tool: name, args: withoutSecrets(args) });
      try {
        const result = await handler(args);
        const normalized = "toolResult" in result ? result : { toolResult: result, auditResult: "success" as const };
        await audit.record({
          tool: publicName,
          args,
          workspaceId,
          risk: computedRisk,
          result: normalized.auditResult ?? "success",
          error: normalized.auditError,
          ...agentFields,
          ...(await decidedBy(controller, workspaceId))
        });
        logger?.debug("MCP tool success", { tool: name, risk: computedRisk });
        const toolResult = outputSchema ? ensureStructuredContent(normalized.toolResult) : normalized.toolResult;
        if (!controller || toolResult.isError) return toolResult;
        const current = mcpSessionWorkspaceId(session, explicitWorkspaceId(input));
        await controller.agents.touch(identity(), current);
        return withNotes(toolResult, await callNotes(controller, current, agent.id, publicName, args));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const envelope = toolErrorEnvelope(error, name, args);
        await audit.record({ tool: publicName, args, workspaceId, risk: computedRisk, result: "error", error: message, ...agentFields, ...(await decidedBy(controller, workspaceId)) });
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

// Overlap warnings for this call, and the other agents active in its workspace: in full when
// the agent enters a workspace, as a short summary on later calls, and nothing when it works alone.
async function callNotes(controller: RuntimeController, workspaceId: string | undefined, agentId: string, tool: string, args: unknown): Promise<JsonObject> {
  const notes: JsonObject = {};
  const actor = currentActor();
  if (actor.kind === "agent" && actor.warnings?.length) notes.warnings = actor.warnings;
  const action = argumentValue(args, "action");
  if (!workspaceId || (tool === "workspace_inspect" && action === "agents")) return notes;
  const others = await controller.agents.active(workspaceId, agentId);
  if (!others.length) return notes;
  const entering = tool === "workspace_manage" && (action === "attach" || action === "open" || action === "create");
  notes.otherAgents = entering
    ? jsonValueFrom(others) ?? []
    : others.map((other) => ({ id: other.id, client: other.client, lastActive: other.lastActive, task: other.task?.title ?? null }));
  return notes;
}

function withNotes(result: ToolResult, notes: JsonObject): ToolResult {
  if (!Object.keys(notes).length) return result;
  const existing = result.structuredContent?.warnings;
  const merged = Array.isArray(existing) && Array.isArray(notes.warnings) ? { ...notes, warnings: [...existing, ...notes.warnings] } : notes;
  if (!result.structuredContent) return { ...result, content: [...result.content, { type: "text", text: JSON.stringify(notes, null, 2) }] };
  const structuredContent = { ...result.structuredContent, ...merged };
  const [first] = result.content;
  // json() results carry the same object as text, so rewrite it instead of adding a second block.
  if (result.content.length === 1 && first.type === "text" && isJsonObjectText(first.text)) {
    return { ...result, content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }], structuredContent };
  }
  return { ...result, content: [...result.content, { type: "text", text: JSON.stringify(notes, null, 2) }], structuredContent };
}

function isJsonObjectText(value: string): boolean {
  try {
    return jsonObjectFrom(JSON.parse(value)) !== undefined;
  } catch {
    return false;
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

function checkArguments<TSchema extends Record<string, z.ZodTypeAny>>(
  schema: z.ZodObject<TSchema>,
  actionFields: ActionFields<TSchema> | undefined,
  input: unknown,
  publicName: string
): { args: z.infer<z.ZodObject<TSchema>> } | { envelope: JsonObject } {
  const unexpected = unexpectedArgumentsEnvelope(input, schema.shape, actionFields, publicName);
  if (unexpected) return { envelope: unexpected };
  const parsed = schema.safeParse(input ?? {});
  return parsed.success ? { args: parsed.data } : { envelope: invalidArgumentsEnvelope(parsed.error, schema.shape, input, publicName) };
}

function invalidArgumentsEnvelope(error: z.ZodError, shape: Record<string, z.ZodTypeAny>, input: unknown, publicName: string): JsonObject {
  const fields = [...new Set(error.issues.map((issue) => issue.path.join(".")).filter(Boolean))];
  const messages = error.issues.map((issue) => (issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message));
  const action = argumentValue(input, "action");
  const actions = shape.action instanceof z.ZodEnum ? shape.action.options.map(String) : [];
  const actionGuess = typeof action === "string" && actions.length && !actions.includes(action) ? suggestName(action, actions) : undefined;
  if (actionGuess) messages.push(`did you mean action=${actionGuess}?`);
  return {
    toolStatus: "error",
    code: "INVALID_ARGUMENTS",
    blockedBy: "invalid_arguments",
    retryable: false,
    tool: publicName,
    message: messages.join("; "),
    fields,
    nextAction: actionGuess
      ? `call ${publicName} again with action=${actionGuess}`
      : `call ${publicName} again with ${fields.length ? fields.join(", ") : "the arguments"} fixed to match its input schema`
  };
}

function unexpectedArgumentsEnvelope<TSchema extends Record<string, z.ZodTypeAny>>(
  input: unknown,
  shape: TSchema,
  actionFields: ActionFields<TSchema> | undefined,
  publicName: string
): JsonObject | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const action = argumentValue(input, "action");
  const perAction = typeof action === "string" ? actionFields?.[action] : undefined;
  if (actionFields && !perAction) return undefined;
  const allowed = perAction ? ["action", ...("workspaceId" in shape ? ["workspaceId"] : []), ...perAction] : Object.keys(shape);
  const unexpected = Object.keys(input).filter((key) => !allowed.includes(key));
  if (!unexpected.length) return undefined;

  const scope = perAction ? `action=${String(action)}` : publicName;
  const notes = unexpected.map((key) => {
    if (key in shape) return `${key} is not used by ${scope}`;
    const guess = suggestName(key, allowed) ?? suggestName(key, Object.keys(shape));
    return guess ? `${key} is not an argument (did you mean ${guess}?)` : `${key} is not an argument`;
  });
  return {
    toolStatus: "error",
    code: "INVALID_ARGUMENTS",
    blockedBy: "invalid_arguments",
    retryable: false,
    tool: publicName,
    message: `${notes.join("; ")}. ${scope} accepts: ${allowed.join(", ")}`,
    fields: unexpected,
    allowedFields: allowed,
    nextAction: `call ${publicName} again without ${unexpected.join(", ")}, using only the arguments ${scope} accepts`
  };
}

// Names agents reach for that are too far from the real one for edit distance to catch.
const commonGuesses: Record<string, string> = { list: "tree", ls: "tree", edit: "patch", name: "service" };

function suggestName(guess: string, options: readonly string[]): string | undefined {
  const known = commonGuesses[guess];
  if (known && options.includes(known)) return known;
  const lower = guess.toLowerCase();
  const expanded = options.find((option) => abbreviates(lower, option.toLowerCase()) || abbreviates(option.toLowerCase(), lower));
  if (expanded) return expanded;
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const option of options) {
    const distance = editDistance(lower, option.toLowerCase());
    if (distance < bestDistance) {
      best = option;
      bestDistance = distance;
    }
  }
  return best && bestDistance <= Math.max(1, Math.floor(guess.length / 3)) ? best : undefined;
}

// cmd for command, maxBytes for maxOutputBytes.
function abbreviates(short: string, long: string): boolean {
  if (short.length < 3 || short.length >= long.length || short[0] !== long[0]) return false;
  let index = 0;
  for (const char of long) if (char === short[index]) index++;
  return index === short.length;
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length];
}

function argumentValue(input: unknown, key: string): unknown {
  return typeof input === "object" && input !== null ? Reflect.get(input, key) : undefined;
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
    pattern: /needs the network, which is off/,
    code: "NETWORK_POLICY_BLOCKED",
    blockedBy: "vynodea_policy",
    nextAction: "check network_inspect; ask the user before changing it with network_manage action=set_policy"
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
  if (error instanceof RuntimeError && error.code === "APP_WORKSPACE_LIMIT") {
    return {
      code: "APP_WORKSPACE_LIMIT",
      blockedBy: "vynodea_policy",
      retryable: false,
      nextAction: "use one of the workspaces the message lists; if this app needs another, ask the user to change it under Apps in the Vynodea dashboard"
    };
  }
  if (error instanceof RuntimeError && error.code === "BYPASS_USER_ONLY") {
    return {
      code: "BYPASS_USER_ONLY",
      blockedBy: "vynodea_policy",
      retryable: false,
      nextAction: "keep working in the current mode; if it needs to change, ask the user to do it"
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
      nextAction: "call approval_inspect with action=list to find the right approvalId, or retry the original call without approvalId to request a new approval"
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
      nextAction: `retry ${call} with a larger timeoutMs, or check service_inspect action=logs if a server is slow to respond`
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

const TOOL_TITLES: Record<ToolName, string> = {
  "workspace.inspect": "Inspect workspaces",
  "workspace.manage": "Manage workspaces",
  "fs.inspect": "Read files",
  "fs.manage": "Edit files",
  "git.inspect": "Read git history and changes",
  "git.manage": "Commit and change git state",
  "github.inspect": "Read GitHub repos and PR drafts",
  "github.manage": "Prepare GitHub workspaces and PR drafts",
  "exec.inspect": "List processes and read logs",
  "exec.manage": "Run commands",
  "service.inspect": "Inspect workspace containers",
  "service.manage": "Start and stop workspace containers",
  "preview.inspect": "Check previews",
  "preview.manage": "Open and close previews",
  "browser.inspect": "Read the browser page",
  "browser.manage": "Use the browser",
  "secrets.inspect": "List secret names",
  "secrets.manage": "Set and use secrets",
  "approval.inspect": "Check approvals",
  "approval.manage": "Answer an approval",
  "network.inspect": "Show network policy",
  "network.manage": "Set network policy",
  "task.inspect": "List tasks",
  "task.manage": "Manage tasks",
  "audit.list": "Read the activity log",
  "runtime.status": "Runtime status"
};

function titleForTool(name: string): string {
  return name in TOOL_TITLES ? TOOL_TITLES[name as ToolName] : name;
}

const READ_ONLY_TOOLS = new Set<string>([
  "workspace.inspect",
  "fs.inspect",
  "git.inspect",
  "exec.inspect",
  "github.inspect",
  "service.inspect",
  "preview.inspect",
  "browser.inspect",
  "secrets.inspect",
  "approval.inspect",
  "network.inspect",
  "task.inspect",
  "audit.list",
  "runtime.status"
]);

// Can lose data: overwrites or deletes files, discards git work, removes workspaces or tasks, or runs script in an app.
const DESTRUCTIVE_TOOLS = new Set<string>(["workspace.manage", "fs.manage", "git.manage", "github.manage", "task.manage", "browser.manage"]);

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
  if (name.startsWith("preview.") || name.startsWith("service.")) return previewOutput;
  if (name.startsWith("browser.")) return browserOutput;
  if (name.startsWith("task.") || name === "github.manage") return undefined;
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
  maxBytes?: number;
  maxChars?: number;
}

export const maxBytesArg = z.number().int().min(1).optional().describe("Byte cap on the returned output. Output past the cap is cut and described in truncation.");
export const maxCharsArg = z.number().int().min(1).optional().describe("Character cap on the returned output, 20000 by default. Output past the cap is cut at a line break, saved to a file and described in truncation. Command output keeps its start and end.");

const defaultMaxChars = 20_000;

// Clips text for a tool result. The full text is saved to the workspace when it was cut
// here; text that was already cut while reading carries its own truncation.
async function clipForResult(
  controller: RuntimeController,
  value: string | ClippedText,
  opts: OutputLimits & { keep?: KeptEnd; prefix: string; extension?: string; workspaceId?: string }
): Promise<ClippedText> {
  const source = typeof value === "string" ? { text: value } : value;
  const keep = source.truncation?.kept ?? opts.keep ?? "head";
  const clipped = clipText(source.text, { maxBytes: opts.maxBytes, maxChars: opts.maxChars ?? defaultMaxChars, keep });
  if (source.truncation) {
    return { text: clipped.text, truncation: { ...source.truncation, keptBytes: Buffer.byteLength(clipped.text), keptChars: clipped.text.length } };
  }
  if (!clipped.truncation) return source;
  const saved = await controller.saveToolOutput({ workspaceId: opts.workspaceId, content: source.text, prefix: opts.prefix, extension: opts.extension ?? "txt" });
  return { text: clipped.text, truncation: { ...clipped.truncation, savedTo: saved.path } };
}

function truncationNotice(truncation: Truncation): string {
  const end = truncation.kept === "head" ? "first" : truncation.kept === "tail" ? "last" : "first and last";
  const where = truncation.savedTo ? ` Full output saved to ${truncation.savedTo}` : "";
  return `[Truncated: kept the ${end} ${truncation.keptBytes} of ${truncation.originalBytes} bytes.${where}]`;
}

export async function boundedText(
  controller: RuntimeController,
  value: string | ClippedText,
  opts: OutputLimits & { keep?: KeptEnd; prefix: string; extension?: string; workspaceId?: string }
): Promise<ToolResult> {
  const clipped = await clipForResult(controller, value, opts);
  if (!clipped.truncation) return text(clipped.text);
  const notice = truncationNotice(clipped.truncation);
  return {
    content: [{ type: "text" as const, text: clipped.truncation.kept === "head" ? `${clipped.text}\n\n${notice}` : `${notice}\n\n${clipped.text}` }],
    structuredContent: { text: clipped.text, truncation: clipped.truncation }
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

export async function runtimeStatus(config: RuntimeConfig, controller?: RuntimeController): Promise<ToolResult> {
  const approvals = loadApprovalSettings(config);
  const access = await controller?.workspaceAccess().catch(() => undefined);
  const runtimeBypass = runtimeBypassGrant();
  const workspaces = (await controller?.listWorkspaces()) ?? [];
  const bypassWorkspaces = workspaces
    .filter((workspace) => grantActive(workspace.bypassGrant))
    .map((workspace) => ({ id: workspace.id, name: workspace.name, folder: workspace.repoPath, until: workspace.bypassGrant?.until ?? null }));
  const actor = currentActor();
  return json({
    agentId: actor.kind === "agent" ? actor.agentId : undefined,
    // True when any workspace, or the whole runtime, runs with no sandbox and no approval prompts.
    bypass: Boolean(runtimeBypass || bypassWorkspaces.length),
    bypassRuntime: runtimeBypass ? { since: runtimeBypass.since, until: runtimeBypass.until ?? null } : null,
    bypassWorkspaces,
    workspace: access,
    policyIntegrity: await controller?.policyIntegrity(),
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
    containerHardening: describeContainerHardening(),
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
  limits: OutputLimits & { workspaceId?: string } = {}
): Promise<RegisteredToolResult> {
  const commandStatus = value.timedOut ? "timed_out" : value.exitCode === 0 ? "succeeded" : "failed";
  const stdout = await clipForResult(controller, value.stdout, { ...limits, keep: "both", prefix: "command-stdout" });
  const stderr = await clipForResult(controller, value.stderr, { ...limits, keep: "both", prefix: "command-stderr" });
  const output = {
    commandStatus,
    ...value,
    stdout: stdout.text,
    stderr: stderr.text,
    stdoutTruncation: stdout.truncation,
    stderrTruncation: stderr.truncation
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
      auditResult: "timed_out",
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
    auditResult: ok ? "success" : "failed",
    auditError: ok ? undefined : value.stderr || `Command exited with code ${value.exitCode}`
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

export async function diffResult(controller: RuntimeController, workspaceId: string | undefined, operation: string, pathValue: string, diff: string): Promise<JsonObject> {
  const clipped = await clipForResult(controller, diff, { maxChars: 20_000, prefix: "fs-diff", extension: "diff", workspaceId });
  return {
    ok: true,
    operation,
    path: pathValue,
    diff: clipped.text,
    diffTruncation: clipped.truncation,
    warnings: diff.trim() ? [] : ["The file content did not change."]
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

// Bypass and mode are read when the entry is written, so a denial during bypass is marked too.
async function decidedBy(controller: RuntimeController | undefined, workspaceId: string | undefined): Promise<{ rule?: string; bypass?: boolean; mode?: PermissionMode | "bypass" }> {
  const actor = currentActor();
  const state = controller && workspaceId ? await controller.store.read().catch(() => undefined) : undefined;
  const workspace = state?.workspaces.find((item) => item.id === workspaceId);
  const mode = workspace ? effectiveMode(workspace) : undefined;
  const bypass = Boolean(actor.bypass || mode === "bypass" || runtimeBypassGrant());
  return { rule: actor.matchedRule || undefined, bypass: bypass || undefined, mode };
}

// Verbose logs show tool arguments, but not secret values or approval passwords.
function withoutSecrets(value: unknown, key = ""): unknown {
  if (/value|password|secret|token|key$/i.test(key) && typeof value === "string") return "[REDACTED]";
  if (Array.isArray(value)) return value.map((item) => withoutSecrets(item));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutSecrets(v, k)]));
  return value;
}
