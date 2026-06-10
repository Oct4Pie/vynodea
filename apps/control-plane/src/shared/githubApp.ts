// SPDX-License-Identifier: Apache-2.0
import { importPKCS8, SignJWT } from "jose";
import type { AuthRepository, GitHubConnectionRepository } from "./repository.js";
import { badRequest, HttpError, notFound } from "./controlPlane.js";
import type { ControlPlaneRuntimeConfig, GitHubAppConnection, GitHubAppRepository, GitHubAppStatus } from "./types.js";

const GITHUB_APP_INSTALL_STATE_PROVIDER = "github_app_install";

interface GitHubInstallState {
  userId: string;
  returnTo: string;
}

interface GitHubInstallationResponse {
  id?: number | string;
  app_id?: number | string;
  account?: {
    login?: string;
    type?: string;
    avatar_url?: string;
  };
  repository_selection?: string;
  permissions?: Record<string, string>;
  suspended_at?: string | null;
}

interface GitHubRepositoryResponse {
  full_name?: string;
  name?: string;
  clone_url?: string;
  html_url?: string;
  default_branch?: string;
  private?: boolean;
  owner?: {
    login?: string;
  };
  permissions?: Record<string, boolean>;
}

interface GitHubTokenResponse {
  token?: string;
  expires_at?: string;
}

export class ControlPlaneGitHubAppService {
  constructor(
    private readonly config: ControlPlaneRuntimeConfig,
    private readonly repository: GitHubConnectionRepository & AuthRepository
  ) {}

  async status(userId: string): Promise<GitHubAppStatus> {
    const connections = await this.repository.listGithubAppConnectionsForUser(userId);
    const repositories = await this.repository.listGithubAppRepositoriesForUser(userId);
    const centralConfigured = this.centralConfigured();
    const customEnabled = this.config.githubApp.customAppMode !== "disabled";
    return {
      mode: centralConfigured && customEnabled ? "vynodea+custom" : centralConfigured ? "vynodea" : customEnabled ? "custom" : "disabled",
      central: {
        configured: centralConfigured,
        appSlug: this.config.githubApp.centralAppSlug,
        installUrl: centralConfigured ? `${this.config.publicBaseUrl}/api/github/install/start` : undefined,
        appUrl: centralConfigured ? `${this.config.githubApp.webBaseUrl}/apps/${this.config.githubApp.centralAppSlug}/installations/new` : undefined,
        setupCallbackUrl: `${this.config.publicBaseUrl}/api/github/install/callback`
      },
      custom: {
        enabled: customEnabled,
        mode: this.config.githubApp.customAppMode,
        storage: "local-machine"
      },
      connections,
      repositories
    };
  }

