# Hosted Control Plane

The hosted control plane is the managed `devruntime.dev` layer for users who want a zero-config public MCP runtime URL.

```txt
auth.devruntime.dev / control plane
  -> user signs in
  -> reserves <slug>.devruntime.dev
  -> creates Cloudflare Tunnel + DNS CNAME
  -> returns a runtime connection bundle

user machine / VPS
  -> runs local MCP runtime on 127.0.0.1:3939
  -> runs cloudflared with the tunnel token
```

## Packages

```bash
pnpm --filter @mcp-dev-runtime/control-plane build
pnpm --filter @mcp-dev-runtime/control-plane serve
```

`serve` runs the local Node control-plane API and static frontend. It is useful for development and local demos.

The production target is a Cloudflare Worker:

```bash
pnpm --filter @mcp-dev-runtime/control-plane worker:dev
pnpm --filter @mcp-dev-runtime/control-plane deploy
```

The Worker serves the React build from the Workers assets binding and handles `/api/*` from the same deployment.

The Node dev server stores local control-plane state in:

```txt
~/.devruntime-control-plane/state.json
```

Use `DEVRUNTIME_CONTROL_PLANE_HOME` to override that path.

## Cloudflare Worker

The Worker config lives at:

```txt
apps/control-plane/wrangler.jsonc
```

It declares:

```txt
ASSETS     Workers static assets for the React frontend
DB         Cloudflare D1 database for users, sessions, OAuth state, and runtime registrations
ARTIFACTS  Cloudflare R2 bucket for redacted provisioning receipts
```

Create the resources:

```bash
pnpm --filter @mcp-dev-runtime/control-plane exec wrangler d1 create devruntime-control-plane
pnpm --filter @mcp-dev-runtime/control-plane exec wrangler r2 bucket create devruntime-control-plane-artifacts
```

Put the returned D1 `database_id` into `apps/control-plane/wrangler.jsonc`.

Apply D1 migrations:

```bash
pnpm --filter @mcp-dev-runtime/control-plane d1:migrate:local
pnpm --filter @mcp-dev-runtime/control-plane d1:migrate:remote
```

Set the Cloudflare API token as a Worker secret:

```bash
pnpm --filter @mcp-dev-runtime/control-plane exec wrangler secret put CLOUDFLARE_API_TOKEN
```

The Worker secret needs:

```txt
Cloudflare Tunnel: Edit
DNS: Edit
```

## Control Plane Auth

Production control-plane APIs require a session. The Worker supports GitHub OAuth for real deployments and mock auth only for tests/local development.

Create a GitHub OAuth app with:

```txt
Homepage URL:
  https://devruntime.dev

Authorization callback URL:
  https://devruntime.dev/api/auth/github/callback
```

Set the public client id in `apps/control-plane/wrangler.jsonc`:

```jsonc
{
  "vars": {
    "CONTROL_PLANE_AUTH_MODE": "github",
    "GITHUB_OAUTH_CLIENT_ID": "..."
  }
}
```

Set the client secret as a Worker secret:

```bash
pnpm --filter @mcp-dev-runtime/control-plane exec wrangler secret put GITHUB_OAUTH_CLIENT_SECRET
```

Auth data is stored in D1:

```txt
users
sessions
oauth_states
runtime_registrations.user_id
```

Runtime list/get/connection-bundle/token-rotation calls are scoped to the authenticated user. A user cannot see or rotate another user's runtime.

Set these Worker vars in `wrangler.jsonc`:

```jsonc
{
  "vars": {
    "ROOT_DOMAIN": "devruntime.dev",
    "RUNTIME_LOCAL_SERVICE": "http://127.0.0.1:3939",
    "CLOUDFLARE_ACCOUNT_ID": "...",
    "CLOUDFLARE_ZONE_ID": "...",
    "CLOUDFLARE_API_BASE_URL": "https://api.cloudflare.com/client/v4",
    "CONTROL_PLANE_MODE": "live",
    "CONTROL_PLANE_AUTH_MODE": "github",
    "GITHUB_OAUTH_CLIENT_ID": "..."
  }
}
```

Then deploy:

```bash
pnpm control:worker:deploy
```

Do not attach a Worker route to `*.devruntime.dev/*` unless you intentionally want the Worker to intercept runtime subdomains. Runtime slugs should be DNS CNAMEs to each tunnel target. The control plane itself should run at `devruntime.dev/*` and, later, auth can run at `auth.devruntime.dev/*`.

## Local Node Cloudflare Mode

If these variables are present, the local Node API uses live Cloudflare:

```bash
export DEVRUNTIME_CONTROL_PLANE_DOMAIN=devruntime.dev
export CLOUDFLARE_ACCOUNT_ID=...
export CLOUDFLARE_ZONE_ID=...
export CLOUDFLARE_API_TOKEN=...
```

The Cloudflare token needs:

```txt
Cloudflare Tunnel: Edit
DNS: Edit
```

Without those variables, both the Node API and Worker use deterministic mock provisioning so the React frontend and API can be developed locally.

## API

```txt
GET  /api/auth/me
GET  /api/auth/github/start
GET  /api/auth/github/callback
POST /api/auth/logout

GET  /api/summary
GET  /api/runtimes
POST /api/runtimes
GET  /api/runtimes/:id
GET  /api/runtimes/:id/connection-bundle
POST /api/runtimes/:id/rotate-token
```

`POST /api/runtimes`:

```json
{
  "slug": "user2738",
  "localService": "http://127.0.0.1:3939"
}
```

The returned runtime metadata redacts the tunnel token. The connection bundle endpoint intentionally returns the token so the local CLI can start `cloudflared`.
