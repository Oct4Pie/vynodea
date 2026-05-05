# Claude API Remote MCP

Claude's API-side MCP connector expects a public HTTP MCP server and can receive an OAuth bearer token as `authorization_token`.

Server requirements:

- Public HTTPS URL.
- Streamable HTTP endpoint, for example `https://alice.rt.vynodea.dev/mcp`.
- OAuth metadata and authorization flow if the server requires auth. Hosted Vynodea Cloud uses central OAuth at `https://vynodea.dev`; self-hosted runtime mode can host local OAuth itself.

Hosted Vynodea Cloud setup:

```bash
node apps/cli/dist/index.js cloud login
node apps/cli/dist/index.js cloud start
```

`cloud login` signs you in through `https://vynodea.dev`, reserves a hosted runtime URL, and saves the local connector profile. `cloud start` starts the runtime and prints the public MCP URL.

Self-hosted local-OAuth command:

```bash
VYNODEA_OAUTH_BOOTSTRAP_SECRET=change-me \
node apps/cli/dist/index.js serve --http --oauth --auth local --host 127.0.0.1 --port 3939 --public-url https://runtime.example.com
```

Use your reverse proxy to expose:

```txt
https://alice.rt.vynodea.dev/mcp
https://alice.rt.vynodea.dev/.well-known/oauth-protected-resource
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
