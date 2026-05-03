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

## Package

```bash
pnpm --filter @mcp-dev-runtime/control-plane build
pnpm --filter @mcp-dev-runtime/control-plane serve
```

The app stores local control-plane state in:

```txt
~/.devruntime-control-plane/state.json
```

Use `DEVRUNTIME_CONTROL_PLANE_HOME` to override that path.

## Cloudflare

If these variables are present, the API uses live Cloudflare:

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

Without those variables, the control plane uses a deterministic mock provider so the React frontend and API can be developed locally.

## API

```txt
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
