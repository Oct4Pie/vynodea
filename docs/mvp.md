# Local MVP Status

This repo is at a reasonable local MVP boundary.

## Usable Now

- Local stdio MCP server.
- Local Streamable HTTP MCP server.
- OAuth-compatible Streamable HTTP mode with DCR, PKCE, protected resource metadata, and JWT bearer validation.
- Per-action OAuth scope filtering and enforcement for remote HTTP sessions, including compact consolidated tools.
- Local sidecar proxy for no-auth localhost clients that need to reach a remote OAuth runtime.
- Local dashboard for workspaces, approvals, audit log, and current diff.
- Dashboard sessions from a one-time CLI sign-in link; remote mode with access-token login and bearer auth for `/api/*`.
- Workspace network policy tools and enforcement for offline/deps/dev/open modes.
- Docker-backed isolated workspaces.
- SQLite runtime state.
- Audit JSONL logging.
- Workspace create/list/attach/start/stop/archive/delete.
- Workspace snapshot/list/restore with approval-gated rollback.
- Workspace storage accounting and configurable repo quota enforcement for controller-managed file writes.
- Template-seeded workspaces with starter `.gitignore` files for dependency caches, build output, and runtime noise.
- Multi-service templates including a blank full-stack starter with Postgres and Redis sidecars.
- Guarded workspace-relative filesystem tools with literal text search by default, optional regex mode, and MCP media attachment for workspace files.
- Short and long-running exec tools.
- Dependency detection/install/add wrappers.
- Git status/diff/branch/checkout/commit/restore.
- GitHub repo sources that prepare credential-free, remote-free local workspaces on a single `vynodea/work/*` branch.
- Internal GitHub PR draft proposals with normalized `vynodea/*` branch names and stored diffs for dashboard review.
- Dashboard/CLI publishing for internal PR drafts through runtime-held GitHub App credentials.
- Approval records for destructive or high-risk actions.
- Service/log/preview tools for the dev container and template sidecars.
- Runtime-managed browser tools for local previews: open, navigate, inspect visible text/controls, capture screenshots as MCP images or repo artifacts, read console/network activity, click, type, and close.
- Workspace-scoped secret list/set/use with command injection but no raw secret reads.
- CLI doctor, template listing, and workspace commands.
- Shared cache volumes for npm, pnpm, yarn, pip, uv, cargo, and Go inside the dev container.
- Snapshot retention pruning with configurable per-workspace limits.
- Strict dev-container profile with read-only rootfs, tmpfs runtime paths, non-root user, dropped capabilities, and no-new-privileges by default.
- Default `VYNODEA_TOOL_PROFILE=compact` exposes domain-scoped consolidated tools with cross-client-safe names such as `workspace_manage`; `VYNODEA_TOOL_PROFILE=full` also exposes granular tool names in the same safe format.

## Default Safety Rules

- No host exec tool.
- No Docker socket exposed to workspace containers.
- No GitHub tokens or Git remotes are exposed to agent workspaces prepared from GitHub repo sources.
- Workspace containers run as non-root with dropped capabilities.
- Paths are workspace-relative and symlink escapes are blocked.
- Process listing requires an explicit workspace or an MCP session attachment; cross-workspace listing is explicit.
- Approvals are on by default for agent actions; categories and the command risk threshold are chosen during onboarding.
- Blocked command patterns include Docker, Podman, mount, nsenter, sudo, and privileged container flags.
- Offline network policy blocks outbound network commands, package manager commands, dependency tools, and previews.
- Deps network policy allows dependency tools but blocks direct network commands and previews.
- Deps network policy also moves the dev container onto a dedicated install bridge and stops non-dev sidecars until the workspace returns to dev/open mode.
- Browser tools are limited to local workspace preview URLs rather than arbitrary internet browsing.
- Secret values are stored outside the workspace tree and secret reads are not exposed as a tool.

## Quick Demo

```bash
pnpm install
pnpm build
pnpm run doctor

node apps/cli/dist/index.js template list
node apps/cli/dist/index.js workspace create demo --template blank-node
node apps/cli/dist/index.js workspace start
node apps/cli/dist/index.js workspace shell
```

MCP stdio client config:

```json
{
  "command": "node",
  "args": ["apps/cli/dist/index.js", "mcp", "--stdio"]
}
```

Streamable HTTP endpoint:

```bash
node apps/cli/dist/index.js serve --http --port 3939
```

The MCP endpoint is:

```txt
http://127.0.0.1:3939/mcp
```

Set `VYNODEA_HTTP_TOKEN` to require `Authorization: Bearer <token>`. Non-localhost HTTP binds require a token.

OAuth local endpoint:

```bash
node apps/cli/dist/index.js serve --http --oauth --auth local --port 3939 --public-url http://127.0.0.1:3939 --bootstrap-secret change-me
```

Central OAuth validation endpoint:

```bash
node apps/cli/dist/index.js serve --http --oauth --auth central --port 3939 --public-url https://runtime.example.com --issuer https://vynodea.dev
```

Local proxy to a remote OAuth runtime:

```bash
node apps/cli/dist/index.js connect https://runtime.example.com/mcp
node apps/cli/dist/index.js proxy --local-port 3939
```

Local dashboard:

```bash
node apps/cli/dist/index.js dashboard
```

The regular runtime commands start the dashboard automatically:

```bash
node apps/cli/dist/index.js start
node apps/cli/dist/index.js remote connect
```

## Post-MVP

- Richer dashboard session management and connection profile management.
- Richer template catalog and service-specific setup flows.
- Harder quota enforcement for arbitrary writes performed inside long-running commands.
- Full daemon-level rootless enforcement beyond host capability detection and diagnostics.
- Stronger network policy enforcement.
