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

Hosted runtimes get a URL from a Worker that dispatches by slug, not a named Cloudflare tunnel each. Named tunnels and DNS records per user would hit Cloudflare account limits and need an API token with write access. The CLI registers a quick tunnel immediately and repeats the check-in every five minutes. Each successful heartbeat verifies the tunnel and updates just the runtime timestamps. The relay considers the route stale after 15 minutes without a check-in and answers 503. New clients use one minute when an older relay does not advertise an interval.

If cloudflared exits, the CLI replaces the tunnel and registers the new target under the existing public URL. The first restart is immediate. Repeated short-lived connections back off up to a minute. Stopping the CLI cancels pending starts, registration requests and retries. A rejected connector or missing executable ends supervision.

Runtime hostnames are `<slug>-rt.vynodea.dev` rather than `<slug>.rt.vynodea.dev`, because Cloudflare's standard wildcard certificate only covers one level.

OAuth for hosted runtimes is central. vynodea.dev runs registration, consent and signing, and access tokens are bound to one runtime's `/mcp` URL and carry its `runtime_id`. The runtime only verifies tokens against the JWKS, so it never holds signing keys or user passwords. Self-hosted runtimes run the same flow locally with `oidc-provider`.

The Worker proxy is narrow on purpose. It is public and fronts machines it doesn't control, and it shouldn't double as free web hosting through someone's tunnel:

- Only `/mcp`, `/.well-known/oauth-protected-resource` and `/health` are forwarded. Upgrades are rejected.
- `POST /mcp` bodies are capped at 2 MB, must be a single JSON-RPC message with a known MCP method, and are rate limited per runtime.
- Responses must be MCP JSON, an SSE stream of MCP messages, short plain text, or empty. HTML and redirects become 502.
- Cookies are stripped both ways, and responses get `nosniff`, a sandbox CSP and `no-store`.
- A new tunnel target must answer a challenge on `/health` before it is accepted.

Request and response shapes for the connector routes are defined once in `packages/shared/src/contracts/remote.ts` and validated on both sides.

## Remote usage

The Worker applies a coarse per-runtime limit of 1,000 MCP POSTs per 10 seconds. Public health checks keep a separate limit of 120 per minute. A daily account allowance is optional. When enabled, one SQLite statement checks the total across the account and records a tool call before forwarding it. Admin request totals still include discovery and other MCP POSTs. A forwarded call counts even if the machine later fails to answer.

## Token lifecycle

Generating a setup command issues an additional connector token, so existing machines keep working. Rotating revokes the older ones. Revoking a runtime revokes its connector tokens and all OAuth refresh tokens for it. A reused refresh token revokes its whole family. A revoked slug can only be claimed again by its previous owner for 90 days.
