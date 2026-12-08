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
  attachedFileResult,
  diffResult,
  required,
  requiredNumber
} from "../toolRegistry.js";

export function registerFsTools(
  server: McpServer,
  audit: AuditLogger,
  controller: RuntimeController,
  requireScope: (scope: RuntimeScope) => void,
  toolProfile: string
): void {
  const readShape = {
    workspaceId: z.string().optional(),
    path: z.string().optional().describe("Workspace-relative path. Absolute host paths and parent-directory escapes are rejected."),
    query: z.string().optional(),
    maxBytes: z.number().int().min(1).optional(),
    startLine: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
    maxOutputChars: z.number().int().min(1).optional(),
    maxEntries: z.number().int().min(1).max(1000).optional(),
    maxResults: z.number().int().min(1).max(1000).optional(),
    timeoutMs: z.number().int().min(100).max(60_000).optional(),
    includeIgnored: z.boolean().default(false),
    literal: z.boolean().default(true)
  };
  const readActions = ["tree", "read", "attach", "stat", "search"] as const;
  type ReadArgs = z.infer<z.ZodObject<typeof readShape>> & { action: (typeof readActions)[number] };

  const readFs = async (args: ReadArgs): Promise<ToolResult> => {
    switch (args.action) {
      case "tree":
        requireScope("fs:read");
        return boundedText(controller, (await controller.tree({ workspaceId: args.workspaceId, path: args.path, maxEntries: args.maxEntries, includeIgnored: args.includeIgnored })).join("\n"), { maxOutputChars: args.maxOutputChars, prefix: "fs-tree" });
      case "read":
        requireScope("fs:read");
        return boundedText(controller, await controller.readFile({ workspaceId: args.workspaceId, path: required(args.path, "path"), maxBytes: args.maxBytes, startLine: args.startLine, endLine: args.endLine }), { maxOutputChars: args.maxOutputChars, prefix: "fs-read" });
      case "attach":
        requireScope("fs:read");
        return attachedFileResult(await controller.attachFile({ workspaceId: args.workspaceId, path: required(args.path, "path"), maxBytes: args.maxBytes }));
      case "stat":
        requireScope("fs:read");
        return json(await controller.statFile({ workspaceId: args.workspaceId, path: required(args.path, "path") }));
      case "search":
        requireScope("fs:search");
        return boundedText(controller, await controller.search({ workspaceId: args.workspaceId, query: required(args.query, "query"), path: args.path, maxResults: args.maxResults, timeoutMs: args.timeoutMs, includeIgnored: args.includeIgnored, literal: args.literal }), { maxOutputChars: args.maxOutputChars, prefix: "fs-search", extension: "json" });
    }
  };

  registerTool(
    server,
    audit,
    "fs.inspect",
    "Read-only file access in a workspace: tree, read, attach, stat and search. Clients that auto-approve read-only tools run this without asking. Use fs_manage to change files. Pass workspaceId or attach this MCP session first.",
    { action: z.enum(readActions).describe("Read operation to perform."), ...readShape },
    readFs
  );

  registerTool(
    server,
    audit,
    "fs.manage",
    "Read, search, attach, and edit files in a workspace. Pass workspaceId explicitly or attach this MCP session first. All paths are workspace-relative and are checked against traversal and symlink escapes. Prefer search/tree before reading many files; write/patch/apply_patch/replace_lines/patch_regex/insert_before/insert_after/move/delete return bounded diffs when they change files.",
    {
      action: z.enum(["tree", "read", "attach", "write", "patch", "apply_patch", "replace_lines", "patch_regex", "insert_before", "insert_after", "move", "delete", "stat", "search"]).describe("Filesystem operation to perform."),
      ...readShape,
      from: z.string().optional(),
      to: z.string().optional(),
      content: z.string().optional(),
      oldText: z.string().optional(),
      newText: z.string().optional(),
      pattern: z.string().optional(),
      replacement: z.string().optional(),
      flags: z.string().optional(),
      patch: z.string().optional().describe("Unified diff patch for apply_patch."),
      recursive: z.boolean().default(false),
      approvalId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "tree":
        case "read":
        case "attach":
        case "stat":
        case "search":
          return readFs({ ...args, action: args.action });
        case "write":
          requireScope("fs:write");
          return json(diffResult("fs.write", required(args.path, "path"), await controller.writeFile({ workspaceId: args.workspaceId, path: required(args.path, "path"), content: args.content ?? "" })));
        case "patch":
          requireScope("fs:patch");
          return json(diffResult("fs.patch", required(args.path, "path"), await controller.patchFile({ workspaceId: args.workspaceId, path: required(args.path, "path"), oldText: required(args.oldText, "oldText"), newText: args.newText ?? "" })));
        case "apply_patch":
          requireScope("fs:patch");
          return json(diffResult("fs.apply_patch", "unified diff", await controller.applyPatch({ workspaceId: args.workspaceId, patch: required(args.patch, "patch") })));
        case "replace_lines":
          requireScope("fs:patch");
          return json(diffResult("fs.replace_lines", required(args.path, "path"), await controller.replaceLines({ workspaceId: args.workspaceId, path: required(args.path, "path"), startLine: requiredNumber(args.startLine, "startLine"), endLine: requiredNumber(args.endLine, "endLine"), content: args.content ?? "" })));
        case "patch_regex":
          requireScope("fs:patch");
          return json(diffResult("fs.patch_regex", required(args.path, "path"), await controller.patchRegex({ workspaceId: args.workspaceId, path: required(args.path, "path"), pattern: required(args.pattern, "pattern"), replacement: args.replacement ?? "", flags: args.flags })));
        case "insert_before":
          requireScope("fs:patch");
          return json(diffResult("fs.insert_before", required(args.path, "path"), await controller.insertAround({ workspaceId: args.workspaceId, path: required(args.path, "path"), pattern: required(args.pattern, "pattern"), content: args.content ?? "", position: "before", literal: args.literal })));
        case "insert_after":
          requireScope("fs:patch");
          return json(diffResult("fs.insert_after", required(args.path, "path"), await controller.insertAround({ workspaceId: args.workspaceId, path: required(args.path, "path"), pattern: required(args.pattern, "pattern"), content: args.content ?? "", position: "after", literal: args.literal })));
        case "move":
          requireScope("fs:write");
          return json(diffResult("fs.move", `${required(args.from, "from")} -> ${required(args.to, "to")}`, await controller.moveFile({ workspaceId: args.workspaceId, from: required(args.from, "from"), to: required(args.to, "to") })));
        case "delete":
          requireScope("fs:delete");
          return json(diffResult("fs.delete", required(args.path, "path"), await controller.deleteFile({ workspaceId: args.workspaceId, path: required(args.path, "path"), recursive: args.recursive, approvalId: args.approvalId })));
      }
      throw new PolicyDeniedError(`Unsupported fs_manage action: ${args.action}`);
    },
    (args) => (args.action === "delete" && args.recursive ? "high" : ["write", "patch", "apply_patch", "replace_lines", "patch_regex", "insert_before", "insert_after", "move", "delete"].includes(args.action) ? "medium" : "safe")
  );

  if (toolProfile !== "compact") {
    registerTool(
      server,
      audit,
      "fs.tree",
      "List files under a workspace. Pass workspaceId explicitly or attach this MCP session first. Paths are workspace-relative.",
      {
        path: z.string().optional(),
        maxEntries: z.number().int().min(1).max(1000).default(200),
        workspaceId: z.string().optional(),
        includeIgnored: z.boolean().default(false)
      },
      async (args) => text((await controller.tree(args)).join("\n"))
    );

    registerTool(
      server,
      audit,
      "fs.read",
      "Read a text file from a workspace. Pass workspaceId explicitly or attach this MCP session first. Path must be workspace-relative.",
      {
        path: z.string().min(1),
        maxBytes: z.number().int().min(1).optional(),
        startLine: z.number().int().min(1).optional(),
        endLine: z.number().int().min(1).optional(),
        maxOutputChars: z.number().int().min(1).optional(),
        workspaceId: z.string().optional()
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
        maxBytes: z.number().int().min(1).max(20_000_000).default(5_000_000),
        workspaceId: z.string().optional()
      },
      async (args) => attachedFileResult(await controller.attachFile(args))
    );

    registerTool(
      server,
      audit,
      "fs.write",
      "Atomically write a text file in a workspace and return the resulting diff. Pass workspaceId explicitly or attach this MCP session first.",
      {
        path: z.string().min(1),
        content: z.string(),
        workspaceId: z.string().optional(),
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
        workspaceId: z.string().optional(),
        approvalId: z.string().optional()
      },
      async (args) => json(diffResult("fs.patch", args.path, await controller.patchFile(args))),
      () => "medium"
    );

    registerTool(
      server,
      audit,
      "fs.apply_patch",
      "Apply a unified diff patch inside a workspace and return the resulting diff. Pass workspaceId explicitly or attach this MCP session first.",
      {
        patch: z.string().min(1),
        workspaceId: z.string().optional(),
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
        workspaceId: z.string().optional(),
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
        workspaceId: z.string().optional(),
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
        path: z.string().min(1),
        workspaceId: z.string().optional()
      },
      async (args) => json(await controller.statFile(args))
    );

    registerTool(
      server,
      audit,
      "fs.search",
      "Search text in a workspace with ripgrep. Pass workspaceId explicitly or attach this MCP session first.",
      {
        query: z.string().min(1),
        path: z.string().optional(),
        maxResults: z.number().int().min(1).max(1000).default(100),
        timeoutMs: z.number().int().min(100).max(60_000).default(10_000),
        includeIgnored: z.boolean().default(false),
        literal: z.boolean().default(true),
        maxOutputChars: z.number().int().min(1).optional(),
        workspaceId: z.string().optional()
      },
      async (args) => boundedText(controller, await controller.search(args), { maxOutputChars: args.maxOutputChars, prefix: "fs-search", extension: "json" })
    );
  }
}
