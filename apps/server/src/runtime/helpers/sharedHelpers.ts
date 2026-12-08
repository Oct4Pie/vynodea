// SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs/promises";
import { execa } from "execa";
import { PolicyDeniedError, formatBytes, generateId as id } from "@vynodea/shared";
import type { Workspace, RuntimeState } from "@vynodea/shared";

export const WORKSPACE_SETUP_MAX_BYTES = 64_000;
export const WORKSPACE_SETUP_TIMEOUT_MS = 900_000;
export const WORKSPACE_SETUP_MAX_OUTPUT_BYTES = 1_000_000;
export const DEFAULT_IGNORED_NAMES = new Set([".git", "node_modules", ".npm-cache", ".runtime", "dist", "coverage", ".next", ".cache"]);

export { id, formatBytes };

// Runs fn after earlier calls with the same key have finished. Orders callers in this process only.
export async function serialized<T>(locks: Map<string, Promise<unknown>>, key: string, fn: () => Promise<T>): Promise<T> {
  const run = (locks.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn);
  locks.set(key, run);
  try {
    return await run;
  } finally {
    if (locks.get(key) === run) locks.delete(key);
  }
}

export function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

export function redactSecretValue(text: string, secretValue: string): string {
  if (!secretValue) return text;
  return text.split(secretValue).join("[REDACTED]");
}

export function redactSecretValues(text: string, secretValues: string[]): string {
  return secretValues.reduce((current, secretValue) => redactSecretValue(current, secretValue), text);
}

export function defaultIgnoreArgs(includeIgnored: boolean): string[] {
  if (includeIgnored) return [];
  return Array.from(DEFAULT_IGNORED_NAMES).flatMap((name) => ["--glob", `!${name}/**`]);
}

export function isDefaultIgnoredPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return normalized.split("/").some((segment) => DEFAULT_IGNORED_NAMES.has(segment));
}

export function diffDelta(before: string, after: string): string {
  if (!before) return after;
  if (after.startsWith(before)) return after.slice(before.length).trimStart();
  return after;
}

export function dependencyCommandEnv(): Record<string, string> {
  const pathValue = process.env.PATH ? `/workspace/repo/.runtime/bin:${process.env.PATH}` : "/workspace/repo/.runtime/bin";
  return {
    PATH: pathValue,
    NPM_CONFIG_CACHE: "/workspace/repo/.npm-cache",
    PNPM_HOME: "/workspace/repo/.pnpm-home",
    YARN_CACHE_FOLDER: "/workspace/repo/.yarn-cache",
    PIP_CACHE_DIR: "/workspace/repo/.pip-cache",
    UV_CACHE_DIR: "/workspace/repo/.uv-cache",
    CARGO_HOME: "/workspace/repo/.cargo-home",
    GOMODCACHE: "/workspace/repo/.go-cache/pkg/mod",
    GOCACHE: "/workspace/repo/.go-cache/build",
    COREPACK_HOME: "/workspace/repo/.corepack",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0"
  };
}

export function commandEnv(env?: Record<string, string>): Record<string, string> {
  return { ...dependencyCommandEnv(), ...env };
}

export function assertWorkspaceRuntimeLogPath(workspace: Workspace, logPath: string): void {
  const logsRoot = path.join(workspace.rootPath, ".runtime", "logs");
  const relative = path.relative(logsRoot, logPath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new PolicyDeniedError("Workspace setup log path is outside the runtime log directory.");
  }
}

export function installCommand(packageManager: string): string {
  switch (packageManager) {
    case "pnpm":
      return "pnpm install";
    case "npm":
      return "npm install";
    case "yarn":
      return "yarn install";
    case "uv":
      return "uv sync";
    case "poetry":
      return "poetry install";
    case "pip":
      return "pip install -r requirements.txt";
    case "cargo":
      return "cargo fetch";
    case "go":
      return "go mod download";
    case "maven":
      return "mvn dependency:resolve";
    default:
      throw new PolicyDeniedError("Could not detect dependency manager.");
  }
}

export function addCommand(packageManager: string, name: string, dev: boolean): string {
  if (!/^[a-zA-Z0-9@._/:-]+$/.test(name)) {
    throw new PolicyDeniedError("Dependency name contains unsupported characters.");
  }
  switch (packageManager) {
    case "pnpm":
      return dev ? `pnpm add -D ${name}` : `pnpm add ${name}`;
    case "npm":
      return dev ? `npm install --save-dev ${name}` : `npm install ${name}`;
    case "yarn":
      return dev ? `yarn add --dev ${name}` : `yarn add ${name}`;
    case "uv":
      return dev ? `uv add --dev ${name}` : `uv add ${name}`;
    case "poetry":
      return dev ? `poetry add --group dev ${name}` : `poetry add ${name}`;
    case "pip":
      return `pip install ${name}`;
    case "cargo":
      return dev ? `cargo add --dev ${name}` : `cargo add ${name}`;
    case "go":
      return `go get ${name}`;
    default:
      throw new PolicyDeniedError("Could not detect dependency manager.");
  }
}

