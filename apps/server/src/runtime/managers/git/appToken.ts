// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import crypto from "node:crypto";
import {
  type GitHubRepoSource,
  type JsonObject,
  type JsonValue,
  PolicyDeniedError
} from "@vynodea/shared";
import type { RuntimeController } from "../../runtimeController.js";

export class AppTokenManager {
  constructor(private readonly controller: RuntimeController) {}

  async githubAppConfig(): Promise<{
    appId?: string;
    privateKey?: string;
    privateKeyPath?: string;
    slug?: string;
    apiBaseUrl: string;
    webBaseUrl: string;
    installationToken?: string;
  }> {
    const [appId, privateKey, privateKeyPath, slug, installationToken] = await Promise.all([
      this.controller.store.getSetting("github_app_id"),
      this.controller.store.getSetting("github_app_private_key"),
      this.controller.store.getSetting("github_app_private_key_path"),
      this.controller.store.getSetting("github_app_slug"),
      this.controller.store.getSetting("github_installation_token")
    ]);
    return {
      appId: appId || this.controller.config.githubAppId,
      privateKey: privateKey || this.controller.config.githubAppPrivateKey,
      privateKeyPath: privateKeyPath || this.controller.config.githubAppPrivateKeyPath,
      slug: slug || this.controller.config.githubAppSlug,
      apiBaseUrl: this.controller.config.githubApiBaseUrl,
      webBaseUrl: this.controller.config.githubWebBaseUrl,
      installationToken: installationToken || this.controller.config.githubInstallationToken
    };
  }

  async saveGithubAppConfig(input: {
    appId?: string;
    privateKey?: string;
    privateKeyPath?: string;
    slug?: string;
    installationToken?: string;
  }): Promise<{ appId?: string; slug?: string }> {
    await this.controller.store.setSetting("github_app_id", input.appId);
    await this.controller.store.setSetting("github_app_private_key", input.privateKey);
    await this.controller.store.setSetting("github_app_private_key_path", input.privateKeyPath);
    await this.controller.store.setSetting("github_app_slug", input.slug);
    await this.controller.store.setSetting("github_installation_token", input.installationToken);
    this.controller.logger.info("GitHub App config saved via dashboard");
    return { appId: input.appId, slug: input.slug };
  }

