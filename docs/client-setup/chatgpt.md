# ChatGPT Remote MCP

Use remote Streamable HTTP with OAuth enabled. Hosted DevRuntime Cloud runtimes use central OAuth at `https://devruntime.dev`; self-hosted runtimes can use local OAuth.

Hosted/control-plane command from a connection bundle:

```bash
node apps/cli/dist/index.js expose cloudflare \
  --hostname runtime.example.com \
  --token <cloudflare-tunnel-token>
```

Self-hosted local-OAuth command behind HTTPS:

```bash
DEVRUNTIME_OAUTH_BOOTSTRAP_SECRET=change-me \
node apps/cli/dist/index.js serve --http --oauth --auth local --host 127.0.0.1 --port 3939 --public-url https://runtime.example.com
```

Remote MCP URL:

```txt
https://runtime.example.com/mcp
```

Required public runtime endpoints:

```txt
https://runtime.example.com/mcp
https://runtime.example.com/.well-known/oauth-protected-resource
```

In central mode, the runtime metadata points ChatGPT to:

```txt
https://devruntime.dev/.well-known/oauth-authorization-server
https://devruntime.dev/oauth/authorize
https://devruntime.dev/oauth/token
https://devruntime.dev/oauth/register
https://devruntime.dev/oauth/jwks
```

In local OAuth mode, the runtime also hosts:

```txt
https://runtime.example.com/.well-known/oauth-authorization-server
https://runtime.example.com/oauth/authorize
https://runtime.example.com/oauth/token
https://runtime.example.com/oauth/register
https://runtime.example.com/oauth/jwks
```

Before configuring ChatGPT, verify the remote endpoint:

```bash
node apps/cli/dist/index.js doctor --remote https://runtime.example.com/mcp
```

Current runtime behavior:

- ChatGPT should discover protected resource metadata.
- The authorization server supports dynamic client registration.
- OAuth authorization-code PKCE is required.
- Central access tokens are issued by `https://devruntime.dev` and audience-bound to the runtime `/mcp` URL.
- `tools/list` is filtered by the token's scopes.
