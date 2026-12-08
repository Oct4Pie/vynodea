// SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  NotFoundError,
  PolicyDeniedError,
  type ApprovalAction,
  type JsonObject,
  type PermissionRule,
  type RiskLevel,
  type RuleEffect,
  type RuleTool,
  type Workspace,
  type WorkspaceAccess
} from "@vynodea/shared";
import type { RuntimeController } from "../runtimeController.js";
import { noteBypass, noteMatchedRule } from "../actorContext.js";
import { DEFAULT_RULES, SECRET_PATHS, approvalMode, bypassActive, effectiveMode, permissionMode, runtimeBypassGrant, unsandboxed, commandNamesDeniedPath, namesDataHome, decideCommand, decidePath, expandHome, isInside, pathRuleRegex, type RuleMatch } from "../../policy/permissions.js";
import { resolveRootedPath } from "../../policy/pathPolicy.js";
import { id } from "../helpers/sharedHelpers.js";
import { deviceSandboxAvailability, toolchainPaths } from "../providers/device/sandbox.js";
import type { SandboxPolicy } from "../types.js";

const ROOTS_KEY = "allowed_roots";
const RULES_KEY = "permission_rules";

const ruleSchema = z.object({
  id: z.string(),
  effect: z.enum(["allow", "ask", "deny"]),
  tool: z.enum(["exec", "read", "write"]),
  pattern: z.string(),
  workspaceId: z.string().optional(),
  builtIn: z.boolean().optional()
});

export function runtimeDir(workspace: Workspace, name: "device-home" | "tmp" | "tool-output" | "corepack"): string {
  return path.join(workspace.rootPath, ".runtime", name);
}

export class PermissionManager {
  constructor(private readonly controller: RuntimeController) {}

  async allowedRoots(): Promise<string[]> {
    const raw = await this.controller.store.getSetting(ROOTS_KEY);
    return raw ? z.array(z.string()).catch([]).parse(JSON.parse(raw)) : [];
  }

  async addAllowedRoot(input: string): Promise<string[]> {
    const dir = await canonicalDirectory(input);
    this.assertNotProtected(dir);
    const roots = await this.allowedRoots();
    if (!roots.includes(dir)) roots.push(dir);
    await this.controller.store.setSetting(ROOTS_KEY, JSON.stringify(roots));
    this.controller.logger.info("Allowed root added", { path: dir });
    return roots;
  }

  async removeAllowedRoot(input: string): Promise<string[]> {
    const target = path.resolve(expandHome(input));
    const real = await fs.realpath(target).catch(() => target);
    const roots = await this.allowedRoots();
    const next = roots.filter((root) => root !== target && root !== real);
    if (next.length === roots.length) throw new NotFoundError(`Not an allowed folder: ${input}`);
    await this.controller.store.setSetting(ROOTS_KEY, JSON.stringify(next));
    return next;
  }

  async insideAllowedRoot(folder: string): Promise<boolean> {
    return (await this.allowedRoots()).some((root) => isInside(folder, root));
  }

  async listRules(): Promise<PermissionRule[]> {
    const raw = await this.controller.store.getSetting(RULES_KEY);
    if (raw !== undefined) return z.array(ruleSchema).catch([]).parse(JSON.parse(raw));
    const seeded = DEFAULT_RULES.map((rule) => ({ ...rule, id: id("rule"), builtIn: true }));
    await this.controller.store.setSetting(RULES_KEY, JSON.stringify(seeded));
    return seeded;
  }

  // In bypass only deny rules apply, and the built-in ones only while keepDefaultDenies is on.
  async rulesFor(workspace: Workspace): Promise<PermissionRule[]> {
    const rules = (await this.listRules()).filter((rule) => !rule.workspaceId || rule.workspaceId === workspace.id);
    if (!bypassActive(workspace)) return rules;
    const keepDefaults = await this.controller.bypass.keepDefaultDenies();
    return rules.filter((rule) => rule.effect === "deny" && (keepDefaults || !rule.builtIn));
  }

  private async skipSecretDefaults(workspace: Workspace): Promise<boolean> {
    return bypassActive(workspace) && !(await this.controller.bypass.keepDefaultDenies());
  }

