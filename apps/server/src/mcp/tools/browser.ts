// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AuditLogger } from "../../audit/auditLogger.js";
import { RuntimeController } from "../../runtime/runtimeController.js";
import { loadConfig } from "../../config.js";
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
  config: ReturnType<typeof loadConfig>,
  requireScope: (scope: RuntimeScope) => void,
  toolProfile: string
): void {
  registerTool(
    server,
    audit,
    "browser.manage",
    "Inspect and interact with a runtime-managed Playwright browser for local workspace previews. Use open with a previewId, preview URL, or port, then snapshot/console/network/screenshot to verify UI state. Set saveToRepo on screenshot when the image should also be accessible through fs_manage attach. Navigation is restricted to local preview URLs; click and type mutate only the browser/app session and are audited.",
    {
      action: z.enum(["open", "navigate", "snapshot", "screenshot", "console", "network", "click", "type", "evaluate", "close"]).describe("Browser operation to perform."),
      url: z.string().url().optional().describe("Local preview URL to open or navigate to."),
      previewId: z.string().optional().describe("Preview id returned by preview.manage open/list."),
      workspaceId: z.string().optional(),
      port: z.number().int().min(1).max(65535).optional(),
      width: z.number().int().min(320).max(3840).default(1280),
      height: z.number().int().min(240).max(2160).default(800),
      timeoutMs: z.number().int().min(100).max(30_000).default(10_000),
      maxTextBytes: z.number().int().min(1_000).max(100_000).default(20_000),
      fullPage: z.boolean().default(false),
      attach: z.boolean().default(true),
      maxBytes: z.number().int().min(1).max(20_000_000).default(5_000_000),
      saveToRepo: z.boolean().default(false),
      path: z.string().optional().describe("Optional workspace-relative PNG path when saving a screenshot into the repo."),
      level: z.enum(["log", "debug", "info", "warning", "error"]).optional(),
      maxEntries: z.number().int().min(1).max(500).default(100),
      failedOnly: z.boolean().default(false),
      selector: z.string().optional(),
      text: z.string().optional(),
      expression: z.string().optional().describe("JavaScript expression to evaluate in the browser page context."),
      submit: z.boolean().default(false),
      approvalId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "open":
          requireScope("browser:interact");
          return json(await controller.browserOpen(args));
        case "navigate":
          requireScope("browser:interact");
          return json(await controller.browserNavigate({ workspaceId: args.workspaceId, url: required(args.url, "url"), timeoutMs: args.timeoutMs }));
        case "snapshot":
          requireScope("browser:read");
          return json(await controller.browserSnapshot({ workspaceId: args.workspaceId, maxTextBytes: args.maxTextBytes }));
        case "screenshot":
          requireScope("browser:read");
          return screenshotResult(await controller.browserScreenshot(args), args.attach);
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
      throw new PolicyDeniedError(`Unsupported browser.manage action: ${args.action}`);
    },
    (args) => (["open", "navigate", "click", "type", "close"].includes(args.action) ? "medium" : "safe")
  );

  if (toolProfile !== "compact") {
    registerTool(
      server,
      audit,
      "browser.open",
      "Open a headless browser session against a workspace preview or a local preview URL. Pass workspaceId explicitly or attach this MCP session first.",
      {
        url: z.string().url().optional(),
        previewId: z.string().optional(),
        port: z.number().int().min(1).max(65535).optional(),
        width: z.number().int().min(320).max(3840).default(1280),
        height: z.number().int().min(240).max(2160).default(800),
        timeoutMs: z.number().int().min(100).max(30_000).default(10_000),
        approvalId: z.string().optional()
      },
      async (args) => json(await controller.browserOpen(args)),
      () => "medium"
    );

    registerTool(
      server,
      audit,
      "browser.navigate",
      "Navigate the current browser session to another local workspace preview URL.",
      {
        url: z.string().url(),
        workspaceId: z.string().optional(),
        timeoutMs: z.number().int().min(100).max(30_000).default(10_000),
        approvalId: z.string().optional()
      },
      async (args) => json(await controller.browserNavigate(args)),
      () => "medium"
    );

    registerTool(
      server,
      audit,
      "browser.snapshot",
      "Return the current browser page URL, title, visible text, and common interactive controls.",
      {
        workspaceId: z.string().optional(),
        maxTextBytes: z.number().int().min(1_000).max(100_000).default(20_000)
      },
      async (args) => json(await controller.browserSnapshot(args))
    );

    registerTool(
      server,
      audit,
      "browser.screenshot",
      "Capture a PNG screenshot of the current browser page and optionally attach it as image content. Set saveToRepo to also copy it into the repo so fs.attach/read/stat and git tools can access it.",
      {
        workspaceId: z.string().optional(),
        fullPage: z.boolean().default(false),
        attach: z.boolean().default(true),
        maxBytes: z.number().int().min(1).max(20_000_000).default(5_000_000),
        saveToRepo: z.boolean().default(false),
        path: z.string().optional()
      },
      async (args) => screenshotResult(await controller.browserScreenshot(args), args.attach ?? true)
    );

    registerTool(
      server,
      audit,
      "browser.console",
      "Return recent browser console messages for the current browser session.",
      {
        workspaceId: z.string().optional(),
        level: z.enum(["log", "debug", "info", "warning", "error"]).optional(),
        maxEntries: z.number().int().min(1).max(500).default(100)
      },
      async (args) => json(await controller.browserConsole(args))
    );

    registerTool(
      server,
      audit,
      "browser.network",
      "Return recent browser network requests for the current browser session without request bodies.",
      {
        workspaceId: z.string().optional(),
        failedOnly: z.boolean().default(false),
        maxEntries: z.number().int().min(1).max(500).default(100)
      },
      async (args) => json(await controller.browserNetwork(args))
    );

    registerTool(
      server,
      audit,
      "browser.click",
      "Click an element in the current browser session by CSS selector or visible text.",
      {
        workspaceId: z.string().optional(),
        selector: z.string().optional(),
        text: z.string().optional(),
        timeoutMs: z.number().int().min(100).max(30_000).default(5_000),
        approvalId: z.string().optional()
      },
      async (args) => json(await controller.browserClick(args)),
      () => "medium"
    );

    registerTool(
      server,
      audit,
      "browser.type",
      "Fill an input in the current browser session by CSS selector.",
      {
        workspaceId: z.string().optional(),
        selector: z.string().min(1),
        text: z.string(),
        submit: z.boolean().default(false),
        timeoutMs: z.number().int().min(100).max(30_000).default(5_000),
        approvalId: z.string().optional()
      },
      async (args) => json(await controller.browserType(args)),
      () => "medium"
    );

    registerTool(
      server,
      audit,
      "browser.close",
      "Close the current browser session.",
      { workspaceId: z.string().optional(), approvalId: z.string().optional() },
      async (args) => json(await controller.browserClose(args)),
      () => "medium"
    );

    registerTool(
      server,
      audit,
      "browser.evaluate",
      "Evaluate a JavaScript expression in the current browser page context and return the result.",
      {
        expression: z.string().min(1).max(10_000),
        workspaceId: z.string().optional(),
        timeoutMs: z.number().int().min(100).max(30_000).default(5_000),
        approvalId: z.string().optional()
      },
      async (args) => json(await controller.browserEvaluate(args)),
      () => "medium"
    );
  }
}
