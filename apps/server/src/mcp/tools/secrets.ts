// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AuditLogger } from "../../audit/auditLogger.js";
import { RuntimeController } from "../../runtime/runtimeController.js";
import { RuntimeScope } from "../../policy/scopes.js";
import { PolicyDeniedError } from "@vynodea/shared";
import {
  registerTool,
  json,
  commandResult,
  required,
  maxBytesArg,
  maxCharsArg
} from "../toolRegistry.js";

export function registerSecretsTools(
  server: McpServer,
  audit: AuditLogger,
  controller: RuntimeController,
  requireScope: (scope: RuntimeScope) => void
): void {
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
      command: z.string().optional().describe("Shell command to run with the secret in its environment."),
      cwd: z.string().optional(),
      service: z.string().optional(),
      timeoutMs: z.number().int().min(1).max(3_600_000).optional(),
      maxBytes: maxBytesArg,
      maxChars: maxCharsArg,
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
          return commandResult(controller, await controller.useSecret({ workspaceId: args.workspaceId, name: required(args.name, "name"), envName: args.envName, cmd: required(args.command, "command"), cwd: args.cwd, timeoutMs: args.timeoutMs, service: args.service, approvalId: args.approvalId }), { maxChars: args.maxChars, maxBytes: args.maxBytes, workspaceId: args.workspaceId });
      }
      throw new PolicyDeniedError(`Unsupported secrets_manage action: ${args.action}`);
    },
    (args) => (args.action === "set" || args.action === "delete" ? "high" : args.action === "use" ? "medium" : "safe"),
    {
      list: [],
      set: ["name", "value", "approvalId"],
      delete: ["name", "approvalId"],
      use: ["name", "envName", "command", "cwd", "service", "timeoutMs", "maxBytes", "maxChars", "approvalId"]
    }
  );
}
