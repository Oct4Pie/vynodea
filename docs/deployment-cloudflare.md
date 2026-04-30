# Cloudflare Tunnel Deployment

This is the easiest supported way to expose a local OAuth-enabled MCP runtime to the web without opening inbound ports.

## Recommended shape

Use a dashboard-managed Cloudflare Tunnel token and let `devruntime` start both the local MCP HTTP server and the `cloudflared` replica.

```bash
node apps/cli/dist/index.js expose cloudflare \
  --hostname runtime.example.com \
  --token <cloudflare-tunnel-token> \
  --bootstrap-secret change-me
```

That command:

- binds the MCP runtime to `127.0.0.1:3939`
- enables OAuth
- sets the runtime public origin to `https://runtime.example.com`
- starts `cloudflared`

Public endpoints then live at:

```txt
https://runtime.example.com/mcp
https://runtime.example.com/.well-known/oauth-protected-resource
https://runtime.example.com/.well-known/oauth-authorization-server
https://runtime.example.com/oauth/authorize
https://runtime.example.com/oauth/token
https://runtime.example.com/oauth/register
```

## Prerequisites

Install `cloudflared`:

```bash
brew install cloudflared
```

Create a tunnel in the Cloudflare Zero Trust dashboard:

1. Zero Trust
2. Networks
3. Tunnels
4. Create tunnel
5. Choose the `cloudflared` connector
6. Copy the tunnel token

In the tunnel dashboard, configure a public hostname:

```txt
Hostname: runtime.example.com
Service:  http://127.0.0.1:3939
```

Then start the command above.

## Local config mode

If you prefer locally-managed tunnel config instead of a dashboard token:

```bash
node apps/cli/dist/index.js expose cloudflare \
  --hostname runtime.example.com \
  --tunnel my-tunnel \
  --credentials-file ~/.cloudflared/<uuid>.json \
  --bootstrap-secret change-me
```

`devruntime` writes a tunnel config file under `~/.devruntime/cloudflare/` and runs `cloudflared` against it.

## Existing custom cloudflared config

If the user already manages `cloudflared` directly and wants to keep a custom config file and credentials layout, use that file as-is:

```bash
node apps/cli/dist/index.js expose cloudflare \
  --hostname runtime.example.com \
  --tunnel my-tunnel \
  --config-path ~/.cloudflared/config-runtime.yml \
  --bootstrap-secret change-me
```

Example custom config:

```yaml
tunnel: my-tunnel
credentials-file: /Users/me/.cloudflared/my-tunnel.json

ingress:
  - hostname: runtime.example.com
    service: http://127.0.0.1:3939
  - service: http_status:404
```

In this mode:

- `devruntime` does not rewrite the config file
- credentials stay wherever the user already keeps them
- the runtime still sets OAuth metadata from `--hostname` or `--public-url`

You still need to create the tunnel and DNS route first:

```bash
cloudflared tunnel login
cloudflared tunnel create my-tunnel
cloudflared tunnel route dns my-tunnel runtime.example.com
```

## Verification

From another terminal:

```bash
node apps/cli/dist/index.js doctor --remote https://runtime.example.com/mcp
```

You can also run the regular smoke suite locally before exposure:

```bash
pnpm smoke
```

## Notes

- Use a stable hostname. OAuth metadata and client registration depend on it.
- Keep the runtime itself bound to loopback. Let Cloudflare handle public ingress.
- Treat the tunnel token as sensitive.
- `--bootstrap-secret` protects the OAuth setup page and should not be omitted for public exposure.
