# Cloudflare Tunnel Deployment

This is the easiest supported way to expose a local OAuth-enabled MCP runtime to the web without opening inbound ports.

## Recommended shape

Use the project-local bootstrap mode and let `devruntime` create `.cloudflared/` in the current repo, generate the local config, provision the tunnel, and start both the MCP runtime and the `cloudflared` replica.

```bash
node apps/cli/dist/index.js expose cloudflare \
  --hostname runtime.example.com \
  --project-local \
  --bootstrap-secret change-me
```

That command:

- binds the MCP runtime to `127.0.0.1:3939`
- enables OAuth
- sets the runtime public origin to `https://runtime.example.com`
- stores Cloudflare files in `$PWD/.cloudflared/`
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

On first run, `cloudflared tunnel login` opens the Cloudflare login/browser flow so you can authorize the local machine. After that, reruns reuse the local cert, credentials, and config.

## Quick trial mode

For a short-lived trial or demo, use a random Cloudflare Quick Tunnel URL:

```bash
node apps/cli/dist/index.js expose cloudflare \
  --quick \
  --bootstrap-secret change-me
```

`devruntime` waits for `cloudflared` to print the random `https://...trycloudflare.com` URL, then uses that URL for the runtime's OAuth metadata during the current session.

Notes:

- this URL changes every run
- it is best for trials, not long-lived ChatGPT connector setups
- it does not require local `cloudflared` config, tunnel credentials, or a hostname
- Cloudflare documents quick tunnels as random `trycloudflare.com` URLs for experimentation

## Dashboard token mode

If you prefer the dashboard-managed tunnel token flow:

```bash
node apps/cli/dist/index.js expose cloudflare \
  --hostname runtime.example.com \
  --token <cloudflare-tunnel-token> \
  --bootstrap-secret change-me
```

Create the public hostname in the Cloudflare dashboard and point it to `http://127.0.0.1:3939`.

## Local config mode

If you prefer locally-managed tunnel config instead of either project-local bootstrap or a dashboard token:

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
