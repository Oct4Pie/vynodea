# ChatGPT Remote MCP

Use remote Streamable HTTP with OAuth enabled.

Runtime command behind HTTPS:

```bash
DEVRUNTIME_OAUTH_BOOTSTRAP_SECRET=change-me \
node apps/cli/dist/index.js serve --http --oauth --host 127.0.0.1 --port 3939 --public-url https://runtime.example.com
```

Remote MCP URL:

```txt
https://runtime.example.com/mcp
```

Required public endpoints:

```txt
https://runtime.example.com/mcp
https://runtime.example.com/.well-known/oauth-protected-resource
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
- `tools/list` is filtered by the token's scopes.
