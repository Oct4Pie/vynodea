# Connecting clients

The local dashboard shows a setup card per client with the config filled in. This page covers the same ground for when you set things up by hand.

## Local stdio

Claude Desktop, Claude Code, Codex, Cursor and Antigravity can launch the runtime as a child process:

```json
{
  "mcpServers": {
    "vynodea": {
      "command": "node",
      "args": ["/path/to/vynodea/apps/cli/dist/index.js", "mcp", "--stdio"]
    }
  }
}
```

With the npm package installed globally, the command is `vynodea` with args `["mcp", "--stdio"]`. For Antigravity, run `agy mcp add vynodea vynodea mcp --stdio`. `vynodea doctor` prints the right one for your install.

Stdio has no OAuth. The process runs with every scope because you started it yourself.

Claude Code and Codex can install the plugin from this repo. It runs `npx` with the exact published CLI version in [the plugin configuration](../plugins/vynodea/.mcp.json), so a different global version will not take precedence. The first launch needs npm access. For offline use, install the CLI ahead of time and configure the direct `vynodea mcp --stdio` command.

```bash
claude plugin marketplace add Oct4Pie/vynodea && claude plugin install vynodea@vynodea
codex plugin marketplace add Oct4Pie/vynodea
codex plugin add vynodea@vynodea
```

## Local HTTP

`vynodea start` serves Streamable HTTP at `http://127.0.0.1:3939/mcp` and a health check at `/health`. On loopback no token is needed. Binding to any other address requires `VYNODEA_HTTP_TOKEN` (or OAuth), and clients then send `Authorization: Bearer <token>`. Browser requests are rejected unless their `Origin` is loopback or listed in `VYNODEA_ALLOWED_ORIGINS`.

## Remote clients

ChatGPT and the Claude API MCP connector need a public HTTPS URL with OAuth. There are two ways to get one.

With Vynodea Remote, `vynodea remote connect` prints a URL like `https://alice-rt.vynodea.dev/mcp`. Paste it into the client. The runtime's protected-resource metadata points the client at `https://vynodea.dev`, which handles client registration, consent and token signing. The runtime only checks the signed tokens.

`https://mcp.vynodea.dev/mcp` works for every account, which is what client directories list. On the consent page you pick which of your machines the client uses, and the token names that machine. vynodea.dev checks the token and sends each request to that machine, and the runtime refuses a shared-URL token that names another runtime. Runtimes before 0.2.4 don't accept these tokens.

On your own domain, run the runtime with local OAuth (see [self-hosting](self-hosting.md)). The runtime then serves its own `/.well-known/oauth-authorization-server`, `/oauth/register`, `/oauth/authorize`, `/oauth/token` and `/oauth/jwks`.

Both modes support dynamic client registration and require PKCE with S256. `tools/list` only returns the tools the token's scopes allow, and calls to other tools fail. OAuth clients get the default scopes, which cover reading, editing and deleting files, running commands, local git (commit, branch, stash) and previews. Deleting workspaces, managing secrets, changing a workspace's network policy (`network:write`) and pushing are not offered to OAuth clients; do those from the dashboard or CLI. A call that needs a missing scope fails with code `MISSING_SCOPE` and names the scope.

Each app that connects with OAuth is listed under Apps in the local dashboard and in `vynodea apps`. An app can use every workspace until you limit it:

```bash
vynodea apps limit chatgpt app docs   # only these two
vynodea apps block chatgpt            # none
vynodea apps limit chatgpt --all      # every workspace again
```

A limited app only sees its workspaces in lists, can't create or open workspaces, and any call on another workspace fails with code `APP_WORKSPACE_LIMIT`. Deleting a workspace removes it from every app's list. Only you can change limits, from the dashboard or the CLI. They are signed with the other permission settings, so if they change outside Vynodea every app is blocked until you run `vynodea permissions reseal`.

Clients without OAuth (stdio, loopback HTTP, or the `VYNODEA_HTTP_TOKEN` bearer) aren't listed. They use every workspace, within each workspace's mode.

Clients such as Codex and ChatGPT run tools marked read-only without asking and ask the user before tools marked destructive or open-world. Reads therefore have their own tools: every area has a `*_inspect` tool (`fs_inspect`, `browser_inspect`, `task_inspect` and so on), plus `audit_list` and `runtime_status`. The matching `*_manage` tools only change things. `github_inspect` talks to GitHub, so it is also marked open-world and some clients may still ask before using it.

`runtime_status` reports the attached workspace's mode, folder, writable folders, network and sandbox, and `bypass: true` when nobody reviews what agents do there. Agents can ask to work in a folder on the machine with `workspace_manage action=open path=/abs/path`; see [modes](modes.md). OAuth clients can't turn on bypass or widen a workspace's access without your approval.

For the Claude API connector, your code does the OAuth flow and passes the access token as `authorization_token`.

Check a remote endpoint before configuring a client:

```bash
vynodea doctor --remote https://alice-rt.vynodea.dev/mcp
```

## Clients without remote OAuth

Some clients can reach a localhost server but can't do the OAuth flow. Sign in once, then run a local proxy that adds the bearer token and refreshes it:

```bash
vynodea connect https://runtime.example.com/mcp
vynodea proxy --port 3939
```

Point the client at `http://127.0.0.1:3939/mcp`. The proxy only binds to loopback. Profiles are saved in `~/.vynodea/connections.json`.
