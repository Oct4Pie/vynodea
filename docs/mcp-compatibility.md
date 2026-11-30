# MCP Compatibility

## Local stdio

Use this mode for local MCP clients.

```json
{
  "command": "node",
  "args": ["apps/cli/dist/index.js", "mcp", "--stdio"]
}
```

## Streamable HTTP

Start a local HTTP endpoint:

```bash
node apps/cli/dist/index.js start --no-dashboard
```

MCP endpoint:

```txt
http://127.0.0.1:3939/mcp
```

For token-protected local HTTP:

```bash
VYNODEA_HTTP_TOKEN=change-me node apps/cli/dist/index.js start --no-dashboard
```

Clients must send:

```txt
Authorization: Bearer change-me
```

## Current HTTP Security

- Localhost binds may run without auth for local client compatibility.
- Non-localhost binds require `VYNODEA_HTTP_TOKEN`.
- Browser `Origin` headers are rejected unless they are loopback origins or appear in `VYNODEA_ALLOWED_ORIGINS`.
- Supported endpoint methods are `GET`, `POST`, `DELETE`, and `OPTIONS` on `/mcp`.
- `/health` returns a JSON health check.

## OAuth Remote Mode

Vynodea has two OAuth modes:

```txt
central:
  Default for hosted Vynodea Remote runtimes.
  vynodea.dev handles DCR, user consent, PKCE, refresh tokens, and JWT signing.
  The runtime validates central JWTs against the central JWKS endpoint.

local:
  Default for quick tunnels, self-hosted runtimes, and user-owned local OAuth.
  The runtime hosts its own DCR, consent, token, and JWKS endpoints.
```

Both modes support:

- OAuth protected resource metadata.
- Authorization server metadata.
- Dynamic client registration.
- Authorization-code flow with required PKCE S256.
- Issuer, audience, expiration, and bearer-token validation on `/mcp`.
- Per-tool scope filtering and enforcement. `tools/list` only shows tools allowed by the token, and direct calls to disabled tools return MCP tool errors.
- `network.status` is available to default OAuth clients. `network.set_policy` requires the elevated `network:write` scope.

Start local OAuth:

```bash
VYNODEA_OAUTH_ENABLED=true \
VYNODEA_OAUTH_MODE=local \
VYNODEA_PUBLIC_URL=http://127.0.0.1:3939 \
VYNODEA_OAUTH_BOOTSTRAP_SECRET=change-me \
node apps/cli/dist/index.js start --no-dashboard
```

Central OAuth is used by `vynodea remote connect`. It starts the runtime with the issuer, JWKS URL, MCP resource, and runtime id from the saved Remote profile. The runtime rejects tokens whose `runtime_id` claim belongs to a different registration, even when issuer and audience match.

Central runtime endpoints:

```txt
https://<slug>-rt.vynodea.dev/mcp
https://<slug>-rt.vynodea.dev/.well-known/oauth-protected-resource
```

The protected-resource metadata points clients to:

```txt
https://vynodea.dev/.well-known/oauth-authorization-server
https://vynodea.dev/oauth/authorize
https://vynodea.dev/oauth/token
https://vynodea.dev/oauth/register
https://vynodea.dev/oauth/jwks
```

Local OAuth endpoints:

```txt
http://127.0.0.1:3939/mcp
http://127.0.0.1:3939/.well-known/oauth-protected-resource
http://127.0.0.1:3939/.well-known/oauth-authorization-server
http://127.0.0.1:3939/oauth/authorize
http://127.0.0.1:3939/oauth/token
http://127.0.0.1:3939/oauth/register
http://127.0.0.1:3939/oauth/jwks
```

Local stdio does not use OAuth. It runs with the local all-scopes context because the user already controls the local process.

## Local Sidecar Proxy

Some local MCP clients can connect to localhost HTTP servers but do not handle remote OAuth well. Use the sidecar proxy for those clients:

```bash
node apps/cli/dist/index.js connect https://runtime.example.com/mcp
node apps/cli/dist/index.js proxy --local-port 3939
```

The proxy:

- Binds only to loopback addresses.
- Accepts no-auth local MCP requests.
- Forwards requests to the remote `/mcp` endpoint.
- Adds `Authorization: Bearer <access_token>`.
- Preserves MCP session and protocol headers.
- Refreshes expired access tokens when a refresh token is available.

Connection profiles are stored in `~/.vynodea/connections.json`.

## Checks

Before configuring a remote client, run:

```bash
node apps/cli/dist/index.js doctor --remote https://runtime.example.com/mcp
```

For local regression checks, run:

```bash
pnpm smoke
```
