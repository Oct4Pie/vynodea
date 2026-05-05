# Vynodea

Integrated MCP server for safe coding-agent workspaces.

Vynodea lets ChatGPT, Claude, Gemini, Cursor, and other MCP clients create isolated workspaces, edit files, run commands, inspect browser output, open previews, and draft GitHub PRs with policy, approvals, and audit logs.

This first implementation slice ships a local stdio MCP server, Docker-backed workspace lifecycle hooks, guarded filesystem tools, guarded command execution, git diff/status tools, and a CLI doctor.

## Quick start

```bash
pnpm install
pnpm build
pnpm run doctor
pnpm run dev:mcp
```

Smoke checks:

```bash
pnpm smoke
```

This runs local stdio, OAuth HTTP, and sidecar proxy smoke tests.

Create a local workspace from a template:

```bash
node apps/cli/dist/index.js template list
node apps/cli/dist/index.js workspace create demo --template blank-node
node apps/cli/dist/index.js workspace start
node apps/cli/dist/index.js workspace storage
node apps/cli/dist/index.js workspace snapshot --label baseline
node apps/cli/dist/index.js workspace shell
```

Templates currently include:

```txt
blank-node
blank-fullstack
blank-python
next-express-postgres
vite-fastapi-postgres
```

MCP stdio clients can run:

```txt
command: node
args: ["apps/cli/dist/index.js", "mcp", "--stdio"]
```

Streamable HTTP, local no-auth:

```bash
node apps/cli/dist/index.js serve --http --port 3939
```

Streamable HTTP with bearer token:

```bash
VYNODEA_HTTP_TOKEN=change-me node apps/cli/dist/index.js serve --http --host 127.0.0.1 --port 3939
```

For non-localhost binds, `VYNODEA_HTTP_TOKEN` is required.

Streamable HTTP with local OAuth metadata, DCR, authorization-code PKCE, and JWT bearer validation:

```bash
node apps/cli/dist/index.js serve --http --oauth --auth local --host 127.0.0.1 --port 3939 --public-url http://127.0.0.1:3939 --bootstrap-secret change-me
```

Streamable HTTP with central Vynodea OAuth:

```bash
node apps/cli/dist/index.js serve --http --oauth --auth central --host 127.0.0.1 --port 3939 --public-url https://runtime.example.com --issuer https://vynodea.dev
```

OAuth mode exposes:

```txt
http://127.0.0.1:3939/mcp
http://127.0.0.1:3939/.well-known/oauth-protected-resource
http://127.0.0.1:3939/.well-known/oauth-authorization-server
http://127.0.0.1:3939/oauth/authorize
http://127.0.0.1:3939/oauth/token
http://127.0.0.1:3939/oauth/register
```

Native Cloudflare Tunnel exposure for hosted MCP clients:

Default hosted mode uses one Vynodea Worker route for `*.rt.vynodea.dev/*`. The CLI opens the hosted onboarding flow, the web app signs the user in, reserves a URL such as `https://alice.rt.vynodea.dev`, and calls back to the local CLI with the connector profile:

```bash
node apps/cli/dist/index.js cloud login
node apps/cli/dist/index.js cloud start
```

`cloud login` starts a loopback setup callback, opens `https://vynodea.dev`, and stores the configured profile in `~/.vynodea/cloud.json` with owner-only permissions. `cloud start` starts the local HTTP MCP runtime, opens a Cloudflare Quick Tunnel, registers the current `trycloudflare.com` target with Vynodea, and prints the stable remote MCP URL.

Hosted mode uses central Vynodea OAuth. The public runtime advertises `https://vynodea.dev` as its authorization server, and access tokens are audience-bound to that runtime's `/mcp` resource. The Worker only proxies MCP/OAuth/well-known/health paths to registered runtimes so hosted quick tunnels are not a general-purpose public tunnel service.

The lower-level connection-bundle command remains available for debugging and automation:

```bash
node apps/cli/dist/index.js expose cloudflare \
  --quick \
  --auth central \
  --public-url https://alice.rt.vynodea.dev \
  --register https://vynodea.dev \
  --connector-token <connector-token>
```

This default does not create per-runtime DNS records or per-runtime named tunnels in Vynodea's Cloudflare account. The hosted zone still needs one-time proxied DNS records for the Worker route hostnames: `AAAA @ 100::` and `AAAA *.rt 100::`. User-owned Cloudflare setups are still supported for self-hosters and teams that want custom hostnames, named tunnels, and DNS routes in their own Cloudflare account.

For a quick temporary trial with a random `trycloudflare.com` URL:

```bash
node apps/cli/dist/index.js expose cloudflare \
  --quick \
  --bootstrap-secret change-me
```

This starts a Cloudflare Quick Tunnel, prints the random public URL, and uses local OAuth for the current run. It is intentionally ephemeral.

For a project-local reusable user-owned setup:

```bash
node apps/cli/dist/index.js expose cloudflare \
  --hostname runtime.example.com \
  --project-local \
  --bootstrap-secret change-me
```

