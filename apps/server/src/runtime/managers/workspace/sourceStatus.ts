// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import path from "node:path";
import { execa } from "execa";
import {
  PolicyDeniedError,
  type WorkspaceSourceStatus,
  type ExecResult,
} from "@vynodea/shared";
import type { RuntimeController } from "../../runtimeController.js";
import {
  isRuntimeArtifactPath,
  installCommand,
  addCommand,
  runScriptCommand,
} from "../../helpers/sharedHelpers.js";
import { assertDependencyAllowedByNetworkPolicy } from "../../../policy/networkPolicy.js";

export class WorkspaceSourceStatusManager {
  constructor(private readonly controller: RuntimeController) {}

  async sourceStatus(input: { workspaceId?: string } = {}): Promise<WorkspaceSourceStatus> {
    const state = await this.controller.store.read();
    const workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    const workspaceSource = state.gitWorkspaceSources.find((source) => source.workspaceId === workspace.id);
    const branch = await this.controller.git.gitCurrentBranch(workspace);
    const localHead = await this.controller.git.gitHeadSha(workspace);
    const remoteHeadSha = workspaceSource ? await this.controller.git.gitRevParseMirror(workspaceSource.mirrorPath, workspaceSource.targetBranch).catch(() => undefined) : undefined;
    const compareBase = remoteHeadSha ?? workspaceSource?.sourceHeadSha ?? workspaceSource?.baseSha;
    const counts = compareBase ? await this.controller.git.gitAheadBehind(workspace.repoPath, compareBase, "HEAD") : { aheadBy: 0, behindBy: 0 };
    const uncommittedTrackedFiles = await this.controller.git.gitStatusNames(workspace.repoPath, false);
    const untrackedFiles = (await this.controller.git.gitStatusNames(workspace.repoPath, true)).filter((filePath) => !isRuntimeArtifactPath(filePath));
    const untrackedRuntimeArtifacts = await this.controller.git.runtimeArtifactPaths(workspace.repoPath);
    const runtimeArtifactsIgnored = await this.controller.git.runtimeArtifactsAreIgnored(workspace.repoPath);
    const generatedArtifactGroups = this.controller.git.generatedArtifactGroupsForPaths([...uncommittedTrackedFiles, ...untrackedFiles]);
    const stashes = await this.controller.git.gitStashList(input);
    const draftPRs = state.pullRequestDrafts.filter((draft) => draft.workspaceId === workspace.id && draft.status !== "published");
    const publishedPRs = state.pullRequestDrafts.filter((draft) => draft.workspaceId === workspace.id && draft.status === "published");
    const safeToRefresh = Boolean(workspaceSource) && uncommittedTrackedFiles.length === 0 && untrackedFiles.length === 0;
    return {
      workspaceId: workspace.id,
      branch: branch ?? null,
      localHead,
      sourceBaseSha: workspaceSource?.baseSha,
      sourceHeadSha: workspaceSource?.sourceHeadSha,
      remoteHeadSha,
      aheadBy: counts.aheadBy,
      behindBy: counts.behindBy,
      uncommittedTrackedFiles,
      untrackedFiles,
      untrackedRuntimeArtifacts,
      runtimeArtifactsIgnored,
      generatedArtifactGroups,
      stashes,
      draftPRs,
      publishedPRs,
      safeToRefresh,
      recommendedNextAction: this.controller.git.recommendedSourceAction({ workspaceSource: Boolean(workspaceSource), uncommittedTrackedFiles, untrackedFiles, stashes, aheadBy: counts.aheadBy, behindBy: counts.behindBy })
    };
  }

  async detectDependencies(input: { workspaceId?: string } = {}): Promise<{
    packageManager: string;
    evidence: string[];
    availableOnPath: boolean;
    recommendedCommand?: string;
    scripts?: string[];
    knownIssues?: string[];
  }> {
    const state = await this.controller.store.read();
    const workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    const checks: Array<[string, string[]]> = [
      ["pnpm", ["pnpm-lock.yaml", "package.json"]],
      ["npm", ["package-lock.json", "package.json"]],
      ["yarn", ["yarn.lock", "package.json"]],
      ["uv", ["uv.lock", "pyproject.toml"]],
      ["poetry", ["poetry.lock", "pyproject.toml"]],
      ["pip", ["requirements.txt"]],
      ["cargo", ["Cargo.toml"]],
      ["go", ["go.mod"]],
      ["maven", ["pom.xml"]]
    ];
    for (const [packageManager, files] of checks) {
      const evidence: string[] = [];
      for (const file of files) {
        const filepath = path.join(workspace.repoPath, file);
        const exists = await fs.stat(filepath).then((stat) => stat.isFile()).catch(() => false);
        if (exists) evidence.push(file);
      }
      if (
        evidence.length === files.length ||
        evidence.some((file) => file.endsWith("lock.yaml") || file.endsWith(".lock") || file.includes("lock")) ||
        (packageManager === "npm" && evidence.includes("package.json"))
      ) {
        return this.dependencyDetails(workspace.repoPath, packageManager, evidence);
      }
    }
    return this.dependencyDetails(workspace.repoPath, "unknown", []);
  }

