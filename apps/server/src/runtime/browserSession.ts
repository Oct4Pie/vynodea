// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import type { Browser, BrowserContext, ConsoleMessage, Page, Request } from "playwright";
import type { JsonObject, JsonValue, Workspace } from "@vynodea/shared";
import { PolicyDeniedError } from "@vynodea/shared";

export interface BrowserOpenInput {
  url: string;
  allowedOrigins: string[];
  width?: number;
  height?: number;
  timeoutMs?: number;
}

export interface BrowserClickInput {
  selector?: string;
  text?: string;
  timeoutMs?: number;
}

export interface BrowserTypeInput {
  selector: string;
  text: string;
  submit?: boolean;
  timeoutMs?: number;
}

export interface BrowserSessionState {
  workspaceId: string;
  url: string;
  title: string;
  viewport: { width: number; height: number } | null;
}

export class BrowserSessionManager {
  private browser?: Browser;
  private context?: BrowserContext;
  private page?: Page;
  private workspaceId?: string;
  private allowedOrigins = new Set<string>();
  private consoleMessages: BrowserConsoleEntry[] = [];
  private networkEntries = new Map<string, BrowserNetworkEntry>();

  async open(workspace: Workspace, input: BrowserOpenInput): Promise<BrowserSessionState> {
    const allowedOrigins = new Set(input.allowedOrigins.map((item) => new URL(item).origin));
    assertLocalBrowserUrl(input.url, allowedOrigins);
    const { chromium } = await import("playwright");
    await this.close();

    try {
      this.browser = await chromium.launch({ headless: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("Executable doesn't exist") || message.includes("playwright install")) {
        throw new PolicyDeniedError("Playwright Chromium is not installed. Run: pnpm --filter @vynodea/server exec playwright install chromium");
      }
      throw error;
    }
    this.context = await this.browser.newContext({
      viewport: {
        width: input.width ?? 1280,
        height: input.height ?? 800
      }
    });
    await this.context.route("**/*", (route) => {
      const target = new URL(route.request().url());
      if (isLoopbackHostname(target.hostname) && !allowedOrigins.has(target.origin)) return route.abort("blockedbyclient");
      return route.continue();
    });
    this.page = await this.context.newPage();
    this.workspaceId = workspace.id;
    this.allowedOrigins = allowedOrigins;
    this.consoleMessages = [];
    this.networkEntries.clear();
    this.attachPageListeners(this.page);

    await this.page.goto(input.url, {
      waitUntil: "domcontentloaded",
      timeout: input.timeoutMs ?? 10_000
    });
    return this.state();
  }

  workspaceIdForOpenPage(): string | undefined {
    return this.workspaceId;
  }

  async navigate(input: { url: string; timeoutMs?: number }): Promise<BrowserSessionState> {
    assertLocalBrowserUrl(input.url, this.allowedOrigins);
    const page = this.requirePage();
    await page.goto(input.url, {
      waitUntil: "domcontentloaded",
      timeout: input.timeoutMs ?? 10_000
    });
    return this.state();
  }

  async state(): Promise<BrowserSessionState> {
    const page = this.requirePage();
    return {
      workspaceId: this.workspaceId ?? "",
      url: page.url(),
      title: await page.title().catch(() => ""),
      viewport: page.viewportSize()
    };
  }

  async snapshot(input: { maxTextBytes?: number } = {}): Promise<JsonObject> {
    const page = this.requirePage();
    const maxTextBytes = input.maxTextBytes ?? 20_000;
    const [title, bodyText, controls] = await Promise.all([
      page.title().catch(() => ""),
      page.locator("body").innerText({ timeout: 2_000 }).catch(() => ""),
      page
        .evaluate(() =>
          Array.from(document.querySelectorAll("a,button,input,textarea,select,[role='button'],[role='link']"))
            .slice(0, 100)
            .map((element) => {
              const htmlElement = element instanceof HTMLElement ? element : undefined;
              const input = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement ? element : undefined;
              return {
                tag: element.tagName.toLowerCase(),
                id: htmlElement?.id || null,
                name: input?.name || null,
                type: input instanceof HTMLInputElement ? input.type : null,
                text: (htmlElement?.innerText || input?.value || "").trim().slice(0, 200),
                ariaLabel: element.getAttribute("aria-label"),
                placeholder: input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement ? input.placeholder || null : null,
                role: element.getAttribute("role")
              };
            })
        )
        .catch(() => [])
    ]);

    const truncatedText = bodyText.length > maxTextBytes ? `${bodyText.slice(0, maxTextBytes)}\n... text truncated ...` : bodyText;
    return {
      url: page.url(),
      title,
      text: truncatedText,
      textTruncated: bodyText.length > maxTextBytes,
      controls
    };
  }

  async screenshot(workspace: Workspace, input: { fullPage?: boolean; includeData?: boolean; maxBytes?: number; repoPath?: string; repoRelativePath?: string } = {}): Promise<JsonObject> {
    const page = this.requirePage();
    const browserDir = path.join(workspace.rootPath, ".runtime", "browser");
    await fs.mkdir(browserDir, { recursive: true });
    const filename = `screenshot-${Date.now()}-${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}.png`;
    const absolutePath = path.join(browserDir, filename);
    await page.screenshot({ path: absolutePath, fullPage: input.fullPage ?? false });
    if (input.repoPath) {
      await fs.mkdir(path.dirname(input.repoPath), { recursive: true });
      await fs.copyFile(absolutePath, input.repoPath);
    }
    const stat = await fs.stat(input.repoPath ?? absolutePath);
    const result: JsonObject = {
      url: page.url(),
      runtimePath: `.runtime/browser/${filename}`,
      bytes: stat.size,
      mimeType: "image/png"
    };
    if (input.repoPath) {
      const relativePath = input.repoRelativePath ?? path.relative(workspace.repoPath, input.repoPath).replaceAll(path.sep, "/");
      result.path = relativePath;
      result.uri = `workspace://${workspace.id}/repo/${relativePath}`;
    }
    if (input.includeData ?? false) {
      const maxBytes = input.maxBytes ?? 5_000_000;
      if (stat.size > maxBytes) {
        throw new PolicyDeniedError(`Screenshot exceeds maxBytes (${maxBytes}).`);
      }
      result.data = await fs.readFile(input.repoPath ?? absolutePath, "base64");
    }
    return result;
  }

  async click(input: BrowserClickInput): Promise<BrowserSessionState> {
    const page = this.requirePage();
    const timeout = input.timeoutMs ?? 5_000;
    if (input.selector) {
      await page.locator(input.selector).first().click({ timeout });
      return this.state();
    }
    if (input.text) {
      await page.getByText(input.text, { exact: false }).first().click({ timeout });
      return this.state();
    }
    throw new PolicyDeniedError("browser_manage click requires selector or text.");
  }

  async type(input: BrowserTypeInput): Promise<BrowserSessionState> {
    const page = this.requirePage();
    const locator = page.locator(input.selector).first();
    await locator.fill(input.text, { timeout: input.timeoutMs ?? 5_000 });
    if (input.submit) {
      await locator.press("Enter");
    }
    return this.state();
  }

  console(input: { level?: string; maxEntries?: number } = {}): BrowserConsoleEntry[] {
    const level = input.level;
    const entries = level ? this.consoleMessages.filter((entry) => entry.type === level) : this.consoleMessages;
    return entries.slice(-(input.maxEntries ?? 100));
  }

  network(input: { failedOnly?: boolean; maxEntries?: number } = {}): BrowserNetworkEntry[] {
    const entries = Array.from(this.networkEntries.values()).filter((entry) => !input.failedOnly || entry.failure);
    return entries.slice(-(input.maxEntries ?? 100));
  }

  async evaluate(input: { expression: string; timeoutMs?: number }): Promise<JsonObject> {
    const page = this.requirePage();
    const result = await page.evaluate(input.expression, { timeout: input.timeoutMs ?? 5_000 });
    return { value: isJsonValue(result) ? result : String(result) };
  }

  async close(): Promise<{ closed: boolean }> {
    const hadPage = Boolean(this.page || this.context || this.browser);
    await this.context?.close().catch(() => undefined);
    await this.browser?.close().catch(() => undefined);
    this.page = undefined;
    this.context = undefined;
    this.browser = undefined;
    this.workspaceId = undefined;
    return { closed: hadPage };
  }

  private attachPageListeners(page: Page): void {
    page.on("console", (message) => {
      this.consoleMessages.push(toConsoleEntry(message));
      this.consoleMessages = this.consoleMessages.slice(-500);
    });
    page.on("request", (request) => {
      this.networkEntries.set(requestKey(request), {
        method: request.method(),
        url: request.url(),
        resourceType: request.resourceType(),
        timestamp: new Date().toISOString()
      });
    });
    page.on("response", (response) => {
      const request = response.request();
      const key = requestKey(request);
      this.networkEntries.set(key, {
        ...(this.networkEntries.get(key) ?? {
          method: request.method(),
          url: request.url(),
          resourceType: request.resourceType(),
          timestamp: new Date().toISOString()
        }),
        status: response.status()
      });
    });
    page.on("requestfailed", (request) => {
      const key = requestKey(request);
      this.networkEntries.set(key, {
        ...(this.networkEntries.get(key) ?? {
          method: request.method(),
          url: request.url(),
          resourceType: request.resourceType(),
          timestamp: new Date().toISOString()
        }),
        failure: request.failure()?.errorText ?? "request failed"
      });
    });
  }

  private requirePage(): Page {
    if (!this.page) throw new PolicyDeniedError("No browser session is open. Call browser_manage with action=open first.");
    return this.page;
  }
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null) return true;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return true;
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (typeof value !== "object") return false;
  return Object.values(value).every((item) => item === undefined || isJsonValue(item));
}