This creates and reuses a project-local `.cloudflared/` directory, logs into Cloudflare when needed, creates a tunnel when needed, writes `config.yml` locally, provisions the DNS route, keeps the runtime on loopback, and attaches a `cloudflared` replica for `https://runtime.example.com`. Project-local and custom-config modes default to local OAuth unless `--auth central` is passed.

If a user already manages `cloudflared` with a custom config file and credentials, point `vynodea` at that config:

```bash
node apps/cli/dist/index.js expose cloudflare \
  --hostname runtime.example.com \
  --tunnel my-tunnel \
  --config-path ~/.cloudflared/config-runtime.yml \
  --bootstrap-secret change-me
```

Local sidecar proxy for clients that cannot handle remote OAuth:

```bash
node apps/cli/dist/index.js connect https://runtime.example.com/mcp
node apps/cli/dist/index.js proxy --local-port 3939
```

Then point the local MCP client at:

```txt
http://127.0.0.1:3939/mcp
```

The proxy stores the OAuth connection profile in `~/.vynodea/connections.json`, injects the remote bearer token, and refreshes it when possible.

Local dashboard:

```bash
pnpm dashboard
```

Then open:

```txt
http://127.0.0.1:3941
```

The dashboard is loopback-only by default and shows workspaces, approvals, current diff, and recent audit entries.

Remote dashboard mode requires an access token:

```bash
node apps/cli/dist/index.js dashboard --host 0.0.0.0 --port 3941 --token change-me
```

Browser users sign in at `/login`. Scripts can send `Authorization: Bearer <token>` to `/admin/*`.

For direct CLI usage:

```bash
pnpm --filter @vynodea/cli vynodea mcp --stdio
pnpm --filter @vynodea/cli vynodea doctor
```

## Current tools

The default MCP surface is compact and action-oriented:

```txt
workspace.manage
fs.manage
exec.manage
service.manage
preview.manage
browser.manage
deps.manage
git.manage
github.manage
secrets.manage
approval.manage
network.manage
audit.list
runtime.status
```

Set `VYNODEA_TOOL_PROFILE=full` to expose the legacy granular tool names as well.

Tools include MCP annotations such as `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint` so clients can present better safety prompts. These are hints only; the runtime still enforces scopes, policy checks, approvals, and audit logging server-side.

Compact tools also publish MCP `outputSchema` metadata and return `structuredContent` alongside the text fallback, so clients can validate and consume JSON results without scraping text.

`fs.attach` returns images/audio as native MCP media content blocks when supported, and falls back to embedded resources for other files. `browser.screenshot` returns screenshot metadata plus an attached MCP image by default. Use `{"action":"screenshot","saveToRepo":true,"path":"artifacts/browser/page.png"}` when the screenshot should also be available through `fs.manage attach`, `fs.manage stat`, and git diff/status.

`git.manage` supports both repo-wide diffs and path-scoped diffs with `{"action":"diff","path":"src/file.ts"}`. Agents should prefer path-scoped diffs after locating the relevant files because they are easier to review and less likely to flood context.

`github.manage` is intentionally app-layer mediated. Users/admins add approved GitHub repo sources through the dashboard or CLI; agents can list those sources, prepare a local workspace from one, refresh a clean workspace, and draft PR title/body/branch metadata with the current diff. The prepared workspace has no GitHub token and no `origin` remote. Its single work branch is renamed under `vynodea/work/*`, while future PR draft branch names are normalized under `vynodea/*`. Creating the actual GitHub PR is a dashboard/CLI action that uses runtime-held GitHub App credentials, pushes the stored draft diff to a `vynodea/*` branch, and opens a GitHub draft PR.

CLI helpers for repo sources:

```bash
node apps/cli/dist/index.js github repo add owner/repo --target-branch main
node apps/cli/dist/index.js github repo list
node apps/cli/dist/index.js github prepare owner/repo --workspace repo-main
node apps/cli/dist/index.js github publish-pr prdraft_abc123
```

GitHub App publishing uses these runtime-only settings:

```bash
export VYNODEA_GITHUB_APP_ID=12345
export VYNODEA_GITHUB_APP_SLUG=your-app-slug
export VYNODEA_GITHUB_APP_PRIVATE_KEY_PATH=/secure/path/private-key.pem
```

For local testing only, `VYNODEA_GITHUB_INSTALLATION_TOKEN` can bypass JWT token generation with a pre-issued installation token. The token is never mounted into agent workspaces.

Browser tools use Playwright Chromium on the runtime host and are restricted to local workspace preview URLs. If Chromium is not installed yet:

```bash
pnpm --filter @vynodea/server exec playwright install chromium
```

## Runtime home

By default, local state is stored in `~/.vynodea/runtime.sqlite`, with audit JSONL in `~/.vynodea/audit.log`. Set `VYNODEA_HOME` to use another directory.

Set `VYNODEA_APPROVAL_SECRET` to enable `approval.respond`. High-risk commands create pending approval records and must be rerun with an approved `approvalId`.

