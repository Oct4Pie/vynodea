// SPDX-License-Identifier: Apache-2.0
import type { RuntimeController } from "../runtimeController.js";
import { normalizeWorkspaceRelativePath, resolveWorkspacePath } from "../../policy/pathPolicy.js";
import { PolicyDeniedError, type JsonObject } from "@vynodea/shared";

export class BrowserManager {
  constructor(private readonly controller: RuntimeController) {}

  async browserOpen(input: { url?: string; port?: number; previewId?: string; width?: number; height?: number; timeoutMs?: number; workspaceId?: string } = {}): Promise<JsonObject> {
    const workspace = await this.controller.status(input.workspaceId);
    const url = input.url ?? (input.previewId ? await this.controller.service.previewUrlById(input.previewId, workspace.id) : await this.controller.service.resolvePreviewUrl(input.port, input.timeoutMs, workspace.id));
    const previews = await this.controller.service.listPreviews({ workspaceId: workspace.id });
    const allowedOrigins = previews.flatMap((preview) => (typeof preview.url === "string" && preview.url ? [preview.url] : []));
    if (!input.url) allowedOrigins.push(url);
    const state = await this.controller.browser.open(workspace, {
      url,
      allowedOrigins,
      width: input.width,
      height: input.height,
      timeoutMs: input.timeoutMs
    });
    this.controller.logger.info("Browser session opened", { workspaceId: workspace.id, url: state.url });
    return { ...state };
  }

  async browserNavigate(input: { url: string; timeoutMs?: number; workspaceId?: string }): Promise<JsonObject> {
    this.assertBrowserWorkspace(input.workspaceId);
    const state = await this.controller.browser.navigate(input);
    this.controller.logger.debug("Browser session navigated", { url: state.url });
    return { ...state };
  }

  async browserSnapshot(input: { maxTextBytes?: number; workspaceId?: string } = {}): Promise<JsonObject> {
    this.assertBrowserWorkspace(input.workspaceId);
    return this.controller.browser.snapshot(input);
  }

  async browserScreenshot(input: { fullPage?: boolean; attach?: boolean; maxBytes?: number; saveToRepo?: boolean; path?: string; workspaceId?: string } = {}): Promise<JsonObject> {
    const workspace = await this.controller.status(input.workspaceId);
    this.assertBrowserWorkspace(workspace.id);
    const repoRelativePath = input.saveToRepo ? normalizeWorkspaceRelativePath(input.path ?? `artifacts/browser/screenshot-${Date.now()}.png`) : undefined;
    const repoPath = repoRelativePath ? await resolveWorkspacePath(workspace.repoPath, repoRelativePath) : undefined;
    return this.controller.browser.screenshot(workspace, {
      fullPage: input.fullPage,
      includeData: input.attach ?? true,
      maxBytes: input.maxBytes,
      repoPath,
      repoRelativePath
    });
  }

  async browserConsole(input: { level?: string; maxEntries?: number; workspaceId?: string } = {}): Promise<JsonObject> {
    this.assertBrowserWorkspace(input.workspaceId);
    return {
      entries: this.controller.browser.console(input)
    };
  }

  async browserNetwork(input: { failedOnly?: boolean; maxEntries?: number; workspaceId?: string } = {}): Promise<JsonObject> {
    this.assertBrowserWorkspace(input.workspaceId);
    return {
      entries: this.controller.browser.network(input)
    };
  }

  async browserClick(input: { selector?: string; text?: string; timeoutMs?: number; workspaceId?: string }): Promise<JsonObject> {
    this.assertBrowserWorkspace(input.workspaceId);
    return { ...(await this.controller.browser.click(input)) };
  }

  async browserType(input: { selector: string; text: string; submit?: boolean; timeoutMs?: number; workspaceId?: string }): Promise<JsonObject> {
    this.assertBrowserWorkspace(input.workspaceId);
    return { ...(await this.controller.browser.type(input)) };
  }

  async browserClose(input: { workspaceId?: string } = {}): Promise<JsonObject> {
    this.assertBrowserWorkspace(input.workspaceId);
    const result = await this.controller.browser.close();
    this.controller.logger.info("Browser session closed", result);
    return result;
  }

  async browserEvaluate(input: { expression: string; timeoutMs?: number; workspaceId?: string }): Promise<JsonObject> {
    this.assertBrowserWorkspace(input.workspaceId);
    return this.controller.browser.evaluate(input);
  }

  private assertBrowserWorkspace(workspaceId?: string): void {
    if (!workspaceId) {
      throw new PolicyDeniedError("workspaceId is required.");
    }
    const browserWorkspaceId = this.controller.browser.workspaceIdForOpenPage();
    if (!browserWorkspaceId) {
      throw new PolicyDeniedError("No browser session is open. Call browser_manage with action=open first.");
    }
    if (browserWorkspaceId !== workspaceId) {
      throw new PolicyDeniedError("Browser session belongs to a different workspace. Open a browser session for this workspace first.");
    }
  }
}
