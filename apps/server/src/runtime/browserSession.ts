// SPDX-License-Identifier: Apache-2.0
import { createRequire } from "node:module";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import type { Browser, BrowserContext, ConsoleMessage, Page, Request } from "playwright";
import type { JsonObject, JsonValue, Workspace } from "@vynodea/shared";
import { PolicyDeniedError } from "@vynodea/shared";
import { clipText } from "./helpers/text.js";
import { currentActor } from "./actorContext.js";
import { networkOn } from "../policy/permissions.js";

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

const MAX_SESSIONS = 4;
const IDLE_TIMEOUT_MS = 15 * 60_000;

interface WorkspaceBrowser {
  context: BrowserContext;
  page: Page;
  allowedOrigins: Set<string>;
  consoleMessages: BrowserConsoleEntry[];
  networkEntries: Map<string, BrowserNetworkEntry>;
  lastUsed: number;
}

// One Chromium process with a context per workspace and agent, so agents don't
// close or drive each other's pages.
export class BrowserSessionManager {
  private browser?: Promise<Browser>;
  private sessions = new Map<string, WorkspaceBrowser>();
  private opening = 0;
  private idleTimer?: NodeJS.Timeout;

  async open(workspace: Workspace, input: BrowserOpenInput): Promise<BrowserSessionState> {
    const allowedOrigins = new Set(input.allowedOrigins.map((item) => new URL(item).origin));
    assertLocalBrowserUrl(input.url, allowedOrigins);
    this.opening++;
    try {
      await this.close(workspace.id);
      while (this.sessions.size >= MAX_SESSIONS) await this.closeKey(this.leastRecentlyUsed());
      const browser = await this.launch();
      const context = await browser.newContext({
        viewport: {
          width: input.width ?? 1280,
          height: input.height ?? 800
        }
      });
      // The browser runs outside the sandbox, so it gets the workspace's network rules: other local
      // servers are off limits, and with the network off so is everything beyond this machine.
      const online = networkOn(workspace);
      await context.route("**/*", (route) => {
        const target = new URL(route.request().url());
        const local = isLoopbackHostname(target.hostname);
        if ((local && !allowedOrigins.has(target.origin)) || (!local && !online && /^(https?|wss?):$/.test(target.protocol))) {
          return route.abort("blockedbyclient");
        }
        return route.continue();
      });
      const session: WorkspaceBrowser = {
        context,
        page: await context.newPage(),
        allowedOrigins,
        consoleMessages: [],
        networkEntries: new Map(),
        lastUsed: Date.now()
      };
      attachPageListeners(session);
      this.sessions.set(sessionKey(workspace.id), session);
      this.idleTimer ??= setInterval(() => void this.closeIdle(), 60_000).unref();

      await session.page.goto(input.url, {
        waitUntil: "domcontentloaded",
        timeout: input.timeoutMs ?? 10_000
      });
      return await this.state(workspace.id);
    } finally {
      this.opening--;
      if (this.sessions.size === 0 && this.opening === 0) await this.shutdown();
    }
  }

  async navigate(input: { workspaceId: string; url: string; timeoutMs?: number }): Promise<BrowserSessionState> {
    const session = this.session(input.workspaceId);
    assertLocalBrowserUrl(input.url, session.allowedOrigins);
    await session.page.goto(input.url, {
      waitUntil: "domcontentloaded",
      timeout: input.timeoutMs ?? 10_000
    });
    return this.state(input.workspaceId);
  }

  async state(workspaceId: string): Promise<BrowserSessionState> {
    const { page } = this.session(workspaceId);
    return {
      workspaceId,
      url: page.url(),
      title: await page.title().catch(() => ""),
      viewport: page.viewportSize()
    };
  }

  async snapshot(input: { workspaceId: string; maxChars?: number }): Promise<JsonObject> {
    const { page } = this.session(input.workspaceId);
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

    const clipped = clipText(bodyText, { maxChars: input.maxChars ?? 20_000, keep: "head" });
    return {
      url: page.url(),
      title,
      text: clipped.text,
      ...(clipped.truncation ? { truncation: clipped.truncation } : {}),
      controls
    };
  }

