# Claude API Remote MCP

Claude's API-side MCP connector expects a public HTTP MCP server and can receive an OAuth bearer token as `authorization_token`.

Server requirements:

- Public HTTPS URL.
- Streamable HTTP endpoint, for example `https://runtime.example.com/mcp`.
- OAuth metadata and authorization flow if the server requires auth.

Runtime command:

```bash
DEVRUNTIME_OAUTH_BOOTSTRAP_SECRET=change-me \
node apps/cli/dist/index.js serve --http --oauth --host 127.0.0.1 --port 3939 --public-url https://runtime.example.com
```

Use your reverse proxy to expose:

```txt
https://runtime.example.com/mcp
https://runtime.example.com/.well-known/oauth-protected-resource
https://runtime.example.com/.well-known/oauth-authorization-server
https://runtime.example.com/oauth/*
```

The caller is responsible for obtaining and refreshing OAuth tokens, then passing the current access token to Claude as `authorization_token`.
