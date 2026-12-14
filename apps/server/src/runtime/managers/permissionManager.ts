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
  type PermissionMode,
  type PermissionRule,
  type RuleEffect,
  type RuleTool,
  type Workspace,
  type WorkspaceAccess
} from "@vynodea/shared";
import type { RuntimeController } from "../runtimeController.js";
import { noteBypass, noteMatchedRule } from "../actorContext.js";
import { DEFAULT_RULES, SECRET_PATHS, approvalMode, bypassActive, effectiveMode, networkOn, permissionMode, runtimeBypassGrant, unsandboxed, commandNamesDeniedPath, namesDataHome, decideCommand, decidePath, expandHome, isInside, parseRule, pathRuleRegex, type RuleMatch } from "../../policy/permissions.js";
import { policyKey, sealMatches, sealOf } from "../../policy/policySeal.js";
import { resolveRootedPath } from "../../policy/pathPolicy.js";
import { deviceSandboxAvailability, toolchainPaths } from "../providers/device/sandbox.js";
import type { SandboxPolicy } from "../types.js";

const ROOTS_KEY = "allowed_roots";

const RULES_TAMPERED = "permissions.json was changed outside Vynodea, so the default rules apply. If you edited it, run `vynodea permissions reseal`.";

const ruleListsSchema = z.object({
  allow: z.array(z.string()).default([]),
  ask: z.array(z.string()).default([]),
  deny: z.array(z.string()).default([])
});

const rulesFileSchema = ruleListsSchema.extend({
  workspaces: z.record(z.string(), ruleListsSchema).default({}),
  seal: z.string().optional()
});

type RulesFile = z.infer<typeof rulesFileSchema>;

function defaultRulesFile(): RulesFile {
  const file: RulesFile = { allow: [], ask: [], deny: [], workspaces: {} };
  for (const rule of DEFAULT_RULES) file[rule.effect].push(`${rule.tool}(${rule.pattern})`);
  return file;
}

function rulesFromFile(file: RulesFile): PermissionRule[] {
  const effects = ["deny", "ask", "allow"] as const;
  return [
    ...effects.flatMap((effect) => file[effect].map((text) => ruleFrom(effect, text))),
    ...Object.entries(file.workspaces).flatMap(([workspaceId, lists]) => effects.flatMap((effect) => lists[effect].map((text) => ruleFrom(effect, text, workspaceId))))
  ];
}

// Ids come from the rule itself, so rules added by hand get stable ids too.
function ruleFrom(effect: RuleEffect, text: string, workspaceId?: string): PermissionRule {
  const { tool, pattern } = parseRule(effect, text);
  const id = `rule_${crypto.createHash("sha256").update(`${workspaceId ?? ""}\n${effect}\n${text}`).digest("hex").slice(0, 10)}`;
  const builtIn = !workspaceId && DEFAULT_RULES.some((rule) => rule.effect === effect && rule.tool === tool && rule.pattern === pattern);
  return { id, effect, tool, pattern, workspaceId, builtIn };
}

export function runtimeDir(workspace: Workspace, name: "device-home" | "tmp" | "tool-output" | "corepack"): string {
  return path.join(workspace.rootPath, ".runtime", name);
}

