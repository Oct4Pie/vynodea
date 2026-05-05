# Hosted Control Plane

The hosted control plane is the managed `vynodea.dev` layer for users who want a stable public MCP runtime URL without creating Cloudflare DNS records or named tunnels per runtime.

Default hosted shape:

```txt
vynodea.dev
  dashboard, API, central MCP OAuth

*.rt.vynodea.dev
  one wildcard Worker route
  Worker dispatches by slug to the current registered connector target

user machine / VPS
  local MCP runtime on 127.0.0.1:3939
  cloudflared quick tunnel to that local runtime
  CLI registers https://...trycloudflare.com as the current target
```

This is intentionally not a per-user DNS or per-runtime named-tunnel system. The only hosted DNS/routing requirement is the single runtime wildcard namespace:

```txt
*.rt.vynodea.dev/*
```

Cloudflare Worker routes still require proxied DNS records for the routed hostnames. For an originless Worker route, create these one time in the `vynodea.dev` zone:

```txt
AAAA  @      100::  proxied
AAAA  *.rt   100::  proxied
```

The first record lets `vynodea.dev/*` reach the control-plane Worker. The second record lets every `slug.rt.vynodea.dev/*` request reach the same Worker, where Vynodea dispatches by hostname.

User-owned Cloudflare tunnels are still supported through CLI project-local, generated-config, and existing-config modes. Those modes are for custom domains or teams that want tunnel credentials and DNS in their own Cloudflare account.

## Packages

```bash
pnpm --filter @vynodea/control-plane build
pnpm --filter @vynodea/control-plane serve
```

`serve` runs the local Node control-plane API and static frontend. It is useful for development and local demos.

The production target is a Cloudflare Worker:

```bash
pnpm --filter @vynodea/control-plane worker:dev
pnpm --filter @vynodea/control-plane deploy
```

The Worker serves the React build from the Workers assets binding, handles `/api/*` and `/oauth/*`, and proxies `*.rt.vynodea.dev/*` to registered runtime connector targets.

The Node dev server stores local control-plane state in:

```txt
~/.vynodea-control-plane/state.json
```

Use `VYNODEA_CONTROL_PLANE_HOME` to override that path.

## Cloudflare Worker

The Worker config lives at:

```txt
apps/control-plane/wrangler.jsonc
```

It declares:

```txt
ASSETS     Workers static assets for the React frontend
DB         Cloudflare D1 database for users, sessions, OAuth state, MCP OAuth state, and runtime registrations
ARTIFACTS  Cloudflare R2 bucket for redacted runtime connector receipts
```

Routes:

```txt
vynodea.dev/*
*.rt.vynodea.dev/*
```

Create the resources:

```bash
pnpm --filter @vynodea/control-plane exec wrangler d1 create vynodea-control-plane
pnpm --filter @vynodea/control-plane exec wrangler r2 bucket create vynodea-control-plane-artifacts
```

Put the returned D1 `database_id` into `apps/control-plane/wrangler.jsonc`, then apply D1 migrations:

```bash
pnpm --filter @vynodea/control-plane d1:migrate:local
pnpm --filter @vynodea/control-plane d1:migrate:remote
```

Set the central OAuth signing key as a Worker secret:

```bash
pnpm --filter @vynodea/control-plane exec wrangler secret put CENTRAL_OAUTH_PRIVATE_JWK
```

No Cloudflare API token is required for hosted runtime creation because the control plane does not create per-runtime DNS records or named tunnels.

## Central MCP OAuth

The hosted control plane is the authorization server for hosted runtimes. Runtime protected-resource metadata points MCP clients to:

```txt
https://vynodea.dev/.well-known/oauth-authorization-server
https://vynodea.dev/oauth/register
https://vynodea.dev/oauth/authorize
https://vynodea.dev/oauth/token
https://vynodea.dev/oauth/jwks
https://vynodea.dev/oauth/revoke
```

The central OAuth service supports Dynamic Client Registration, authorization-code PKCE with `S256`, refresh tokens, and RS256 access JWTs. Access tokens are audience-bound to the concrete runtime resource, for example:

```txt
aud = https://alice.rt.vynodea.dev/mcp
iss = https://vynodea.dev
```

Authorization only succeeds when the signed-in user owns the runtime resource being requested. The runtime itself never receives GitHub, Cloudflare, or control-plane credentials; it only validates central JWTs against the JWKS endpoint.