export function runScriptCommand(packageManager: string, script: string, args: string[] = []): string {
  const suffix = args.length ? ` -- ${args.join(" ")}` : "";
  switch (packageManager) {
    case "pnpm":
      return `pnpm run ${script}${suffix}`;
    case "npm":
      return `npm run ${script}${suffix}`;
    case "yarn":
      return `yarn run ${script}${suffix}`;
    case "uv":
      return `uv run ${script}${suffix}`;
    case "poetry":
      return `poetry run ${script}${suffix}`;
    case "cargo":
      return `cargo ${script}${args.length ? ` ${args.join(" ")}` : ""}`;
    case "go":
      return `go ${script}${args.length ? ` ${args.join(" ")}` : ""}`;
    case "maven":
      return `mvn ${script}${args.length ? ` ${args.join(" ")}` : ""}`;
    default:
      throw new PolicyDeniedError("Could not detect dependency manager.");
  }
}

export function normalizePackageManagerCommand(cmd: string): string {
  return cmd;
}

export function normalizeSetupScript(script: string): string {
  const normalized = script.replace(/\r\n?/g, "\n").trim();
  if (Buffer.byteLength(normalized, "utf8") > WORKSPACE_SETUP_MAX_BYTES) {
    throw new PolicyDeniedError(`Workspace setup script is too large. Limit is ${WORKSPACE_SETUP_MAX_BYTES} bytes.`);
  }
  return normalized;
}

export function workspaceSetupCacheImage(workspace: Workspace): string {
  return `vynodea-workspace-${workspace.id.toLowerCase().replace(/[^a-z0-9.-]+/g, "-")}:setup`;
}

export function assertSecretName(name: string): void {
  if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(name)) {
    throw new PolicyDeniedError("Secret names must match /^[A-Z_][A-Z0-9_]{0,63}$/.");
  }
}

export function assertEnvName(name: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) {
    throw new PolicyDeniedError("Environment variable names must match /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.");
  }
}

export function attachWorkspaceSources(state: RuntimeState): Workspace[] {
  return state.workspaces.map((workspace) => attachWorkspaceSource(workspace, state));
}

export function attachWorkspaceSource(workspace: Workspace, state: RuntimeState): Workspace {
  const current = withWorkspaceRuntimeState(workspace);
  const workspaceSource = state.gitWorkspaceSources.find((source) => source.workspaceId === workspace.id);
  if (!workspaceSource) return current;
  const repoSource = state.githubRepoSources.find((source) => source.id === workspaceSource.repoSourceId);
  if (!repoSource) return current;
  return {
    ...current,
    source: {
      kind: "github",
      repoSourceId: repoSource.id,
      fullName: repoSource.fullName,
      targetBranch: workspaceSource.targetBranch,
      workBranch: workspaceSource.workBranch,
      baseSha: workspaceSource.baseSha,
      sourceHeadSha: workspaceSource.sourceHeadSha
    }
  };
}

export function withWorkspaceRuntimeState(workspace: Workspace): Workspace {
  const runtimeFingerprint = runtimeProfileFingerprint(workspace);
  const runtimeProfileConfigured = Boolean(workspace.runtimeImage || Object.keys(workspace.runtimeEnv ?? {}).length);
  const runtimeProfileApplied = workspace.runtimeProfileAppliedFingerprint === runtimeFingerprint || (!workspace.runtimeProfileAppliedFingerprint && !runtimeProfileConfigured);
  const cacheStatus = workspace.setupCacheStatus === "ready" && workspace.setupCacheFingerprint !== setupCacheFingerprint(workspace) ? "stale" : workspace.setupCacheStatus;
  return {
    ...workspace,
    setupCacheStatus: cacheStatus,
    setupCacheStaleReason: cacheStatus === "stale" ? workspace.setupCacheStaleReason ?? "Setup inputs changed since the cache image was created." : undefined,
    runtimeProfileStatus: runtimeProfileApplied ? "applied" : "recreate_required"
  };
}

