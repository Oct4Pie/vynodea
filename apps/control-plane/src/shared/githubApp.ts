// SPDX-License-Identifier: Apache-2.0
import { importPKCS8, SignJWT } from "jose";
import { z } from "zod/v4";
import type { AuthRepository, GitHubConnectionRepository } from "./repository.js";
import { badRequest, HttpError, notFound } from "./controlPlane.js";
import { controlPlaneBrowserPaths, controlPlaneBrowserUrl, type ConnectorGithubRepository, type GithubTokenPurpose } from "@vynodea/shared";
import type { ConnectorGitHubStatus, ControlPlaneRuntimeConfig, GitHubAppConnection, GitHubAppRepository, GitHubAppStatus } from "./types.js";

const GITHUB_APP_INSTALL_STATE_PROVIDER = "github_app_install";
const GITHUB_APP_LINK_STATE_PROVIDER = "github_app_link";

interface GitHubInstallState {
  userId: string;
  returnTo: string;
}

interface GitHubLinkState extends GitHubInstallState {
  installationId?: string;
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

interface GitHubOAuthTokenResponse {
  access_token?: string;
  error?: string;
  error_description?: string;
}

interface GitHubUserInstallationResponse {
  id?: number | string;
  app_slug?: string;
}

interface GitHubInstallationTokenRequestBody {
  repositories?: string[];
  permissions?: {
    contents?: "read" | "write";
    pull_requests?: "write";
    metadata?: "read";
  };
}

const gitHubInstallStateSchema: z.ZodType<GitHubInstallState> = z.object({
  userId: z.string(),
  returnTo: z.string()
});

const gitHubLinkStateSchema: z.ZodType<GitHubLinkState> = z.object({
  userId: z.string(),
  returnTo: z.string(),
  installationId: z.string().optional()
});

const gitHubInstallationResponseSchema: z.ZodType<GitHubInstallationResponse> = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  app_id: z.union([z.number(), z.string()]).optional(),
  account: z.object({
    login: z.string().optional(),
    type: z.string().optional(),
    avatar_url: z.string().optional()
  }).optional(),
  repository_selection: z.string().optional(),
  permissions: z.record(z.string(), z.string()).optional(),
  suspended_at: z.string().nullable().optional()
});

const gitHubRepositoryResponseSchema: z.ZodType<GitHubRepositoryResponse> = z.object({
  full_name: z.string().optional(),
  name: z.string().optional(),
  clone_url: z.string().optional(),
  html_url: z.string().optional(),
  default_branch: z.string().optional(),
  private: z.boolean().optional(),
  owner: z.object({
    login: z.string().optional()
  }).optional(),
  permissions: z.record(z.string(), z.boolean()).optional()
});

const gitHubTokenResponseSchema: z.ZodType<GitHubTokenResponse> = z.object({
  token: z.string().optional(),
  expires_at: z.string().optional()
});

const gitHubOAuthTokenResponseSchema: z.ZodType<GitHubOAuthTokenResponse> = z.object({
  access_token: z.string().optional(),
  error: z.string().optional(),
  error_description: z.string().optional()
});

const gitHubUserInstallationResponseSchema: z.ZodType<GitHubUserInstallationResponse> = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  app_slug: z.string().optional()
});

const gitHubUserInstallationsResponseSchema = z.object({
  installations: z.array(gitHubUserInstallationResponseSchema).optional()
});