  async screenshot(workspace: Workspace, input: { fullPage?: boolean; includeData?: boolean; maxBytes?: number; repoPath?: string; repoRelativePath?: string } = {}): Promise<JsonObject> {
    const { page } = this.session(workspace.id);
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

  async click(input: BrowserClickInput & { workspaceId: string }): Promise<BrowserSessionState> {
    const { page } = this.session(input.workspaceId);
    const timeout = input.timeoutMs ?? 5_000;
    if (input.selector) {
      await page.locator(input.selector).first().click({ timeout });
      return this.state(input.workspaceId);
    }
    if (input.text) {
      await page.getByText(input.text, { exact: false }).first().click({ timeout });
      return this.state(input.workspaceId);
    }
    throw new PolicyDeniedError("browser_manage click requires selector or text.");
  }

  async type(input: BrowserTypeInput & { workspaceId: string }): Promise<BrowserSessionState> {
    const { page } = this.session(input.workspaceId);
    const locator = page.locator(input.selector).first();
    await locator.fill(input.text, { timeout: input.timeoutMs ?? 5_000 });
    if (input.submit) {
      await locator.press("Enter");
    }
    return this.state(input.workspaceId);
  }

  console(input: { workspaceId: string; level?: string; maxEntries?: number }): BrowserConsoleEntry[] {
    const { consoleMessages } = this.session(input.workspaceId);
    const entries = input.level ? consoleMessages.filter((entry) => entry.type === input.level) : consoleMessages;
    return entries.slice(-(input.maxEntries ?? 100));
  }

  network(input: { workspaceId: string; failedOnly?: boolean; maxEntries?: number }): BrowserNetworkEntry[] {
    const { networkEntries } = this.session(input.workspaceId);
    const entries = Array.from(networkEntries.values()).filter((entry) => !input.failedOnly || entry.failure);
    return entries.slice(-(input.maxEntries ?? 100));
  }

  async evaluate(input: { workspaceId: string; expression: string; timeoutMs?: number }): Promise<JsonObject> {
    const { page } = this.session(input.workspaceId);
    const result = await page.evaluate(input.expression, { timeout: input.timeoutMs ?? 5_000 });
    return { value: isJsonValue(result) ? result : String(result) };
  }

  async close(workspaceId: string): Promise<{ closed: boolean }> {
    return this.closeKey(sessionKey(workspaceId));
  }

  private async closeKey(key: string): Promise<{ closed: boolean }> {
    const session = this.sessions.get(key);
    this.sessions.delete(key);
    await session?.context.close().catch(() => undefined);
    if (this.sessions.size === 0 && this.opening === 0) await this.shutdown();
    return { closed: Boolean(session) };
  }

  async closeAll(): Promise<void> {
    for (const key of [...this.sessions.keys()]) await this.closeKey(key);
    await this.shutdown();
  }

  private launch(): Promise<Browser> {
    if (this.browser) return this.browser;
    const launched = launchChromium();
    this.browser = launched;
    // A closed browser's late disconnect must not drop a newer browser's sessions.
    launched
      .then((browser) =>
        browser.on("disconnected", () => {
          if (this.browser !== launched) return;
          this.browser = undefined;
          this.sessions.clear();
        })
      )
      .catch(() => {
        if (this.browser === launched) this.browser = undefined;
      });
    return launched;
  }

  private async shutdown(): Promise<void> {
    clearInterval(this.idleTimer);
    this.idleTimer = undefined;
    const browser = this.browser;
    this.browser = undefined;
    await browser?.then((item) => item.close()).catch(() => undefined);
  }

  private async closeIdle(): Promise<void> {
    const cutoff = Date.now() - IDLE_TIMEOUT_MS;
    for (const [key, session] of this.sessions) {
      if (session.lastUsed < cutoff) await this.closeKey(key);
    }
  }

  private leastRecentlyUsed(): string {
    const [[key]] = [...this.sessions].sort(([, a], [, b]) => a.lastUsed - b.lastUsed);
    return key;
  }

  private session(workspaceId: string): WorkspaceBrowser {
    const session = this.sessions.get(sessionKey(workspaceId));
    if (!session) throw new PolicyDeniedError("No browser session is open for this workspace. Call browser_manage with action=open first.");
    session.lastUsed = Date.now();
    return session;
  }
}

function sessionKey(workspaceId: string): string {
  const actor = currentActor();
  return actor.kind === "agent" && actor.agentId ? `${workspaceId}:${actor.agentId}` : workspaceId;
}

// Pinned to the playwright this package uses, so the browser build matches.
export function browserInstallCommand(): string {
  const { version } = createRequire(import.meta.url)("playwright/package.json") as { version: string };
  return `npx playwright@${version} install chromium`;
}

async function launchChromium(): Promise<Browser> {
  const { chromium } = await import("playwright");
  try {
    return await chromium.launch({ headless: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes("Executable doesn't exist") && !message.includes("playwright install")) throw error;
    // No bundled Chromium: use the installed Google Chrome, with a fresh temporary profile.
    try {
      return await chromium.launch({ headless: true, channel: "chrome" });
    } catch (chromeError) {
      const reason = (chromeError instanceof Error ? chromeError.message : String(chromeError)).split("\n")[0];
      throw new PolicyDeniedError(`Chromium for the browser tools is not installed, and Google Chrome didn't start either (${reason}). Ask the user to run: ${browserInstallCommand()}`);
    }
  }
}

function attachPageListeners(session: WorkspaceBrowser): void {
  const { page, networkEntries } = session;
  page.on("console", (message) => {
    session.consoleMessages.push(toConsoleEntry(message));
    session.consoleMessages = session.consoleMessages.slice(-500);
  });
  page.on("request", (request) => {
    networkEntries.set(requestKey(request), {
      method: request.method(),
      url: request.url(),
      resourceType: request.resourceType(),
      timestamp: new Date().toISOString()
    });
  });
  page.on("response", (response) => {
    const request = response.request();
    const key = requestKey(request);
    networkEntries.set(key, {
      ...(networkEntries.get(key) ?? {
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
    networkEntries.set(key, {
      ...(networkEntries.get(key) ?? {
        method: request.method(),
        url: request.url(),
        resourceType: request.resourceType(),
        timestamp: new Date().toISOString()
      }),
      failure: request.failure()?.errorText ?? "request failed"
    });
  });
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
