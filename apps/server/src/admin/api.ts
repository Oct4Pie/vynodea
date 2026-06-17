// SPDX-License-Identifier: Apache-2.0
import { Hono } from "hono";
import { z } from "zod";
import type { RuntimeController } from "../runtime/runtimeController.js";
import type { AuditLogger } from "../audit/auditLogger.js";
import type { RuntimeConfig } from "../config.js";
import fs from "node:fs/promises";
import path from "node:path";

import { RuntimeError } from "@vynodea/shared";

// ═══════════════════════════════════════════════════════════════════════════════
// RESPONSE SCHEMAS — match actual controller return types (SSOT: controller)
// Using .passthrough() so Zod validates known fields, passes through unknown ones.
// ═══════════════════════════════════════════════════════════════════════════════

const clientUrlsSchema = z.object({
  local: z.string(),
  remote: z.string().nullable(),
  mcpLocal: z.string(),
  mcpRemote: z.string().nullable()
}).passthrough();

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
  cloud: z.object({
    configured: z.boolean(),
    profileName: z.string().optional(),
    publicUrl: z.string().optional(),
    controlUrl: z.string().optional()
  }).passthrough().optional()
}).passthrough();

const recordArraySchema = z.array(z.record(z.unknown()));

const workspaceSchema = z.record(z.unknown());
const workspaceArraySchema = z.array(z.record(z.unknown()));

const execResultSchema = z.object({
  exitCode: z.number(),
  stdout: z.string(),
  stderr: z.string()
}).passthrough();

const approvalSchema = z.object({
  id: z.string(),
  action: z.string(),
  risk: z.string(),
  status: z.string(),
  reason: z.string(),
  createdAt: z.string(),
  workspaceId: z.string().optional(),
  request: z.record(z.unknown()).optional()
}).passthrough();

const githubStatusSchema = z.object({
  enabled: z.boolean(),
  mode: z.string(),
  createsRemotePr: z.boolean(),
  appConfigured: z.boolean(),
  installUrl: z.string().optional()
}).passthrough();

const githubRepoSchema = z.object({
  id: z.string(),
  fullName: z.string(),
  defaultBranch: z.string(),
  cloneUrl: z.string(),
  htmlUrl: z.string(),
  installationId: z.string().optional(),
  visibility: z.string().optional(),
  status: z.string()
}).passthrough();

const auditEntrySchema = z.object({
  timestamp: z.string(),
  clientId: z.string(),
  workspaceId: z.string().optional(),
  tool: z.string(),
  result: z.string(),
  risk: z.string(),
  error: z.string().optional()
}).passthrough();

// ═══════════════════════════════════════════════════════════════════════════════
// REQUEST SCHEMAS
// ═══════════════════════════════════════════════════════════════════════════════

const createWorkspaceSchema = z.object({
  name: z.string().min(1).max(63).regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/),
  projectName: z.string().optional(),
  template: z.string().optional()
});

const updateProfileSchema = z.object({
  runtimeImage: z.string().optional(),
  networkPolicy: z.enum(["dev", "open", "deps", "offline"]).optional(),
  runtimeEnv: z.record(z.string()).optional(),
  packagePresets: z.array(z.string()).optional(),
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

const approvalResponseSchema = z.object({ secret: z.string().optional() });
const pruneCachesSchema = z.object({ mode: z.enum(["stale", "all"]).optional() });
const refreshGithubSchema = z.object({ authToken: z.string().optional(), localChanges: z.enum(["fail", "stash", "discard", "draft"]).optional() });
const githubAppConfigSchema = z.object({ appId: z.string().optional(), slug: z.string().optional(), privateKey: z.string().optional(), installationToken: z.string().optional() });
const previewOpenSchema = z.object({ port: z.number().int().positive(), workspaceId: z.string().optional() });
const browserSchema = z.object({ workspaceId: z.string().optional(), url: z.string().optional(), port: z.number().optional(), width: z.number().optional(), height: z.number().optional(), timeoutMs: z.number().optional() });

const auditResultEnum = z.enum(["success", "error", "denied"]);
const auditQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(1000).default(100),
  result: auditResultEnum.optional(),
  tool: z.string().optional(),
  workspaceId: z.string().optional()
});

