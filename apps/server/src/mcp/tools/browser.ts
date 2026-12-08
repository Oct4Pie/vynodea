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
  screenshotResult,
  required
} from "../toolRegistry.js";

export function registerBrowserTools(
  server: McpServer,
  audit: AuditLogger,
  controller: RuntimeController,
  requireScope: (scope: RuntimeScope) => void
): void {
  registerTool(
    server,
    audit,
    "browser.manage",
    "Inspect and interact with a runtime-managed Playwright browser for local workspace previews. Use open with a previewId, preview URL, or port, then snapshot/console/network/screenshot to verify UI state. Set saveToRepo on screenshot when the image should also be accessible through fs_inspect attach. Navigation is restricted to local preview URLs; click and type mutate only the browser/app session and are audited.",
    {
      action: z.enum(["open", "navigate", "snapshot", "screenshot", "console", "network", "click", "type", "evaluate", "close"]).describe("Browser operation to perform."),
      url: z.string().url().optional().describe("Local preview URL to open or navigate to."),
      previewId: z.string().optional().describe("Preview id returned by preview_manage open or list."),
      workspaceId: z.string().optional(),
      port: z.number().int().min(1).max(65535).optional(),
      width: z.number().int().min(320).max(3840).default(1280),
      height: z.number().int().min(240).max(2160).default(800),
      timeoutMs: z.number().int().min(100).max(30_000).default(10_000),
      maxChars: z.number().int().min(1).max(100_000).default(20_000).describe("Character cap on the page text from snapshot. Cut text is described in truncation."),
      fullPage: z.boolean().default(false),
      attach: z.boolean().default(true),
      maxBytes: z.number().int().min(1).max(20_000_000).default(5_000_000).describe("Largest screenshot to return, in bytes. A bigger one fails."),
      saveToRepo: z.boolean().default(false),
      path: z.string().optional().describe("Optional workspace-relative PNG path when saving a screenshot into the repo."),
      level: z.enum(["log", "debug", "info", "warning", "error"]).optional(),
      maxEntries: z.number().int().min(1).max(500).default(100),
      failedOnly: z.boolean().default(false),
      selector: z.string().optional(),
      text: z.string().optional(),
      expression: z.string().optional().describe("JavaScript expression to evaluate in the browser page context."),
      submit: z.boolean().default(false),
    },
    async (args) => {
      switch (args.action) {
        case "open":
          requireScope("browser:interact");
          return json(await controller.browserOpen({ workspaceId: args.workspaceId, url: args.url, previewId: args.previewId, port: args.port, width: args.width, height: args.height, timeoutMs: args.timeoutMs }));
        case "navigate":
          requireScope("browser:interact");
          return json(await controller.browserNavigate({ workspaceId: args.workspaceId, url: required(args.url, "url"), timeoutMs: args.timeoutMs }));
        case "snapshot":
          requireScope("browser:read");
          return json(await controller.browserSnapshot({ workspaceId: args.workspaceId, maxChars: args.maxChars }));
        case "screenshot":
          requireScope("browser:read");
          return screenshotResult(await controller.browserScreenshot({ workspaceId: args.workspaceId, fullPage: args.fullPage, attach: args.attach, maxBytes: args.maxBytes, saveToRepo: args.saveToRepo, path: args.path }));
        case "console":
          requireScope("browser:read");
          return json(await controller.browserConsole({ workspaceId: args.workspaceId, level: args.level, maxEntries: args.maxEntries }));
        case "network":
          requireScope("browser:read");
          return json(await controller.browserNetwork({ workspaceId: args.workspaceId, failedOnly: args.failedOnly, maxEntries: args.maxEntries }));
        case "click":
          requireScope("browser:interact");
          return json(await controller.browserClick({ workspaceId: args.workspaceId, selector: args.selector, text: args.text, timeoutMs: args.timeoutMs }));
        case "type":
          requireScope("browser:interact");
          return json(await controller.browserType({ workspaceId: args.workspaceId, selector: required(args.selector, "selector"), text: args.text ?? "", submit: args.submit, timeoutMs: args.timeoutMs }));
        case "evaluate":
          requireScope("browser:interact");
          return json(await controller.browserEvaluate({ workspaceId: args.workspaceId, expression: required(args.expression, "expression"), timeoutMs: args.timeoutMs }));
        case "close":
          requireScope("browser:interact");
          return json(await controller.browserClose({ workspaceId: args.workspaceId }));
      }
      throw new PolicyDeniedError(`Unsupported browser_manage action: ${args.action}`);
    },
    (args) => (["open", "navigate", "click", "type", "close"].includes(args.action) ? "medium" : "safe"),
    {
      open: ["url", "previewId", "port", "width", "height", "timeoutMs"],
      navigate: ["url", "timeoutMs"],
      snapshot: ["maxChars"],
      screenshot: ["fullPage", "attach", "maxBytes", "saveToRepo", "path"],
      console: ["level", "maxEntries"],
      network: ["failedOnly", "maxEntries"],
      click: ["selector", "text", "timeoutMs"],
      type: ["selector", "text", "submit", "timeoutMs"],
      evaluate: ["expression", "timeoutMs"],
      close: []
    }
  );
}
