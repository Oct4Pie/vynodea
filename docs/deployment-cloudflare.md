# Cloudflare Tunnel Deployment

This is the easiest supported way to expose a local OAuth-enabled MCP runtime to the web without opening inbound ports.

## Recommended shape

DevRuntime supports two durable Cloudflare Tunnel ownership models:

```txt
Default hosted mode:
  DevRuntime control plane creates the tunnel and DNS route.
  The local runtime runs cloudflared with the returned tunnel token.
  The runtime uses central DevRuntime OAuth.

User-owned mode:
  The user creates or owns the Cloudflare tunnel/config.
  DevRuntime only starts the local MCP runtime and cloudflared replica.
  The runtime defaults to local OAuth unless central auth is requested explicitly.
```

The hosted/control-plane path is the default product mode because it gives users the least setup work: sign in, reserve a slug, get a connection bundle, and run the local runtime with the bundled token. The user-owned path remains fully supported for self-hosters and users who want all tunnel resources in their own Cloudflare account.

DevRuntime's managed hosted mode has an explicit capacity limit. The default cap is `1000` managed tunnels. When that capacity is full, the control plane stops creating managed runtimes and tells users to switch to user-owned Cloudflare mode instead. That keeps the free/low-cost hosted control plane honest without blocking serious users who can bring their own Cloudflare account.

## Hosted default: managed tunnel token

When the hosted control plane returns a connection bundle, it includes a `cloudflared tunnel run --token ...` command. Locally, the equivalent command shape is:

```bash
node apps/cli/dist/index.js expose cloudflare \
  --hostname runtime.example.com \
  --token <cloudflare-tunnel-token>
```

Create the public hostname through the DevRuntime control plane and run the returned connection bundle locally.

That command:

- binds the MCP runtime to `127.0.0.1:3939`
- enables OAuth in central mode
- sets the runtime public origin to `https://runtime.example.com`
- advertises the DevRuntime control plane as the authorization server
- starts `cloudflared` with the managed tunnel token
- does not require local tunnel credentials or a Cloudflare origin cert

Public endpoints then live at:

```txt
https://runtime.example.com/mcp
https://runtime.example.com/.well-known/oauth-protected-resource
```

The protected resource metadata points clients to central OAuth endpoints on `https://devruntime.dev`:

```txt
https://devruntime.dev/.well-known/oauth-authorization-server
https://devruntime.dev/oauth/authorize
https://devruntime.dev/oauth/token
https://devruntime.dev/oauth/register
https://devruntime.dev/oauth/jwks
```

## User-owned: project-local bootstrap

If the user wants to own the Cloudflare tunnel in their own account, use the project-local bootstrap mode and let `devruntime` create `.cloudflared/` in the current repo, generate the local config, provision the tunnel, and start both the MCP runtime and the `cloudflared` replica.

```bash
node apps/cli/dist/index.js expose cloudflare \
  --hostname runtime.example.com \
  --project-local \
  --bootstrap-secret change-me
```

That command:

- binds the MCP runtime to `127.0.0.1:3939`
- enables local OAuth
- sets the runtime public origin to `https://runtime.example.com`
- stores Cloudflare files in `$PWD/.cloudflared/`
- starts `cloudflared`

Use `--auth central --central-issuer https://devruntime.dev` only when that runtime hostname is also registered in the hosted control plane. Otherwise local OAuth is the correct self-owned default.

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
- it uses local OAuth because the random hostname is not pre-registered in the hosted control plane
- Cloudflare documents quick tunnels as random `trycloudflare.com` URLs for experimentation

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
- pass `--auth local --bootstrap-secret ...` for standalone local OAuth, or `--auth central` only for a hostname registered in the hosted control plane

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
- `--bootstrap-secret` protects the local OAuth setup page and should not be omitted for public local-OAuth exposure.
- Managed token mode intentionally does not use a local bootstrap secret; user consent and token issuance happen at `devruntime.dev`.
