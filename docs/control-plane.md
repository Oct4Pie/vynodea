# Hosted Control Plane

The hosted control plane is the managed `vynodea.dev` layer for users who want a stable public MCP runtime URL without creating Cloudflare DNS records or named tunnels per runtime.

Default hosted shape:

```txt
vynodea.dev
  dashboard, API, central MCP OAuth

*-rt.vynodea.dev
  runtime hostname namespace
  Worker dispatches by slug to the current registered connector target

user machine / VPS
  local MCP runtime on 127.0.0.1:3939
  cloudflared quick tunnel to that local runtime
  CLI registers https://...trycloudflare.com as the current target
```

This is intentionally not a per-user DNS or per-runtime named-tunnel system. Runtime URLs live in the `*-rt` first-level namespace so they work with Cloudflare's standard wildcard certificate.

```txt
https://<slug>-rt.vynodea.dev/mcp
```

Cloudflare Worker routes still require proxied DNS records for the routed hostnames. For an originless Worker route, create these one time in the `vynodea.dev` zone:

```txt
AAAA  @      100::  proxied
AAAA  *      100::  proxied
```

The first record lets `vynodea.dev/*` reach the control-plane Worker. The wildcard record lets `slug-rt.vynodea.dev/*` reach the same Worker, where Vynodea accepts only the `*-rt` hostname namespace and dispatches by slug.

User-owned Cloudflare tunnels are still supported through CLI project-local, generated-config, and existing-config modes. Those modes are for custom domains or teams that want tunnel credentials and DNS in their own Cloudflare account.

Quota behavior:

- Hosted control-plane login and runtime reservation do not consume named Cloudflare Tunnel quota.
- The local hosted connector uses a Quick Tunnel target and registers that target with the Worker dispatch layer.
- User-owned project-local mode consumes named-tunnel quota in the user's own Cloudflare account, reuses the project metadata on later runs, and supports opt-in pruning of inactive Vynodea-created tunnels.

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

The Worker serves the React build from the Workers assets binding, handles `/api/*` and `/oauth/*`, and proxies approved `*-rt.vynodea.dev/*` runtime hosts to registered connector targets.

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
AUTH_RATE_LIMITER, OAUTH_REGISTER_RATE_LIMITER, OAUTH_TOKEN_RATE_LIMITER,
CONNECTOR_RATE_LIMITER, RUNTIME_MCP_RATE_LIMITER
           Workers rate limiting bindings (per client IP, per slug, per runtime)
