# Claude API Remote MCP

Claude's API-side MCP connector expects a public HTTP MCP server and can receive an OAuth bearer token as `authorization_token`.

Server requirements:

- Public HTTPS URL.
- Streamable HTTP endpoint, for example `https://alice-rt.vynodea.dev/mcp`.
- OAuth metadata and authorization flow if the server requires auth. Hosted Vynodea Remote uses central OAuth at `https://vynodea.dev`; self-hosted runtime mode can host local OAuth itself.

Hosted Vynodea Remote setup:

```bash
pnpm install && pnpm build
node apps/cli/dist/index.js remote login
node apps/cli/dist/index.js remote connect
```

`remote login` signs you in through `https://vynodea.dev`, reserves a hosted runtime URL, and saves the local connector profile. `remote connect` starts the runtime, local operator dashboard, and prints the public MCP URL.

Self-hosted local OAuth is an advanced path for teams running their own HTTPS runtime. Keep hosted setup as the default unless you need to own the public ingress.

Use your reverse proxy to expose:

```txt
https://alice-rt.vynodea.dev/mcp
https://alice-rt.vynodea.dev/.well-known/oauth-protected-resource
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
