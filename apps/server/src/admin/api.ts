// SPDX-License-Identifier: Apache-2.0
import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import type { RuntimeController } from "../runtime/runtimeController.js";
import type { AuditLogger } from "../audit/auditLogger.js";
import type { RuntimeConfig } from "../config.js";
import fs from "node:fs/promises";
import path from "node:path";

import { RuntimeError, approvalModeSchema, approvalResponseSchema, auditResultSchema, completeOnboardingSchema, permissionModeSchema, updateApprovalPolicySchema } from "@vynodea/shared";
import { runAsOperator } from "../runtime/actorContext.js";
import { grantActive, parseDuration, runtimeBypassGrant } from "../policy/permissions.js";
import { completeOnboarding, onboardingState, updateApprovalPolicy } from "../policy/approvalSettings.js";
import {
  cloudGithubConfig,
  cloudGithubTokenForPrDraft,
  cloudGithubTokenForRepo,
  cloudGithubTokenForWorkspace,
  combineGithubStatus,
  findGithubRepoSourceByFullName,
  listCloudGithubRepositories
} from "./cloudGithub.js";

const clientUrlsSchema = z.object({
  local: z.string(),
  remote: z.string().nullable(),
  mcpLocal: z.string(),
  mcpRemote: z.string().nullable()
});

const clientSetupSchema = z.array(z.object({
  title: z.string(),
  mode: z.string(),
  value: z.string()
}));

const runtimeSummarySchema = z.object({
  status: z.string(),
  version: z.string(),
  workspaceCount: z.number(),
  processCount: z.number(),
  serviceCount: z.number(),
  dockerAvailable: z.boolean(),
  approvalCount: z.number(),
  setupCacheCount: z.number(),
  clientUrls: clientUrlsSchema,
  clientSetup: clientSetupSchema,
  integrity: z.object({ ok: z.boolean(), problems: z.array(z.string()) }),
  bypass: z.object({
    runtime: z.object({ since: z.string(), until: z.string().optional() }).nullable(),
    workspaces: z.array(z.object({ id: z.string(), name: z.string(), until: z.string().optional() }))
  }),
  cloud: z.object({
    configured: z.boolean(),
    profileName: z.string().optional(),
    publicUrl: z.string().optional(),
    controlUrl: z.string().optional()
  }).optional()
});

const generalConfigSchema = z.object({
  branchFormat: z.string().min(1).max(160).default("vynodea/{name}"),
  diffDisplay: z.enum(["unified", "split"]).default("unified"),
  notifications: z.boolean().default(true)
});

const execResultSchema = z.object({
  exitCode: z.number(),
  stdout: z.string(),
  stderr: z.string()
});

const openFolderSchema = z.object({
  path: z.string().min(1),
  name: z.string().optional(),
  permissionMode: permissionModeSchema.optional(),
  approvalMode: approvalModeSchema.optional(),
  network: z.boolean().optional(),
  docker: z.boolean().optional()
});

const accessUpdateSchema = z.object({
  permissionMode: permissionModeSchema.optional(),
  approvalMode: approvalModeSchema.optional(),
  network: z.boolean().optional(),
  readableDirs: z.array(z.string()).optional(),
  writableDirs: z.array(z.string()).optional(),
  restrictReads: z.boolean().optional()
});

const allowedRootSchema = z.object({ path: z.string().min(1) });

const passwordSchema = z.object({ password: z.string().optional() });

// null lets the app use every workspace.
const appWorkspacesSchema = z.object({ workspaceIds: z.array(z.string().min(1)).nullable() });

const bypassSchema = z.object({
  password: z.string().optional(),
  for: z.string().optional(),
  acknowledgeRemote: z.boolean().optional()
});

const ruleSchema = z.object({
  effect: z.enum(["allow", "ask", "deny"]),
  tool: z.enum(["exec", "read", "write"]),
  pattern: z.string().min(1),
  workspaceId: z.string().optional()
});

const createWorkspaceSchema = z.object({
  name: z.string().min(1).max(63).regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/),
  projectName: z.string().optional(),
  template: z.string().optional(),
  runtimeProvider: z.enum(["docker", "podman", "containerd", "device"]).optional(),
  permissionMode: permissionModeSchema.optional()
});

const updateProfileSchema = z.object({
  runtimeProvider: z.enum(["docker", "podman", "containerd", "device"]).optional(),
  permissionMode: permissionModeSchema.optional(),
  runtimeImage: z.string().optional(),
  networkPolicy: z.enum(["offline", "open"]).optional(),
  runtimeEnv: z.record(z.string(), z.string()).optional(),
  setupPackagePresets: z.array(z.string()).optional(),
  setupPackages: z.array(z.string()).optional(),
  setupSecretNames: z.array(z.string()).optional()
});

const setSecretSchema = z.object({
  name: z.string().min(1),
  value: z.string(),
  setup: z.boolean().optional()
});

const gitCommitSchema = z.object({
  message: z.string().min(1),
  paths: z.array(z.string()).optional(),
  includeUntracked: z.boolean().optional()
});

const gitStashSchema = z.object({
  message: z.string().optional(),
  includeUntracked: z.boolean().optional()
});

const addRepoSchema = z.object({
  fullName: z.string().min(1),
  targetBranch: z.string().optional(),
  installationId: z.string().optional(),
  cloneUrl: z.string().optional()
});

const createPrDraftSchema = z.object({
  title: z.string().min(1),
  workspaceId: z.string().min(1),
  targetBranch: z.string().optional(),
  branchName: z.string().optional(),
  description: z.string().optional()
});

