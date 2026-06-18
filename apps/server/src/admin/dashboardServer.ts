// SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { RuntimeError, type GitHubRepoSource, type PullRequestDraft } from "@vynodea/shared";
import { AuditLogger } from "../audit/auditLogger.js";
import type { RuntimeConfig } from "../config.js";
import type { Logger } from "../logging/logger.js";
import { normalizeApprovalRiskThreshold } from "../policy/approvalPolicy.js";
import type { RuntimeController } from "../runtime/runtimeController.js";
import { createDashboardApi } from "./api.js";

export type CloudGithubTokenPurpose = "clone" | "pull_request";

export interface DashboardCloudProfile {
  name: string;
  controlUrl: string;
  publicUrl: string;
  mcpUrl: string;
  registerUrl: string;
  connectorToken: string;
  createdAt: string;
  updatedAt: string;
}

export interface DashboardCloudGithubConfig {
  configured: boolean;
  profileName?: string;
  controlUrl?: string;
  publicUrl?: string;
  mcpUrl?: string;
  installUrl?: string;
  githubAppUrl?: string;
  error?: string;
}

export interface PendingCloudSetup {
  nonce: string;
  allowedOrigin: string;
  profileName: string;
  expiresAt: number;
}

export interface DashboardServerHandle {
  url: string;
  close(): Promise<void>;
}

interface CloudGithubRepository {
  fullName: string;
  cloneUrl?: string;
  defaultBranch?: string;
  installationId: string;
  private?: boolean;
  htmlUrl?: string;
}

interface CloudApiErrorBody {
  error?: string;
}

interface DashboardRuntimeSummary {
  dataDir: string;
  workspaceRoot: string;
  runtimeLogPath: string;
  auditLogPath: string;
  mcpUrl: string;
  httpHost: string;
  httpPort: number;
  publicUrl: string;
  oauthEnabled: boolean;
  oauthMode: RuntimeConfig["oauthMode"];
  githubAppConfigured: boolean;
  approvalRespondEnabled: boolean;
  approvalRiskThreshold: RuntimeConfig["approvalRiskThreshold"];
}

const dashboardCloudProfileSchema = z.object({
  name: z.string(),
  controlUrl: z.string(),
  publicUrl: z.string(),
  mcpUrl: z.string(),
  registerUrl: z.string(),
  connectorToken: z.string(),
  createdAt: z.string(),
  updatedAt: z.string()
});

const dashboardCloudStoreSchema = z.object({
  current: z.string().optional(),
  profiles: z.record(dashboardCloudProfileSchema).default({})
});

const cloudConfigureBodySchema = z.object({
  nonce: z.string().min(1),
  profileName: z.string().optional(),
  controlUrl: z.string().min(1),
  publicUrl: z.string().min(1),
  mcpUrl: z.string().min(1),
  registerUrl: z.string().min(1),
  connectorToken: z.string().min(1)
});

const cloudApiErrorBodySchema = z.object({
  error: z.string().optional()
});

const cloudGithubRepositorySchema = z.object({
  fullName: z.string(),
  cloneUrl: z.string().optional(),
  defaultBranch: z.string().optional(),
  installationId: z.string(),
  private: z.boolean().optional(),
  htmlUrl: z.string().optional()
});

const cloudGithubRepositoriesResponseSchema = cloudApiErrorBodySchema.extend({
  repositories: z.array(cloudGithubRepositorySchema).optional()
});

const cloudGithubTokenResponseSchema = cloudApiErrorBodySchema.extend({
  token: z.string().optional()
});

const loginFormSchema = z.object({ token: z.string().optional() });
const approvalSettingsSchema = z.object({
  secret: z.string().optional(),
  riskThreshold: z.enum(["never", "blocked", "high", "medium"]).optional(),
  updatedAt: z.string().optional()
});