  private async dependencyDetails(
    repoPath: string,
    packageManager: string,
    evidence: string[]
  ): Promise<{
    packageManager: string;
    evidence: string[];
    availableOnPath: boolean;
    recommendedCommand?: string;
    scripts?: string[];
    knownIssues?: string[];
  }> {
    const command = packageManagerBinary(packageManager);
    const availableOnPath = command ? (await execa("which", [command], { reject: false })).exitCode === 0 : false;
    const scripts = await this.packageJsonScripts(repoPath);
    const recommendedCommand = packageManager === "unknown" ? undefined : runScriptCommand(packageManager, "<script>");
    const knownIssues: string[] = [];
    if (!availableOnPath && ["pnpm", "yarn"].includes(packageManager)) {
      knownIssues.push(`${packageManager} is not on PATH; Vynodea uses corepack for package-manager commands.`);
    }
    return { packageManager, evidence, availableOnPath, recommendedCommand, scripts, knownIssues };
  }

  private async packageJsonScripts(repoPath: string): Promise<string[]> {
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(path.join(repoPath, "package.json"), "utf8"));
      const scripts = objectField(parsed, "scripts");
      return isObject(scripts) ? Object.keys(scripts).sort() : [];
    } catch {
      return [];
    }
  }

  async installDependencies(input: { packageManager?: string; approvalId?: string; workspaceId?: string } = {}): Promise<ExecResult> {
    const state = await this.controller.store.read();
    const workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    assertDependencyAllowedByNetworkPolicy(workspace.networkPolicy);
    const detected = await this.detectDependencies({ workspaceId: workspace.id });
    const packageManager = input.packageManager ?? detected.packageManager;
    const cmd = installCommand(packageManager);
    return this.controller.process.exec({ workspaceId: workspace.id, cmd, approvalId: input.approvalId });
  }

  async addDependency(input: {
    name: string;
    dev?: boolean;
    packageManager?: string;
    approvalId?: string;
    workspaceId?: string;
  }): Promise<ExecResult> {
    const state = await this.controller.store.read();
    const workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    assertDependencyAllowedByNetworkPolicy(workspace.networkPolicy);
    const detected = await this.detectDependencies({ workspaceId: workspace.id });
    const packageManager = input.packageManager ?? detected.packageManager;
    const cmd = addCommand(packageManager, input.name, input.dev ?? false);
    return this.controller.process.exec({ workspaceId: workspace.id, cmd, approvalId: input.approvalId });
  }

  async runPackageScript(input: {
    script: string;
    packageManager?: string;
    args?: string[];
    approvalId?: string;
    workspaceId?: string;
  }): Promise<ExecResult> {
    const state = await this.controller.store.read();
    const workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    assertDependencyAllowedByNetworkPolicy(workspace.networkPolicy);
    const script = input.script.trim();
    if (!/^[a-zA-Z0-9:_-]+$/.test(script)) throw new PolicyDeniedError("Script name contains unsupported characters.");
    const args = input.args ?? [];
    for (const arg of args) {
      if (!/^[a-zA-Z0-9@._/=:,-]+$/.test(arg)) throw new PolicyDeniedError("Script argument contains unsupported characters.");
    }
    const detected = await this.detectDependencies({ workspaceId: workspace.id });
    const packageManager = input.packageManager ?? detected.packageManager;
    const cmd = runScriptCommand(packageManager, script, args);
    return this.controller.process.exec({ workspaceId: workspace.id, cmd, approvalId: input.approvalId });
  }
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectField(input: unknown, key: string): unknown {
  return isObject(input) && key in input ? Reflect.get(input, key) : undefined;
}

function packageManagerBinary(packageManager: string): string | undefined {
  if (["pnpm", "npm", "yarn", "uv", "poetry", "pip", "cargo", "go"].includes(packageManager)) return packageManager;
  if (packageManager === "maven") return "mvn";
  return undefined;
}