const updatePrDraftSchema = z.object({
  title: z.string().optional(),
  description: z.string().optional(),
  branchName: z.string().optional(),
  targetBranch: z.string().optional(),
  paths: z.array(z.string()).optional()
});

const pruneCachesSchema = z.object({ mode: z.enum(["stale", "all"]).optional() });
const refreshGithubSchema = z.object({ authToken: z.string().optional(), localChanges: z.enum(["fail", "stash", "discard", "draft"]).optional() });
const githubAppConfigSchema = z.object({
  appId: z.string().optional(),
  slug: z.string().optional(),
  privateKey: z.string().optional(),
  privateKeyPath: z.string().optional(),
  installationToken: z.string().optional()
});
const previewOpenSchema = z.object({ port: z.number().int().positive(), workspaceId: z.string().optional() });
const browserSchema = z.object({ workspaceId: z.string().optional(), url: z.string().optional(), port: z.number().optional(), width: z.number().optional(), height: z.number().optional(), timeoutMs: z.number().optional() });
const processCleanupSchema = z.object({ workspaceId: z.string().optional() });
const stashRefSchema = z.object({ ref: z.string().optional() });
const browserClickSchema = z.object({ selector: z.string().optional(), text: z.string().optional(), workspaceId: z.string().optional() });
const browserTypeSchema = z.object({ selector: z.string().min(1), text: z.string().min(1), workspaceId: z.string().optional() });
const browserCloseSchema = z.object({ workspaceId: z.string().optional() });
const workspaceIdQuerySchema = z.object({ workspaceId: z.string().optional() });
const processListQuerySchema = z.object({ workspaceId: z.string().optional(), all: z.enum(["true", "false"]).optional() });
const workspaceFileQuerySchema = z.object({ path: z.string().optional() });
const githubWorkspaceSchema = z.object({
  workspaceName: z.string().optional(),
  branch: z.string().optional(),
  runtimeProvider: z.enum(["docker", "podman", "containerd", "device"]).optional(),
  permissionMode: permissionModeSchema.optional()
});
const workspaceSetupSchema = z.object({ script: z.string().optional(), enabled: z.boolean().optional(), cacheEnabled: z.boolean().optional() });
const workspaceMaintenanceSchema = z.object({ script: z.string().optional(), enabled: z.boolean().optional(), failurePolicy: z.enum(["continue", "fail"]).optional() });
const dependencyInstallSchema = z.object({ packageManager: z.string().optional() });
const dependencyAddSchema = z.object({ name: z.string().min(1), dev: z.boolean().optional(), packageManager: z.string().optional() });
const packageScriptRunSchema = z.object({ script: z.string().min(1), args: z.array(z.string()).optional() });
const taskStatusSchema = z.enum(["todo", "in_progress", "done"]);
const taskQuerySchema = z.object({ status: taskStatusSchema.optional() });
const taskCreateSchema = z.object({ title: z.string().min(1), description: z.string().optional() });
const taskUpdateSchema = z.object({ title: z.string().optional(), description: z.string().optional(), status: taskStatusSchema.optional() });

const auditQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(1000).default(100),
  result: auditResultSchema.optional(),
  tool: z.string().optional(),
  workspaceId: z.string().optional()
});

async function optionalValue<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try { return await fn(); } catch { return fallback; }
}

interface AdminCloudProfile {
  configured: true;
  profileName: string;
  publicUrl: string;
  controlUrl: string;
}

const savedCloudProfileSchema = z.object({
  name: z.string().optional(),
  publicUrl: z.string().optional(),
  controlUrl: z.string().optional()
});

const savedCloudConfigSchema = z.object({
  current: z.string().optional(),
  profiles: z.record(z.string(), savedCloudProfileSchema).optional()
});

async function loadCloudProfile(config: RuntimeConfig): Promise<AdminCloudProfile | null> {
  try {
    const raw = await fs.readFile(path.join(config.dataDir, "cloud.json"), "utf8");
    const data = savedCloudConfigSchema.parse(JSON.parse(raw));
    const current = data.current ?? "default";
    const profile = data.profiles?.[current];
    if (!profile) return null;
    return {
      configured: true,
      profileName: String(profile.name ?? current),
      publicUrl: String(profile.publicUrl ?? ""),
      controlUrl: String(profile.controlUrl ?? "")
    };
  } catch {
    return null;
  }
}

export type ClientUrls = z.infer<typeof clientUrlsSchema>;
export type DashboardClientSetup = z.infer<typeof clientSetupSchema>;
export type DashboardGeneralConfig = z.infer<typeof generalConfigSchema>;

const dashboardConfigFileSchema = generalConfigSchema.partial();

type GeneralConfig = DashboardGeneralConfig;
type DashboardErrorStatus = 400 | 401 | 403 | 404 | 409 | 429 | 500;

function dashboardOrigin(config: RuntimeConfig): string {
  return `http://${config.httpHost}:${config.httpPort}`;
}

function buildClientUrls(config: RuntimeConfig, cloud?: AdminCloudProfile | null): ClientUrls {
  const localOrigin = dashboardOrigin(config);
  const publicUrl = cloud?.publicUrl || config.publicUrl || localOrigin;
  const remoteUrl = publicUrl !== localOrigin ? publicUrl : null;
  return {
    local: localOrigin,
    remote: remoteUrl,
    mcpLocal: `${localOrigin}/mcp`,
    mcpRemote: remoteUrl ? `${remoteUrl}/mcp` : null
  };
}

