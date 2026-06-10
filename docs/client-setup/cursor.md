# Cursor / VS Code-style MCP

## Local stdio

Build the repo first:

```bash
pnpm install && pnpm build
```

Add an MCP server entry pointing at the built CLI:

```json
{
  "mcpServers": {
    "vynodea": {
      "command": "node",
      "args": ["/absolute/path/to/vynodea/apps/cli/dist/index.js", "mcp", "--stdio"]
    }
  }
}
```

## Local Runtime

```bash
node apps/cli/dist/index.js start
```

Use:

```txt
http://127.0.0.1:3939/mcp
```

## Remote OAuth via sidecar

This is an advanced compatibility path for clients that cannot connect directly to the hosted OAuth runtime.

```bash
node apps/cli/dist/index.js connect https://runtime.example.com/mcp
node apps/cli/dist/index.js proxy --local-port 3939
```

Use the local proxy URL in Cursor:

```txt
http://127.0.0.1:3939/mcp
```