Generate an RS256 private JWK for production:

```bash
pnpm --filter @vynodea/control-plane exec node --input-type=module -e "import { exportJWK, generateKeyPair } from 'jose'; const { privateKey } = await generateKeyPair('RS256', { extractable: true }); console.log(JSON.stringify(await exportJWK(privateKey)))"
```

Store it as a Worker secret:

```bash
pnpm --filter @vynodea/control-plane exec wrangler secret put CENTRAL_OAUTH_PRIVATE_JWK
```

In local mock mode, the control plane generates an ephemeral signing key automatically. In production, `CENTRAL_OAUTH_PRIVATE_JWK` is required so tokens remain verifiable across deploys and isolates.

## Control Plane Auth

Production control-plane APIs require a session. The hosted default is password auth so a new user can install the CLI, open onboarding, create an account, and configure their local runtime without creating a GitHub OAuth dependency first. Password signup enforces long unique passphrases, hashes with PBKDF2-SHA256, records failed attempts, and locks accounts temporarily after repeated failures.

The Worker also supports GitHub OAuth for deployments that prefer social login, and mock auth only for tests/local development.

Password mode is the default in `apps/control-plane/wrangler.jsonc`:

```jsonc
{
  "vars": {
    "CONTROL_PLANE_AUTH_MODE": "password"
  }
}
```

GitHub OAuth mode remains available:

Create a GitHub OAuth app with:

```txt
Homepage URL:
  https://vynodea.dev

Authorization callback URL:
  https://vynodea.dev/api/auth/github/callback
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
pnpm --filter @vynodea/control-plane exec wrangler secret put GITHUB_OAUTH_CLIENT_SECRET
```

Runtime list/get/connection-bundle calls are scoped to the authenticated user. A user cannot see another user's connector token.

## Runtime Connector Flow

Default user flow:

1. User installs/builds the CLI locally.
2. User runs:

```bash
vynodea cloud login
```

3. CLI starts a loopback setup callback at `http://127.0.0.1:3950/configure`, generates a nonce, and opens `https://vynodea.dev?localSetup=...`.
4. User signs up or signs in at `https://vynodea.dev`.
5. User reserves a slug, for example `alice`.
6. Control plane creates a runtime registration for `https://alice.rt.vynodea.dev`.
7. User clicks **Configure Local**.
8. The dashboard posts the connector profile to the loopback callback with the nonce.
9. CLI stores the profile in `~/.vynodea/cloud.json`.
10. User runs:

```bash
vynodea cloud start
```

The CLI starts the local HTTP MCP runtime on loopback, starts a Cloudflare Quick Tunnel, extracts the random `https://...trycloudflare.com` URL, and registers it with:

```txt
POST /api/connectors/:slug/target
Authorization: Bearer <connector-token>
```

After registration, requests to `https://alice.rt.vynodea.dev/mcp` are proxied by the Worker to the current quick-tunnel target.

The lower-level connection-bundle command remains available:

```bash
vynodea expose cloudflare \
  --quick \
  --auth central \
  --public-url https://alice.rt.vynodea.dev \
  --register https://vynodea.dev \
  --connector-token <connector-token>
```

## API

```txt
GET  /api/auth/me
GET  /api/auth/github/start
GET  /api/auth/github/callback
POST /api/auth/signup
POST /api/auth/login
POST /api/auth/logout

GET  /api/summary
GET  /api/runtimes
POST /api/runtimes
GET  /api/runtimes/:id
GET  /api/runtimes/:id/connection-bundle
POST /api/runtimes/:id/rotate-connector-token
POST /api/connectors/:slug/target

GET  /.well-known/oauth-authorization-server
GET  /.well-known/openid-configuration
GET  /oauth/jwks
POST /oauth/register
GET  /oauth/authorize
POST /oauth/token
POST /oauth/revoke
```

The connector target endpoint accepts only HTTPS Cloudflare Quick Tunnel origins ending in `.trycloudflare.com` in hosted mode. BYO/custom-domain tunnel support remains in the CLI, but it is not the default hosted control-plane path.

Hosted runtime proxying is intentionally narrow. The wildcard runtime Worker route accepts only MCP, OAuth, well-known metadata, and health paths; rejects large requests and upgrade requests; and does not forward arbitrary web traffic. This keeps `*.rt.vynodea.dev` from becoming an abuse-prone generic tunnel relay.