  async startInstall(userId: string, returnTo: string): Promise<Response> {
    this.requireCentralApp();
    const state = id("ghstate");
    const now = new Date();
    await this.repository.createOAuthState({
      state,
      provider: GITHUB_APP_INSTALL_STATE_PROVIDER,
      returnTo: JSON.stringify({
        userId,
        returnTo: safeReturnTo(returnTo) ?? "/"
      } satisfies GitHubInstallState),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 15 * 60 * 1000).toISOString()
    });
    const url = new URL(`/apps/${this.config.githubApp.centralAppSlug}/installations/new`, this.config.githubApp.webBaseUrl);
    url.searchParams.set("state", state);
    return Response.redirect(url.href, 302);
  }

  async completeInstall(userId: string, input: { installationId?: string; setupAction?: string; state?: string }): Promise<Response> {
    const installationId = normalizeInstallationId(input.installationId);
    if (!input.state) {
      await this.syncInstallation(userId, installationId, { setupAction: input.setupAction });
      const destination = new URL("/", this.config.publicBaseUrl);
      destination.searchParams.set("github", "connected");
      destination.searchParams.set("installation", installationId);
      return Response.redirect(destination.href, 302);
    }
    const oauthState = await this.repository.consumeOAuthState(input.state, GITHUB_APP_INSTALL_STATE_PROVIDER, new Date().toISOString());
    if (!oauthState) throw badRequest("GitHub App setup state expired. Start the install again from the dashboard.");
    const state = parseInstallState(oauthState.returnTo);
    if (state.userId !== userId) throw new HttpError(403, "GitHub App setup state belongs to a different Vynodea account.");

    await this.syncInstallation(userId, installationId, { setupAction: input.setupAction });
    const destination = new URL(safeReturnTo(state.returnTo) ?? "/", this.config.publicBaseUrl);
    destination.searchParams.set("github", "connected");
    destination.searchParams.set("installation", installationId);
    return Response.redirect(destination.href, 302);
  }

  async syncInstallation(userId: string, installationId: string, options: { setupAction?: string } = {}): Promise<{ connection: GitHubAppConnection; repositories: GitHubAppRepository[] }> {
    const normalizedInstallationId = normalizeInstallationId(installationId);
    const app = this.requireCentralApp();
    const now = new Date().toISOString();
    const jwt = await createGithubAppJwt(app.appId, app.privateKey);
    const installation = await githubJson<GitHubInstallationResponse>(app.apiBaseUrl, `/app/installations/${normalizedInstallationId}`, {
      method: "GET",
      token: jwt
    });
    const existing = await this.repository.findGithubAppConnectionForUser(userId, "vynodea", normalizedInstallationId);
    const connection: GitHubAppConnection = {
      id: existing?.id ?? id("ghc"),
      userId,
      mode: "vynodea",
      appId: String(installation.app_id ?? app.appId),
      appSlug: app.appSlug,
      installationId: normalizedInstallationId,
      accountLogin: installation.account?.login ?? `installation-${normalizedInstallationId}`,
      accountType: installation.account?.type ?? "unknown",
      accountAvatarUrl: installation.account?.avatar_url,
      repositorySelection: installation.repository_selection ?? "selected",
      permissionsJson: JSON.stringify(installation.permissions ?? {}),
      status: installation.suspended_at ? "suspended" : options.setupAction === "delete" ? "deleted" : "active",
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      lastSyncedAt: now
    };
    await this.repository.upsertGithubAppConnection(connection);
    const repositories = await this.fetchInstallationRepositories(userId, connection, jwt, app.apiBaseUrl);
    await this.repository.replaceGithubAppRepositoriesForConnection(connection.id, repositories);
    return { connection, repositories };
  }

  async connectorRepositories(userId: string): Promise<{ repositories: GitHubAppRepository[] }> {
    return { repositories: await this.repository.listGithubAppRepositoriesForUser(userId) };
  }

  async connectorInstallationToken(
    userId: string,
    input: { installationId?: string; fullName?: string; purpose?: "clone" | "pull_request" }
  ): Promise<{ token: string; expiresAt?: string }> {
    const installationId = normalizeInstallationId(input.installationId);
    const app = this.requireCentralApp();
    const connection = await this.repository.findGithubAppConnectionForUser(userId, "vynodea", installationId);
    if (!connection || connection.status !== "active") throw notFound("GitHub App installation not found for this account.");
    const repositories = await this.repository.listGithubAppRepositoriesForConnection(connection.id);
    const fullName = input.fullName ? normalizeFullName(input.fullName) : undefined;
    const repository = fullName ? repositories.find((repo) => repo.fullName.toLowerCase() === fullName.toLowerCase()) : undefined;
    if (fullName && !repository) throw new HttpError(403, "Requested repository is not available through this GitHub App installation.");
    const jwt = await createGithubAppJwt(app.appId, app.privateKey);
    const purpose = input.purpose ?? "clone";
    const response = await githubJson<GitHubTokenResponse>(app.apiBaseUrl, `/app/installations/${installationId}/access_tokens`, {
      method: "POST",
      token: jwt,
      body: {
        repositories: repository ? [repository.repo] : undefined,
        permissions:
          purpose === "pull_request"
            ? { contents: "write", pull_requests: "write", metadata: "read" }
            : { contents: "read", metadata: "read" }
      }
    });
    if (!response.token) throw new HttpError(502, "GitHub did not return an installation token.");
    return { token: response.token, expiresAt: response.expires_at };
  }

  private async fetchInstallationRepositories(userId: string, connection: GitHubAppConnection, jwt: string, apiBaseUrl: string): Promise<GitHubAppRepository[]> {
    const tokenResponse = await githubJson<GitHubTokenResponse>(apiBaseUrl, `/app/installations/${connection.installationId}/access_tokens`, {
      method: "POST",
      token: jwt,
      body: { permissions: { contents: "read", metadata: "read" } }
    });
    if (!tokenResponse.token) throw new HttpError(502, "GitHub did not return an installation token for repository sync.");

    const repositories: GitHubAppRepository[] = [];
    let page = 1;
    while (true) {
      const response = await githubJson<GitHubRepositoryResponse[] | { repositories?: GitHubRepositoryResponse[] }>(
        apiBaseUrl,
        `/installation/repositories?per_page=100&page=${page}`,
        {
          method: "GET",
          token: tokenResponse.token
        }
      );
      const pageRepos = Array.isArray(response) ? response : response.repositories ?? [];
      for (const repo of pageRepos) {
        const fullName = normalizeFullName(repo.full_name ?? "");
        const [owner, name] = fullName.split("/");
        const now = new Date().toISOString();
        repositories.push({
          id: id("ghrepo"),
          userId,
          connectionId: connection.id,
          installationId: connection.installationId,
          owner: repo.owner?.login ?? owner,
          repo: repo.name ?? name,
          fullName,
          cloneUrl: repo.clone_url ?? `https://github.com/${fullName}.git`,
          htmlUrl: repo.html_url ?? `${this.config.githubApp.webBaseUrl}/${fullName}`,
          defaultBranch: repo.default_branch ?? "main",
          private: Boolean(repo.private),
          permissionsJson: JSON.stringify(repo.permissions ?? {}),
          selected: connection.repositorySelection !== "all",
          createdAt: now,
          updatedAt: now
        });
      }
      if (pageRepos.length < 100) break;
      page++;
    }
    return repositories;
  }

  private centralConfigured(): boolean {
    return Boolean(this.config.githubApp.centralAppId && this.config.githubApp.centralAppSlug && this.config.githubApp.centralAppPrivateKey);
  }

  private requireCentralApp(): { appId: string; appSlug: string; privateKey: string; apiBaseUrl: string } {
    const appId = this.config.githubApp.centralAppId;
    const appSlug = this.config.githubApp.centralAppSlug;
    const privateKey = this.config.githubApp.centralAppPrivateKey;
    if (!appId || !appSlug || !privateKey) {
      throw new HttpError(404, "The central Vynodea GitHub App is not configured.");
    }
    return {
      appId,
      appSlug,
      privateKey,
      apiBaseUrl: this.config.githubApp.apiBaseUrl
    };
  }
}

