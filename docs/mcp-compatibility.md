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
node apps/cli/dist/index.js serve --http --port 3939
```

MCP endpoint:

```txt
http://127.0.0.1:3939/mcp
```

For token-protected local HTTP:

```bash
DEVRUNTIME_HTTP_TOKEN=change-me node apps/cli/dist/index.js serve --http --port 3939
```

Clients must send:

```txt
Authorization: Bearer change-me
```

## Current HTTP Security

- Localhost binds may run without auth for local client compatibility.
- Non-localhost binds require `DEVRUNTIME_HTTP_TOKEN`.
- Browser `Origin` headers are rejected unless they are loopback origins or appear in `DEVRUNTIME_ALLOWED_ORIGINS`.
- Supported endpoint methods are `GET`, `POST`, `DELETE`, and `OPTIONS` on `/mcp`.
- `/health` returns a JSON health check.

## OAuth Remote Mode

OAuth mode uses `oidc-provider` for the authorization server and `jose` for JWT verification. It supports:

- OAuth protected resource metadata.
- Authorization server metadata.
- Dynamic client registration.
- Authorization-code flow with required PKCE S256.
- Local bootstrap-secret interaction page.
- Persisted JWKS signing keys.
- Issuer, audience, expiration, and bearer-token validation on `/mcp`.
- Per-tool scope filtering and enforcement. `tools/list` only shows tools allowed by the token, and direct calls to disabled tools return MCP tool errors.
- `network.status` is available to default OAuth clients. `network.set_policy` requires the elevated `network:write` scope.

Start it locally:

```bash
node apps/cli/dist/index.js serve --http --oauth --port 3939 --public-url http://127.0.0.1:3939 --bootstrap-secret change-me
```

Endpoints:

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

Connection profiles are stored in `~/.devruntime/connections.json`.

## Checks

Before configuring a remote client, run:

```bash
node apps/cli/dist/index.js doctor --remote https://runtime.example.com/mcp
```

For local regression checks, run:

```bash
pnpm smoke
```