// ═══════════════════════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════════════════════

function parseBody<T extends z.ZodType>(schema: T, raw: unknown): z.infer<T> {
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new RuntimeError(result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", "), "VALIDATION_ERROR", 400);
  }
  return result.data;
}

async function optionalValue<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try { return await fn(); } catch { return fallback; }
}

interface AdminCloudProfile {
  configured: boolean;
  profileName: string;
  publicUrl: string;
  controlUrl: string;
  githubConfigured: boolean;
  githubAppUrl: string;
  githubInstallUrl: string;
}

async function loadCloudProfile(config: RuntimeConfig): Promise<AdminCloudProfile | null> {
  try {
    const raw = await fs.readFile(path.join(config.dataDir, "cloud.json"), "utf8");
    const data = JSON.parse(raw);
    const current: string = data.current ?? "default";
    const profile = data.profiles?.[current];
    if (!profile) return null;
    return {
      configured: true,
      profileName: String(profile.name ?? current),
      publicUrl: String(profile.publicUrl ?? ""),
      controlUrl: String(profile.controlUrl ?? ""),
      githubConfigured: Boolean(profile.githubAppUrl),
      githubAppUrl: String(profile.githubAppUrl ?? ""),
      githubInstallUrl: String(profile.githubInstallUrl ?? "")
    };
  } catch {
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// API DEFINITION
// ═══════════════════════════════════════════════════════════════════════════════

interface DashboardApiDeps {
  controller: RuntimeController;
  audit: AuditLogger;
  config: RuntimeConfig;
}

export function createDashboardApi({ controller, audit, config }: DashboardApiDeps) {
  const app = new Hono().basePath("/api");

  app.onError((error, c) => {
    if (error instanceof RuntimeError) {
      return c.json({ error: error.message }, error.httpStatus as 400 | 404 | 403 | 401 | 409 | 429);
    }
    if (error instanceof z.ZodError) {
      return c.json({ error: error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", ") }, 400);
    }
    console.error(error);
    return c.json({ error: "Internal error" }, 500);
  });

  // ─── Summary & Runtime ─────────────────────────────────────────────────

  app.get("/summary", async (c) => {
    const [workspaces, approvals, prDrafts, githubRepos, processes, templates, cloud] = await Promise.all([
      controller.listWorkspaces(),
      controller.listApprovals(),
      controller.listPullRequestDrafts({ all: true }),
      controller.listGithubRepositories(),
      optionalValue(() => controller.listProcesses({ all: true }), []),
      controller.listTemplates(),
      loadCloudProfile(config)
    ]);
    const localOrigin = `http://${config.httpHost}:${config.httpPort}`;
    const publicUrl = config.publicUrl || localOrigin;
    const summary = {
      runtime: {
        status: "running",
        version: "0.1.0",
        workspaceCount: workspaces.length,
        processCount: processes.length,
        serviceCount: 0,
        dockerAvailable: true,
        approvalCount: approvals.length,
        setupCacheCount: 0,
        clientUrls: {
          local: localOrigin,
          remote: publicUrl !== localOrigin ? publicUrl : null,
          mcpLocal: `${localOrigin}/mcp`,
          mcpRemote: publicUrl !== localOrigin ? `${publicUrl}/mcp` : null
        },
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
  });

  app.get("/status", async (c) => {
    const localOrigin = `http://${config.httpHost}:${config.httpPort}`;
    const cloud = await loadCloudProfile(config);
    const publicUrl = cloud?.publicUrl || config.publicUrl || localOrigin;
    const remoteUrl = publicUrl !== localOrigin ? publicUrl : null;
    const [workspaces, processes, approvals] = await Promise.all([
      controller.listWorkspaces(),
      optionalValue(() => controller.listProcesses({ all: true }), []),
      optionalValue(() => controller.listApprovals(), [])
    ]);
    return c.json(runtimeSummarySchema.parse({
      status: "running",
      version: "0.1.0",
      workspaceCount: workspaces.length,
      processCount: processes.length,
      serviceCount: 0,
      dockerAvailable: true,
      approvalCount: approvals.length,
      setupCacheCount: 0,
      clientUrls: {
        local: localOrigin,
        remote: remoteUrl,
        mcpLocal: `${localOrigin}/mcp`,
        mcpRemote: remoteUrl ? `${remoteUrl}/mcp` : null
      },
      cloud: cloud ?? undefined
    }));
  });

  app.get("/client-urls", async (c) => {
    const localOrigin = `http://${config.httpHost}:${config.httpPort}`;
    const publicUrl = config.publicUrl || localOrigin;
    return c.json({
      local: localOrigin,
      remote: publicUrl !== localOrigin ? publicUrl : null,
      mcpLocal: `${localOrigin}/mcp`,
      mcpRemote: publicUrl !== localOrigin ? `${publicUrl}/mcp` : null
    });
  });

  app.get("/cloud/profile", async (c) => {
    const cloud = await loadCloudProfile(config);
    if (!cloud) return c.json({ configured: false }, 404);
    return c.json(cloud);
  });

  // ─── Templates & Storage ───────────────────────────────────────────────

  app.get("/templates", async (c) => c.json(await controller.listTemplates()));

  app.get("/storage", async (c) => {
    const workspaceId = c.req.query("workspaceId");
    if (!workspaceId) return c.json({ error: "workspaceId required" }, 400);
    return c.json(await controller.storageStatus({ workspaceId }));
  });

  // ─── Presets & Config ──────────────────────────────────────────────────

  app.get("/setup-package-presets", (c) => c.json(controller.listSetupPackagePresets()));
  app.get("/runtime-image-presets", (c) => c.json(controller.listRuntimeImagePresets()));
  app.get("/setup-script-templates", (c) => c.json(controller.listSetupScriptTemplates()));

  // ─── Workspaces ────────────────────────────────────────────────────────

  app.get("/workspaces", async (c) => c.json(workspaceArraySchema.parse(await controller.listWorkspaces())));

  app.post("/workspaces", async (c) => {
    const body = parseBody(createWorkspaceSchema, await c.req.json().catch(() => ({})));
    return c.json(workspaceSchema.parse(await controller.createWorkspace(body)), 201);
  });

  app.delete("/workspaces/:id", async (c) => {
    return c.json(await controller.deleteWorkspace({ workspaceId: c.req.param("id") }));
  });

  app.post("/workspaces/:id/start", async (c) => {
    return c.json(workspaceSchema.parse(await controller.startWorkspace(c.req.param("id"))));
  });

  app.post("/workspaces/:id/stop", async (c) => {
    return c.json(workspaceSchema.parse(await controller.stopWorkspace(c.req.param("id"))));
  });

  app.post("/workspaces/:id/recreate", async (c) => {
    return c.json(workspaceSchema.parse(await controller.recreateWorkspace({ workspaceId: c.req.param("id") })));
  });

  // ─── Workspace Profile ─────────────────────────────────────────────────

  app.post("/workspaces/:id/profile", async (c) => {
    const body = parseBody(updateProfileSchema, await c.req.json().catch(() => ({})));
    return c.json(workspaceSchema.parse(await controller.updateWorkspaceProfile({ workspaceId: c.req.param("id"), ...body })));
  });

  // ─── Workspace Secrets ─────────────────────────────────────────────────

  app.get("/workspaces/:id/secrets", async (c) => {
    return c.json(await controller.listSecrets({ workspaceId: c.req.param("id") }));
  });

  app.post("/workspaces/:id/secrets", async (c) => {
    const body = parseBody(setSecretSchema, await c.req.json().catch(() => ({})));
    return c.json(await controller.setSecret({ workspaceId: c.req.param("id"), ...body }));
  });

  app.delete("/workspaces/:id/secrets/:name", async (c) => {
    return c.json(await controller.deleteSecret({ workspaceId: c.req.param("id"), name: c.req.param("name") }));
  });

  // ─── Workspace Setup ───────────────────────────────────────────────────

  app.post("/workspaces/:id/setup", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    return c.json(workspaceSchema.parse(await controller.updateWorkspaceSetup({
      workspaceId: c.req.param("id"),
      script: typeof body.script === "string" ? body.script : "",
      enabled: body.enabled === true,
      cacheEnabled: body.cacheEnabled !== false
    })));
  });

  app.post("/workspaces/:id/setup/run", async (c) => {
    return c.json(await controller.runWorkspaceSetup({ workspaceId: c.req.param("id") }));
  });

  app.get("/workspaces/:id/setup/doctor", async (c) => {
    return c.json(await controller.workspaceSetupDoctor({ workspaceId: c.req.param("id") }));
  });

  app.get("/workspaces/:id/setup/log", async (c) => {
    const result = await controller.workspaceSetupLog({ workspaceId: c.req.param("id") });
    return c.json({ workspaceId: result.workspaceId, logPath: result.logPath, content: result.content });
  });

  app.post("/workspaces/:id/setup/cache/clear", async (c) => {
    return c.json(await controller.clearWorkspaceSetupCache({ workspaceId: c.req.param("id") }));
  });

  // ─── Workspace Maintenance ─────────────────────────────────────────────

  app.post("/workspaces/:id/maintenance", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    return c.json(workspaceSchema.parse(await controller.updateWorkspaceMaintenance({
      workspaceId: c.req.param("id"),
      script: typeof body.script === "string" ? body.script : "",
      enabled: body.enabled === true,
      failurePolicy: body.failurePolicy === "fail" ? "fail" : "continue"
    })));
  });

  app.post("/workspaces/:id/maintenance/run", async (c) => {
    return c.json(await controller.runWorkspaceMaintenance({ workspaceId: c.req.param("id") }));
  });

  app.get("/workspaces/:id/maintenance/log", async (c) => {
    const result = await controller.workspaceMaintenanceLog({ workspaceId: c.req.param("id") });
    return c.json({ workspaceId: result.workspaceId, logPath: result.logPath, content: result.content });
  });

  // ─── Workspace Files ───────────────────────────────────────────────────

  app.get("/workspaces/:id/files/*", async (c) => {
    const filePath = (c.req.param("*") || "").replace(/^\//, "");
    try {
      if (!filePath) {
        const entries = await controller.listDirectory(c.req.param("id"), "");
        return c.json({ type: "directory", path: "", entries });
      }
      const content = await controller.readWorkspaceFile(c.req.param("id"), filePath);
      return c.json({ type: "file", path: filePath, content });
    } catch (e) {
      try {
        const entries = await controller.listDirectory(c.req.param("id"), filePath);
        return c.json({ type: "directory", path: filePath, entries });
      } catch {
        throw e;
      }
    }
  });

  // ─── Processes ─────────────────────────────────────────────────────────

  app.get("/processes", async (c) => {
    const all = c.req.query("all") !== "false";
    return c.json(recordArraySchema.parse(await controller.listProcesses({ all })));
  });

  app.post("/processes/cleanup", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { workspaceId?: string };
    const wsId = body.workspaceId || c.req.query("workspaceId") || "";
    return c.json(await controller.cleanupProcesses({ workspaceId: wsId }));
  });

  app.get("/processes/:id/logs", async (c) => {
    return c.text(await controller.processLogs({ workspaceId: c.req.query("workspaceId") ?? "", processId: c.req.param("id") }));
  });

  app.post("/processes/:id/stop", async (c) => {
    return c.json(await controller.stopProcess({ workspaceId: c.req.query("workspaceId") ?? "", processId: c.req.param("id") }));
  });

  // ─── Services ──────────────────────────────────────────────────────────

  app.get("/services", async (c) => {
    return c.json(recordArraySchema.parse(await controller.listServices({ workspaceId: c.req.query("workspaceId") ?? "" })));
  });

  app.post("/services/:service/start", async (c) => {
    return c.json(await controller.startService({ workspaceId: c.req.query("workspaceId") ?? "", service: c.req.param("service") }));
  });

  app.post("/services/:service/stop", async (c) => {
    return c.json(await controller.stopService({ workspaceId: c.req.query("workspaceId") ?? "", service: c.req.param("service") }));
  });

  app.post("/services/:service/restart", async (c) => {
    return c.json(await controller.restartService({ workspaceId: c.req.query("workspaceId") ?? "", service: c.req.param("service") }));
  });

  app.get("/services/:service/logs", async (c) => {
    return c.text(await controller.serviceLogs({ workspaceId: c.req.query("workspaceId") ?? "", service: c.req.param("service") }));
  });

  // ─── Previews ──────────────────────────────────────────────────────────

  app.get("/previews", async (c) => {
    return c.json(await controller.listPreviews({ workspaceId: c.req.query("workspaceId") ?? "" }));
  });

  app.post("/previews/open", async (c) => {
    const body = parseBody(previewOpenSchema, await c.req.json().catch(() => ({})));
    return c.json(await controller.openPreview(body));
  });

  app.post("/previews/:id/close", async (c) => {
    return c.json(await controller.closePreview({ workspaceId: c.req.query("workspaceId") ?? "", previewId: c.req.param("id") }));
  });

  // ─── Git ───────────────────────────────────────────────────────────────

  app.get("/workspaces/:id/git-status", async (c) => {
    return c.text(await controller.gitStatus({ workspaceId: c.req.param("id") }));
  });

  app.get("/workspaces/:id/git-branch", async (c) => {
    return c.json(await controller.gitBranch({ workspaceId: c.req.param("id") }));
  });

  app.post("/workspaces/:id/git-commit", async (c) => {
    const body = parseBody(gitCommitSchema, await c.req.json().catch(() => ({})));
    return c.text(await controller.gitCommit({ workspaceId: c.req.param("id"), ...body }));
  });

  app.get("/workspaces/:id/git-stashes", async (c) => {
    return c.json(await controller.gitStashList({ workspaceId: c.req.param("id") }));
  });

  app.post("/workspaces/:id/git-stashes", async (c) => {
    const body = parseBody(gitStashSchema, await c.req.json().catch(() => ({})));
    return c.json(await controller.gitStash({ workspaceId: c.req.param("id"), ...body }));
  });

  app.post("/workspaces/:id/git-stashes/show", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { stashRef?: string };
    return c.text(await controller.gitStashShow({ workspaceId: c.req.param("id"), ref: body.stashRef }));
  });

  app.post("/workspaces/:id/git-stashes/pop", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { stashRef?: string };
    return c.text(await controller.gitStashPop({ workspaceId: c.req.param("id"), ref: body.stashRef }));
  });

  app.post("/workspaces/:id/git-stashes/drop", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { stashRef?: string };
    return c.text(await controller.gitStashDrop({ workspaceId: c.req.param("id"), ref: body.stashRef }));
  });

  app.get("/workspaces/:id/diff", async (c) => {
    return c.text(await controller.gitDiff(await controller.status(c.req.param("id")), { path: c.req.query("path") ?? undefined }));
  });

  app.get("/workspaces/:id/source-status", async (c) => {
    return c.json(await controller.sourceStatus({ workspaceId: c.req.param("id") }));
  });

  // ─── GitHub ────────────────────────────────────────────────────────────

  app.get("/github/status", async (c) => {
    const status = await controller.githubStatus();
    const cloud = await loadCloudProfile(config);
    const cloudConfigured = cloud?.configured && typeof cloud?.githubInstallUrl === "string";
    return c.json(githubStatusSchema.parse({
      ...status,
      installUrl: status.installUrl ?? (cloudConfigured ? cloud.githubInstallUrl : undefined)
    }));
  });

  app.get("/github/repos", async (c) => c.json(z.array(githubRepoSchema).parse(await controller.listGithubRepositories())));

  app.post("/github/repos", async (c) => {
    const body = parseBody(addRepoSchema, await c.req.json().catch(() => ({})));
    return c.json(await controller.addGithubRepository(body));
  });

  app.delete("/github/repos/:fullName", async (c) => {
    await controller.removeGithubRepository(c.req.param("fullName"));
    return c.json({ ok: true });
  });

  app.get("/github/repos/:fullName/branches", async (c) => {
    return c.json(await controller.listGithubBranches({ fullName: c.req.param("fullName") }));
  });

  app.post("/github/repos/:fullName/workspace", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    return c.json(workspaceSchema.parse(await controller.prepareGithubWorkspace({
      fullName: c.req.param("fullName"),
      targetBranch: typeof body.branch === "string" ? body.branch : undefined,
      workspaceName: typeof body.workspaceName === "string" ? body.workspaceName : undefined
    })));
  });

  app.post("/github/workspaces/:id/refresh", async (c) => {
    const body = parseBody(refreshGithubSchema, await c.req.json().catch(() => ({})));
    return c.json(await controller.refreshGithubWorkspace({ workspaceId: c.req.param("id"), ...body }));
  });

  app.get("/github/app-config", async (c) => {
    const status = await controller.githubStatus();
    const cloud = await loadCloudProfile(config);
    return c.json({
      appConfigured: status.appConfigured,
      installUrl: status.installUrl,
      cloud: cloud ? { configured: cloud.configured, githubAppUrl: cloud.githubAppUrl, githubInstallUrl: cloud.githubInstallUrl } : null
    });
  });

  app.post("/github/app-config", async (c) => {
    const body = parseBody(githubAppConfigSchema, await c.req.json().catch(() => ({})));
    return c.json(await controller.saveGithubAppConfig(body));
  });

  app.post("/github/app-config/test", async (c) => {
    return c.json(await controller.testGithubAppConnection());
  });

  app.get("/github/app-repos", async (c) => {
    return c.json(await controller.listGithubAppRepositories());
  });

  // ─── PR Drafts ─────────────────────────────────────────────────────────

  app.get("/pr-drafts", async (c) => {
    return c.json(recordArraySchema.parse(await controller.listPullRequestDrafts({ workspaceId: c.req.query("workspaceId") ?? undefined })));
  });

  app.post("/pr-drafts", async (c) => {
    const body = parseBody(createPrDraftSchema, await c.req.json().catch(() => ({})));
    return c.json(await controller.createPullRequestDraft(body));
  });

  app.get("/pr-drafts/:id", async (c) => {
    return c.json(await controller.getPullRequestDraft({ draftId: c.req.param("id") }));
  });

  app.delete("/pr-drafts/:id", async (c) => {
    return c.json(await controller.deletePullRequestDraft({ draftId: c.req.param("id") }));
  });

  app.post("/pr-drafts/:id/update", async (c) => {
    const body = parseBody(updatePrDraftSchema, await c.req.json().catch(() => ({})));
    return c.json(await controller.updatePullRequestDraft({ draftId: c.req.param("id"), ...body }));
  });

  app.post("/pr-drafts/:id/publish", async (c) => {
    return c.json(await controller.publishPullRequestDraft({ draftId: c.req.param("id") }));
  });

  // ─── Audit ─────────────────────────────────────────────────────────────

  app.get("/audit", async (c) => {
    const q = auditQuerySchema.parse(c.req.query());
    return c.json(z.array(auditEntrySchema).parse(await audit.list({
      limit: q.limit,
      result: q.result,
      tool: q.tool,
      workspaceId: q.workspaceId
    })));
  });

  // ─── Approvals ─────────────────────────────────────────────────────────

  app.get("/approvals", async (c) => c.json(z.array(approvalSchema).parse(await controller.listApprovals())));

  app.post("/approvals/:id/approve", async (c) => {
    const body = parseBody(approvalResponseSchema, await c.req.json().catch(() => ({})));
    return c.json(await controller.respondApproval({ approvalId: c.req.param("id"), decision: "approved", ...body }));
  });

  app.post("/approvals/:id/deny", async (c) => {
    const body = parseBody(approvalResponseSchema, await c.req.json().catch(() => ({})));
    return c.json(await controller.respondApproval({ approvalId: c.req.param("id"), decision: "denied", ...body }));
  });

  // ─── Configuration (Settings) ──────────────────────────────────────────

  app.get("/config", async (c) => {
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
      dashboardTokenConfigured: Boolean(config.dashboardToken),
      approvalSecretConfigured: Boolean(config.approvalSecret),
      approvalRiskThreshold: config.approvalRiskThreshold ?? "never"
    });
  });

  app.post("/config/approval-secret", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { secret?: string };
    if (!body.secret) throw new RuntimeError("secret is required", "VALIDATION_ERROR", 400);
    const approvalPath = config.approvalSecretPath ?? path.join(config.dataDir, "approval.json");
    await fs.mkdir(path.dirname(approvalPath), { recursive: true });
    let existing: Record<string, unknown> = {};
    try { existing = JSON.parse(await fs.readFile(approvalPath, "utf8")); } catch { /* new file */ }
    existing.secret = body.secret;
    await fs.writeFile(approvalPath, JSON.stringify(existing, null, 2));
    config.approvalSecret = body.secret;
    return c.json({ ok: true, approvalSecretConfigured: true });
  });

  app.post("/config/approval-threshold", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { threshold?: string };
    if (!body.threshold || !["never", "blocked", "high", "medium"].includes(body.threshold)) {
      throw new RuntimeError("threshold must be one of: never, blocked, high, medium", "VALIDATION_ERROR", 400);
    }
    const approvalPath = config.approvalSecretPath ?? path.join(config.dataDir, "approval.json");
    await fs.mkdir(path.dirname(approvalPath), { recursive: true });
    let existing: Record<string, unknown> = {};
    try { existing = JSON.parse(await fs.readFile(approvalPath, "utf8")); } catch { /* new file */ }
    existing.riskThreshold = body.threshold;
    await fs.writeFile(approvalPath, JSON.stringify(existing, null, 2));
    config.approvalRiskThreshold = body.threshold as "never" | "blocked" | "high" | "medium";
    return c.json({ ok: true, approvalRiskThreshold: body.threshold });
  });

  app.post("/config/general", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { branchFormat?: string; diffDisplay?: string };
    const cfgPath = path.join(config.dataDir, "config.json");
    await fs.mkdir(path.dirname(cfgPath), { recursive: true });
    let existing: Record<string, unknown> = {};
    try { existing = JSON.parse(await fs.readFile(cfgPath, "utf8")); } catch { /* new file */ }
    if (body.branchFormat !== undefined) existing.branchFormat = body.branchFormat;
    if (body.diffDisplay !== undefined) existing.diffDisplay = body.diffDisplay;
    await fs.writeFile(cfgPath, JSON.stringify(existing, null, 2));
    return c.json({ ok: true, ...existing });
  });

  app.get("/config/general", async (c) => {
    const cfgPath = path.join(config.dataDir, "config.json");
    try {
      const raw = await fs.readFile(cfgPath, "utf8");
      return c.json(JSON.parse(raw));
    } catch { return c.json({ branchFormat: "vynodea/{name}", diffDisplay: "unified" }); }
  });

  // ─── Setup Caches ──────────────────────────────────────────────────────

  app.get("/setup-caches", async (c) => c.json(await controller.listWorkspaceSetupCaches()));

  app.post("/setup-caches/prune", async (c) => {
    const body = parseBody(pruneCachesSchema, await c.req.json().catch(() => ({})));
    return c.json(await controller.pruneWorkspaceSetupCaches(body));
  });

  // ─── Runtime Orphans ───────────────────────────────────────────────────

  app.get("/runtime-orphans", async (c) => c.json(await controller.listRuntimeOrphanResources()));

  app.post("/runtime-orphans/prune", async (c) => {
    return c.json(await controller.pruneRuntimeOrphanResources());
  });

  // ─── Browser ───────────────────────────────────────────────────────────

  app.post("/browser/open", async (c) => {
    const body = parseBody(browserSchema, await c.req.json().catch(() => ({})));
    return c.json(await controller.browserOpen(body.workspaceId ? body : { ...body, workspaceId: undefined }));
  });

  app.get("/browser/snapshot", async (c) => {
    return c.json(await controller.browserSnapshot({ workspaceId: c.req.query("workspaceId") ?? undefined }));
  });

  app.get("/browser/screenshot", async (c) => {
    return c.json(await controller.browserScreenshot({ workspaceId: c.req.query("workspaceId") ?? undefined }));
  });

  // ─── Dependencies ──────────────────────────────────────────────────────

  app.get("/workspaces/:id/dependencies", async (c) => {
    return c.json(await controller.detectDependencies({ workspaceId: c.req.param("id") }));
  });

  app.post("/workspaces/:id/dependencies/install", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { packageManager?: string };
    return c.json(execResultSchema.parse(await controller.installDependencies({ workspaceId: c.req.param("id"), packageManager: body.packageManager })));
  });

  app.post("/workspaces/:id/dependencies/add", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { name?: string; dev?: boolean; packageManager?: string };
    if (!body.name) throw new RuntimeError("name is required", "VALIDATION_ERROR", 400);
    return c.json(execResultSchema.parse(await controller.addDependency({ workspaceId: c.req.param("id"), name: body.name, dev: body.dev, packageManager: body.packageManager })));
  });

  // ─── Package Scripts ───────────────────────────────────────────────────

  app.get("/workspaces/:id/scripts", async (c) => {
    const deps = await controller.detectDependencies({ workspaceId: c.req.param("id") });
    return c.json({ scripts: deps.scripts ?? [], packageManager: deps.packageManager });
  });

  app.post("/workspaces/:id/scripts/run", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { script?: string; args?: string[] };
    if (!body.script) throw new RuntimeError("script is required", "VALIDATION_ERROR", 400);
    return c.json(execResultSchema.parse(await controller.runPackageScript({ workspaceId: c.req.param("id"), script: body.script, args: body.args })));
  });

  // ─── Browser (extended) ────────────────────────────────────────────────

  app.post("/browser/click", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { selector?: string; text?: string; workspaceId?: string };
    return c.json(await controller.browserClick({ selector: body.selector, text: body.text, workspaceId: body.workspaceId }));
  });

  app.post("/browser/type", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { selector?: string; text?: string; workspaceId?: string };
    if (!body.selector || !body.text) throw new RuntimeError("selector and text required", "VALIDATION_ERROR", 400);
    return c.json(await controller.browserType({ selector: body.selector, text: body.text, workspaceId: body.workspaceId }));
  });

  app.get("/browser/console", async (c) => {
    return c.json(await controller.browserConsole({ workspaceId: c.req.query("workspaceId") ?? undefined }));
  });

  app.get("/browser/network", async (c) => {
    return c.json(await controller.browserNetwork({ workspaceId: c.req.query("workspaceId") ?? undefined }));
  });

  app.post("/browser/close", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { workspaceId?: string };
    return c.json(await controller.browserClose({ workspaceId: body.workspaceId }));
  });

  // ─── Tasks ─────────────────────────────────────────────────────────────

  app.get("/workspaces/:id/tasks", async (c) => {
    const status = c.req.query("status") as "todo" | "in_progress" | "done" | undefined;
    return c.json(await controller.taskList({
      workspaceId: c.req.param("id"),
      ...(status ? { status } : {})
    }));
  });

  app.post("/workspaces/:id/tasks", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { title?: string; description?: string };
    if (!body.title) throw new RuntimeError("title is required", "VALIDATION_ERROR", 400);
    return c.json(await controller.taskCreate({
      workspaceId: c.req.param("id"),
      title: body.title,
      description: body.description
    }));
  });

  app.post("/workspaces/:id/tasks/:taskId", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { title?: string; description?: string; status?: "todo" | "in_progress" | "done" };
    return c.json(await controller.taskUpdate({
      workspaceId: c.req.param("id"),
      taskId: c.req.param("taskId"),
      ...body
    }));
  });

  app.delete("/workspaces/:id/tasks/:taskId", async (c) => {
    return c.json(await controller.taskDelete({
      workspaceId: c.req.param("id"),
      taskId: c.req.param("taskId")
    }));
  });

  return app;
}

export type DashboardApi = ReturnType<typeof createDashboardApi>;

// Export response types for frontend use
export type ClientUrls = z.infer<typeof clientUrlsSchema>;
export type RuntimeSummaryResponse = z.infer<typeof runtimeSummarySchema>;
export type WorkspaceResponse = z.infer<typeof workspaceSchema>;
export type ApprovalResponse = z.infer<typeof approvalSchema>;
export type GitHubStatusResponse = z.infer<typeof githubStatusSchema>;
export type GitHubRepoResponse = z.infer<typeof githubRepoSchema>;
export type AuditEntryResponse = z.infer<typeof auditEntrySchema>;