  async testGithubAppConnection(): Promise<{ ok: boolean; appName?: string; appUrl?: string; error?: string }> {
    try {
      const appConfig = await this.githubAppConfig();
      if (!appConfig.appId) return { ok: false, error: "GitHub App ID is not configured." };
      const privateKey = await this.githubPrivateKey();
      const jwt = this.createGithubAppJwtSafe(appConfig.appId, privateKey);
      const response = await this.githubJson(appConfig.apiBaseUrl, "/app", { method: "GET", token: jwt });
      return { ok: true, appName: stringField(response, "name"), appUrl: stringField(response, "html_url") };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: message };
    }
  }

  async githubPrivateKey(): Promise<string> {
    const appConfig = await this.githubAppConfig();
    if (appConfig.privateKey) {
      const normalized = this.normalizePrivateKey(appConfig.privateKey);
      if (!normalized) throw new PolicyDeniedError("GitHub App private key is empty. Paste a valid private key.");
      return normalized;
    }
    if (appConfig.privateKeyPath) {
      const fileKey = await fs.readFile(appConfig.privateKeyPath, "utf8");
      const normalized = this.normalizePrivateKey(fileKey);
      if (!normalized) throw new PolicyDeniedError("GitHub App private key file is empty. Update the configured private key path.");
      return normalized;
    }
    throw new PolicyDeniedError("GitHub App private key is required. Paste it in the GitHub screen.");
  }

  normalizePrivateKey(input: string): string | undefined {
    if (!input) return undefined;
    let value = input.trim();
    if (!value) return undefined;
    if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1).trim();
    }
    return value
      .replace(/\\r\\n/g, "\n")
      .replace(/\\n/g, "\n")
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  createGithubAppJwtSafe(appId: string, privateKey: string): string {
    const normalized = this.normalizePrivateKey(privateKey);
    let key: ReturnType<typeof crypto.createPrivateKey>;
    try {
      key = crypto.createPrivateKey(normalized ?? privateKey);
    } catch (error) {
      throw new PolicyDeniedError("GitHub App private key could not be loaded. Use the generated private key from your GitHub App.");
    }
    const now = Math.floor(Date.now() / 1000);
    const header = this.base64UrlJson({ alg: "RS256", typ: "JWT" });
    const payload = this.base64UrlJson({
      iat: now - 60,
      exp: now + 9 * 60,
      iss: appId
    });
    const signingInput = `${header}.${payload}`;
    const signature = crypto.createSign("RSA-SHA256").update(signingInput).sign(key).toString("base64url");
    return `${signingInput}.${signature}`;
  }

  base64UrlJson(input: JsonObject): string {
    return Buffer.from(JSON.stringify(input)).toString("base64url");
  }

  async githubJson(
    apiBaseUrl: string,
    pathName: string,
    input: { method: "POST" | "GET"; token: string; body?: JsonObject }
  ): Promise<JsonValue> {
    const url = new URL(pathName, apiBaseUrl);
    const response = await fetch(url, {
      method: input.method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${input.token}`,
        "user-agent": "vynodea-runtime",
        "x-github-api-version": "2022-11-28",
        ...(input.body ? { "content-type": "application/json" } : {})
      },
      body: input.body ? JSON.stringify(input.body) : undefined,
      signal: AbortSignal.timeout(15_000)
    });
    const body = await responseJson(response);
    if (!response.ok) {
      const detail = stringField(body, "message") ?? `HTTP ${response.status}`;
      throw new PolicyDeniedError(`GitHub API error: ${detail}`);
    }
    return body;
  }

  async githubInstallationTokenForRepo(repoSource: GitHubRepoSource, purpose: "clone" | "pull_request"): Promise<string | undefined> {
    const appConfig = await this.githubAppConfig();
    if (appConfig.installationToken) return appConfig.installationToken;
    if (!repoSource.installationId) return undefined;
    if (!appConfig.appId) return undefined;
    if (!appConfig.privateKey && !this.controller.config.githubAppPrivateKeyPath) return undefined;
    return this.createGithubInstallationToken(repoSource, purpose);
  }

  private async createGithubInstallationToken(repoSource: GitHubRepoSource, purpose: "clone" | "pull_request"): Promise<string> {
    const appConfig = await this.githubAppConfig();
    if (!appConfig.appId) throw new PolicyDeniedError("GitHub App ID is required. Configure it in the GitHub screen.");
    if (!repoSource.installationId) throw new PolicyDeniedError("This repo source needs a GitHub App installation ID.");
    const privateKey = await this.githubPrivateKey();
    const jwt = this.createGithubAppJwtSafe(appConfig.appId, privateKey);
    const response = await this.githubJson(appConfig.apiBaseUrl, `/app/installations/${repoSource.installationId}/access_tokens`, {
      method: "POST",
      token: jwt,
      body: {
        repositories: [repoSource.repo],
        permissions:
          purpose === "pull_request"
            ? { contents: "write", pull_requests: "write", metadata: "read" }
            : { contents: "read", metadata: "read" }
      }
    });
    const token = stringField(response, "token");
    if (!token) {
      throw new PolicyDeniedError("GitHub did not return an installation token. Check your app credentials.");
    }
    return token;
  }
}

async function responseJson(response: Response): Promise<JsonValue> {
  try {
    const body: unknown = await response.json();
    return isJsonValue(body) ? body : {};
  } catch {
    return {};
  }
}

function stringField(input: unknown, key: string): string | undefined {
  return isJsonObject(input) && typeof input[key] === "string" ? input[key] : undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.values(value).every((item) => item === undefined || isJsonValue(item));
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === undefined || value === null) return true;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return true;
  if (Array.isArray(value)) return value.every(isJsonValue);
  return isJsonObject(value);
}
