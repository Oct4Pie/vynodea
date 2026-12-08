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
  "workspace.manage": "workspace:read",
  "fs.manage": "fs:read",
  "exec.manage": "exec:run",
  "service.manage": "service:read",
  "preview.manage": "preview:read",
  "browser.manage": "browser:read",
  "git.manage": "git:read",
  "github.manage": "github:read",
  "secrets.manage": "secrets:list",
  "approval.manage": "approval:request",
  "network.manage": "network:read",
  "workspace.inspect": "workspace:read",
  "fs.inspect": "fs:read",
  "git.inspect": "git:read",
  "exec.inspect": "exec:long_running",

  "workspace.list": "workspace:read",
  "workspace.attached": "workspace:read",
  "workspace.status": "workspace:read",
  "workspace.profile": "workspace:read",
  "workspace.storage": "workspace:read",
  "workspace.create": "workspace:create",
  "workspace.attach": "workspace:attach",
  "workspace.start": "workspace:start",
  "workspace.stop": "workspace:stop",
  "workspace.recreate": "workspace:start",
  "workspace.setup_log": "workspace:read",
  "workspace.setup_cache_list": "workspace:read",
  "workspace.archive": "workspace:delete",
  "workspace.delete": "workspace:delete",
  "workspace.snapshots": "workspace:read",
  "workspace.snapshot": "workspace:read",
  "workspace.restore": "workspace:delete",

  "template.list": "workspace:read",
  "runtime.status": "workspace:read",

  "fs.tree": "fs:read",
  "fs.read": "fs:read",
  "fs.attach": "fs:read",
  "fs.stat": "fs:read",
  "fs.search": "fs:search",
  "fs.write": "fs:write",
  "fs.move": "fs:write",
  "fs.patch": "fs:patch",
  "fs.apply_patch": "fs:patch",
  "fs.delete": "fs:delete",

  "exec.run": "exec:run",
  "exec.start": "exec:long_running",
  "exec.list": "exec:long_running",
  "exec.logs": "exec:long_running",
  "exec.stop": "exec:long_running",
  "exec.cleanup": "exec:long_running",

  "service.list": "service:read",
  "service.logs": "service:read",
  "service.start": "service:lifecycle",
  "service.stop": "service:lifecycle",
  "service.restart": "service:lifecycle",
  "devserver.detect": "service:read",

  "network.status": "network:read",
  "network.set_policy": "network:write",

  "preview.list": "preview:read",
  "port.status": "preview:read",
  "preview.verify": "preview:read",
  "preview.open": "preview:open",
  "preview.close": "preview:open",

  "browser.open": "browser:interact",
  "browser.navigate": "browser:interact",
  "browser.snapshot": "browser:read",
  "browser.screenshot": "browser:read",
  "browser.console": "browser:read",
  "browser.network": "browser:read",
  "browser.click": "browser:interact",
  "browser.type": "browser:interact",
  "browser.close": "browser:interact",
  "browser.evaluate": "browser:interact",

  "secrets.list": "secrets:list",
  "secrets.set": "secrets:use",
  "secrets.delete": "secrets:use",
  "secrets.use": "secrets:use",

  "git.status": "git:read",
  "git.diff": "git:read",
  "git.branch": "git:read",
  "git.checkout": "git:write",
  "git.restore": "git:write",
  "git.commit": "git:commit",

  "approval.status": "approval:request",
  "approval.list": "approval:request",
  "approval.respond": "approval:respond",

  "task.manage": "workspace:read",
  "task.list": "workspace:read",
  "task.create": "workspace:read",
  "task.update": "workspace:read",
  "task.complete": "workspace:read",
  "task.delete": "workspace:read",

  "audit.list": "audit:read"
} as const satisfies Record<string, RuntimeScope>;

export type ToolName = keyof typeof TOOL_SCOPES;

export function hasScope(grantedScopes: Iterable<string>, requiredScope: RuntimeScope): boolean {
  const granted = new Set(grantedScopes);
  return granted.has(requiredScope);
}
