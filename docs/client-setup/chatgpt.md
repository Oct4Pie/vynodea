# ChatGPT Remote MCP

Use remote Streamable HTTP with OAuth enabled. Hosted Vynodea Remote runtimes use central OAuth at `https://vynodea.dev`; self-hosted runtimes can use local OAuth.

Hosted Vynodea Remote setup:

```bash
pnpm install && pnpm build
node apps/cli/dist/index.js remote login
node apps/cli/dist/index.js remote connect
```

`remote login` opens the Vynodea dashboard, signs you in, reserves your `https://<slug>-rt.vynodea.dev` runtime URL, and configures the local CLI through a loopback callback. `remote connect` starts the connector, local operator dashboard, and prints the remote MCP URL to paste into ChatGPT.

Self-hosted local OAuth is an advanced path for teams running their own HTTPS runtime. Keep hosted setup as the default unless you need to own the public ingress.

Remote MCP URL:

```txt
https://alice-rt.vynodea.dev/mcp
```

Required public runtime endpoints:

```txt
https://alice-rt.vynodea.dev/mcp
https://alice-rt.vynodea.dev/.well-known/oauth-protected-resource
```

In central mode, the runtime metadata points ChatGPT to:

```txt
https://vynodea.dev/.well-known/oauth-authorization-server
https://vynodea.dev/oauth/authorize
https://vynodea.dev/oauth/token
https://vynodea.dev/oauth/register
https://vynodea.dev/oauth/jwks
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
node apps/cli/dist/index.js doctor --remote https://alice-rt.vynodea.dev/mcp
```

Current runtime behavior:

- ChatGPT should discover protected resource metadata.
- The authorization server supports dynamic client registration.
- OAuth authorization-code PKCE is required.
- Central access tokens are issued by `https://vynodea.dev` and audience-bound to the runtime `/mcp` URL.
- `tools/list` is filtered by the token's scopes.
