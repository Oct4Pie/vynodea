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
  boundedText,
  attachedFileResult,
  diffResult,
  required,
  requiredNumber,
  maxBytesArg,
  maxCharsArg
} from "../toolRegistry.js";

export function registerFsTools(
  server: McpServer,
  audit: AuditLogger,
  controller: RuntimeController,
  requireScope: (scope: RuntimeScope) => void
): void {
  const readShape = {
    workspaceId: z.string().optional(),
    path: z.string().optional().describe("Workspace-relative path. In an opened folder, absolute paths inside the folder or its extra folders work too. Escapes, including through symlinks, are rejected."),
    query: z.string().optional(),
    maxBytes: maxBytesArg.describe("Byte cap on the file content, read from its start. 500000 by default for read and 5000000 for attach, which fails instead of cutting."),
    startLine: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
    maxChars: maxCharsArg,
    maxEntries: z.number().int().min(1).max(1000).optional(),
    maxResults: z.number().int().min(1).max(1000).optional(),
    timeoutMs: z.number().int().min(100).max(60_000).optional(),
    includeIgnored: z.boolean().default(false),
    literal: z.boolean().default(true),
    approvalId: z.string().optional()
  };
  const readActions = ["tree", "read", "attach", "stat", "search"] as const;
  type ReadArgs = z.infer<z.ZodObject<typeof readShape>> & { action: (typeof readActions)[number] };

  const readFs = async (args: ReadArgs): Promise<ToolResult> => {
    switch (args.action) {
      case "tree": {
        requireScope("fs:read");
        const entries = await controller.tree({ workspaceId: args.workspaceId, path: args.path, maxEntries: args.maxEntries, includeIgnored: args.includeIgnored });
        return boundedText(controller, entries.join("\n"), { workspaceId: args.workspaceId, maxChars: args.maxChars, prefix: "fs-tree" });
      }
      case "read": {
        requireScope("fs:read");
        const content = await controller.readFile({ workspaceId: args.workspaceId, path: required(args.path, "path"), maxBytes: args.maxBytes, startLine: args.startLine, endLine: args.endLine, approvalId: args.approvalId });
        return boundedText(controller, content, { workspaceId: args.workspaceId, maxChars: args.maxChars, prefix: "fs-read" });
      }
      case "attach":
        requireScope("fs:read");
        return attachedFileResult(await controller.attachFile({ workspaceId: args.workspaceId, path: required(args.path, "path"), maxBytes: args.maxBytes, approvalId: args.approvalId }));
      case "stat":
        requireScope("fs:read");
        return json(await controller.statFile({ workspaceId: args.workspaceId, path: required(args.path, "path") }));
      case "search": {
        requireScope("fs:search");
        const matches = await controller.search({ workspaceId: args.workspaceId, query: required(args.query, "query"), path: args.path, maxResults: args.maxResults, timeoutMs: args.timeoutMs, includeIgnored: args.includeIgnored, literal: args.literal });
        return boundedText(controller, matches, { workspaceId: args.workspaceId, maxChars: args.maxChars, prefix: "fs-search", extension: "json" });
      }
    }
  };

  registerTool(
    server,
    audit,
    "fs.inspect",
    "Read-only file access in a workspace: tree, read, attach, stat and search. Clients that auto-approve read-only tools run this without asking. Use fs_manage to change files. Pass workspaceId or attach this MCP session first.",
    { action: z.enum(readActions).describe("Read operation to perform."), ...readShape },
    readFs,
    () => "safe",
    {
      tree: ["path", "maxEntries", "includeIgnored", "maxChars"],
      read: ["path", "maxBytes", "startLine", "endLine", "maxChars", "approvalId"],
      attach: ["path", "maxBytes", "approvalId"],
      stat: ["path"],
      search: ["query", "path", "maxResults", "timeoutMs", "includeIgnored", "literal", "maxChars"]
    }
  );

  registerTool(
    server,
    audit,
    "fs.manage",
    "Write, patch, move and delete files in a workspace. Use fs_inspect to read, search, tree, stat or attach files. Pass workspaceId explicitly or attach this MCP session first. All paths are workspace-relative and are checked against traversal and symlink escapes. Every action returns a bounded diff of that edit alone, before against after.",
    {
      action: z.enum(["write", "patch", "apply_patch", "replace_lines", "patch_regex", "insert_before", "insert_after", "move", "delete"]).describe("Filesystem operation to perform."),
      workspaceId: readShape.workspaceId,
      path: readShape.path,
      startLine: readShape.startLine,
      endLine: readShape.endLine,
      literal: readShape.literal,
      from: z.string().optional(),
      to: z.string().optional(),
      content: z.string().optional(),
      oldText: z.string().optional(),
      newText: z.string().optional(),
      pattern: z.string().optional(),
      replacement: z.string().optional(),
      flags: z.string().optional(),
      patch: z.string().optional().describe("For apply_patch: a unified diff, or a *** Begin Patch block with *** Add File, *** Update File (with @@ hunks) and *** Delete File."),
      recursive: z.boolean().default(false),
      approvalId: z.string().optional()
    },
    async (args) => {
      const diff = (operation: string, pathValue: string, value: string) => diffResult(controller, args.workspaceId, operation, pathValue, value);
      switch (args.action) {
        case "write": {
          requireScope("fs:write");
          const target = required(args.path, "path");
          return json(await diff("fs.write", target, await controller.writeFile({ approvalId: args.approvalId, workspaceId: args.workspaceId, path: target, content: args.content ?? "" })));
        }
        case "patch": {
          requireScope("fs:patch");
          const target = required(args.path, "path");
          return json(await diff("fs.patch", target, await controller.patchFile({ approvalId: args.approvalId, workspaceId: args.workspaceId, path: target, oldText: required(args.oldText, "oldText"), newText: args.newText ?? "" })));
        }
        case "apply_patch":
          requireScope("fs:patch");
          return json(await diff("fs.apply_patch", "unified diff", await controller.applyPatch({ approvalId: args.approvalId, workspaceId: args.workspaceId, patch: required(args.patch, "patch") })));
        case "replace_lines": {
          requireScope("fs:patch");
          const target = required(args.path, "path");
          return json(await diff("fs.replace_lines", target, await controller.replaceLines({ approvalId: args.approvalId, workspaceId: args.workspaceId, path: target, startLine: requiredNumber(args.startLine, "startLine"), endLine: requiredNumber(args.endLine, "endLine"), content: args.content ?? "" })));
        }
        case "patch_regex": {
          requireScope("fs:patch");
          const target = required(args.path, "path");
          return json(await diff("fs.patch_regex", target, await controller.patchRegex({ approvalId: args.approvalId, workspaceId: args.workspaceId, path: target, pattern: required(args.pattern, "pattern"), replacement: args.replacement ?? "", flags: args.flags })));
        }
        case "insert_before":
        case "insert_after": {
          requireScope("fs:patch");
          const target = required(args.path, "path");
          const position = args.action === "insert_before" ? "before" : "after";
          return json(await diff(`fs.${args.action}`, target, await controller.insertAround({ approvalId: args.approvalId, workspaceId: args.workspaceId, path: target, pattern: required(args.pattern, "pattern"), content: args.content ?? "", position, literal: args.literal })));
        }
        case "move": {
          requireScope("fs:write");
          const from = required(args.from, "from");
          const to = required(args.to, "to");
          return json(await diff("fs.move", `${from} -> ${to}`, await controller.moveFile({ approvalId: args.approvalId, workspaceId: args.workspaceId, from, to })));
        }
        case "delete": {
          requireScope("fs:delete");
          const target = required(args.path, "path");
          return json(await diff("fs.delete", target, await controller.deleteFile({ workspaceId: args.workspaceId, path: target, recursive: args.recursive, approvalId: args.approvalId })));
        }
      }
      throw new PolicyDeniedError(`Unsupported fs_manage action: ${args.action}`);
    },
    (args) => (args.action === "delete" && args.recursive ? "high" : "medium"),
    {
      write: ["path", "content", "approvalId"],
      patch: ["path", "oldText", "newText", "approvalId"],
      apply_patch: ["patch", "approvalId"],
      replace_lines: ["path", "startLine", "endLine", "content", "approvalId"],
      patch_regex: ["path", "pattern", "replacement", "flags", "approvalId"],
      insert_before: ["path", "pattern", "content", "literal", "approvalId"],
      insert_after: ["path", "pattern", "content", "literal", "approvalId"],
      move: ["from", "to", "approvalId"],
      delete: ["path", "recursive", "approvalId"]
    }
  );
}
