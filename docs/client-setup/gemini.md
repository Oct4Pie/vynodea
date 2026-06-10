# Gemini CLI

Gemini CLI can use local stdio or HTTP MCP servers.

## Local stdio

Build the repo first:

```bash
pnpm install && pnpm build
```

```json
{
  "command": "node",
  "args": ["/absolute/path/to/vynodea/apps/cli/dist/index.js", "mcp", "--stdio"]
}
```

## Local Runtime

Start Vynodea locally:

```bash
node apps/cli/dist/index.js start
```

MCP URL:

```txt
http://127.0.0.1:3939/mcp
```

## Remote through proxy

This is an advanced compatibility path for clients that cannot connect directly to the hosted OAuth runtime.

```bash
node apps/cli/dist/index.js connect https://runtime.example.com/mcp
node apps/cli/dist/index.js proxy --local-port 3939
```

Then configure Gemini to use:

```txt
http://127.0.0.1:3939/mcp
```
