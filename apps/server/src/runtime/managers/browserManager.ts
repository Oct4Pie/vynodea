// SPDX-License-Identifier: Apache-2.0
import type { RuntimeController } from "../runtimeController.js";
import { normalizeWorkspaceRelativePath } from "../../policy/pathPolicy.js";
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
    const state = await this.controller.browser.navigate({ ...input, workspaceId: requireWorkspaceId(input.workspaceId) });
    this.controller.logger.debug("Browser session navigated", { url: state.url });
    return { ...state };
  }

  async browserSnapshot(input: { maxChars?: number; workspaceId?: string } = {}): Promise<JsonObject> {
    return this.controller.browser.snapshot({ ...input, workspaceId: requireWorkspaceId(input.workspaceId) });
  }

  async browserScreenshot(input: { fullPage?: boolean; attach?: boolean; maxBytes?: number; saveToRepo?: boolean; path?: string; workspaceId?: string } = {}): Promise<JsonObject> {
    const workspace = await this.controller.status(requireWorkspaceId(input.workspaceId));
    const repoRelativePath = input.saveToRepo ? normalizeWorkspaceRelativePath(input.path ?? `artifacts/browser/screenshot-${Date.now()}.png`) : undefined;
    // Saving is a write, so it follows the same mode and rules as fs_manage.
    const target = repoRelativePath ? await this.controller.permissions.resolvePath(workspace, repoRelativePath, "write") : undefined;
    if (target?.match?.effect === "ask") throw new PolicyDeniedError(`Writing ${repoRelativePath} needs approval. Save the screenshot to another path.`);
    const repoPath = target?.path;
    return this.controller.browser.screenshot(workspace, {
      fullPage: input.fullPage,
      includeData: input.attach ?? true,
      maxBytes: input.maxBytes,
      repoPath,
      repoRelativePath
    });
  }

  async browserConsole(input: { level?: string; maxEntries?: number; workspaceId?: string } = {}): Promise<JsonObject> {
    return {
      entries: this.controller.browser.console({ ...input, workspaceId: requireWorkspaceId(input.workspaceId) })
    };
  }

  async browserNetwork(input: { failedOnly?: boolean; maxEntries?: number; workspaceId?: string } = {}): Promise<JsonObject> {
    return {
      entries: this.controller.browser.network({ ...input, workspaceId: requireWorkspaceId(input.workspaceId) })
    };
  }

  async browserClick(input: { selector?: string; text?: string; timeoutMs?: number; workspaceId?: string }): Promise<JsonObject> {
    return { ...(await this.controller.browser.click({ ...input, workspaceId: requireWorkspaceId(input.workspaceId) })) };
  }

  async browserType(input: { selector: string; text: string; submit?: boolean; timeoutMs?: number; workspaceId?: string }): Promise<JsonObject> {
    return { ...(await this.controller.browser.type({ ...input, workspaceId: requireWorkspaceId(input.workspaceId) })) };
  }

  async browserClose(input: { workspaceId?: string } = {}): Promise<JsonObject> {
    const workspaceId = requireWorkspaceId(input.workspaceId);
    const result = await this.controller.browser.close(workspaceId);
    this.controller.logger.info("Browser session closed", { workspaceId, ...result });
    return result;
  }

  async browserEvaluate(input: { expression: string; timeoutMs?: number; workspaceId?: string }): Promise<JsonObject> {
    return this.controller.browser.evaluate({ ...input, workspaceId: requireWorkspaceId(input.workspaceId) });
  }
}

function requireWorkspaceId(workspaceId?: string): string {
  if (!workspaceId) throw new PolicyDeniedError("workspaceId is required.");
  return workspaceId;
}