type DashboardCloudStore = z.infer<typeof dashboardCloudStoreSchema>;
type CloudConfigureBody = z.infer<typeof cloudConfigureBodySchema>;
type LoginForm = z.infer<typeof loginFormSchema>;
type ApprovalSettings = z.infer<typeof approvalSettingsSchema>;


export async function startDashboardServer(
  controller: RuntimeController,
  config: RuntimeConfig,
  input: { host?: string; port?: number } = {},
  logger?: Logger
): Promise<DashboardServerHandle> {
  const host = input.host ?? "127.0.0.1";
  if (!isLoopbackHost(host) && !config.dashboardToken) {
    throw new Error("Dashboard host must be loopback unless VYNODEA_DASHBOARD_TOKEN is configured.");
  }
  const port = input.port ?? 3941;
  const audit = new AuditLogger(config.auditLogPath);
  const staticRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web");
  const tokenHash = config.dashboardToken ? sha256(config.dashboardToken) : undefined;
  const secureCookie = host !== "127.0.0.1" && host !== "localhost" && host !== "::1";
  const dashboardOrigin = setupOriginForDashboard(host, port);
  const pendingCloudSetups = new Map<string, PendingCloudSetup>();
  const dashboardApi = createDashboardApi({ controller, audit, config });

  const server = http.createServer(async (req, res) => {
    try {
      if (!req.url) {
        sendText(res, 400, "Missing URL");
        return;
      }
      const url = new URL(req.url, `http://${req.headers.host ?? `${host}:${port}`}`);
      logger?.debug("Dashboard request", { method: req.method, path: url.pathname });
      if (url.pathname === "/health") {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (url.pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (url.pathname === "/cloud/configure") {
        await handleCloudConfigure({ req, res, url, config, pendingCloudSetups });
        return;
      }

      if (req.method === "GET" && url.pathname === "/login") {
        sendText(res, 200, loginHtml(), "text/html; charset=utf-8");
        return;
      }

      if (req.method === "POST" && url.pathname === "/login") {
        const body = await readForm(req);
        if (!tokenHash || sha256(String(body.token ?? "")) !== tokenHash) {
          sendText(res, 401, "Invalid dashboard token.");
          return;
        }
        res.writeHead(303, {
          location: "/",
          "set-cookie": sessionCookie(tokenHash, secureCookie)
        });
        res.end();
        return;
      }

      const authenticated = isAuthenticated(req, tokenHash);

      // Hono API routes (source of truth)
      if (url.pathname.startsWith("/api/")) {
        if (!authenticated) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
        // Convert Node.js IncomingMessage to Hono-compatible Request
        const chunks: Uint8Array[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
        const honoReq = new Request(url.toString(), {
          method: req.method,
          headers: requestHeaders(req),
          body: body && req.method !== "GET" && req.method !== "HEAD" ? body : undefined
        });
        const honoRes = await dashboardApi.fetch(honoReq);
        res.writeHead(honoRes.status, Object.fromEntries(honoRes.headers.entries()));
        if (honoRes.body) {
          const reader = honoRes.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            res.write(value);
          }
        }
        res.end();
        return;
      }

      // Serve static SPA for all non-API routes
      if (tokenHash && !authenticated) {
        if (wantsHtml(req)) {
          res.writeHead(303, { location: "/login" });
          res.end();
        } else {
          sendText(res, 401, "Unauthorized");
        }
        return;
      }

      await serveStatic({ res, url, staticRoot });
    } catch (error) {
      if (!res.headersSent) sendJson(res, statusForError(error), { error: error instanceof Error ? error.message : String(error) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  logger?.info("Dashboard server listening", { host, port });

  return {
    url: `http://${host}:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      })
  };
}




async function handleCloudConfigure(input: {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  config: RuntimeConfig;
  pendingCloudSetups: Map<string, PendingCloudSetup>;
}): Promise<void> {
  const nonce = input.url.searchParams.get("nonce") ?? "";
  const setup = input.pendingCloudSetups.get(nonce);
  const corsHeaders = cloudSetupCorsHeaders(input.req, setup);
  if (input.req.method === "OPTIONS") {
    input.res.writeHead(setup ? 204 : 404, corsHeaders);
    input.res.end();
    return;
  }
  if (input.req.method !== "POST") {
    sendJson(input.res, 405, { error: "method_not_allowed" }, corsHeaders);
    return;
  }
  if (!setup || setup.expiresAt < Date.now()) {
    sendJson(input.res, 400, { error: "Local setup link expired. Start setup again from the Vynodea Local dashboard." }, corsHeaders);
    return;
  }
  const origin = input.req.headers.origin;
  if (origin && origin !== setup.allowedOrigin) {
    sendJson(input.res, 403, { error: "Local setup origin mismatch." }, corsHeaders);
    return;
  }
  const body = await readJson(input.req, cloudConfigureBodySchema);
  if (body.nonce !== setup.nonce) {
    sendJson(input.res, 400, { error: "Local setup nonce mismatch." }, corsHeaders);
    return;
  }
  const now = new Date().toISOString();
  const profile: DashboardCloudProfile = {
    name: body.profileName ?? setup.profileName,
    controlUrl: body.controlUrl,
    publicUrl: body.publicUrl,
    mcpUrl: body.mcpUrl,
    registerUrl: body.registerUrl,
    connectorToken: body.connectorToken,
    createdAt: now,
    updatedAt: now
  };
  await saveCloudProfile(input.config, profile);
  input.pendingCloudSetups.delete(nonce);
  sendJson(input.res, 200, { ok: true, profileName: profile.name, mcpUrl: profile.mcpUrl }, corsHeaders);
}

function cloudSetupCorsHeaders(req: IncomingMessage, setup: PendingCloudSetup | undefined): Record<string, string> {
  const origin = req.headers.origin;
  const headers: Record<string, string> = {
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "600"
  };
  if (setup && origin === setup.allowedOrigin) headers["access-control-allow-origin"] = origin;
  return headers;
}

function combineGithubStatus(
  status: Awaited<ReturnType<RuntimeController["githubStatus"]>>,
  cloud: DashboardCloudGithubConfig,
  repos: GitHubRepoSource[]
): Awaited<ReturnType<RuntimeController["githubStatus"]>> & { cloud: DashboardCloudGithubConfig } {
  const cloudCanPublish = cloud.configured && repos.some((repo) => Boolean(repo.installationId));
  return {
    ...status,
    mode: cloud.configured ? "vynodea_cloud" : status.mode,
    createsRemotePr: status.createsRemotePr || cloudCanPublish,
    appConfigured: status.appConfigured || cloudCanPublish,
    installUrl: status.installUrl ?? cloud.installUrl,
    cloud
  };
}

async function cloudGithubConfig(config: RuntimeConfig): Promise<DashboardCloudGithubConfig> {
  try {
    const profile = await loadSavedCloudProfile(config);
    if (!profile) {
      return {
        configured: false,
        error: "This machine is not connected to Vynodea Remote yet."
      };
    }
    return {
      configured: true,
      profileName: profile.name,
      controlUrl: profile.controlUrl,
      publicUrl: profile.publicUrl,
      mcpUrl: profile.mcpUrl,
      installUrl: cloudGithubInstallUrl(profile),
      githubAppUrl: "https://github.com/apps/vynodea/installations/new"
    };
  } catch (error) {
    return {
      configured: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

async function listCloudGithubRepositories(config: RuntimeConfig): Promise<
  | Array<{
      fullName: string;
      cloneUrl: string;
      defaultBranch: string;
      installationId: string;
      private: boolean;
      htmlUrl?: string;
      source: "vynodea-cloud";
    }>
  | undefined
> {
  const profile = await loadSavedCloudProfile(config);
  if (!profile) return undefined;
  const slug = runtimeSlugFromPublicUrl(profile.publicUrl);
  if (!slug) throw new Error(`Could not infer the runtime slug from ${profile.publicUrl}. Run \`vynodea remote login\` again.`);
  const url = new URL(`/api/connectors/${encodeURIComponent(slug)}/github/repositories`, profile.controlUrl);
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${profile.connectorToken}` },
    signal: AbortSignal.timeout(10_000)
  });
  const body = await responseJson(response, cloudGithubRepositoriesResponseSchema, {});
  if (!response.ok) throw new Error(cloudApiError(response, body, "Could not check repositories from the Vynodea GitHub App."));
  return (body.repositories ?? []).map(cloudGithubRepoFromCloud);
}

async function cloudGithubTokenForPrDraft(config: RuntimeConfig, controller: RuntimeController, draftId: string): Promise<string | undefined> {
  const draft = await controller.getPullRequestDraft({ draftId });
  const repo = await findGithubRepoSourceForDraft(controller, draft);
  return repo ? cloudGithubTokenForRepo(config, repo, "pull_request") : undefined;
}

async function cloudGithubTokenForRepo(config: RuntimeConfig, repoSource: GitHubRepoSource, purpose: CloudGithubTokenPurpose): Promise<string | undefined> {
  if (!repoSource.installationId) return undefined;
  const profile = await loadSavedCloudProfile(config);
  if (!profile) return undefined;
  const slug = runtimeSlugFromPublicUrl(profile.publicUrl);
  if (!slug) throw new Error(`Could not infer the runtime slug from ${profile.publicUrl}. Run \`vynodea remote login\` again.`);
  const url = new URL(`/api/connectors/${encodeURIComponent(slug)}/github/installations/${encodeURIComponent(repoSource.installationId)}/access-token`, profile.controlUrl);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${profile.connectorToken}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({ fullName: repoSource.fullName, purpose }),
    signal: AbortSignal.timeout(10_000)
  });
  const body = await responseJson(response, cloudGithubTokenResponseSchema, {});
  if (response.status === 403 || response.status === 404) return undefined;
  if (!response.ok || typeof body.token !== "string") throw new Error(cloudApiError(response, body, `Could not create a GitHub token for ${repoSource.fullName}.`));
  return body.token;
}

async function findGithubRepoSource(controller: RuntimeController, repoSourceId: string): Promise<GitHubRepoSource> {
  const repo = (await controller.listGithubRepositories()).find((item) => item.id === repoSourceId);
  if (!repo) throw new Error("GitHub repo source not found.");
  return repo;
}

async function findGithubRepoSourceForWorkspace(controller: RuntimeController, workspaceId: string): Promise<GitHubRepoSource | undefined> {
  const workspace = (await controller.listWorkspaces()).find((item) => item.id === workspaceId);
  const repoSourceId = workspace?.source?.repoSourceId;
  if (!repoSourceId) return undefined;
  return findGithubRepoSource(controller, repoSourceId);
}

async function findGithubRepoSourceForDraft(controller: RuntimeController, draft: PullRequestDraft): Promise<GitHubRepoSource | undefined> {
  const repos = await controller.listGithubRepositories();
  if (draft.sourceRepo) {
    const repo = repos.find((item) => item.fullName.toLowerCase() === draft.sourceRepo?.toLowerCase());
    if (repo) return repo;
  }
  const workspace = (await controller.listWorkspaces()).find((item) => item.id === draft.workspaceId);
  const repoSourceId = workspace?.source?.repoSourceId;
  return repoSourceId ? repos.find((item) => item.id === repoSourceId) : undefined;
}

async function loadSavedCloudProfile(config: RuntimeConfig): Promise<DashboardCloudProfile | undefined> {
  try {
    const store = dashboardCloudStoreSchema.parse(JSON.parse(await fs.readFile(path.join(config.dataDir, "cloud.json"), "utf8")));
    const current = store.current && store.profiles[store.current] ? store.current : Object.keys(store.profiles)[0];
    return current ? store.profiles[current] : undefined;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

async function saveCloudProfile(config: RuntimeConfig, profile: DashboardCloudProfile): Promise<void> {
  const target = path.join(config.dataDir, "cloud.json");
  let store: DashboardCloudStore = { profiles: {} };
  try {
    store = dashboardCloudStoreSchema.parse(JSON.parse(await fs.readFile(target, "utf8")));
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) throw error;
  }
  const existing = store.profiles[profile.name];
  store.current = profile.name;
  store.profiles[profile.name] = {
    ...profile,
    createdAt: existing?.createdAt ?? profile.createdAt,
    updatedAt: new Date().toISOString()
  };
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await fs.writeFile(target, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
}

function cloudGithubRepoFromCloud(input: CloudGithubRepository): {
  fullName: string;
  cloneUrl: string;
  defaultBranch: string;
  installationId: string;
  private: boolean;
  htmlUrl?: string;
  source: "vynodea-cloud";
} {
  return {
    fullName: input.fullName,
    cloneUrl: input.cloneUrl ?? `https://github.com/${input.fullName}.git`,
    defaultBranch: input.defaultBranch ?? "main",
    installationId: input.installationId,
    private: input.private === true,
    htmlUrl: input.htmlUrl,
    source: "vynodea-cloud"
  };
}

async function responseJson<T extends CloudApiErrorBody>(response: Response, schema: z.ZodType<T>, fallback: T): Promise<T> {
  const text = await response.text();
  if (!text) return fallback;
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : fallback;
  } catch {
    return schema.parse({ ...fallback, error: text.slice(0, 300) });
  }
}

function cloudApiError(response: Response, body: CloudApiErrorBody, fallback: string): string {
  const detail = typeof body.error === "string" && body.error ? body.error : `HTTP ${response.status}`;
  const recovery = [401, 403, 404].includes(response.status) ? " Reconnect Vynodea Remote from the GitHub screen." : "";
  const normalizedDetail = detail.endsWith(".") ? detail : `${detail}.`;
  return `${fallback} ${normalizedDetail}${recovery}`;
}

function cloudGithubInstallUrl(profile: DashboardCloudProfile): string {
  const url = new URL("/api/github/install/start", profile.controlUrl);
  url.searchParams.set("returnTo", "/");
  return url.href;
}

function normalizeCloudControlUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" && !isLoopbackHost(url.hostname)) throw new Error("Cloud control URL must use HTTPS.");
  return url.origin;
}

function optionalRuntimeSlug(input: string | null): string | undefined {
  return input && /^[a-z0-9-]{3,63}$/u.test(input) ? input : undefined;
}

function runtimeSlugFromPublicUrl(publicUrl: string): string | undefined {
  try {
    const [label] = new URL(publicUrl).hostname.split(".");
    const slug = label?.endsWith("-rt") ? label.slice(0, -"rt".length - 1) : label?.startsWith("rt-") ? label.slice("rt-".length) : label;
    return slug || undefined;
  } catch {
    return undefined;
  }
}

function setupOriginForDashboard(host: string, port: number): string {
  if (host === "::1") return `http://[::1]:${port}`;
  if (host === "localhost") return `http://localhost:${port}`;
  return `http://127.0.0.1:${port}`;
}

function base64Url(buffer: Buffer): string {
  return buffer.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function requestHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === "string") {
      headers.append(name, value);
    } else if (Array.isArray(value)) {
      for (const entry of value) headers.append(name, entry);
    }
  }
  return headers;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

async function serveStatic(input: { res: ServerResponse; url: URL; staticRoot: string }): Promise<void> {
  const pathname = input.url.pathname === "/" ? "/index.html" : input.url.pathname;
  const relative = pathname.replace(/^\/+/, "");
  if (relative.includes("..")) {
    sendText(input.res, 403, "Forbidden");
    return;
  }
  const filePath = path.join(input.staticRoot, relative);
  const root = await fs.realpath(input.staticRoot);
  const resolved = await fs.realpath(filePath).catch(() => undefined);
  if (!resolved || !isPathInside(root, resolved)) {
    sendText(input.res, 404, "Not found");
    return;
  }
  const body = await fs.readFile(resolved);
  sendBuffer(input.res, 200, body, contentType(resolved));
}

async function readJson<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  const body = await readBody(req, 100_000);
  let value: unknown = {};
  try {
    value = body ? JSON.parse(body) : {};
  } catch {
    throw new RuntimeError("Request body must be valid JSON.", "VALIDATION_ERROR", 400);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new RuntimeError(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join(", "), "VALIDATION_ERROR", 400);
  }
  return parsed.data;
}

function requiredString(input: unknown, name: string): string {
  if (typeof input !== "string" || !input.trim()) throw new Error(`${name} is required.`);
  return input;
}

function optionalString(input: unknown): string | undefined {
  return typeof input === "string" && input.trim() ? input : undefined;
}

function requiredPort(input: unknown, name: string): number {
  const port = typeof input === "number" ? input : typeof input === "string" ? Number(input.trim()) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`${name} must be a TCP port between 1 and 65535.`);
  return port;
}

function optionalGithubVisibility(input: unknown): GitHubRepoSource["visibility"] | undefined {
  return input === "public" || input === "private" || input === "internal" || input === "unknown" ? input : undefined;
}

function optionalLocalChangesMode(input: unknown): "fail" | "stash" | "discard" | "draft" | undefined {
  return input === "fail" || input === "stash" || input === "discard" || input === "draft" ? input : undefined;
}

function optionalAuditResult(input: unknown): "success" | "error" | "denied" | undefined {
  return input === "success" || input === "error" || input === "denied" ? input : undefined;
}

function optionalRisk(input: unknown): "safe" | "medium" | "high" | "blocked" | undefined {
  return input === "safe" || input === "medium" || input === "high" || input === "blocked" ? input : undefined;
}

async function optionalValue<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn();
  } catch {
    return fallback;
  }
}

