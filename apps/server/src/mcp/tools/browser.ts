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
    "browser.inspect",
    "Read the page open in the runtime's browser: snapshot for its text, screenshot for an image, console for log messages and network for requests. Open a page first with browser_manage action=open.",
    {
      action: z.enum(["snapshot", "screenshot", "console", "network"]).describe("Read operation to perform."),
      workspaceId: z.string().optional(),
      maxChars: z.number().int().min(1).max(100_000).default(20_000).describe("Character cap on the page text from snapshot. Cut text is described in truncation."),
      fullPage: z.boolean().default(false),
      attach: z.boolean().default(true),
      maxBytes: z.number().int().min(1).max(20_000_000).default(5_000_000).describe("Largest screenshot to return, in bytes. A bigger one fails."),
      level: z.enum(["log", "debug", "info", "warning", "error"]).optional(),
      maxEntries: z.number().int().min(1).max(500).default(100),
      failedOnly: z.boolean().default(false)
    },
    async (args) => {
      requireScope("browser:read");
      switch (args.action) {
        case "snapshot":
          return json(await controller.browserSnapshot({ workspaceId: args.workspaceId, maxChars: args.maxChars }));
        case "screenshot":
          return screenshotResult(await controller.browserScreenshot({ workspaceId: args.workspaceId, fullPage: args.fullPage, attach: args.attach, maxBytes: args.maxBytes, saveToRepo: false }));
        case "console":
          return json(await controller.browserConsole({ workspaceId: args.workspaceId, level: args.level, maxEntries: args.maxEntries }));
        case "network":
          return json(await controller.browserNetwork({ workspaceId: args.workspaceId, failedOnly: args.failedOnly, maxEntries: args.maxEntries }));
      }
      throw new PolicyDeniedError(`Unsupported browser_inspect action: ${String(args.action)}`);
    },
    () => "safe",
    { snapshot: ["maxChars"], screenshot: ["fullPage", "attach", "maxBytes"], console: ["level", "maxEntries"], network: ["failedOnly", "maxEntries"] }
  );

  registerTool(
    server,
    audit,
    "browser.manage",
    "Drive a runtime-managed Playwright browser for local workspace previews. Use open with a previewId, preview URL, or port, then browser_inspect to read the page. save_screenshot writes a PNG into the workspace. Navigation is restricted to local preview URLs; click, type and evaluate change only the browser/app session and are audited.",
    {
      action: z.enum(["open", "navigate", "click", "type", "evaluate", "save_screenshot", "close"]).describe("Browser operation to perform."),
      url: z.string().url().optional().describe("Local preview URL to open or navigate to."),
      previewId: z.string().optional().describe("Preview id returned by preview_manage open or list."),
      workspaceId: z.string().optional(),
      port: z.number().int().min(1).max(65535).optional(),
      width: z.number().int().min(320).max(3840).default(1280),
      height: z.number().int().min(240).max(2160).default(800),
      timeoutMs: z.number().int().min(100).max(30_000).default(10_000),
      fullPage: z.boolean().default(false),
      attach: z.boolean().default(true),
      maxBytes: z.number().int().min(1).max(20_000_000).default(5_000_000).describe("Largest screenshot to return, in bytes. A bigger one fails."),
      path: z.string().optional().describe("Workspace-relative PNG path for save_screenshot."),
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
        case "save_screenshot":
          requireScope("browser:read");
          requireScope("fs:write");
          return screenshotResult(await controller.browserScreenshot({ workspaceId: args.workspaceId, fullPage: args.fullPage, attach: args.attach, maxBytes: args.maxBytes, saveToRepo: true, path: args.path }));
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
    (args) => (args.action === "evaluate" ? "safe" : "medium"),
    {
      open: ["url", "previewId", "port", "width", "height", "timeoutMs"],
      navigate: ["url", "timeoutMs"],
      save_screenshot: ["fullPage", "attach", "maxBytes", "path"],
      click: ["selector", "text", "timeoutMs"],
      type: ["selector", "text", "submit", "timeoutMs"],
      evaluate: ["expression", "timeoutMs"],
      close: []
    }
  );
}