function parseInstallState(input: string): GitHubInstallState {
  try {
    const parsed = JSON.parse(input) as Partial<GitHubInstallState>;
    if (typeof parsed.userId === "string" && typeof parsed.returnTo === "string") {
      return { userId: parsed.userId, returnTo: parsed.returnTo };
    }
  } catch {
    // fall through
  }
  throw badRequest("GitHub App setup state is invalid. Start the install again from the dashboard.");
}

function safeReturnTo(input: string | undefined): string | undefined {
  if (!input || !input.startsWith("/") || input.startsWith("//")) return undefined;
  try {
    const url = new URL(input, "https://vynodea.invalid");
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return undefined;
  }
}

function normalizeInstallationId(input: string | undefined): string {
  const value = input?.trim();
  if (!value || !/^[0-9]+$/u.test(value)) throw badRequest("GitHub App installation id is required.");
  return value;
}

function normalizeFullName(input: string): string {
  const value = input.trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(value)) throw badRequest("GitHub repository must be owner/repo.");
  return value;
}

function normalizePrivateKey(input: string): string {
  let value = input.trim();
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

async function createGithubAppJwt(appId: string, privateKey: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  let key: CryptoKey;
  try {
    key = await importPKCS8(pkcs8PrivateKey(normalizePrivateKey(privateKey)), "RS256");
  } catch {
    throw new HttpError(500, "GitHub App private key could not be loaded. Store the generated GitHub App private key as VYNODEA_GITHUB_APP_PRIVATE_KEY.");
  }
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256" })
    .setIssuedAt(now - 60)
    .setExpirationTime(now + 9 * 60)
    .setIssuer(appId)
    .sign(key);
}

function pkcs8PrivateKey(privateKey: string): string {
  const value = privateKey.trim();
  if (!value.includes("-----BEGIN RSA PRIVATE KEY-----")) return value;
  const pkcs1 = decodePem(value, "RSA PRIVATE KEY");
  const rsaEncryptionAlgorithm = bytesFromHex("300d06092a864886f70d0101010500");
  const privateKeyInfo = derSequence(concatBytes(derIntegerZero(), rsaEncryptionAlgorithm, derOctetString(pkcs1)));
  return encodePem("PRIVATE KEY", privateKeyInfo);
}

function decodePem(pem: string, label: string): Uint8Array {
  const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = pem.match(new RegExp(`-----BEGIN ${escapedLabel}-----([\\s\\S]*?)-----END ${escapedLabel}-----`, "u"));
  if (!match) throw new Error(`Missing ${label} PEM block.`);
  const binary = atob(match[1].replace(/\s+/gu, ""));
  const output = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) output[index] = binary.charCodeAt(index);
  return output;
}

function encodePem(label: string, bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const base64 = btoa(binary);
  const lines = base64.match(/.{1,64}/gu) ?? [base64];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----`;
}

function derSequence(content: Uint8Array): Uint8Array {
  return concatBytes(Uint8Array.of(0x30), derLength(content.length), content);
}

function derOctetString(content: Uint8Array): Uint8Array {
  return concatBytes(Uint8Array.of(0x04), derLength(content.length), content);
}

function derIntegerZero(): Uint8Array {
  return Uint8Array.of(0x02, 0x01, 0x00);
}

function derLength(length: number): Uint8Array {
  if (length < 0x80) return Uint8Array.of(length);
  const bytes: number[] = [];
  let value = length;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value >>= 8;
  }
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

function bytesFromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

async function githubJson<T>(
  apiBaseUrl: string,
  pathName: string,
  input: { method: "POST" | "GET"; token: string; body?: Record<string, unknown> }
): Promise<T> {
  const response = await fetch(`${apiBaseUrl}${pathName}`, {
    method: input.method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${input.token}`,
      "content-type": "application/json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "vynodea"
    },
    body: input.body ? JSON.stringify(stripUndefined(input.body)) : undefined
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new HttpError(502, `GitHub API request failed: HTTP ${response.status}${text ? ` ${text.slice(0, 200)}` : ""}`);
  }
  return response.json() as Promise<T>;
}

function stripUndefined(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

function id(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}