  async addRule(input: { effect: RuleEffect; tool: RuleTool; pattern: string; workspaceId?: string }): Promise<PermissionRule> {
    if (input.workspaceId) {
      const state = await this.controller.store.read();
      this.controller.workspace.findWorkspace(state, input.workspaceId);
    }
    const rules = await this.listRules();
    const existing = rules.find((rule) => rule.effect === input.effect && rule.tool === input.tool && rule.pattern === input.pattern && rule.workspaceId === input.workspaceId);
    if (existing) return existing;
    const rule: PermissionRule = { id: id("rule"), effect: input.effect, tool: input.tool, pattern: input.pattern, workspaceId: input.workspaceId };
    await this.controller.store.setSetting(RULES_KEY, JSON.stringify([...rules, rule]));
    return rule;
  }

  async removeRule(ruleId: string): Promise<PermissionRule> {
    const rules = await this.listRules();
    const rule = rules.find((item) => item.id === ruleId);
    if (!rule) throw new NotFoundError(`Rule not found: ${ruleId}`);
    await this.controller.store.setSetting(RULES_KEY, JSON.stringify(rules.filter((item) => item.id !== ruleId)));
    return rule;
  }

  async removeWorkspaceRules(workspaceId: string): Promise<void> {
    const rules = await this.listRules();
    const next = rules.filter((rule) => rule.workspaceId !== workspaceId);
    if (next.length !== rules.length) await this.controller.store.setSetting(RULES_KEY, JSON.stringify(next));
  }

  async gateCommand(workspace: Workspace, input: { cmd: string; cwd: string; action: Extract<ApprovalAction, "exec.run" | "exec.start">; approvalId?: string }): Promise<RiskLevel> {
    await this.controller.bypass.sweep(workspace);
    const rules = await this.rulesFor(workspace);
    const decision = decideCommand(rules, input.cmd);
    if (decision.match?.effect !== "deny" && workspace.runtimeProvider === "device" && unsandboxed(workspace)) {
      const folder = await fs.realpath(workspace.repoPath).catch(() => workspace.repoPath);
      const own = [workspace.repoPath, folder, workspace.rootPath];
      decision.match = commandNamesDeniedPath(rules, input.cmd, { folder, dataDir: this.controller.config.dataDir, own }) ?? decision.match;
    }
    const request = { cmd: input.cmd, cwd: input.cwd };
    const mode = approvalMode(workspace);
    if (decision.match?.effect === "deny") {
      noteMatchedRule(decision.match.rule);
      throw new PolicyDeniedError(decision.match.message ?? `Blocked by rule ${decision.match.rule}.`);
    }
    if (bypassActive(workspace)) {
      noteBypass();
      return decision.risk;
    }
    if (decision.match?.effect === "allow") {
      noteMatchedRule(decision.match.rule);
      return decision.risk;
    }
    if (decision.match?.effect === "ask" || mode === "ask-writes") {
      await this.controller.approval.gate({
        approvalId: input.approvalId,
        action: input.action,
        risk: decision.risk === "safe" ? "medium" : decision.risk,
        workspaceId: workspace.id,
        request,
        force: true,
        rule: decision.match?.rule
      });
      return decision.risk;
    }
    if (mode === "rules-only") return decision.risk;
    await this.controller.approval.gate({ approvalId: input.approvalId, action: input.action, risk: decision.risk, workspaceId: workspace.id, request });
    return decision.risk;
  }

  // Resolves a file tool path and applies rules. Deny throws; ask returns the match so a
  // caller that touches several paths can ask once.
  async resolvePath(workspace: Workspace, inputPath: string, access: "read" | "write", options: { mustExist?: boolean } = {}): Promise<{ path: string; match?: RuleMatch }> {
    if (access === "write" && effectiveMode(workspace) === "read-only" && workspace.runtimeProvider === "device") {
      throw new PolicyDeniedError("This workspace is read-only. Switch it to workspace-write to edit files.");
    }
    const roots = access === "write" ? this.writableRoots(workspace) : this.readableRoots(workspace);
    const resolved = await resolveRootedPath({ base: workspace.repoPath, roots, allowAbsolute: Boolean(workspace.folderPath) }, inputPath, options);
    const match = await this.checkPath(workspace, resolved, access);
    if (match?.effect === "deny") {
      noteMatchedRule(match.rule);
      throw new PolicyDeniedError(`Access to ${inputPath} is denied by ${match.rule}.`);
    }
    return { path: resolved, match };
  }