function buildClientSetup(clientUrls: ClientUrls): z.infer<typeof clientSetupSchema> {
  const stdioConfig = JSON.stringify({ command: "vynodea", args: ["mcp", "--stdio"] }, null, 2);
  const cursorConfig = JSON.stringify({ mcpServers: { vynodea: { command: "vynodea", args: ["mcp", "--stdio"] } } }, null, 2);
  const remoteMcp = clientUrls.mcpRemote;
  return [
    { title: "Claude", mode: "stdio", value: stdioConfig },
    { title: "ChatGPT", mode: remoteMcp ? "remote OAuth" : "remote setup", value: remoteMcp ?? "vynodea remote login\nvynodea remote connect" },
    { title: "Cursor", mode: "stdio", value: cursorConfig },
    { title: "Antigravity", mode: "stdio", value: "agy mcp add vynodea vynodea mcp --stdio" },
    { title: "stdio clients", mode: "command", value: "vynodea mcp --stdio" }
  ];
}

async function readDashboardConfig(config: RuntimeConfig): Promise<Partial<GeneralConfig>> {
  try {
    return dashboardConfigFileSchema.parse(JSON.parse(await fs.readFile(path.join(config.dataDir, "config.json"), "utf8")));
  } catch {
    return {};
  }
}

async function loadGeneralConfig(config: RuntimeConfig): Promise<GeneralConfig> {
  return generalConfigSchema.parse(await readDashboardConfig(config));
}

async function saveGeneralConfig(config: RuntimeConfig, input: Partial<GeneralConfig>): Promise<GeneralConfig> {
  const cfgPath = path.join(config.dataDir, "config.json");
  await fs.mkdir(path.dirname(cfgPath), { recursive: true });
  const existing = await readDashboardConfig(config);
  const next = generalConfigSchema.parse({
    ...existing,
    ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined))
  });
  await fs.writeFile(cfgPath, JSON.stringify(next, null, 2));
  return next;
}

async function dashboardGithubStatus(controller: RuntimeController, config: RuntimeConfig) {
  const [status, repos, remote] = await Promise.all([
    controller.githubStatus(),
    controller.listGithubRepositories(),
    cloudGithubConfig(config)
  ]);
  return combineGithubStatus(status, remote, repos);
}

async function syncGithubInstalledRepositories(controller: RuntimeController, config: RuntimeConfig) {
  const status = await controller.githubStatus();
  if (status.localConfigPresent || status.appConfigured || status.canSyncInstalledRepositories) {
    return controller.syncGithubAppRepositories();
  }
  const remote = await cloudGithubConfig(config);
  if (remote.configured && !remote.canSyncRepositories) {
    throw new RuntimeError(
      remote.message ?? "Vynodea Remote is connected, but no GitHub App installation is linked to this Remote account.",
      "GITHUB_REMOTE_INSTALLATION_NOT_LINKED",
      409
    );
  }
  const remoteRepositories = await listCloudGithubRepositories(config);
  if (!remoteRepositories) {
    throw new RuntimeError("Vynodea Remote is not configured. Connect this machine before syncing installed repositories.", "GITHUB_REMOTE_NOT_CONFIGURED", 400);
  }
  const repositories = [];
  for (const repo of remoteRepositories) {
    repositories.push(
      await controller.addGithubRepository({
        fullName: repo.fullName,
        cloneUrl: repo.cloneUrl,
        defaultBranch: repo.defaultBranch,
        installationId: repo.installationId,
        visibility: repo.private ? "private" : "public"
      })
    );
  }
  return { synced: repositories.length, repositories };
}

async function remoteGithubTokenForFullName(controller: RuntimeController, config: RuntimeConfig, fullName: string, purpose: "clone" | "pull_request"): Promise<string | undefined> {
  const status = await controller.githubStatus();
  if (status.appConfigured) return undefined;
  const repo = await findGithubRepoSourceByFullName(controller, fullName);
  return repo ? cloudGithubTokenForRepo(config, repo, purpose) : undefined;
}

async function remoteGithubTokenForWorkspace(controller: RuntimeController, config: RuntimeConfig, workspaceId: string): Promise<string | undefined> {
  const status = await controller.githubStatus();
  if (status.appConfigured) return undefined;
  return cloudGithubTokenForWorkspace(config, controller, workspaceId);
}

async function remoteGithubTokenForDraft(controller: RuntimeController, config: RuntimeConfig, draftId: string): Promise<string | undefined> {
  const status = await controller.githubStatus();
  if (status.appConfigured) return undefined;
  return cloudGithubTokenForPrDraft(config, controller, draftId);
}