export function runtimeProfileFingerprint(workspace: Workspace): string {
  return sha256Stable({
    runtimeProvider: workspace.runtimeProvider,
    permissionMode: workspace.permissionMode ?? "",
    runtimeImage: workspace.runtimeImage ?? "",
    runtimeEnv: sortRecord(workspace.runtimeEnv ?? {})
  });
}

export function setupCacheFingerprint(workspace: Workspace): string {
  return sha256Stable({
    runtimeImage: workspace.runtimeImage ?? "",
    runtimeEnv: sortRecord(workspace.runtimeEnv ?? {}),
    setupScript: normalizeSetupScript(workspace.setupScript ?? ""),
    setupPackagePresets: [...(workspace.setupPackagePresets ?? [])].sort(),
    setupPackages: [...(workspace.setupPackages ?? [])].sort(),
    setupSecretNames: [...(workspace.setupSecretNames ?? [])].sort()
  });
}

export function markSetupCacheStaleIfNeeded(workspace: Workspace, reason: string): void {
  if (workspace.setupCacheStatus === "ready" && workspace.setupCacheFingerprint !== setupCacheFingerprint(workspace)) {
    markSetupCacheStale(workspace, reason);
  }
}

export function markSetupCacheStale(workspace: Workspace, reason: string): void {
  if (workspace.setupCacheStatus === "ready") {
    workspace.setupCacheStatus = "stale";
    workspace.setupCacheStaleReason = reason;
  }
}

function sha256Stable(input: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

function sortRecord(input: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(input).sort(([left], [right]) => left.localeCompare(right)));
}

export const RUNTIME_ARTIFACT_PATHS = [".runtime", ".vynodea", ".npm-cache", ".pnpm-home", ".yarn-cache", ".pip-cache", ".uv-cache", ".cargo-home", ".go-cache"];

// Opened folders belong to the user, so Vynodea never adds shims or git excludes to them.
type RepoTarget = string | Pick<Workspace, "repoPath" | "folderPath">;

function managedRepoPath(target: RepoTarget): string | undefined {
  if (typeof target === "string") return target;
  return target.folderPath ? undefined : target.repoPath;
}

export async function ensureRuntimeGitExcludes(target: RepoTarget): Promise<void> {
  const repoPath = managedRepoPath(target);
  if (!repoPath) return;
  const gitDir = path.join(repoPath, ".git");
  const gitDirExists = await fs.stat(gitDir).then((stat) => stat.isDirectory()).catch(() => false);
  if (!gitDirExists) return;

  const excludePath = path.join(gitDir, "info", "exclude");
  await fs.mkdir(path.dirname(excludePath), { recursive: true });
  const current = await fs.readFile(excludePath, "utf8").catch((error: unknown) => {
    if (hasErrorCode(error, "ENOENT")) return "";
    throw error;
  });
  const missing = RUNTIME_ARTIFACT_PATHS.map((artifact) => `${artifact}/`).filter((artifact) => !current.split(/\r?\n/).includes(artifact));
  if (!missing.length) return;

  const prefix = current && !current.endsWith("\n") ? "\n" : "";
  const header = current.includes("# Vynodea local runtime artifacts") ? "" : "# Vynodea local runtime artifacts\n";
  await fs.appendFile(excludePath, `${prefix}${header}${missing.join("\n")}\n`);
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && Reflect.get(error, "code") === code;
}

export async function ensurePackageManagerShims(target: RepoTarget): Promise<void> {
  const repoPath = managedRepoPath(target);
  if (!repoPath) return;
  const binDir = path.join(repoPath, ".runtime", "bin");
  await fs.mkdir(binDir, { recursive: true });
  await writePnpmShim(path.join(binDir, "pnpm"));
  await writeExecutableShim(path.join(binDir, "yarn"), "corepack yarn");
}

async function writePnpmShim(filePath: string): Promise<void> {
  await fs.writeFile(
    filePath,
    [
      "#!/bin/sh",
      "repo=\"${VYNODEA_WORKSPACE_REPO:-/workspace/repo}\"",
      "for candidate in \"$repo\"/.corepack/v1/pnpm/*/dist/pnpm.cjs; do",
      "  if [ -f \"$candidate\" ]; then",
      "    exec node \"$candidate\" \"$@\"",
      "  fi",
      "done",
      "if [ -x /usr/local/bin/pnpm ]; then",
      "  exec /usr/local/bin/pnpm \"$@\"",
      "fi",
      "exec corepack pnpm \"$@\"",
      ""
    ].join("\n")
  );
  await fs.chmod(filePath, 0o755);
}

