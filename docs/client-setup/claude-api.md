# Claude API Remote MCP

Claude's API-side MCP connector expects a public HTTP MCP server and can receive an OAuth bearer token as `authorization_token`.

Server requirements:

- Public HTTPS URL.
- Streamable HTTP endpoint, for example `https://runtime.example.com/mcp`.
- OAuth metadata and authorization flow if the server requires auth. Hosted Vynodea Cloud uses central OAuth at `https://vynodea.dev`; self-hosted runtime mode can host local OAuth itself.

Hosted/control-plane command from a connection bundle:

```bash
node apps/cli/dist/index.js expose cloudflare \
  --hostname runtime.example.com \
  --token <cloudflare-tunnel-token>
```

Self-hosted local-OAuth command:

```bash
VYNODEA_OAUTH_BOOTSTRAP_SECRET=change-me \
node apps/cli/dist/index.js serve --http --oauth --auth local --host 127.0.0.1 --port 3939 --public-url https://runtime.example.com
```

Use your reverse proxy to expose:

```txt
https://runtime.example.com/mcp
https://runtime.example.com/.well-known/oauth-protected-resource
https://vynodea.dev/.well-known/oauth-authorization-server
https://vynodea.dev/oauth/*
```

For self-hosted local OAuth, expose:

```txt
https://runtime.example.com/mcp
https://runtime.example.com/.well-known/oauth-protected-resource
https://runtime.example.com/.well-known/oauth-authorization-server
https://runtime.example.com/oauth/*
```

The caller is responsible for obtaining and refreshing OAuth tokens, then passing the current access token to Claude as `authorization_token`.