async function readWorkspaceFiles(controller: RuntimeController, workspaceId: string, requestedPath: string): Promise<WorkspaceFilesResponse> {
  const filePath = requestedPath.replace(/^\//, "");
  try {
    if (!filePath) {
      const entries = await controller.listDirectory(workspaceId, "");
      return { type: "directory", path: "", entries };
    }
    const content = await controller.readWorkspaceFile(workspaceId, filePath);
    return { type: "file", path: filePath, content };
  } catch (e) {
    try {
      const entries = await controller.listDirectory(workspaceId, filePath);
      return { type: "directory", path: filePath, entries };
    } catch {
      throw e;
    }
  }
}

function runtimeErrorStatus(status: number): DashboardErrorStatus {
  switch (status) {
    case 400:
    case 401:
    case 403:
    case 404:
    case 409:
    case 429:
      return status;
    default:
      return 500;
  }
}

function formatPrBranchName(template: string, title: string, date = new Date()): string {
  const yyyy = String(date.getFullYear());
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  const safeTitle = title.trim() || "change";
  return template
    .replaceAll("{name}", safeTitle)
    .replaceAll("{date}", `${yyyy}-${mm}-${dd}`)
    .replaceAll("{time}", `${hh}${min}`)
    .trim();
}

interface DashboardApiDeps {
  controller: RuntimeController;
  audit: AuditLogger;
  config: RuntimeConfig;
}

export function createDashboardApi({ controller, audit, config }: DashboardApiDeps) {
  const app = new Hono().basePath("/api");

  app.onError((error, c) => {
    if (error instanceof RuntimeError) {
      return c.json({ error: error.message }, runtimeErrorStatus(error.httpStatus));
    }
    if (error instanceof z.ZodError) {
      return c.json({ error: error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", ") }, 400);
    }
    console.error(error);
    return c.json({ error: "Internal error" }, 500);
  });

  app.use(async (_c, next) => {
    await runAsOperator(() => next());
  });

  const routes = app
    .get("/summary", async (c) => {
    const [workspaces, approvals, prDrafts, githubRepos, processes, templates, cloud, runtimeCapabilities] = await Promise.all([
      controller.listWorkspaces(),
      controller.listApprovals(),
      controller.listPullRequestDrafts({ all: true }),
      controller.listGithubRepositories(),
      optionalValue(() => controller.listProcesses({ all: true }), []),
      controller.listTemplates(),
      loadCloudProfile(config),
      controller.runtimeCapabilities()
    ]);
    const dockerAvailable = runtimeCapabilities.find((capability) => capability.provider === "docker")?.available ?? false;
    const clientUrls = buildClientUrls(config, cloud);
    const summary = {
      runtime: {
        status: "running",
        version: "0.1.0",
        workspaceCount: workspaces.length,
        processCount: processes.length,
        serviceCount: 0,
        dockerAvailable,
        approvalCount: approvals.filter((item) => item.status === "pending").length,
        setupCacheCount: 0,
        clientUrls,
        clientSetup: buildClientSetup(clientUrls),
        runtimeCapabilities,
        cloud: cloud ?? undefined
      },
      workspaces,
      approvals,
      prDrafts,
      githubRepos,
      processes,
      templates,
      audit: await audit.list({ limit: 25 }),
      cloud: cloud ?? undefined
    };
    return c.json(summary);
  })
    .get("/status", async (c) => {
    const cloud = await loadCloudProfile(config);
    const clientUrls = buildClientUrls(config, cloud);
    const [workspaces, processes, approvals, runtimeCapabilities] = await Promise.all([
      controller.listWorkspaces(),
      optionalValue(() => controller.listProcesses({ all: true }), []),
      optionalValue(() => controller.listApprovals(), []),
      controller.runtimeCapabilities()
    ]);
    const dockerAvailable = runtimeCapabilities.find((capability) => capability.provider === "docker")?.available ?? false;
    return c.json(runtimeSummarySchema.parse({
      status: "running",
      version: "0.1.0",
      workspaceCount: workspaces.length,
      processCount: processes.length,
      serviceCount: 0,
      dockerAvailable,
      approvalCount: approvals.filter((item) => item.status === "pending").length,
      setupCacheCount: 0,
      clientUrls,
      clientSetup: buildClientSetup(clientUrls),
      integrity: await controller.policyIntegrity(),
      bypass: {
        runtime: runtimeBypassGrant() ?? null,
        workspaces: workspaces
          .filter((workspace) => grantActive(workspace.bypassGrant))
          .map((workspace) => ({ id: workspace.id, name: workspace.name, until: workspace.bypassGrant?.until }))
      },
      cloud: cloud ?? undefined
    }));
  })
    .get("/client-urls", async (c) => {
    return c.json(buildClientUrls(config, await loadCloudProfile(config)));
  })
    .get("/cloud/profile", async (c) => {
    const cloud = await loadCloudProfile(config);
    return c.json(cloud ?? { configured: false });
  })

    .get("/templates", async (c) => c.json(await controller.listTemplates()))
    .get("/storage", async (c) => {
    const workspaceId = c.req.query("workspaceId");
    if (!workspaceId) return c.json({ error: "workspaceId required" }, 400);
    return c.json(await controller.storageStatus({ workspaceId }));
  })

    .get("/setup-package-presets", (c) => c.json(controller.listSetupPackagePresets()))
    .get("/runtime-image-presets", (c) => c.json(controller.listRuntimeImagePresets()))
    .get("/runtime-capabilities", async (c) => c.json(await controller.runtimeCapabilities()))
    .get("/setup-script-templates", (c) => c.json(controller.listSetupScriptTemplates()))

    .get("/workspaces", async (c) => c.json(await controller.listWorkspaces()))
    .post("/workspaces", zValidator("json", createWorkspaceSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(await controller.createWorkspace(body), 201);
  })
    .post("/folders/open", zValidator("json", openFolderSchema), async (c) => {
    return c.json(await controller.openFolder(c.req.valid("json")), 201);
  })
    .get("/workspaces/:id/access", async (c) => c.json(await controller.workspaceAccess(c.req.param("id"))))
    .post("/workspaces/:id/access", zValidator("json", accessUpdateSchema), async (c) => {
    return c.json(await controller.updateWorkspaceAccess({ workspaceId: c.req.param("id"), ...c.req.valid("json") }));
  })
    .get("/workspaces/:id/checkpoints", async (c) => c.json(await controller.listCheckpoints({ workspaceId: c.req.param("id") })))
    .post("/workspaces/:id/checkpoints", async (c) => c.json(await controller.createCheckpoint({ workspaceId: c.req.param("id") })))
    .post("/workspaces/:id/checkpoints/:checkpointId/restore", async (c) => {
    return c.json(await controller.restoreCheckpoint({ workspaceId: c.req.param("id"), checkpointId: c.req.param("checkpointId") }));
  })
    .post("/workspaces/:id/bypass", zValidator("json", bypassSchema), async (c) => {
    const body = c.req.valid("json");
    const remote = buildClientUrls(config, await loadCloudProfile(config)).remote;
    if (remote && !body.acknowledgeRemote) {
      return c.json({ error: `This runtime is reachable through Vynodea Remote (${remote}). In bypass, anyone holding a connected client's token can run any command on this machine.`, remote }, 409);
    }
    const forMs = body.for ? parseDuration(body.for) : undefined;
    return c.json(await controller.enableBypass({ workspaceId: c.req.param("id"), forMs, password: body.password }));
  })
    .delete("/workspaces/:id/bypass", async (c) => c.json(await controller.disableBypass({ workspaceId: c.req.param("id") })))
    .get("/permissions/bypass-lock", async (c) => c.json({ lock: (await controller.bypassLock()) ?? null }))
    .post("/permissions/bypass-lock", zValidator("json", passwordSchema), async (c) => {
    return c.json({ lock: await controller.lockBypass({ password: c.req.valid("json").password, source: "dashboard" }) });
  })
    .post("/permissions/bypass-lock/remove", zValidator("json", passwordSchema), async (c) => {
    await controller.unlockBypass({ password: c.req.valid("json").password });
    return c.json({ lock: null });
  })
    .post("/permissions/reseal", zValidator("json", passwordSchema), async (c) => {
    await controller.resealPolicy(c.req.valid("json").password);
    return c.json(await controller.policyIntegrity());
  })
    .get("/permissions/keep-default-denies", async (c) => c.json({ keep: await controller.keepDefaultDenies() }))
    .put("/permissions/keep-default-denies", zValidator("json", z.object({ keep: z.boolean() })), async (c) => {
    return c.json({ keep: await controller.setKeepDefaultDenies(c.req.valid("json").keep) });
  })
    .get("/permissions/roots", async (c) => c.json(await controller.allowedRoots()))
    .post("/permissions/roots", zValidator("json", allowedRootSchema), async (c) => c.json(await controller.addAllowedRoot(c.req.valid("json").path)))
    .post("/permissions/roots/remove", zValidator("json", allowedRootSchema), async (c) => c.json(await controller.removeAllowedRoot(c.req.valid("json").path)))
    .get("/permissions/rules", async (c) => c.json(await controller.listRules()))
    .post("/permissions/rules", zValidator("json", ruleSchema), async (c) => c.json(await controller.addRule(c.req.valid("json")), 201))
    .delete("/permissions/rules/:id", async (c) => c.json(await controller.removeRule(c.req.param("id"))))
    .delete("/workspaces/:id", async (c) => {
    return c.json(await controller.deleteWorkspace({ workspaceId: c.req.param("id") }));
  })
    .post("/workspaces/:id/start", async (c) => {
    return c.json(await controller.startWorkspace(c.req.param("id")));
  })
    .post("/workspaces/:id/stop", async (c) => {
    return c.json(await controller.stopWorkspace(c.req.param("id")));
  })
    .post("/workspaces/:id/recreate", async (c) => {
    return c.json(await controller.recreateWorkspace({ workspaceId: c.req.param("id") }));
  })

    .post("/workspaces/:id/profile", zValidator("json", updateProfileSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(await controller.updateWorkspaceProfile({ workspaceId: c.req.param("id"), ...body }));
  })

    .get("/workspaces/:id/secrets", async (c) => {
    return c.json(await controller.listSecrets({ workspaceId: c.req.param("id") }));
  })
    .post("/workspaces/:id/secrets", zValidator("json", setSecretSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(await controller.setSecret({ workspaceId: c.req.param("id"), ...body }));
  })
    .delete("/workspaces/:id/secrets/:name", async (c) => {
    return c.json(await controller.deleteSecret({ workspaceId: c.req.param("id"), name: c.req.param("name") }));
  })

    .post("/workspaces/:id/setup", zValidator("json", workspaceSetupSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(await controller.updateWorkspaceSetup({
      workspaceId: c.req.param("id"),
      script: typeof body.script === "string" ? body.script : "",
      enabled: body.enabled === true,
      cacheEnabled: body.cacheEnabled !== false
    }));
  })
    .post("/workspaces/:id/setup/run", async (c) => {
    return c.json(await controller.runWorkspaceSetup({ workspaceId: c.req.param("id") }));
  })
    .get("/workspaces/:id/setup/doctor", async (c) => {
    return c.json(await controller.workspaceSetupDoctor({ workspaceId: c.req.param("id") }));
  })
    .get("/workspaces/:id/setup/log", async (c) => {
    const result = await controller.workspaceSetupLog({ workspaceId: c.req.param("id") });
    return c.json({ workspaceId: result.workspaceId, logPath: result.logPath, content: result.content });
  })
    .post("/workspaces/:id/setup/cache/clear", async (c) => {
    return c.json(await controller.clearWorkspaceSetupCache({ workspaceId: c.req.param("id") }));
  })

    .post("/workspaces/:id/maintenance", zValidator("json", workspaceMaintenanceSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(await controller.updateWorkspaceMaintenance({
      workspaceId: c.req.param("id"),
      script: typeof body.script === "string" ? body.script : "",
      enabled: body.enabled === true,
      failurePolicy: body.failurePolicy === "fail" ? "fail" : "continue"
    }));
  })
    .post("/workspaces/:id/maintenance/run", async (c) => {
    return c.json(await controller.runWorkspaceMaintenance({ workspaceId: c.req.param("id") }));
  })
    .get("/workspaces/:id/maintenance/log", async (c) => {
    const result = await controller.workspaceMaintenanceLog({ workspaceId: c.req.param("id") });
    return c.json({ workspaceId: result.workspaceId, logPath: result.logPath, content: result.content });
  })

    .get("/workspaces/:id/files", zValidator("query", workspaceFileQuerySchema), async (c) => {
    return c.json(await readWorkspaceFiles(controller, c.req.param("id"), c.req.valid("query").path ?? ""));
  })
    .get("/workspaces/:id/files/*", async (c) => {
    return c.json(await readWorkspaceFiles(controller, c.req.param("id"), c.req.param("*") || ""));
  })

    .get("/processes", zValidator("query", processListQuerySchema), async (c) => {
    const query = c.req.valid("query");
    return c.json(await controller.listProcesses(query.workspaceId ? { workspaceId: query.workspaceId } : { all: query.all !== "false" }));
  })
    .post("/processes/cleanup", zValidator("json", processCleanupSchema), async (c) => {
    const body = c.req.valid("json");
    const wsId = body.workspaceId || c.req.query("workspaceId") || "";
    return c.json(await controller.cleanupProcesses({ workspaceId: wsId }));
  })
    .get("/processes/:id/logs", zValidator("query", workspaceIdQuerySchema), async (c) => {
    return c.text((await controller.processLogs({ workspaceId: c.req.valid("query").workspaceId ?? "", processId: c.req.param("id") })).text);
  })
    .post("/processes/:id/stop", zValidator("query", workspaceIdQuerySchema), async (c) => {
    return c.json(await controller.stopProcess({ workspaceId: c.req.valid("query").workspaceId ?? "", processId: c.req.param("id") }));
  })

    .get("/services", zValidator("query", workspaceIdQuerySchema), async (c) => {
    return c.json(await controller.listServices({ workspaceId: c.req.valid("query").workspaceId ?? "" }));
  })
    .post("/services/:service/start", zValidator("query", workspaceIdQuerySchema), async (c) => {
    return c.json(await controller.startService({ workspaceId: c.req.valid("query").workspaceId ?? "", service: c.req.param("service") }));
  })
    .post("/services/:service/stop", zValidator("query", workspaceIdQuerySchema), async (c) => {
    return c.json(await controller.stopService({ workspaceId: c.req.valid("query").workspaceId ?? "", service: c.req.param("service") }));
  })
    .post("/services/:service/restart", zValidator("query", workspaceIdQuerySchema), async (c) => {
    return c.json(await controller.restartService({ workspaceId: c.req.valid("query").workspaceId ?? "", service: c.req.param("service") }));
  })
    .get("/services/:service/logs", zValidator("query", workspaceIdQuerySchema), async (c) => {
    return c.text(await controller.serviceLogs({ workspaceId: c.req.valid("query").workspaceId ?? "", service: c.req.param("service"), tail: 200 }));
  })

    .get("/previews", zValidator("query", workspaceIdQuerySchema), async (c) => {
    return c.json(await controller.listPreviews({ workspaceId: c.req.valid("query").workspaceId ?? "" }));
  })
    .post("/previews/open", zValidator("json", previewOpenSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(await controller.openPreview(body));
  })
    .post("/previews/:id/close", zValidator("query", workspaceIdQuerySchema), async (c) => {
    return c.json(await controller.closePreview({ workspaceId: c.req.valid("query").workspaceId ?? "", previewId: c.req.param("id") }));
  })

    .get("/workspaces/:id/git-status", async (c) => {
    return c.text(await controller.gitStatus({ workspaceId: c.req.param("id") }));
  })
    .get("/workspaces/:id/git-branch", async (c) => {
    return c.json(await controller.gitBranch({ workspaceId: c.req.param("id") }));
  })
    .post("/workspaces/:id/git-commit", zValidator("json", gitCommitSchema), async (c) => {
    const body = c.req.valid("json");
    return c.text(await controller.gitCommit({ workspaceId: c.req.param("id"), ...body }));
  })
    .get("/workspaces/:id/git-stashes", async (c) => {
    return c.json(await controller.gitStashList({ workspaceId: c.req.param("id") }));
  })
    .post("/workspaces/:id/git-stashes", zValidator("json", gitStashSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(await controller.gitStash({ workspaceId: c.req.param("id"), ...body }));
  })
    .post("/workspaces/:id/git-stashes/show", zValidator("query", stashRefSchema), async (c) => {
    const body = c.req.valid("query");
    return c.text(await controller.gitStashShow({ workspaceId: c.req.param("id"), ref: body.ref }));
  })
    .post("/workspaces/:id/git-stashes/pop", zValidator("query", stashRefSchema), async (c) => {
    const body = c.req.valid("query");
    return c.text(await controller.gitStashPop({ workspaceId: c.req.param("id"), ref: body.ref }));
  })
    .post("/workspaces/:id/git-stashes/drop", zValidator("query", stashRefSchema), async (c) => {
    const body = c.req.valid("query");
    return c.text(await controller.gitStashDrop({ workspaceId: c.req.param("id"), ref: body.ref }));
  })
    .get("/workspaces/:id/diff", async (c) => {
    return c.text(await controller.gitDiff(await controller.status(c.req.param("id")), { path: c.req.query("path") ?? undefined }));
  })
    .get("/workspaces/:id/source-status", async (c) => {
    return c.json(await controller.sourceStatus({ workspaceId: c.req.param("id") }));
  })

    .get("/github/status", async (c) => {
    return c.json(await dashboardGithubStatus(controller, config));
  })
    .get("/github/repos", async (c) => c.json(await controller.listGithubRepositories()))
    .post("/github/sync", async (c) => c.json(await syncGithubInstalledRepositories(controller, config)))
    .post("/github/repos", zValidator("json", addRepoSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(await controller.addGithubRepository(body));
  })
    .delete("/github/repos/:fullName", async (c) => {
    await controller.removeGithubRepository(c.req.param("fullName"));
    return c.json({ ok: true });
  })
    .get("/github/repos/:fullName/branches", async (c) => {
    const fullName = c.req.param("fullName");
    const authToken = await remoteGithubTokenForFullName(controller, config, fullName, "clone");
    return c.json(await controller.listGithubBranches({ fullName, authToken }));
  })
    .post("/github/repos/:fullName/workspace", zValidator("json", githubWorkspaceSchema), async (c) => {
    const body = c.req.valid("json");
    const fullName = c.req.param("fullName");
    const authToken = await remoteGithubTokenForFullName(controller, config, fullName, "clone");
    return c.json(await controller.prepareGithubWorkspace({
      fullName,
      targetBranch: typeof body.branch === "string" ? body.branch : undefined,
      workspaceName: typeof body.workspaceName === "string" ? body.workspaceName : undefined,
      authToken,
      runtimeProvider: body.runtimeProvider,
      permissionMode: body.permissionMode
    }));
  })
    .post("/github/workspaces/:id/refresh", zValidator("json", refreshGithubSchema), async (c) => {
    const body = c.req.valid("json");
    const workspaceId = c.req.param("id");
    const authToken = body.authToken ?? await remoteGithubTokenForWorkspace(controller, config, workspaceId);
    return c.json(await controller.refreshGithubWorkspace({ workspaceId, ...body, authToken }));
  })
    .get("/github/app-config", async (c) => {
    const status = await dashboardGithubStatus(controller, config);
    return c.json({
      appConfigured: status.appConfigured,
      installUrl: status.installUrl
    });
  })
    .post("/github/app-config", zValidator("json", githubAppConfigSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(await controller.saveGithubAppConfig(body));
  })
    .post("/github/app-config/test", async (c) => {
    return c.json(await controller.testGithubAppConnection());
  })
    .get("/github/app-repos", async (c) => {
    return c.json(await controller.listGithubAppRepositories());
  })

    .get("/pr-drafts", async (c) => {
    return c.json(await controller.listPullRequestDrafts({ workspaceId: c.req.query("workspaceId") ?? undefined }));
  })
    .post("/pr-drafts", zValidator("json", createPrDraftSchema), async (c) => {
    const body = c.req.valid("json");
    const general = await loadGeneralConfig(config);
    return c.json(await controller.createPullRequestDraft({
      ...body,
      branchName: body.branchName ?? formatPrBranchName(general.branchFormat, body.title)
    }));
  })
    .get("/pr-drafts/:id", async (c) => {
    return c.json(await controller.getPullRequestDraft({ draftId: c.req.param("id") }));
  })
    .delete("/pr-drafts/:id", async (c) => {
    return c.json(await controller.deletePullRequestDraft({ draftId: c.req.param("id") }));
  })
    .post("/pr-drafts/:id/update", zValidator("json", updatePrDraftSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(await controller.updatePullRequestDraft({ draftId: c.req.param("id"), ...body }));
  })
    .post("/pr-drafts/:id/publish", async (c) => {
    const draftId = c.req.param("id");
    const installationToken = await remoteGithubTokenForDraft(controller, config, draftId);
    return c.json(await controller.publishPullRequestDraft({ draftId, installationToken }));
  })

    .get("/audit", async (c) => {
    const q = auditQuerySchema.parse(c.req.query());
    return c.json(await audit.list({
      limit: q.limit,
      result: q.result,
      tool: q.tool,
      workspaceId: q.workspaceId
    }));
  })

    .get("/apps", async (c) => c.json(await controller.apps.list()))
    .put("/apps/:clientId/workspaces", zValidator("json", appWorkspacesSchema), async (c) => {
    return c.json(await controller.apps.setWorkspaces(c.req.param("clientId"), c.req.valid("json").workspaceIds));
  })
    .get("/approvals", async (c) => c.json(await controller.listApprovals()))
    .post("/approvals/:id/approve", zValidator("json", approvalResponseSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(await controller.respondApproval({ approvalId: c.req.param("id"), decision: "approved", password: body.password, allowRoot: body.allowRoot }));
  })
    .post("/approvals/:id/deny", zValidator("json", approvalResponseSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(await controller.respondApproval({ approvalId: c.req.param("id"), decision: "denied", password: body.password }));
  })
    .get("/onboarding", (c) => c.json(onboardingState(config)))
    .post("/onboarding", zValidator("json", completeOnboardingSchema), (c) => c.json(completeOnboarding(config, c.req.valid("json"))))
    .put("/approvals/policy", zValidator("json", updateApprovalPolicySchema), (c) => c.json(updateApprovalPolicy(config, c.req.valid("json"))))

    .get("/config", async (c) => {
    const cloud = await loadCloudProfile(config);
    return c.json({
      dataDir: config.dataDir,
      httpHost: config.httpHost,
      httpPort: config.httpPort,
      publicUrl: config.publicUrl,
      oauthEnabled: config.oauthEnabled,
      oauthMode: config.oauthMode,
      cloudConfigured: Boolean(cloud),
      cloudProfile: cloud ?? undefined,
      dashboardTokenConfigured: Boolean(config.dashboardToken)
    });
  })
    .post("/config/general", zValidator("json", generalConfigSchema.partial()), async (c) => {
    const body = c.req.valid("json");
    const general = await saveGeneralConfig(config, body);
    return c.json({ ok: true, ...general });
  })
    .get("/config/general", async (c) => {
    return c.json(await loadGeneralConfig(config));
  })

    .get("/setup-caches", async (c) => c.json(await controller.listWorkspaceSetupCaches()))
    .post("/setup-caches/prune", zValidator("json", pruneCachesSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(await controller.pruneWorkspaceSetupCaches(body));
  })

    .get("/runtime-orphans", async (c) => c.json(await controller.listRuntimeOrphanResources()))
    .post("/runtime-orphans/prune", async (c) => {
    return c.json(await controller.pruneRuntimeOrphanResources());
  })

    .post("/browser/open", zValidator("json", browserSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(await controller.browserOpen(body.workspaceId ? body : { ...body, workspaceId: undefined }));
  })
    .get("/browser/snapshot", async (c) => {
    return c.json(await controller.browserSnapshot({ workspaceId: c.req.query("workspaceId") ?? undefined }));
  })
    .get("/browser/screenshot", async (c) => {
    return c.json(await controller.browserScreenshot({ workspaceId: c.req.query("workspaceId") ?? undefined }));
  })

    .get("/workspaces/:id/dependencies", async (c) => {
    return c.json(await controller.detectDependencies({ workspaceId: c.req.param("id") }));
  })
    .post("/workspaces/:id/dependencies/install", zValidator("json", dependencyInstallSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(execResultSchema.parse(await controller.installDependencies({ workspaceId: c.req.param("id"), packageManager: body.packageManager })));
  })
    .post("/workspaces/:id/dependencies/add", zValidator("json", dependencyAddSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(execResultSchema.parse(await controller.addDependency({ workspaceId: c.req.param("id"), name: body.name, dev: body.dev, packageManager: body.packageManager })));
  })

    .get("/workspaces/:id/scripts", async (c) => {
    const deps = await controller.detectDependencies({ workspaceId: c.req.param("id") });
    return c.json({ scripts: deps.scripts ?? [], packageManager: deps.packageManager });
  })
    .post("/workspaces/:id/scripts/run", zValidator("json", packageScriptRunSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(execResultSchema.parse(await controller.runPackageScript({ workspaceId: c.req.param("id"), script: body.script, args: body.args })));
  })

    .post("/browser/click", zValidator("json", browserClickSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(await controller.browserClick({ selector: body.selector, text: body.text, workspaceId: body.workspaceId }));
  })
    .post("/browser/type", zValidator("json", browserTypeSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(await controller.browserType({ selector: body.selector, text: body.text, workspaceId: body.workspaceId }));
  })
    .get("/browser/console", async (c) => {
    return c.json(await controller.browserConsole({ workspaceId: c.req.query("workspaceId") ?? undefined }));
  })
    .get("/browser/network", async (c) => {
    return c.json(await controller.browserNetwork({ workspaceId: c.req.query("workspaceId") ?? undefined }));
  })
    .post("/browser/close", zValidator("json", browserCloseSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(await controller.browserClose({ workspaceId: body.workspaceId }));
  })

    .get("/workspaces/:id/agents", async (c) => c.json(await controller.listAgents({ workspaceId: c.req.param("id") })))
    .get("/workspaces/:id/tasks", zValidator("query", taskQuerySchema), async (c) => {
    const status = c.req.valid("query").status;
    return c.json(await controller.taskList({
      workspaceId: c.req.param("id"),
      ...(status ? { status } : {})
    }));
  })
    .post("/workspaces/:id/tasks", zValidator("json", taskCreateSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(await controller.taskCreate({
      workspaceId: c.req.param("id"),
      title: body.title,
      description: body.description
    }));
  })
    .post("/workspaces/:id/tasks/:taskId", zValidator("json", taskUpdateSchema), async (c) => {
    const body = c.req.valid("json");
    return c.json(await controller.taskUpdate({
      workspaceId: c.req.param("id"),
      taskId: c.req.param("taskId"),
      ...body
    }));
  })
    .delete("/workspaces/:id/tasks/:taskId", async (c) => {
    return c.json(await controller.taskDelete({
      workspaceId: c.req.param("id"),
      taskId: c.req.param("taskId")
    }));
  });

  return routes;
}

