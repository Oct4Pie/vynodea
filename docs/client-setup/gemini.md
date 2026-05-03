# Gemini CLI

Gemini CLI can use local stdio or HTTP MCP servers.

## Local stdio

```json
{
  "command": "node",
  "args": ["/absolute/path/to/devruntime/apps/cli/dist/index.js", "mcp", "--stdio"]
}
```

## Local HTTP

Start local Streamable HTTP:

```bash
node apps/cli/dist/index.js serve --http --port 3939
```

MCP URL:

```txt
http://127.0.0.1:3939/mcp
```

## Remote through proxy

```bash
node apps/cli/dist/index.js connect https://runtime.example.com/mcp
node apps/cli/dist/index.js proxy --local-port 3939
```

Then configure Gemini to use:

```txt
http://127.0.0.1:3939/mcp
```