Local OAuth signing keys are generated once and stored under `~/.vynodea/auth/oauth-jwks.json`. Set `VYNODEA_OAUTH_BOOTSTRAP_SECRET`, or pass `--bootstrap-secret`, before exposing local OAuth mode so browser authorization requires the local setup secret.

Central OAuth mode does not use the local bootstrap page. The runtime validates RS256 JWTs from `VYNODEA_OAUTH_ISSUER` using `VYNODEA_OAUTH_JWKS_URI`, and the control plane only issues tokens for runtime resources owned by the signed-in user.

Remote proxy connection profiles are stored in `~/.vynodea/connections.json`. This file contains OAuth tokens and should be treated as sensitive local state.

Runtime application logs are written to `~/.vynodea/runtime.log` by default. Set `VYNODEA_LOG_LEVEL` to `error`, `warn`, `info`, `debug`, or `verbose` to control console and file logging. Commands that start the runtime also accept `--runtime-log-level`.

Workspace secrets are stored in `~/.vynodea/secrets.json` with local filesystem permissions tightened to owner-only where the host allows it. This is local sensitive state; `secrets.list` returns metadata only, `secrets.set` never returns raw values, and `secrets.use` injects a named secret into a single command invocation while redacting literal secret values from returned stdout/stderr.

Docker workspaces publish common local preview ports when the dev container is first created: `3000`, `3001`, `4173`, `5173`, `8000`, and `8080`. `preview.open` returns the mapped localhost URL for one of those ports.

Multi-service templates persist workspace service metadata in `.runtime/template.json`. Sidecars such as Postgres are managed through `service.list`, `service.start`, `service.stop`, `service.restart`, and the shared workspace network policy.

Workspace snapshots are stored under `.runtime/snapshots`. `workspace.snapshot` captures the repo filesystem and template metadata, and `workspace.restore` rolls the workspace back to the latest or selected snapshot after approval.

The dev container mounts shared package-manager cache volumes for npm, pnpm, yarn, pip, uv, cargo, and Go module/build caches so repeated installs do not start from zero.

Workspace repo storage is capped by `VYNODEA_WORKSPACE_QUOTA_BYTES` and older snapshots are pruned after `VYNODEA_SNAPSHOT_RETENTION` entries per workspace. `workspace.storage` reports repo bytes, snapshot bytes, snapshot count, quota bytes, and remaining repo headroom.

## Hosted control plane

The hosted-mode prototype lives in `apps/control-plane`. It is a React TSX frontend plus API surfaces for reserving user runtime slugs such as `user2738.rt.vynodea.dev`.

Local mock mode, no Cloudflare credentials:

```bash
pnpm control:build
pnpm control:serve
```

Production Cloudflare Worker mode:

```bash
pnpm --filter @vynodea/control-plane exec wrangler d1 create vynodea-control-plane
pnpm --filter @vynodea/control-plane exec wrangler r2 bucket create vynodea-control-plane-artifacts
pnpm --filter @vynodea/control-plane d1:migrate:remote
pnpm --filter @vynodea/control-plane exec wrangler secret put CENTRAL_OAUTH_PRIVATE_JWK
pnpm control:worker:deploy
```

The Worker serves the React assets, handles `/api/*` and `/oauth/*`, stores runtime registrations, OAuth clients/codes/refresh tokens in D1, writes redacted connector receipts to R2, and proxies `*.rt.vynodea.dev/*` to each runtime's currently registered quick-tunnel target. See [docs/control-plane.md](docs/control-plane.md).

Live Node mode:

```bash
export VYNODEA_CONTROL_PLANE_DOMAIN=vynodea.dev
pnpm control:build
pnpm control:serve
```

The control plane API reserves `https://<slug>.rt.vynodea.dev`, returns a connector bundle, and accepts connector target registrations from the local CLI. The hosted Worker dispatches runtime traffic by slug.

`deps` network policy now moves the dev container onto a separate install bridge and stops non-dev sidecars, so dependency installs still work but workspace services and previews stay unavailable until the policy returns to `dev` or `open`.

Dev containers run in strict mode by default: non-root user, dropped capabilities, `no-new-privileges`, read-only root filesystem, and tmpfs mounts for writable runtime paths. Set `VYNODEA_STRICT_CONTAINERS=false` to relax that profile. `VYNODEA_REQUIRE_ROOTLESS_DOCKER=true` makes `doctor` fail unless the Docker daemon reports rootless mode.

See [docs/mvp.md](docs/mvp.md) for the local MVP boundary and post-MVP work.

Useful docs:

- [MCP compatibility](docs/mcp-compatibility.md)
- [Cloudflare Tunnel deployment](docs/deployment-cloudflare.md)
- [VPS deployment](docs/deployment-vps.md)
- [ChatGPT setup](docs/client-setup/chatgpt.md)
- [Claude Desktop / Claude Code setup](docs/client-setup/claude-desktop.md)
- [Claude API setup](docs/client-setup/claude-api.md)
- [Gemini setup](docs/client-setup/gemini.md)
- [Cursor setup](docs/client-setup/cursor.md)