function runtimeSummary(config: RuntimeConfig): DashboardRuntimeSummary {
  const localOrigin = `http://${config.httpHost}:${config.httpPort}`;
  return {
    dataDir: config.dataDir,
    workspaceRoot: config.workspaceRoot,
    runtimeLogPath: config.runtimeLogPath,
    auditLogPath: config.auditLogPath,
    mcpUrl: `${localOrigin}/mcp`,
    httpHost: config.httpHost,
    httpPort: config.httpPort,
    publicUrl: config.publicUrl,
    oauthEnabled: config.oauthEnabled,
    oauthMode: config.oauthMode,
    githubAppConfigured: Boolean(config.githubInstallationToken || (config.githubAppId && (config.githubAppPrivateKey || config.githubAppPrivateKeyPath))),
    approvalRespondEnabled: Boolean(config.approvalSecret),
    approvalRiskThreshold: config.approvalRiskThreshold ?? "never"
  };
}

async function saveApprovalSecret(config: RuntimeConfig, secret: string): Promise<void> {
  await saveApprovalSettings(config, { secret });
}

async function saveApprovalSettings(config: RuntimeConfig, input: { secret?: string; riskThreshold?: RuntimeConfig["approvalRiskThreshold"] }): Promise<void> {
  const target = config.approvalSecretPath ?? path.join(config.dataDir, "approval.json");
  await fs.mkdir(path.dirname(target), { recursive: true });
  const existing = await readApprovalSettings(config);
  const next = approvalSettingsSchema.parse({
    ...existing,
    ...(input.secret !== undefined ? { secret: input.secret } : {}),
    ...(input.riskThreshold !== undefined ? { riskThreshold: input.riskThreshold } : {}),
    updatedAt: new Date().toISOString()
  });
  await fs.writeFile(target, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  await fs.chmod(target, 0o600).catch(() => undefined);
  if (input.secret !== undefined) config.approvalSecret = input.secret;
  if (input.riskThreshold !== undefined) config.approvalRiskThreshold = input.riskThreshold;
}

async function readApprovalSettings(config: RuntimeConfig): Promise<ApprovalSettings> {
  const target = config.approvalSecretPath ?? path.join(config.dataDir, "approval.json");
  try {
    return approvalSettingsSchema.parse(JSON.parse(await fs.readFile(target, "utf8")));
  } catch {
    return {};
  }
}

async function readForm(req: IncomingMessage): Promise<LoginForm> {
  const body = await readBody(req, 20_000);
  const params = new URLSearchParams(body);
  return loginFormSchema.parse(Object.fromEntries(params.entries()));
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error("Request body too large.");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function statusForError(error: unknown): number {
  if (error instanceof RuntimeError) {
    if (error.httpStatus >= 400 && error.httpStatus <= 599) return error.httpStatus;
    if (error.code === "NOT_FOUND") return 404;
    if (error.code === "POLICY_DENIED") return 403;
  }
  return 500;
}

function sendText(res: ServerResponse, status: number, body: string, contentTypeValue = "text/plain; charset=utf-8", headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": contentTypeValue, ...headers });
  res.end(body);
}

function sendBuffer(res: ServerResponse, status: number, body: Buffer, contentTypeValue: string): void {
  res.writeHead(status, { "content-type": contentTypeValue });
  res.end(body);
}

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function contentType(filePath: string): string {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (filePath.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

function wantsHtml(req: IncomingMessage): boolean {
  const accept = req.headers.accept ?? "";
  return accept.includes("text/html") || accept.includes("*/*");
}

function isAuthenticated(req: IncomingMessage, tokenHash: string | undefined): boolean {
  if (!tokenHash) return true;
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) {
    return timingSafeEqual(sha256(header.slice("Bearer ".length)), tokenHash);
  }
  const cookie = parseCookies(req.headers.cookie ?? "").vynodea_dashboard_session;
  if (!cookie) return false;
  return timingSafeEqual(cookie, tokenHash);
}

function parseCookies(header: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (!key) continue;
    cookies[key] = decodeURIComponent(rest.join("="));
  }
  return cookies;
}

function sessionCookie(tokenHash: string, secure: boolean): string {
  const parts = [
    `vynodea_dashboard_session=${encodeURIComponent(tokenHash)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax"
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function timingSafeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  if (leftBuffer.length !== rightBuffer.length) return false;
  return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function loginHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Dashboard Login — Vynodea</title>
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500&family=Outfit:wght@400;600;700&display=swap" rel="stylesheet">
    <style>
      :root {
        --bg: #faf9f7;
        --surface: #ffffff;
        --surface-hover: #f5f5f4;
        --text-primary: #1c1917;
        --text-secondary: #78716c;
        --text-tertiary: #a8a29e;
        --border: #e7e5e4;
        --border-focus: #0f766e;
        --primary: #0f766e;
        --primary-hover: #115e59;
        --primary-soft: #ccfbf1;
        --shadow-md: 0 4px 12px -2px rgb(0 0 0 / 0.06);
        --shadow-lg: 0 12px 24px -4px rgb(0 0 0 / 0.08);
        --radius-md: 10px;
        --radius-sm: 6px;
        --font-display: "Outfit", ui-sans-serif, system-ui, sans-serif;
        --font-body: "DM Sans", ui-sans-serif, system-ui, sans-serif;
      }
      * { box-sizing: border-box; margin: 0; }
      body {
        font-family: var(--font-body);
        font-size: 0.875rem;
        line-height: 1.6;
        color: var(--text-primary);
        background: var(--bg);
        min-height: 100vh;
        display: grid;
        place-items: center;
        padding: 1.5rem;
        -webkit-font-smoothing: antialiased;
        -moz-osx-font-smoothing: grayscale;
      }
      .card {
        width: min(26rem, 100%);
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: var(--radius-md);
        box-shadow: var(--shadow-lg);
        padding: 2rem;
        display: flex;
        flex-direction: column;
        gap: 1.5rem;
        animation: fade-up 0.5s ease forwards;
      }
      .brand {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 0.75rem;
        text-align: center;
      }
      .brand-mark {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 3rem;
        height: 3rem;
        border-radius: var(--radius-md);
        background: linear-gradient(135deg, var(--primary) 0%, var(--primary-hover) 100%);
        color: #fff;
        font-family: var(--font-display);
        font-weight: 700;
        font-size: 1.5rem;
        box-shadow: 0 2px 8px rgba(15, 118, 110, 0.25);
      }
      .brand h1 {
        font-family: var(--font-display);
        font-size: 1.25rem;
        font-weight: 600;
        letter-spacing: -0.01em;
      }
      .brand p {
        color: var(--text-secondary);
        font-size: 0.85rem;
      }
      form {
        display: flex;
        flex-direction: column;
        gap: 1rem;
      }
      label {
        display: flex;
        flex-direction: column;
        gap: 0.35rem;
        font-size: 0.82rem;
        font-weight: 500;
        color: var(--text-secondary);
      }
      input {
        width: 100%;
        min-height: 2.5rem;
        padding: 0.65rem 0.85rem;
        font-family: var(--font-body);
        font-size: 0.9rem;
        color: var(--text-primary);
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
        outline: none;
        transition: all 0.15s ease;
      }
      input::placeholder { color: var(--text-tertiary); }
      input:focus {
        border-color: var(--border-focus);
        box-shadow: 0 0 0 3px var(--primary-soft);
      }
      button[type="submit"] {
        width: 100%;
        min-height: 2.5rem;
        padding: 0.6rem 1rem;
        font-family: var(--font-body);
        font-size: 0.9rem;
        font-weight: 500;
        color: #fff;
        background: var(--primary);
        border: 1px solid var(--primary);
        border-radius: var(--radius-sm);
        cursor: pointer;
        transition: all 0.15s ease;
        box-shadow: 0 1px 3px rgba(15, 118, 110, 0.2);
      }
      button[type="submit"]:hover {
        background: var(--primary-hover);
        border-color: var(--primary-hover);
        box-shadow: 0 4px 10px rgba(15, 118, 110, 0.25);
        transform: translateY(-1px);
      }
      @keyframes fade-up {
        from { opacity: 0; transform: translateY(12px); }
        to { opacity: 1; transform: translateY(0); }
      }
    </style>
  </head>
  <body>
    <div class="card">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">V</span>
        <div>
          <h1>Vynodea</h1>
          <p>Dashboard access token required.</p>
        </div>
      </div>
      <form method="post" action="/login">
        <label>
          Dashboard token
          <input required type="password" name="token" autocomplete="current-password" placeholder="Enter your dashboard token">
        </label>
        <button type="submit">Sign in</button>
      </form>
    </div>
  </body>
</html>`;
}

export {
  sendJson,
  sendText,
  readJson,
  requiredString,
  optionalString,
  requiredPort,
  normalizeCloudControlUrl,
  base64Url,
  optionalValue,
  cloudGithubConfig,
  combineGithubStatus,
  runtimeSummary,
  saveApprovalSecret,
  saveApprovalSettings,
  optionalAuditResult,
  optionalRisk,
  cloudGithubTokenForRepo,
  cloudGithubTokenForPrDraft,
  findGithubRepoSource,
  findGithubRepoSourceForWorkspace,
  listCloudGithubRepositories,
  optionalGithubVisibility,
  optionalLocalChangesMode,
};
