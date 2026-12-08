# Vynodea

Vynodea gives MCP clients (Claude, ChatGPT, Codex, Cursor, Antigravity) a workspace to edit files, run commands, check previews and draft pull requests. Each workspace is a folder on your machine or a Docker container with an access mode you pick. Commands that match your approval rules wait for a yes, and everything is written to an audit log.

The point is to let a coding agent work on a real repo without giving it your shell, your credentials or your GitHub token. A workspace is either a Docker container, with no git remote and no tokens inside, or a folder you already have, opened in place with `vynodea ws open`. Either way the same modes, from read-only to bypass, decide what commands may do (see [modes](docs/modes.md)). Publishing a PR uses a short-lived GitHub App token that stays in the runtime.

## Quick start

You need Node 22+, pnpm 9 and Docker.

```bash
pnpm install
pnpm build
node apps/cli/dist/index.js start --open-dashboard
```

The CLI is also on npm as `@vynodea/cli` (`npm install -g @vynodea/cli`, then `vynodea start --open-dashboard`). The examples below use `vynodea`.

The first run asks for an Ask, Allow or Block rule for each gated category: commands an ask rule stops, recursive deletes, discarding git changes, running a workspace on the host, loosening network policy, deleting workspaces, restoring snapshots and changing secrets. You can also do this with `vynodea onboard`. Approvals show up in the dashboard, and `vynodea approvals` lists them in the terminal and lets you approve or deny each one.

Onboarding also asks whether to use an approval password, off by default. It protects approving from the CLI, bypass and its lock, resealing rules, and changing approval settings. Without one, anything running as you outside the sandbox (in `full-access` or bypass) could answer approvals with the CLI, so it is worth turning on if you use those modes; sandboxed commands can't see the data folder. Add, change or remove it later with `vynodea onboard` or in the dashboard settings.

The runtime listens on `127.0.0.1:3939` and the dashboard on `127.0.0.1:3941`. `vynodea doctor` checks that Node, Docker and the rest of the local setup are ready.

Run `vynodea` with no arguments to see what is running and what needs attention. `vynodea ws`, `vynodea tasks` and `vynodea audit` list workspaces, the tasks agents are tracking and recent tool calls.

## Connect a client

For clients that launch a local process:

```json
{
  "command": "node",
  "args": ["/path/to/vynodea/apps/cli/dist/index.js", "mcp", "--stdio"]
}
```

For clients that speak HTTP, use `http://127.0.0.1:3939/mcp`. The dashboard has a setup card for each client with the exact config to paste. Remote clients like ChatGPT need a public HTTPS URL; see [docs/clients.md](docs/clients.md).

## Public access

Vynodea Remote at [vynodea.dev](https://vynodea.dev) is a free hosted option. It gives your machine a stable URL like `https://<name>-rt.vynodea.dev/mcp` and handles OAuth, without you owning a domain or a Cloudflare account:

```bash
vynodea remote login
vynodea remote connect
```

It is optional. You can expose the runtime through your own Cloudflare tunnel, put it on a VPS behind Caddy, or deploy the control plane yourself. See [docs/self-hosting.md](docs/self-hosting.md).

## What agents get

There is one MCP tool per area, such as `workspace_manage`, `fs_manage`, `exec_manage`, `git_manage`, `github_manage` and `browser_manage`, and each takes an `action` argument. Reads go through `workspace_inspect`, `fs_inspect`, `git_inspect`, `exec_inspect` and `github_inspect`, so the matching `*_manage` tools only change things. The inspect tools, `audit_list` and `runtime_status` are marked read-only, so clients can run them without asking.

A few rules hold no matter what the client asks for:

- File access is limited to the workspace directory, or to an opened folder and the extra folders you allow.
- Commands on the machine run in an OS sandbox unless you pick `full-access` or bypass, and checkpoints are taken before the first write of each session in an opened folder.
- Containers run as a non-root user with all capabilities dropped, and with a read-only root filesystem unless you pick `full-access` or bypass.
- The network is on or off per workspace, enforced by the sandbox or the container network.
- Secrets can be injected into a command by name but never read back.
- An approval covers one exact request and is used once.
- The dashboard API needs a session from `vynodea dashboard --open`, so other local processes can't call it.

Workspaces can start from a template in [templates/](templates) or from a GitHub repo through a GitHub App you configure in the dashboard.

## Layout

```txt
apps/cli            vynodea command
apps/server         MCP runtime, policy, Docker workspaces, dashboard API
apps/web            local dashboard
apps/control-plane  vynodea.dev: accounts, central OAuth, runtime proxy (Cloudflare Worker)
packages/shared     schemas and route contracts shared by all of the above
```

[Design notes](docs/design.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Apache-2.0](LICENSE)

I used AI coding tools. `pnpm test` checks the policy and approval rules, OAuth, and the Worker proxy end to end against a real local runtime.