  async checkPath(workspace: Workspace, resolved: string, access: "read" | "write"): Promise<RuleMatch | undefined> {
    // Saved tool output lives in the data folder, but the agent needs to read it back.
    if (access === "read" && isInside(resolved, runtimeDir(workspace, "tool-output"))) return undefined;
    const folder = await fs.realpath(workspace.repoPath).catch(() => workspace.repoPath);
    return decidePath(await this.rulesFor(workspace), {
      path: resolved,
      access,
      folder,
      dataDir: this.controller.config.dataDir,
      secretDefaults: Boolean(workspace.folderPath),
      skipSecretDefaults: await this.skipSecretDefaults(workspace)
    });
  }

  // For search results: drops paths a rule denies or would ask about, so content doesn't leak through matches.
  async readFilter(workspace: Workspace): Promise<(resolved: string) => boolean> {
    const rules = await this.rulesFor(workspace);
    const folder = await fs.realpath(workspace.repoPath).catch(() => workspace.repoPath);
    const dataDir = this.controller.config.dataDir;
    const secretDefaults = Boolean(workspace.folderPath);
    const skipSecretDefaults = await this.skipSecretDefaults(workspace);
    return (resolved) => {
      const match = decidePath(rules, { path: path.join(folder, path.relative(workspace.repoPath, resolved)), access: "read", folder, dataDir, secretDefaults, skipSecretDefaults });
      return !match || match.effect === "allow";
    };
  }

  async gateFileAccess(workspace: Workspace, input: { action: Extract<ApprovalAction, "fs.read" | "fs.write">; matches: Array<RuleMatch | undefined>; request: JsonObject; approvalId?: string }): Promise<void> {
    const ask = input.matches.find((match) => match?.effect === "ask");
    const allAllowed = input.matches.length > 0 && input.matches.every((match) => match?.effect === "allow");
    if (allAllowed) {
      noteMatchedRule(input.matches[0]?.rule ?? "");
      return;
    }
    if (!ask && !(input.action === "fs.write" && approvalMode(workspace) === "ask-writes")) return;
    await this.controller.approval.gate({
      approvalId: input.approvalId,
      action: input.action,
      risk: "medium",
      workspaceId: workspace.id,
      request: input.request,
      force: true,
      rule: ask?.rule
    });
  }

  readableRoots(workspace: Workspace): string[] {
    if (!workspace.folderPath) return [workspace.repoPath];
    return [workspace.repoPath, ...(workspace.readableDirs ?? []), ...(workspace.writableDirs ?? []), runtimeDir(workspace, "tool-output")];
  }

  writableRoots(workspace: Workspace): string[] {
    if (!workspace.folderPath) return [workspace.repoPath];
    return [workspace.repoPath, ...(workspace.writableDirs ?? [])];
  }

  async sandboxPolicy(workspace: Workspace): Promise<SandboxPolicy> {
    const rules = await this.rulesFor(workspace);
    const folder = await fs.realpath(workspace.repoPath).catch(() => workspace.repoPath);
    const home = runtimeDir(workspace, "device-home");
    const tmp = runtimeDir(workspace, "tmp");
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(tmp, { recursive: true });
    const sharedTmp = await Promise.all(["/tmp", os.tmpdir()].map((dir) => fs.realpath(dir).catch(() => dir)));
    const writable = permissionMode(workspace) === "read-only"
      ? sharedTmp
      : await realpaths([workspace.repoPath, ...(workspace.writableDirs ?? []), ...sharedTmp]);
    // The data folder is already hidden; a regex for it would also cover a managed workspace's own repo.
    const regex = (tool: RuleTool, effects: RuleEffect[]) => rules
      .filter((rule) => rule.tool === tool && effects.includes(rule.effect) && !namesDataHome(rule))
      .map((rule) => pathRuleRegex(rule.pattern, folder));
    return {
      folder,
      readable: await realpaths([workspace.repoPath, ...(workspace.readableDirs ?? []), ...(workspace.writableDirs ?? [])]),
      writable,
      runtime: await realpaths([home, tmp]),
      hidden: [this.controller.config.dataDir, ...SECRET_PATHS.filter((item) => item.startsWith("~/")).map((item) => expandHome(item.replace(/\/\*\*$/, "")))],
      denyEnvFiles: Boolean(workspace.folderPath),
      allowRead: regex("read", ["allow"]),
      denyRead: regex("read", ["deny", "ask"]),
      denyWrite: regex("write", ["deny", "ask"]),
      network: workspace.networkPolicy !== "offline",
      restrictReads: Boolean(workspace.restrictReads),
      toolchain: await toolchainPaths(),
      home,
      tmp
    };
  }