const gitHubRepositoriesResponseSchema = z.union([
  z.array(gitHubRepositoryResponseSchema),
  z.object({ repositories: z.array(gitHubRepositoryResponseSchema).optional() })
]);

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
        installUrl: centralConfigured ? controlPlaneBrowserUrl(this.config.publicBaseUrl, "githubInstallStart") : undefined,
        linkExistingUrl: centralConfigured && this.githubUserVerificationConfigured() ? controlPlaneBrowserUrl(this.config.publicBaseUrl, "githubLinkStart") : undefined,
        appUrl: centralConfigured ? `${this.config.githubApp.webBaseUrl}/apps/${this.config.githubApp.centralAppSlug}/installations/new` : undefined,
        setupCallbackUrl: `${this.config.publicBaseUrl}${controlPlaneBrowserPaths.githubInstallCallback}`,
        userVerificationConfigured: this.githubUserVerificationConfigured()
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
      if (input.setupAction === "delete") return this.syncInstallationRedirect(userId, installationId, input.setupAction, "/");
      return this.startLinkExisting(userId, { installationId, returnTo: "/" });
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

  async startLinkExisting(userId: string, input: { installationId?: string; returnTo?: string }): Promise<Response> {
    const installationId = input.installationId ? normalizeInstallationId(input.installationId) : undefined;
    const app = this.requireGitHubUserVerification();
    const state = id("ghlink");
    const now = new Date();
    await this.repository.createOAuthState({
      state,
      provider: GITHUB_APP_LINK_STATE_PROVIDER,
      returnTo: JSON.stringify({
        userId,
        installationId,
        returnTo: safeReturnTo(input.returnTo) ?? "/"
      } satisfies GitHubLinkState),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 10 * 60 * 1000).toISOString()
    });
    const url = new URL("/login/oauth/authorize", this.config.githubApp.webBaseUrl);
    url.searchParams.set("client_id", app.clientId);
    url.searchParams.set("redirect_uri", `${this.config.publicBaseUrl}${controlPlaneBrowserPaths.githubLinkCallback}`);
    url.searchParams.set("state", state);
    return Response.redirect(url.href, 302);
  }

  async completeLinkExisting(userId: string, input: { code?: string; state?: string }): Promise<Response> {
    const code = input.code?.trim();
    if (!code) throw badRequest("GitHub authorization code is required.");
    const stateId = input.state?.trim();
    if (!stateId) throw badRequest("GitHub App link state is required.");
    const oauthState = await this.repository.consumeOAuthState(stateId, GITHUB_APP_LINK_STATE_PROVIDER, new Date().toISOString());
    if (!oauthState) throw badRequest("GitHub App link state expired. Start linking again from the dashboard.");
    const state = parseLinkState(oauthState.returnTo);
    if (state.userId !== userId) throw new HttpError(403, "GitHub App link state belongs to a different Vynodea account.");
    const app = this.requireGitHubUserVerification();
    const accessToken = await this.exchangeGitHubUserCode(app, code);
    const installationIds = state.installationId
      ? await this.verifyUserCanAccessInstallation(accessToken, state.installationId)
      : await this.listLinkableUserInstallations(accessToken);
    if (installationIds.length === 0) throw notFound("No Vynodea GitHub App installations are available to link for this GitHub user.");
    for (const installationId of installationIds) {
      await this.syncInstallation(userId, installationId);
    }
    const destination = new URL(safeReturnTo(state.returnTo) ?? "/", this.config.publicBaseUrl);
    destination.searchParams.set("github", "connected");
    destination.searchParams.set("installation", installationIds[0]);
    return Response.redirect(destination.href, 302);
  }

  async resyncInstallation(userId: string, installationId: string): Promise<{ connection: GitHubAppConnection; repositories: GitHubAppRepository[] }> {
    const normalizedInstallationId = normalizeInstallationId(installationId);
    const existing = await this.repository.findGithubAppConnectionForUser(userId, "vynodea", normalizedInstallationId);
    if (!existing) throw notFound("GitHub App installation is not linked to this account yet.");
    return this.syncInstallation(userId, normalizedInstallationId);
  }

  async syncInstallation(userId: string, installationId: string, options: { setupAction?: string } = {}): Promise<{ connection: GitHubAppConnection; repositories: GitHubAppRepository[] }> {
    const normalizedInstallationId = normalizeInstallationId(installationId);
    const app = this.requireCentralApp();
    const now = new Date().toISOString();
    const jwt = await createGithubAppJwt(app.appId, app.privateKey);
    const installation = await githubJson(app.apiBaseUrl, `/app/installations/${normalizedInstallationId}`, gitHubInstallationResponseSchema, {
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

  async connectorRepositories(userId: string): Promise<{ repositories: ConnectorGithubRepository[] }> {
    const repositories = await this.repository.listGithubAppRepositoriesForUser(userId);
    return {
      repositories: repositories.map((repo) => ({
        installationId: repo.installationId,
        owner: repo.owner,
        repo: repo.repo,
        fullName: repo.fullName,
        cloneUrl: repo.cloneUrl,
        htmlUrl: repo.htmlUrl,
        defaultBranch: repo.defaultBranch,
        private: repo.private
      }))
    };
  }

  async connectorStatus(userId: string): Promise<ConnectorGitHubStatus> {
    const connections = (await this.repository.listGithubAppConnectionsForUser(userId)).filter((connection) => connection.status === "active");
    const repositories = await this.repository.listGithubAppRepositoriesForUser(userId);
    const centralConfigured = this.centralConfigured();
    const installUrl = centralConfigured ? controlPlaneBrowserUrl(this.config.publicBaseUrl, "githubInstallStart") : undefined;
    const linkExistingUrl = centralConfigured && this.githubUserVerificationConfigured()
      ? controlPlaneBrowserUrl(this.config.publicBaseUrl, "githubLinkStart")
      : undefined;
    const appUrl = centralConfigured ? `${this.config.githubApp.webBaseUrl}/apps/${this.config.githubApp.centralAppSlug}/installations/new` : undefined;
    if (!centralConfigured) {
      return {
        provider: "vynodea_remote",
        configured: false,
        state: "not_configured",
        installationCount: 0,
        repositoryCount: 0,
        canSyncRepositories: false,
        canCreatePullRequests: false,
        message: "The Vynodea Remote GitHub App is not configured.",
        secondaryActions: []
      };
    }
    if (connections.length === 0) {
      const primaryAction = linkExistingUrl
        ? { kind: "link_existing" as const, label: "Link existing GitHub App installation", href: linkExistingUrl }
        : installUrl
          ? { kind: "install" as const, label: "Install Vynodea Remote GitHub App", href: installUrl }
          : undefined;
      const secondaryActions = primaryAction?.kind === "link_existing" && installUrl
        ? [{ kind: "install" as const, label: "Install Vynodea Remote GitHub App", href: installUrl }]
        : [];
      return {
        provider: "vynodea_remote",
        configured: true,
        state: "not_linked",
        installationCount: 0,
        repositoryCount: 0,
        canSyncRepositories: false,
        canCreatePullRequests: false,
        message: "Vynodea Remote is connected, but no GitHub App installation is linked to this Remote account.",
        installUrl,
        linkExistingUrl,
        appUrl,
        primaryAction,
        secondaryActions
      };
    }
    return {
      provider: "vynodea_remote",
      configured: true,
      state: "linked",
      installationCount: connections.length,
      repositoryCount: repositories.length,
      canSyncRepositories: true,
      canCreatePullRequests: repositories.length > 0,
      message: repositories.length > 0
        ? "Vynodea Remote GitHub App is linked to this Remote account."
        : "Vynodea Remote GitHub App is linked, but no repositories are available from the installation.",
      installUrl,
      linkExistingUrl,
      appUrl,
      secondaryActions: []
    };
  }

  async connectorInstallationToken(
    userId: string,
    input: { installationId: string; fullName: string; purpose: GithubTokenPurpose }
  ): Promise<{ token: string; expiresAt?: string }> {
    const installationId = normalizeInstallationId(input.installationId);
    const app = this.requireCentralApp();
    const connection = await this.repository.findGithubAppConnectionForUser(userId, "vynodea", installationId);
    if (!connection || connection.status !== "active") throw notFound("GitHub App installation not found for this account.");
    const repositories = await this.repository.listGithubAppRepositoriesForConnection(connection.id);
    const fullName = normalizeFullName(input.fullName);
    const repository = repositories.find((repo) => repo.fullName.toLowerCase() === fullName.toLowerCase());
    if (!repository) throw new HttpError(403, "Requested repository is not available through this GitHub App installation.");
    const jwt = await createGithubAppJwt(app.appId, app.privateKey);
    const response = await githubJson(app.apiBaseUrl, `/app/installations/${installationId}/access_tokens`, gitHubTokenResponseSchema, {
      method: "POST",
      token: jwt,
      body: {
        repositories: [repository.repo],
        permissions:
          input.purpose === "pull_request"
            ? { contents: "write", pull_requests: "write", metadata: "read" }
            : { contents: "read", metadata: "read" }
      }
    });
    if (!response.token) throw new HttpError(502, "GitHub did not return an installation token.");
    return { token: response.token, expiresAt: response.expires_at };
  }

  private async fetchInstallationRepositories(userId: string, connection: GitHubAppConnection, jwt: string, apiBaseUrl: string): Promise<GitHubAppRepository[]> {
    const tokenResponse = await githubJson(apiBaseUrl, `/app/installations/${connection.installationId}/access_tokens`, gitHubTokenResponseSchema, {
      method: "POST",
      token: jwt,
      body: { permissions: { contents: "read", metadata: "read" } }
    });
    if (!tokenResponse.token) throw new HttpError(502, "GitHub did not return an installation token for repository sync.");

    const repositories: GitHubAppRepository[] = [];
    let page = 1;
    while (true) {
      const response = await githubJson(
        apiBaseUrl,
        `/installation/repositories?per_page=100&page=${page}`,
        gitHubRepositoriesResponseSchema,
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

  private async syncInstallationRedirect(userId: string, installationId: string, setupAction: string | undefined, returnTo: string): Promise<Response> {
    const existing = await this.repository.findGithubAppConnectionForUser(userId, "vynodea", installationId);
    if (!existing) throw notFound("GitHub App installation is not linked to this account yet.");
    await this.syncInstallation(userId, installationId, { setupAction });
    const destination = new URL(safeReturnTo(returnTo) ?? "/", this.config.publicBaseUrl);
    destination.searchParams.set("github", "connected");
    destination.searchParams.set("installation", installationId);
    return Response.redirect(destination.href, 302);
  }

  private githubUserVerificationConfigured(): boolean {
    return Boolean(this.config.githubApp.centralAppClientId && this.config.githubApp.centralAppClientSecret);
  }

  private requireGitHubUserVerification(): { clientId: string; clientSecret: string } {
    const clientId = this.config.githubApp.centralAppClientId;
    const clientSecret = this.config.githubApp.centralAppClientSecret;
    if (!clientId || !clientSecret) {
      throw new HttpError(
        409,
        "GitHub App user verification is not configured. Set VYNODEA_GITHUB_APP_CLIENT_ID and VYNODEA_GITHUB_APP_CLIENT_SECRET to link an existing installation."
      );
    }
    return { clientId, clientSecret };
  }

  private async exchangeGitHubUserCode(app: { clientId: string; clientSecret: string }, code: string): Promise<string> {
    const response = await fetch(new URL("/login/oauth/access_token", this.config.githubApp.webBaseUrl), {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "vynodea"
      },
      body: new URLSearchParams({
        client_id: app.clientId,
        client_secret: app.clientSecret,
        code,
        redirect_uri: `${this.config.publicBaseUrl}${controlPlaneBrowserPaths.githubLinkCallback}`
      })
    });
    const parsed = gitHubOAuthTokenResponseSchema.parse(await response.json());
    if (!response.ok || !parsed.access_token) {
      throw new HttpError(502, parsed.error_description || parsed.error || "GitHub App user authorization failed.");
    }
    return parsed.access_token;
  }

  private async verifyUserCanAccessInstallation(accessToken: string, installationId: string): Promise<string[]> {
    const installationIds = await this.listUserInstallationIds(accessToken, { includeSlugless: true });
    if (installationIds.includes(installationId)) return [installationId];
    throw new HttpError(403, "The authorized GitHub user cannot access that GitHub App installation.");
  }

  private async listLinkableUserInstallations(accessToken: string): Promise<string[]> {
    return this.listUserInstallationIds(accessToken, { includeSlugless: false });
  }

  private async listUserInstallationIds(accessToken: string, input: { includeSlugless: boolean }): Promise<string[]> {
    const installationIds: string[] = [];
    let page = 1;
    while (true) {
      const response = await githubJson(
        this.config.githubApp.apiBaseUrl,
        `/user/installations?per_page=100&page=${page}`,
        gitHubUserInstallationsResponseSchema,
        {
          method: "GET",
          token: accessToken
        }
      );
      const installations = response.installations ?? [];
      for (const installation of installations) {
        const installationId = String(installation.id ?? "");
        if (!installationId) continue;
        if (installation.app_slug === this.config.githubApp.centralAppSlug || (input.includeSlugless && !installation.app_slug)) {
          installationIds.push(installationId);
        }
      }
      if (installations.length < 100) break;
      page++;
    }
    return installationIds;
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
    return gitHubInstallStateSchema.parse(JSON.parse(input));
  } catch {
    // fall through
  }
  throw badRequest("GitHub App setup state is invalid. Start the install again from the dashboard.");
}

function parseLinkState(input: string): GitHubLinkState {
  try {
    return gitHubLinkStateSchema.parse(JSON.parse(input));
  } catch {
    // fall through
  }
  throw badRequest("GitHub App link state is invalid. Start linking again from the dashboard.");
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
  const value = installationIdCandidate(input);
  if (!value || !/^[0-9]+$/u.test(value)) throw badRequest("GitHub App installation id is required.");
  return value;
}

function installationIdCandidate(input: string | undefined): string | undefined {
  const value = input?.trim();
  if (!value) return undefined;
  if (/^[0-9]+$/u.test(value)) return value;
  try {
    const url = new URL(value);
    const match = url.pathname.match(/(?:^|\/)installations\/([0-9]+)(?:$|\/)/u);
    return match?.[1];
  } catch {
    const match = value.match(/(?:^|\/)installations\/([0-9]+)(?:$|[/?#])/u);
    return match?.[1];
  }
  return undefined;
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
  schema: z.ZodType<T>,
  input: { method: "POST" | "GET"; token: string; body?: GitHubInstallationTokenRequestBody }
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
  return schema.parse(await response.json());
}

function stripUndefined(input: GitHubInstallationTokenRequestBody): GitHubInstallationTokenRequestBody {
  const next: GitHubInstallationTokenRequestBody = {};
  if (input.repositories !== undefined) next.repositories = input.repositories;
  if (input.permissions !== undefined) next.permissions = input.permissions;
  return next;
}

function id(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}
