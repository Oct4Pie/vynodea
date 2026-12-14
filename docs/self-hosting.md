# Self-hosting

Vynodea Remote is optional. You can expose the runtime yourself, or run your own copy of the control plane. In every setup the runtime stays bound to `127.0.0.1:3939` and something else handles public HTTPS.

Runtime settings are environment variables. [.env.example](../.env.example) lists them with defaults.

## Your own Cloudflare tunnel

Install `cloudflared` and run:

```bash
vynodea tunnel cloudflare --hostname runtime.example.com --bootstrap-secret <secret>
```

This creates `.cloudflared/` in the current directory, provisions a named tunnel and DNS route in your Cloudflare account, and starts the runtime with local OAuth at `https://runtime.example.com`. Later runs in the same directory reuse the tunnel. The bootstrap secret protects the OAuth sign-in page; don't skip it on a public hostname.

Named tunnels count against your account's tunnel limit. If you hit it, `--prune-stale` deletes inactive tunnels whose names start with `vynodea-` and are older than 30 days (`--prune-stale-days` changes that). Other tunnels are never touched.

If you already manage `cloudflared`, pass `--tunnel <name>` with either `--credentials-file <path>` (Vynodea writes a config under `~/.vynodea/cloudflare/`) or `--config-path <path>` (your config is used as is). For a throwaway trial, `--quick` uses a random `trycloudflare.com` URL that changes on every run.

When Cloudflare WARP is running, the CLI starts `cloudflared` with `--protocol http2` to avoid a QUIC conflict. Override it with `--tunnel-protocol` or `VYNODEA_CLOUDFLARED_PROTOCOL`.

## VPS behind a reverse proxy

```bash
VYNODEA_HOME=/var/lib/vynodea \
VYNODEA_OAUTH_ENABLED=true \
VYNODEA_OAUTH_MODE=local \
VYNODEA_PUBLIC_URL=https://runtime.example.com \
VYNODEA_OAUTH_BOOTSTRAP_SECRET=<secret> \
VYNODEA_OAUTH_COOKIE_KEY="$(openssl rand -hex 32)" \
vynodea start --no-dashboard
```

```caddyfile
runtime.example.com {
  reverse_proxy 127.0.0.1:3939
}
```

The proxy has to pass through `/mcp`, `/.well-known/*`, `/oauth/*` and `/interaction/*`. Keep `VYNODEA_HOME` on persistent storage; it holds the OAuth signing keys. Don't mount the Docker socket into workspace containers. Check the result with `vynodea doctor --remote https://runtime.example.com/mcp`.

This is a single-user setup. The runtime has no tenant isolation between users.

## Running the control plane

The control plane in `apps/control-plane` is what runs at vynodea.dev. It deploys as a Cloudflare Worker with a D1 database and an R2 bucket. Start from a checkout where `pnpm build` has run.

```bash
cd apps/control-plane
pnpm exec wrangler d1 create vynodea-control-plane
pnpm exec wrangler r2 bucket create vynodea-control-plane-artifacts
```

In `wrangler.jsonc`, set `database_id` to the ID printed above, replace `vynodea.dev` in `routes`, `ROOT_DOMAIN`, `CENTRAL_OAUTH_ISSUER` and the email settings with your domain, and remove or replace the GitHub App vars. Then:

```bash
pnpm d1:migrate:remote
pnpm exec wrangler secret put CENTRAL_OAUTH_PRIVATE_JWK
pnpm run deploy
```

`CENTRAL_OAUTH_PRIVATE_JWK` is an RS256 private key in JWK form with a `kid`. Without it, tokens would not verify across isolates and deploys. One way to make it:

```bash
node --input-type=module -e "import { calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose'; const { privateKey } = await generateKeyPair('RS256', { extractable: true }); const jwk = await exportJWK(privateKey); jwk.kid = 'jwk_' + await calculateJwkThumbprint(jwk); jwk.alg = 'RS256'; jwk.use = 'sig'; console.log(JSON.stringify(jwk))"
```

Add two proxied DNS records in the zone so the Worker routes fire: `AAAA @ 100::` and `AAAA * 100::`.

`CONTROL_PLANE_AUTH_MODE` is `password` by default. `github` and `password+github` also need `GITHUB_OAUTH_CLIENT_ID` and the `GITHUB_OAUTH_CLIENT_SECRET` secret, with the callback at `/api/auth/github/callback`. Password reset and email verification mail goes out through the `send_email` binding from `EMAIL_FROM`.

The admin panel at `/#/admin` is for accounts whose email is listed in `VYNODEA_ADMIN_EMAILS` (comma-separated, case-insensitive) and verified. Set it as a secret so the addresses stay out of `wrangler.jsonc`:

```bash
pnpm exec wrangler secret put VYNODEA_ADMIN_EMAILS
```

Everyone else gets a 404 from the admin API. Admins can suspend accounts, disconnect or delete runtimes, close sign-ups and pause the relay, and every action is written to an audit log. The hosted terms, acceptable use policy and privacy note in the dashboard name the vynodea.dev operator; edit `LegalPages.tsx` before running your own public instance.

Point the CLI at your deployment with `vynodea remote login --control-url https://your-domain`.

Update the control plane before the CLIs that log in to it. A 0.2.5 CLI needs a 0.2.5 control plane to log in, and a 0.2.5 control plane still logs in older CLIs. Apply the D1 migrations before deploying the Worker.

For 0.2.6, apply `0019_daily_tool_calls.sql` before updating the Worker. New CLIs keep the one-minute heartbeat with older Workers. The updated Worker advertises a five-minute interval.

Set `VYNODEA_DAILY_TOOL_LIMIT` in the Worker vars to a positive whole number to cap verified `tools/call` requests per account across all its runtimes. Omit it or use zero for unlimited calls. Counting begins when you enable the limit. A client over budget gets an MCP tool error with the next midnight UTC as the reset time. Initialization and discovery remain available. Short bursts above the separate flood limit get HTTP 429.

For local development, `pnpm control:worker:dev` runs the Worker under `wrangler dev`, and `pnpm control:serve` (after `pnpm build`) runs a Node version of the API that keeps state in `~/.vynodea-control-plane`.