type BrowserConsoleEntry = JsonObject & {
  type: string;
  text: string;
  location: JsonObject & { url: string; lineNumber: number; columnNumber: number };
  timestamp: string;
};

type BrowserNetworkEntry = JsonObject & {
  method: string;
  url: string;
  resourceType: string;
  timestamp: string;
  status?: number;
  failure?: string;
};

function toConsoleEntry(message: ConsoleMessage): BrowserConsoleEntry {
  return {
    type: message.type(),
    text: message.text(),
    location: message.location(),
    timestamp: new Date().toISOString()
  };
}

function requestKey(request: Request): string {
  return `${request.method()} ${request.url()} ${request.timing().startTime}`;
}

function isLoopbackHostname(hostname: string): boolean {
  const value = hostname.toLowerCase();
  return value === "localhost" || value === "127.0.0.1" || value === "[::1]" || value === "::1" || value.endsWith(".localhost");
}

function assertLocalBrowserUrl(rawUrl: string, allowedOrigins: Set<string>): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new PolicyDeniedError("browser URLs must be absolute http(s) URLs.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new PolicyDeniedError("browser URLs must use http or https.");
  }
  if (!isLoopbackHostname(parsed.hostname) || !allowedOrigins.has(parsed.origin)) {
    throw new PolicyDeniedError("browser tools are limited to this workspace's preview URLs.");
  }
}