export type DashboardApi = ReturnType<typeof createDashboardApi>;

export type DashboardClientSetupEntry = DashboardClientSetup[number];
export type RuntimeSummaryResponse = z.infer<typeof runtimeSummarySchema>;
export type WorkspaceResponse = Awaited<ReturnType<RuntimeController["status"]>>;
export type WorkspaceServiceResponse = Awaited<ReturnType<RuntimeController["listServices"]>>[number];
export type WorkspaceProcessResponse = Awaited<ReturnType<RuntimeController["listProcesses"]>>[number];
export type WorkspaceFileEntryResponse = Awaited<ReturnType<RuntimeController["listDirectory"]>>[number];
export type WorkspaceFilesResponse =
  | { type: "directory"; path: string; entries: WorkspaceFileEntryResponse[] }
  | { type: "file"; path: string; content: string };
export type WorkspaceTaskResponse = Awaited<ReturnType<RuntimeController["taskList"]>>[number];
export type PrDraftResponse = Awaited<ReturnType<RuntimeController["listPullRequestDrafts"]>>[number];
export type ApprovalResponse = Awaited<ReturnType<RuntimeController["listApprovals"]>>[number];
export type GitHubStatusResponse = Awaited<ReturnType<RuntimeController["githubStatus"]>> & { installUrl?: string };
export type GitHubSyncResponse = Awaited<ReturnType<RuntimeController["syncGithubAppRepositories"]>>;
export type GitHubRepoResponse = Awaited<ReturnType<RuntimeController["listGithubRepositories"]>>[number];
export type AuditEntryResponse = Awaited<ReturnType<AuditLogger["list"]>>[number];
