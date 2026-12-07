# Design notes

```txt
MCP client ──HTTPS──> <slug>-rt.vynodea.dev ──> Worker ──> quick tunnel ──> runtime on 127.0.0.1:3939
                            │                                                   │
                      vynodea.dev                                       Docker workspaces
             accounts, OAuth, runtime registry                    policy, approvals, audit log
```

The runtime (`apps/server`) does all the real work and is the only thing that touches files, containers or GitHub. The control plane (`apps/control-plane`) only hands out URLs and tokens and forwards MCP traffic.

## Decisions

Policy runs in the runtime. Clients differ in what they confirm with the user, and an agent can be talked into anything, so the runtime checks paths, network policy, scopes and approvals on every call instead of relying on client-side prompts.

Approvals are tied to one exact request and used once. A reusable "allow this tool" grant would let an agent approve one harmless call and reuse it for a harmful one.

Workspaces hold no credentials. GitHub repos are cloned with a short-lived token and the remote is removed, and PR publishing gets a fresh installation token in the runtime. Putting a token in the container would make any shell command a way to leak it.

Hosted runtimes get a URL from a Worker that dispatches by slug, not a named Cloudflare tunnel each. Named tunnels and DNS records per user would hit Cloudflare account limits and need an API token with write access. Instead the CLI opens a quick tunnel and registers its random `trycloudflare.com` URL with the control plane every 30 seconds. After 90 seconds without a check-in the runtime shows as errored and the proxy returns 503.

Runtime hostnames are `<slug>-rt.vynodea.dev` rather than `<slug>.rt.vynodea.dev`, because Cloudflare's standard wildcard certificate only covers one level.

OAuth for hosted runtimes is central. vynodea.dev runs registration, consent and signing, and access tokens are bound to one runtime's `/mcp` URL and carry its `runtime_id`. The runtime only verifies tokens against the JWKS, so it never holds signing keys or user passwords. Self-hosted runtimes run the same flow locally with `oidc-provider`.

The Worker proxy is narrow on purpose. It is public and fronts machines it doesn't control, and it shouldn't double as free web hosting through someone's tunnel:

- Only `/mcp`, `/.well-known/oauth-protected-resource` and `/health` are forwarded. Upgrades are rejected.
- `POST /mcp` bodies are capped at 2 MB, must be a single JSON-RPC message with a known MCP method, and are rate limited per runtime.
- Responses must be MCP JSON, an SSE stream of MCP messages, short plain text, or empty. HTML and redirects become 502.
- Cookies are stripped both ways, and responses get `nosniff`, a sandbox CSP and `no-store`.
- A new tunnel target must answer a challenge on `/health` before it is accepted.

Request and response shapes for the connector routes are defined once in `packages/shared/src/contracts/remote.ts` and validated on both sides.

## Token lifecycle

Generating a setup command issues an additional connector token, so existing machines keep working. Rotating revokes the older ones. Revoking a runtime revokes its connector tokens and all OAuth refresh tokens for it. A reused refresh token revokes its whole family. A revoked slug can only be claimed again by its previous owner for 90 days.
