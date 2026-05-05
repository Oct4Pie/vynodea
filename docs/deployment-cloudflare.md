# Cloudflare Tunnel Deployment

This is the easiest supported way to expose a local OAuth-enabled MCP runtime to the web without opening inbound ports.

## Recommended Shape

Vynodea supports two Cloudflare exposure models:

```txt
Hosted default:
  vynodea.dev reserves https://<slug>.rt.vynodea.dev
  one wildcard Worker route handles *.rt.vynodea.dev/*
  local CLI opens a Cloudflare Quick Tunnel
  local CLI registers the current trycloudflare.com target with Vynodea
  runtime uses central Vynodea OAuth

User-owned mode:
  user owns the Cloudflare tunnel/config/DNS route
  Vynodea starts the local MCP runtime and cloudflared replica
  runtime defaults to local OAuth unless central auth is requested explicitly
```

The hosted path does not create per-runtime DNS records and does not allocate one named Cloudflare Tunnel per runtime in Vynodea's account. It still needs the normal Cloudflare prerequisite for Worker routes: proxied DNS records for the hostnames that should invoke the Worker.

Create these once in the `vynodea.dev` zone:

```txt
AAAA  @      100::  proxied
AAAA  *.rt   100::  proxied
```

After those records exist, `vynodea.dev/*` and every `*.rt.vynodea.dev/*` request can reach the deployed Worker route.

## Hosted Default: Connector Dispatch

The normal user path is browser-assisted and does not require manual connector-token copying:

```bash
node apps/cli/dist/index.js cloud login
node apps/cli/dist/index.js cloud start
```

`cloud login` starts a local loopback setup server and opens `https://vynodea.dev`. After the user signs up or signs in, the dashboard reserves a runtime URL and calls back to the local CLI with the connector profile. `cloud start` uses the saved profile to:

- binds the MCP runtime to `127.0.0.1:3939`
- enables OAuth in central mode
- sets the runtime public origin to the reserved `https://<slug>.rt.vynodea.dev`
- advertises `https://vynodea.dev` as the authorization server
- starts a Cloudflare Quick Tunnel
- registers the discovered `https://...trycloudflare.com` URL with Vynodea
- does not require a Cloudflare account, DNS record, named tunnel, local origin cert, or tunnel token

The saved cloud profile lives in `~/.vynodea/cloud.json` with owner-only permissions and contains the connector token. Treat it as local sensitive state.

Public endpoints then live at:

```txt
https://alice.rt.vynodea.dev/mcp
https://alice.rt.vynodea.dev/.well-known/oauth-protected-resource
```

The protected resource metadata points clients to central OAuth endpoints on `https://vynodea.dev`:

```txt
https://vynodea.dev/.well-known/oauth-authorization-server
https://vynodea.dev/oauth/authorize
https://vynodea.dev/oauth/token
https://vynodea.dev/oauth/register
https://vynodea.dev/oauth/jwks
```

The Worker only forwards MCP/OAuth/well-known/health paths, rejects upgrade requests, and enforces a small request-size ceiling. Hosted quick tunnels are for MCP runtime traffic, not arbitrary public web hosting.

For debugging or automation, the lower-level connection-bundle command is still available:

```bash
node apps/cli/dist/index.js expose cloudflare \
  --quick \
  --auth central \
  --public-url https://alice.rt.vynodea.dev \
  --register https://vynodea.dev \
  --connector-token <connector-token>
```

## User-Owned: Project-Local Bootstrap

If the user wants to own the Cloudflare tunnel in their own account, use project-local bootstrap mode and let `vynodea` create `.cloudflared/` in the current repo, generate the local config, provision the tunnel, and start both the MCP runtime and the `cloudflared` replica.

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
- provisions the user-owned DNS route
- starts `cloudflared`

Use `--auth central --central-issuer https://vynodea.dev` only when that runtime hostname is intentionally registered in the hosted control plane. Otherwise local OAuth is the correct self-owned default.

## Prerequisites

Install `cloudflared`:

```bash
brew install cloudflared
```

Hosted default mode does not require `cloudflared tunnel login`. User-owned named-tunnel modes do.

## Quick Trial Mode

For a short-lived trial or demo that does not use the hosted `rt.vynodea.dev` dispatch layer, use a random Cloudflare Quick Tunnel URL with local OAuth:

```bash
node apps/cli/dist/index.js expose cloudflare \
  --quick \
  --bootstrap-secret change-me
```

`vynodea` waits for `cloudflared` to print the random `https://...trycloudflare.com` URL, then uses that URL for the runtime's OAuth metadata during the current session.

Notes:

- this URL changes every run
- it is best for trials, not long-lived ChatGPT connector setups
- it does not require local `cloudflared` config, tunnel credentials, or a hostname
- it uses local OAuth because the random hostname is not pre-registered in the hosted control plane

## Local Config Mode

If you prefer locally-managed tunnel config instead of project-local bootstrap:

```bash
node apps/cli/dist/index.js expose cloudflare \
  --hostname runtime.example.com \
  --tunnel my-tunnel \
  --credentials-file ~/.cloudflared/<uuid>.json \
  --bootstrap-secret change-me
```

`vynodea` writes a tunnel config file under `~/.vynodea/cloudflare/` and runs `cloudflared` against it.

## Existing Custom Cloudflared Config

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

- `vynodea` does not rewrite the config file
- credentials stay wherever the user already keeps them
- the runtime still sets OAuth metadata from `--hostname` or `--public-url`
- pass `--auth local --bootstrap-secret ...` for standalone local OAuth

You still need to create the tunnel and DNS route first:

```bash
cloudflared tunnel login
cloudflared tunnel create my-tunnel
cloudflared tunnel route dns my-tunnel runtime.example.com
```

## Verification

From another terminal:

```bash
node apps/cli/dist/index.js doctor --remote https://alice.rt.vynodea.dev/mcp
```

You can also run the regular smoke suite locally before exposure:

```bash
pnpm smoke
```

## Notes

- Hosted default URLs are stable at `https://<slug>.rt.vynodea.dev`.
- Hosted connector targets are ephemeral and refreshed by rerunning the connection-bundle command.
- Keep the runtime itself bound to loopback. Let Cloudflare handle public ingress.
- Treat connector tokens, tunnel tokens, and local OAuth bootstrap secrets as sensitive.
- `--bootstrap-secret` protects the local OAuth setup page and should not be omitted for public local-OAuth exposure.
