# Claude Desktop / Claude Code

## Local stdio

Build the repo first:

```bash
pnpm install
pnpm build
```

Use this MCP server config:

```json
{
  "command": "node",
  "args": ["/absolute/path/to/devruntime/apps/cli/dist/index.js", "mcp", "--stdio"]
}
```

Local stdio does not use OAuth. The process runs with local all-scopes permissions because it is launched by the user on the same machine.

## Remote through local proxy

For clients that can use local HTTP but do not handle remote OAuth directly:

```bash
node apps/cli/dist/index.js connect https://runtime.example.com/mcp
node apps/cli/dist/index.js proxy --local-port 3939
```

Configure the client with:

```txt
http://127.0.0.1:3939/mcp
```
