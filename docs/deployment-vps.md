# VPS Deployment

This deployment shape exposes the runtime through HTTPS while keeping Node bound to localhost.

## Runtime

Install prerequisites:

```bash
pnpm install
pnpm build
pnpm run doctor
```

Start the runtime with local OAuth:

```bash
DEVRUNTIME_HOME=/var/lib/devruntime \
DEVRUNTIME_OAUTH_BOOTSTRAP_SECRET=change-me \
DEVRUNTIME_OAUTH_COOKIE_KEY="$(openssl rand -hex 32)" \
node apps/cli/dist/index.js serve --http --oauth --auth local --host 127.0.0.1 --port 3939 --public-url https://runtime.example.com
```

If the VPS runtime is registered in DevRuntime Cloud, it can instead validate central OAuth tokens:

```bash
DEVRUNTIME_HOME=/var/lib/devruntime \
node apps/cli/dist/index.js serve --http --oauth --auth central --host 127.0.0.1 --port 3939 --public-url https://runtime.example.com --issuer https://devruntime.dev
```

Verify locally:

```bash
node apps/cli/dist/index.js doctor --remote http://127.0.0.1:3939/mcp
```

Verify after HTTPS is configured:

```bash
node apps/cli/dist/index.js doctor --remote https://runtime.example.com/mcp
```

## Caddy Example

```caddyfile
runtime.example.com {
  reverse_proxy 127.0.0.1:3939
}
```

## Nginx Example

```nginx
server {
  listen 443 ssl http2;
  server_name runtime.example.com;

  location / {
    proxy_pass http://127.0.0.1:3939;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  }
}
```

## Required Public Paths

```txt
/mcp
/.well-known/oauth-protected-resource
```

For local OAuth, also expose:

```txt
/.well-known/oauth-authorization-server
/oauth/authorize
/oauth/token
/oauth/register
/oauth/jwks
/interaction/*
```

## Notes

- Do not expose the Docker socket to workspace containers.
- Keep `DEVRUNTIME_HOME` on persistent storage.
- In local OAuth mode, treat `auth/oauth-jwks.json` and `connections.json` as sensitive.
- Use HTTPS for remote OAuth clients.
- Central OAuth does not store local signing keys, but the runtime must reach the central JWKS URL.
- Start with a single-user VPS. Multi-user auth and tenant isolation are separate hardening work.