const CONTAINER_DETAIL: Record<PermissionMode | "bypass", string> = {
  "read-only": "Container with the folder mounted read-only.",
  "workspace-write": "Container with a read-only root filesystem. Commands can write the folder and temp.",
  "full-access": "Container with a writable root filesystem. Rules and approvals still apply.",
  bypass: "Bypass: container with a writable root filesystem, no approvals. Only your deny rules apply."
};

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

  private rulesFile(): string {
    return path.join(this.controller.config.dataDir, "permissions.json");
  }

  // A file that fails its signature or doesn't parse counts as tampered, and the default rules apply.
  private async loadRules(): Promise<{ file: RulesFile; tampered: boolean; error?: string }> {
    let raw: string;
    try {
      raw = await fs.readFile(this.rulesFile(), "utf8");
    } catch {
      const file = defaultRulesFile();
      await this.writeRules(file);
      return { file, tampered: false };
    }
    try {
      const value: unknown = JSON.parse(raw);
      const file = rulesFileSchema.parse(value);
      rulesFromFile(file);
      const { seal, ...body } = Object(value);
      return { file, tampered: !sealMatches(policyKey(this.controller.config.dataDir).key, body, typeof seal === "string" ? seal : undefined) };
    } catch (error) {
      return { file: defaultRulesFile(), tampered: true, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async writeRules(file: RulesFile): Promise<void> {
    const target = this.rulesFile();
    const { seal: _seal, ...body } = file;
    const sealed = { ...body, seal: sealOf(policyKey(this.controller.config.dataDir).key, body) };
    await fs.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(sealed, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(tmp, target);
  }

  private async editableRules(): Promise<RulesFile> {
    const { file, tampered } = await this.loadRules();
    if (tampered) throw new PolicyDeniedError(RULES_TAMPERED);
    return file;
  }

  async rulesProblem(): Promise<string | undefined> {
    const { tampered, error } = await this.loadRules();
    if (!tampered) return undefined;
    return error ? `${RULES_TAMPERED} It doesn't parse: ${error}` : RULES_TAMPERED;
  }

  async resealRules(): Promise<void> {
    const { file, error } = await this.loadRules();
    if (error) throw new PolicyDeniedError(`${this.rulesFile()} doesn't parse: ${error}`);
    await this.writeRules(file);
  }

  async listRules(): Promise<PermissionRule[]> {
    const { file, tampered } = await this.loadRules();
    return rulesFromFile(tampered ? defaultRulesFile() : file);
  }

  async addRule(input: { effect: RuleEffect; tool: RuleTool; pattern: string; workspaceId?: string }): Promise<PermissionRule> {
    if (input.workspaceId) {
      const state = await this.controller.store.read();
      this.controller.workspace.findWorkspace(state, input.workspaceId);
    }
    const file = await this.editableRules();
    const lists = input.workspaceId ? (file.workspaces[input.workspaceId] ??= { allow: [], ask: [], deny: [] }) : file;
    const text = `${input.tool}(${input.pattern})`;
    if (!lists[input.effect].includes(text)) lists[input.effect].push(text);
    await this.writeRules(file);
    return ruleFrom(input.effect, text, input.workspaceId);
  }

  async removeRule(ruleId: string): Promise<PermissionRule> {
    const file = await this.editableRules();
    const rule = rulesFromFile(file).find((item) => item.id === ruleId);
    if (!rule) throw new NotFoundError(`Rule not found: ${ruleId}`);
    const lists = rule.workspaceId ? file.workspaces[rule.workspaceId] : file;
    if (lists) lists[rule.effect] = lists[rule.effect].filter((text) => text !== `${rule.tool}(${rule.pattern})`);
    await this.writeRules(file);
    return rule;
  }

  async removeWorkspaceRules(workspaceId: string): Promise<void> {
    const { file, tampered } = await this.loadRules();
    if (tampered || !file.workspaces[workspaceId]) return;
    delete file.workspaces[workspaceId];
    await this.writeRules(file);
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

  // Vynodea doesn't judge commands: the mode and the OS sandbox are the boundary, and rules decide the rest.
  async gateCommand(workspace: Workspace, input: { cmd: string; cwd: string; action: Extract<ApprovalAction, "exec.run" | "exec.start">; approvalId?: string }): Promise<void> {
    await this.controller.bypass.sweep(workspace);
    const rules = await this.rulesFor(workspace);
    let match = decideCommand(rules, input.cmd);
    if (match?.effect !== "deny" && workspace.runtimeProvider === "device" && unsandboxed(workspace)) {
      const folder = await fs.realpath(workspace.repoPath).catch(() => workspace.repoPath);
      const own = [workspace.repoPath, folder, workspace.rootPath];
      match = commandNamesDeniedPath(rules, input.cmd, { folder, dataDir: this.controller.config.dataDir, own }) ?? match;
    }
    if (match?.effect === "deny") {
      noteMatchedRule(match.rule);
      throw new PolicyDeniedError(match.message ?? `Blocked by rule ${match.rule}.`);
    }
    if (bypassActive(workspace)) {
      noteBypass();
      return;
    }
    if (match?.effect === "allow") {
      noteMatchedRule(match.rule);
      return;
    }
    if (match?.effect !== "ask" && approvalMode(workspace) !== "ask-writes") return;
    await this.controller.approval.gate({
      approvalId: input.approvalId,
      action: input.action,
      risk: match ? "high" : "medium",
      workspaceId: workspace.id,
      request: { cmd: input.cmd, cwd: input.cwd },
      force: true,
      rule: match?.rule
    });
  }

  assertWritable(workspace: Workspace): void {
    if (effectiveMode(workspace) === "read-only") {
      throw new PolicyDeniedError("This workspace is read-only. Switch it to workspace-write to edit files.");
    }
  }

  // Resolves a file tool path and applies rules. Deny throws; ask returns the match so a
  // caller that touches several paths can ask once.
  async resolvePath(workspace: Workspace, inputPath: string, access: "read" | "write", options: { mustExist?: boolean } = {}): Promise<{ path: string; match?: RuleMatch }> {
    if (access === "write") this.assertWritable(workspace);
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
    const sandbox = device ? await deviceSandboxAvailability(workspace.networkPolicy !== "offline") : { available: true, filesystemDetail: undefined, reason: undefined };
    const enforced = !device || (!unsandboxed(workspace) && sandbox.available);
    const runtimeGrant = runtimeBypassGrant();
    const grant = workspace.bypassGrant ?? runtimeGrant;
    return {
      environment: device ? "machine" : "container",
      folder: workspace.repoPath,
      opened: Boolean(workspace.folderPath),
      mode,
      bypass: mode === "bypass",
      bypassUntil: mode === "bypass" ? grant?.until : undefined,
      bypassScope: mode === "bypass" ? (workspace.bypassGrant ? "workspace" : "runtime") : undefined,
      approvals: approvalMode(workspace),
      network: networkOn(workspace),
      savedNetworkPolicy: workspace.networkPolicy,
      restrictReads: device && Boolean(workspace.restrictReads),
      sandbox: {
        available: sandbox.available,
        enforced,
        detail: !device
          ? CONTAINER_DETAIL[mode]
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
      writableRoots: mode === "read-only" ? [] : this.writableRoots(workspace).filter((root) => root !== runtimeDir(workspace, "tool-output")),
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