```

If a rate limiting binding is missing, the Worker logs a warning and falls back to per-isolate counters.

Routes:

```txt
vynodea.dev/*
*.vynodea.dev/*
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
aud = https://alice-rt.vynodea.dev/mcp
iss = https://vynodea.dev
```

Authorization only succeeds when the signed-in user owns the runtime resource being requested. The runtime itself never receives GitHub, Cloudflare, or control-plane credentials; it only validates central JWTs against the JWKS endpoint.

Generate an RS256 private JWK for production:

```bash
pnpm --filter @vynodea/control-plane exec node --input-type=module -e "import { calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose'; const { privateKey } = await generateKeyPair('RS256', { extractable: true }); const jwk = await exportJWK(privateKey); jwk.kid = 'jwk_' + await calculateJwkThumbprint(jwk); jwk.alg = 'RS256'; jwk.use = 'sig'; console.log(JSON.stringify(jwk))"
```

Store it as a Worker secret:

```bash
pnpm --filter @vynodea/control-plane exec wrangler secret put CENTRAL_OAUTH_PRIVATE_JWK
```

In local mock mode, the control plane generates an ephemeral signing key automatically. In production, `CENTRAL_OAUTH_PRIVATE_JWK` is required so tokens remain verifiable across deploys and isolates.

## Control Plane Auth

Production control-plane APIs require a session. The hosted default is password auth so a new user can install the CLI, open onboarding, create an account, and configure their local runtime without creating a GitHub OAuth dependency first. Password signup enforces long unique passphrases, hashes with PBKDF2-SHA256, records failed attempts, and locks accounts temporarily after repeated failures.

The Worker also supports GitHub OAuth for deployments that prefer social login, combined password plus GitHub auth for migrations, and mock auth only for tests/local development.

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

To offer both email/password and GitHub without stranding existing users, set:

```jsonc
{
  "vars": {
    "CONTROL_PLANE_AUTH_MODE": "password+github",
    "GITHUB_OAUTH_CLIENT_ID": "..."
  }
}
```

The hosted Worker uses a host-only `__Host-vynodea_session` cookie, so runtime subdomains never receive or overwrite it. Cookies are also stripped from runtime requests and `Set-Cookie` is stripped from runtime responses. `SESSION_COOKIE_DOMAIN` and `SESSION_COOKIE_NAME` override the defaults.

## GitHub App Connections

Vynodea is local-first for GitHub. The default GitHub path is a local GitHub App configured from the local runtime dashboard, then synced with Sync installed repositories. The control plane is optional connection infrastructure for remote access and tunnel provisioning; it is not required for local GitHub App ownership or repository sync.

Hosted deployments may still enable the compatibility GitHub App endpoints below for centrally managed installations. In that mode, the control plane stores installation and repository metadata, not long-lived user GitHub tokens, and runtimes use their connector token to request short-lived GitHub App installation tokens for clone, refresh, or PR publishing.

Configure the optional hosted app in the Worker with:

```jsonc
{
  "vars": {
    "VYNODEA_GITHUB_APP_ID": "...",
    "VYNODEA_GITHUB_APP_SLUG": "vynodea",
    "VYNODEA_GITHUB_APP_CLIENT_ID": "Iv1..."
  }
}
```

Set the private key and client secret as Worker secrets:

```bash
pnpm --filter @vynodea/control-plane exec wrangler secret put VYNODEA_GITHUB_APP_PRIVATE_KEY
pnpm --filter @vynodea/control-plane exec wrangler secret put VYNODEA_GITHUB_APP_CLIENT_SECRET
```

The GitHub App setup URL should be:

```txt
https://vynodea.dev/api/github/install/callback
```

If GitHub shows **Configure** because the app is already installed, paste the installation configuration URL or numeric installation ID into the GitHub screen. Vynodea sends the user through the GitHub App OAuth flow, verifies that `/user/installations` includes that installation, and only then syncs repositories.

## Runtime Connector Flow

Default user flow:

1. User installs/builds the CLI locally.
2. User runs:

```bash
vynodea remote login
```

3. CLI starts a loopback setup callback on the first free port starting at `3950`, generates a nonce, and opens `https://vynodea.dev?localSetup=...`.
4. User signs up or signs in at `https://vynodea.dev`.
5. User reserves a slug, for example `alice`.
6. Control plane creates a runtime registration for `https://alice-rt.vynodea.dev`.
7. If exactly one runtime is available, or the CLI requested a specific runtime during repair, the dashboard configures this machine automatically. Otherwise the user clicks **Configure This Machine** on the intended runtime.
8. The dashboard posts the connector profile to the loopback callback with the nonce.
9. CLI stores the profile in `~/.vynodea/cloud.json`.
10. User runs:

```bash
vynodea remote connect
```

The CLI starts the local HTTP MCP runtime on loopback, starts the local operator dashboard, starts a Cloudflare Quick Tunnel, extracts the random `https://...trycloudflare.com` URL, and registers it with:

```txt
POST /api/connectors/:slug/target
Authorization: Bearer <connector-token>
```

After registration, requests to `https://alice-rt.vynodea.dev/mcp` are proxied by the Worker to the current quick-tunnel target.

The lower-level connection-bundle flow remains available for advanced debugging and automation:

```bash
vynodea tunnel cloudflare \
  --quick \
  --auth central \
  --public-url https://alice-rt.vynodea.dev \
  --register https://vynodea.dev \
  --connector-token <connector-token>
```

Viewing or generating a setup command issues an additional connector token and does not break already configured machines. `POST /api/runtimes/:id/rotate-connector-token` is the explicit destructive action: it revokes older connector tokens for that runtime and returns a fresh bundle.

## API

```txt
GET  /api/auth/me
GET  /api/auth/github/start
GET  /api/auth/github/callback
POST /api/auth/signup
POST /api/auth/login
POST /api/auth/logout

GET  /api/summary
GET  /api/remote/capacity
GET  /api/runtimes
POST /api/runtimes
GET  /api/runtimes/:id
GET  /api/runtimes/:id/connection-bundle
POST /api/runtimes/:id/rotate-connector-token
POST /api/runtimes/:id/revoke
GET  /api/connectors/:slug
POST /api/connectors/:slug/target

GET  /api/github/status
GET  /api/github/install/start
GET  /api/github/install/callback
GET  /api/github/link/start
GET  /api/github/link/callback
POST /api/github/installations/:installationId/sync
GET  /api/connectors/:slug/github/status
GET  /api/connectors/:slug/github/repositories
POST /api/connectors/:slug/github/installations/:installationId/access-token

GET  /.well-known/oauth-authorization-server
GET  /.well-known/openid-configuration
GET  /oauth/jwks
POST /oauth/register
GET  /oauth/authorize
POST /oauth/token
POST /oauth/revoke
```

The connector target endpoint accepts only HTTPS Cloudflare Quick Tunnel origins ending in `.trycloudflare.com` in hosted mode. BYO/custom-domain tunnel support remains in the CLI, but it is not the default hosted control-plane path.

The `/api/connectors/*` and `/api/remote/capacity` request and response shapes are defined once in `packages/shared/src/contracts/remote.ts`. The Worker validates both directions against those schemas, and the CLI and runtime call them through `callRoute`, which rejects responses that do not match.

Hosted runtime proxying is intentionally narrow:

- Only `/mcp`, `/.well-known/oauth-protected-resource`, and `/health` are served on `*-rt` hosts. Upgrades are rejected.
- `POST /mcp` bodies are capped at 2 MB while streaming, must be a single JSON-RPC message (no batches), and requests and notifications must use a known MCP client method.
- Only allowlisted request headers are forwarded. Cookies are never forwarded.
- Runtime responses must be MCP JSON-RPC (`application/json`), an SSE stream whose events are MCP messages, a short `text/plain` error, or empty. Redirects, HTML, and other content return 502. SSE streams end at the first non-MCP event.
- Responses carry `nosniff`, `frame-ancestors 'none'`, a sandbox CSP, and `no-store`. `Set-Cookie` and other non-allowlisted headers are dropped.
- `POST /mcp` is rate limited per runtime.

Connector and token lifecycle:

- A connector target must answer `GET /health` with the challenge sent by the Worker before it is accepted.
- The CLI re-registers the target every 30 seconds. A runtime with no registration for 90 seconds is reported as `error` and the proxy returns 503 until it reconnects.
- Revoking a runtime revokes its connector tokens and all MCP OAuth refresh tokens for it.
- Authorization-code and refresh exchanges check that the runtime still exists, belongs to the token's user, and is not revoked.
- Access tokens carry a `runtime_id` claim. Runtimes started by `vynodea remote connect` reject tokens for any other runtime id.
- A revoked slug can be reserved again only by its previous owner for 90 days.
- `/oauth/register` accepts at most 10 redirect URIs, each `https` or loopback `http`, without fragments or credentials.

`VYNODEA_TEST_MODE=true` enables `VYNODEA_TEST_CONNECTOR_TARGETS` (extra allowed target origins) and `SKIP_CONNECTOR_HANDSHAKE`. The Worker refuses to start test mode when `ROOT_DOMAIN` is `vynodea.dev`. `tests/remote-e2e.test.mjs` uses it to run the Worker under `wrangler dev` against a real local runtime.