  async access(workspace: Workspace): Promise<WorkspaceAccess> {
    await this.controller.bypass.sweep(workspace);
    const mode = effectiveMode(workspace);
    const device = workspace.runtimeProvider === "device";
    const sandbox = device ? await deviceSandboxAvailability() : { available: false, reason: "Commands run in a container." };
    const enforced = device && !unsandboxed(workspace) && sandbox.available;
    const runtimeGrant = runtimeBypassGrant();
    const grant = workspace.bypassGrant ?? runtimeGrant;
    return {
      folder: workspace.repoPath,
      opened: Boolean(workspace.folderPath),
      mode,
      bypass: mode === "bypass",
      bypassUntil: mode === "bypass" ? grant?.until : undefined,
      bypassScope: mode === "bypass" ? (workspace.bypassGrant ? "workspace" : "runtime") : undefined,
      approvals: approvalMode(workspace),
      network: (device && unsandboxed(workspace)) || workspace.networkPolicy !== "offline",
      savedNetworkPolicy: workspace.networkPolicy,
      restrictReads: device && Boolean(workspace.restrictReads),
      sandbox: {
        available: sandbox.available,
        enforced,
        detail: !device
          ? "Commands run in a container."
          : mode === "bypass"
            ? "Bypass: no sandbox, no approvals. Only your deny rules apply."
            : mode === "full-access"
            ? "No OS sandbox. Rules and approvals still apply."
            : sandbox.available
              ? sandbox.filesystemDetail ?? "OS sandbox active."
              : sandbox.reason ?? "No OS sandbox on this machine."
      },
      // readableRoots limits file tools. Unless restrictReads is on, the OS sandbox only limits writes.
      readableRoots: [...new Set(this.readableRoots(workspace).filter((root) => root !== runtimeDir(workspace, "tool-output")))],
      commandReads: !device
        ? "Only what is in the container."
        : !enforced
          ? "Anywhere your user can read. Only your deny rules apply."
          : workspace.restrictReads
            ? "Only the folder, extra readable folders, temp and toolchain paths such as /usr and the Node install."
            : "Anywhere your user can read, except the secret paths and the Vynodea data folder.",
      writableRoots: mode === "read-only" && device ? [] : this.writableRoots(workspace).filter((root) => root !== runtimeDir(workspace, "tool-output")),
      allowedRoots: await this.allowedRoots()
    };
  }

  // Opening the data folder, or a folder that contains it, would expose approvals and secrets.
  assertNotProtected(dir: string): void {
    const dataDir = this.controller.config.dataDir;
    if (dir === path.parse(dir).root) throw new PolicyDeniedError("Refusing to open the filesystem root.");
    if (isInside(dir, dataDir) || isInside(dataDir, dir)) {
      throw new PolicyDeniedError(`Refusing to open ${dir}: it overlaps the Vynodea data folder.`);
    }
    const secret = decidePath([], { path: dir, access: "read", folder: dir, dataDir, secretDefaults: true });
    if (secret) throw new PolicyDeniedError(`Refusing to open ${dir}: it holds secrets (${secret.rule}).`);
  }

  async gateRestore(workspace: Workspace, checkpointId: string, approvalId?: string): Promise<void> {
    await this.controller.approval.gate({
      approvalId,
      action: "workspace.restoreCheckpoint",
      risk: "high",
      workspaceId: workspace.id,
      request: { checkpointId },
      reason: `Restore checkpoint ${checkpointId}`
    });
  }
}

export function contentHash(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex").slice(0, 16);
}

export async function canonicalDirectory(input: string, cwd = process.cwd()): Promise<string> {
  const expanded = expandHome(input.trim());
  if (!expanded) throw new PolicyDeniedError("Folder path is empty.");
  const absolute = path.resolve(cwd, expanded);
  const real = await fs.realpath(absolute).catch(() => {
    throw new NotFoundError(`Folder not found: ${absolute}`);
  });
  const stat = await fs.stat(real);
  if (!stat.isDirectory()) throw new PolicyDeniedError(`Not a folder: ${absolute}`);
  return real;
}

async function realpaths(paths: string[]): Promise<string[]> {
  const resolved = await Promise.all(paths.map((item) => fs.realpath(item).catch(() => item)));
  return [...new Set(resolved)];
}