async function writeExecutableShim(filePath: string, command: string): Promise<void> {
  await fs.writeFile(filePath, `#!/bin/sh\nexec ${command} "$@"\n`);
  await fs.chmod(filePath, 0o755);
}

export async function probeHttpUrl(url: string, timeoutMs: number): Promise<{ reachable: boolean; statusCode?: number; error?: string }> {
  try {
    const response = await fetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "manual"
    });
    return { reachable: true, statusCode: response.status };
  } catch (error) {
    return {
      reachable: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

export function isLikelyDevServerCommand(command: string): boolean {
  return /\b(vite|next dev|react-scripts start|npm run dev|pnpm dev|yarn dev|uvicorn|webpack serve)\b/i.test(command);
}

export function isDashboardCommand(command: string): boolean {
  return /\bdashboard\b/i.test(command);
}

export function isDashboardCommandWithToken(command: string): boolean {
  return isDashboardCommand(command) && /(^|\s)(--token(?:=|\s+\S+)|VYNODEA_DASHBOARD_TOKEN=)/i.test(command);
}

export function detectFramework(packageJson: string, command: string | undefined, logs: string): string | null {
  const haystack = [packageJson, command ?? "", logs].join("\n").toLowerCase();
  if (haystack.includes("\"vite\"") || /\bvite\b/.test(haystack)) return "vite";
  if (haystack.includes("\"next\"") || /\bnext dev\b/.test(haystack)) return "next";
  if (haystack.includes("react-scripts")) return "react-scripts";
  if (haystack.includes("uvicorn")) return "fastapi";
  if (haystack.includes("express")) return "express";
  return null;
}

export function detectPortFromText(text: string): number | null {
  const patterns = [
    /127\.0\.0\.1:(\d{2,5})/,
    /localhost:(\d{2,5})/,
    /--port\s+(\d{2,5})/,
    /\bport\s+(\d{2,5})\b/i
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return Number(match[1]);
  }
  return null;
}

export function extractDevServerLogHint(logs: string): string | null {
  const lines = logs
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.find((line) => /ready|local:|localhost:|vite|compiled|listening/i.test(line)) ?? lines.at(-1) ?? null;
}

export function encodeWorkspaceUriPath(inputPath: string): string {
  return inputPath
    .replaceAll("\\", "/")
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export function mediaKindForMimeType(mimeType: string): "image" | "audio" | "resource" | "text" {
  if (isMcpImageMimeType(mimeType)) return "image";
  if (mimeType.startsWith("audio/")) return "audio";
  if (isTextMimeType(mimeType)) return "text";
  return "resource";
}

export function isMcpImageMimeType(mimeType: string): boolean {
  return ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mimeType);
}

export function isTextMimeType(mimeType: string): boolean {
  return mimeType.startsWith("text/") || ["application/json", "application/javascript", "application/xml", "image/svg+xml"].includes(mimeType);
}

export function usesHttpGitRemote(cloneUrl: string): boolean {
  return /^https?:\/\//iu.test(cloneUrl);
}

export function assertSafeGitRef(ref: string): void {
  if (!/^[a-zA-Z0-9._/-]+$/.test(ref) || ref.includes("..") || ref.startsWith("-") || ref.endsWith(".lock")) {
    throw new PolicyDeniedError("Unsafe git ref.");
  }
}

export function assertSafeGitStashRef(ref: string): void {
  if (!/^stash@\{\d+\}$/.test(ref)) throw new PolicyDeniedError("Stash ref must look like stash@{0}.");
}

export function gitIdentityEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  return {
    ...env,
    GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? "Vynodea",
    GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? "vynodea.local@example.invalid",
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? "Vynodea",
    GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? "vynodea.local@example.invalid"
  };
}

export async function assertGitClean(repoPath: string): Promise<void> {
  if (!(await isGitClean(repoPath))) {
    throw new PolicyDeniedError("Cannot refresh a GitHub-backed workspace with uncommitted changes. Commit, draft, or discard the workspace diff first.");
  }
}

export async function isGitClean(repoPath: string): Promise<boolean> {
  const status = await execa("git", ["status", "--porcelain"], { cwd: repoPath, reject: false });
  return !status.stdout
    .split("\n")
    .filter((line) => line.trim())
    .some((line) => !(line.startsWith("?? ") && isRuntimeArtifactPath(line.slice(3).trim().replace(/^"|"$/g, ""))));
}

export function isRuntimeArtifactPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\/+/, "");
  return RUNTIME_ARTIFACT_PATHS.some((artifact) => normalized === artifact || normalized.startsWith(`${artifact}/`));
}
