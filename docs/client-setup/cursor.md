# Cursor / VS Code-style MCP

## Local stdio

Add an MCP server entry pointing at the built CLI:

```json
{
  "mcpServers": {
    "devruntime": {
      "command": "node",
      "args": ["/absolute/path/to/devruntime/apps/cli/dist/index.js", "mcp", "--stdio"]
    }
  }
}
```

## Local HTTP

```bash
node apps/cli/dist/index.js serve --http --port 3939
```

Use:

```txt
http://127.0.0.1:3939/mcp
```

## Remote OAuth via sidecar

```bash
node apps/cli/dist/index.js connect https://runtime.example.com/mcp
node apps/cli/dist/index.js proxy --local-port 3939
```

Use the local proxy URL in Cursor:

```txt
http://127.0.0.1:3939/mcp
```
