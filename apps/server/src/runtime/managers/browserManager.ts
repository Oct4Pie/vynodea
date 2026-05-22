import type { RuntimeController } from "../runtimeController.js";
import { normalizeWorkspaceRelativePath, resolveWorkspacePath } from "../../policy/pathPolicy.js";

export class BrowserManager {
  constructor(private readonly controller: RuntimeController) {}

  async browserOpen(input: { url?: string; port?: number; previewId?: string; width?: number; height?: number; timeoutMs?: number; workspaceId?: string } = {}): Promise<Record<string, unknown>> {
    const workspace = await this.controller.status(input.workspaceId);
    const url = input.url ?? (input.previewId ? await this.controller.service.previewUrlById(input.previewId) : await this.controller.service.resolvePreviewUrl(input.port, input.timeoutMs, workspace.id));
    const state = await this.controller.browser.open(workspace, {
      url,
      width: input.width,
      height: input.height,
      timeoutMs: input.timeoutMs
    });
    this.controller.logger.info("Browser session opened", { workspaceId: workspace.id, url: state.url });
    return { ...state };
  }

  async browserNavigate(input: { url: string; timeoutMs?: number }): Promise<Record<string, unknown>> {
    const state = await this.controller.browser.navigate(input);
    this.controller.logger.debug("Browser session navigated", { url: state.url });
    return { ...state };
  }

  async browserSnapshot(input: { maxTextBytes?: number } = {}): Promise<Record<string, unknown>> {
    return this.controller.browser.snapshot(input);
  }

  async browserScreenshot(input: { fullPage?: boolean; attach?: boolean; maxBytes?: number; saveToRepo?: boolean; path?: string; workspaceId?: string } = {}): Promise<Record<string, unknown>> {
    const workspace = await this.controller.status(input.workspaceId);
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

  async browserConsole(input: { level?: string; maxEntries?: number } = {}): Promise<Record<string, unknown>> {
    return {
      entries: this.controller.browser.console(input)
    };
  }

  async browserNetwork(input: { failedOnly?: boolean; maxEntries?: number } = {}): Promise<Record<string, unknown>> {
    return {
      entries: this.controller.browser.network(input)
    };
  }

  async browserClick(input: { selector?: string; text?: string; timeoutMs?: number }): Promise<Record<string, unknown>> {
    return { ...(await this.controller.browser.click(input)) };
  }

  async browserType(input: { selector: string; text: string; submit?: boolean; timeoutMs?: number }): Promise<Record<string, unknown>> {
    return { ...(await this.controller.browser.type(input)) };
  }

  async browserClose(): Promise<Record<string, unknown>> {
    const result = await this.controller.browser.close();
    this.controller.logger.info("Browser session closed", result);
    return result;
  }
}
