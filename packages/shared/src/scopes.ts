// SPDX-License-Identifier: Apache-2.0
export const DEFAULT_AI_SCOPES = [
  "workspace:read",
  "workspace:create",
  "workspace:attach",
  "workspace:start",
  "workspace:stop",
  "fs:read",
  "fs:write",
  "fs:patch",
  "fs:search",
  "fs:delete",
  "exec:run",
  "exec:long_running",
  "git:read",
  "git:write",
  "git:commit",
  "github:read",
  "github:workspace",
  "github:pr_draft",
  "service:read",
  "service:lifecycle",
  "network:read",
  "preview:read",
  "preview:open",
  "browser:read",
  "browser:interact",
  "approval:request",
  "audit:read"
] as const;

export const ALL_SCOPES = [
  ...DEFAULT_AI_SCOPES,
  "workspace:delete",
  "exec:network",
  "exec:dangerous",
  "git:push",
  "preview:public",
  "network:write",
  "github:admin",
  "secrets:list",
  "secrets:use",
  "secrets:read",
  "approval:respond"
] as const;

export type RuntimeScope = (typeof ALL_SCOPES)[number];

export const TOOL_SCOPES = {
  "workspace.inspect": "workspace:read",
  "workspace.manage": "workspace:read",
  "fs.inspect": "fs:read",
  "fs.manage": "fs:read",
  "git.inspect": "git:read",
  "git.manage": "git:read",
  "github.inspect": "github:read",
  "github.manage": "github:read",
  "exec.inspect": "exec:long_running",
  "exec.manage": "exec:run",
  "service.inspect": "service:read",
  "service.manage": "service:read",
  "preview.inspect": "preview:read",
  "preview.manage": "preview:read",
  "browser.inspect": "browser:read",
  "browser.manage": "browser:read",
  "secrets.inspect": "secrets:list",
  "secrets.manage": "secrets:list",
  "approval.inspect": "approval:request",
  "approval.manage": "approval:respond",
  "network.inspect": "network:read",
  "network.manage": "network:write",
  "task.inspect": "workspace:read",
  "task.manage": "workspace:read",
  "audit.list": "audit:read",
  "runtime.status": "workspace:read"
} as const satisfies Record<string, RuntimeScope>;

export type ToolName = keyof typeof TOOL_SCOPES;

export function hasScope(grantedScopes: Iterable<string>, requiredScope: RuntimeScope): boolean {
  const granted = new Set(grantedScopes);
  return granted.has(requiredScope);
}
