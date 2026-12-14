# Vynodea

Vynodea gives MCP clients (Claude, ChatGPT, Codex, Cursor, Antigravity) a workspace to edit files, run commands, check previews and draft pull requests. Each workspace is a folder on your machine or a Docker container with an access mode you pick. Commands that match your approval rules wait for a yes, and everything is written to an audit log.

The point is to let a coding agent work on a real repo without giving it your shell, your credentials or your GitHub token. A workspace is either a Docker container, with no git remote and no tokens inside, or a folder you already have, opened in place with `vynodea ws open`. Either way the same modes, from read-only to bypass, decide what commands may do (see [modes](docs/modes.md)). Publishing a PR uses a short-lived GitHub App token that stays in the runtime.

## Quick start

Use Node 22.22.2 or later on the 22.x line, Node 24.15.0 or later on 24.x, or Node 26+. On Linux, install bubblewrap for sandboxed folders. Docker is optional for local folders.

```bash
npm install -g @vynodea/cli
vynodea onboard
```

Onboarding takes a minute. It asks whether to protect approvals with a password (off by default) and which preset to use. A few actions then wait for your OK: commands an ask rule matches (by default `git push`, `rm -rf` and an agent starting in its own no-approval mode), deleting folders, discarding git changes, an agent opening a folder outside the ones you allowed or changing a workspace's mode, turning the network on, deleting workspaces, restoring snapshots and changing secrets. Everything else runs without asking. Approvals show up in the dashboard and in `vynodea approvals`, and a desktop notification tells you one is waiting. Clicking it opens the approvals page. Turn it off in the dashboard Settings or with `VYNODEA_NOTIFICATIONS=off`.

Then add Vynodea to your agent. It starts Vynodea itself:

```bash
claude mcp add vynodea -- vynodea mcp --stdio
codex mcp add vynodea -- vynodea mcp --stdio
agy mcp add vynodea vynodea mcp --stdio
```

Claude Code and Codex can also install it as a plugin from this repo:

```bash
claude plugin marketplace add Oct4Pie/vynodea && claude plugin install vynodea@vynodea
codex plugin marketplace add Oct4Pie/vynodea && codex plugin add vynodea@vynodea
```

Ask the agent to open your project folder, or run `vynodea ws open` in it. With `vynodea allow add ~/code`, agents can open folders under `~/code` using the defaults without prompting. Requests for full access or network access on the machine still need approval. New folders start in `workspace-write` with an OS sandbox and the network off. Commands can write to the folder and temporary storage. `vynodea start --open-dashboard` starts the dashboard, where you answer approvals and see what agents did.

Without a password, anything running as you outside the sandbox (in `full-access` or bypass) could answer approvals with the CLI, so a password is worth turning on if you use those modes. Sandboxed commands can't see the data folder. Add, change or remove it later with `vynodea onboard` or in the dashboard settings.

`vynodea doctor` checks this machine and prints the setup command for each client. `vynodea` with no arguments shows what is running and what needs attention.

## Connect a client

Clients that launch a local process run `vynodea mcp --stdio`. For other clients:

```json
{
  "command": "vynodea",
  "args": ["mcp", "--stdio"]
}
```

While `vynodea start` runs, clients that speak HTTP can use `http://127.0.0.1:3939/mcp`. The dashboard has a setup card for each client. ChatGPT and claude.ai on the web need a public HTTPS URL; see below and [docs/clients.md](docs/clients.md).

## Public access

Vynodea Remote at [vynodea.dev](https://vynodea.dev) is a free hosted option. It gives your machine a stable URL like `https://<name>-rt.vynodea.dev/mcp` and handles OAuth, without you owning a domain or a Cloudflare account:

```bash
vynodea remote login
vynodea remote connect
```

Clients can also use `https://mcp.vynodea.dev/mcp`, the same URL for everyone. When you sign in, vynodea.dev asks which of your machines the client should use.

Install `cloudflared` before connecting. Leave `remote connect` running. It replaces a failed quick tunnel and keeps your public URL. If the connector is rejected, run `vynodea remote login` again.

You can also expose the runtime through your own Cloudflare tunnel, put it on a VPS behind Caddy, or deploy the control plane yourself. See [docs/self-hosting.md](docs/self-hosting.md).

## Build from source

```bash
pnpm install
pnpm build
node apps/cli/dist/index.js onboard
```

Use `node /path/to/vynodea/apps/cli/dist/index.js` wherever this README says `vynodea`.

## What agents get

Each area has two MCP tools, such as `fs_inspect` and `fs_manage`, `exec_inspect` and `exec_manage`, or `browser_inspect` and `browser_manage`, and each takes an `action` argument. The `*_inspect` tools only read and the `*_manage` tools only change things. The inspect tools, `audit_list` and `runtime_status` are marked read-only, so clients can run them without asking.

A few rules hold no matter what the client asks for:

- File access is limited to the workspace directory, or to an opened folder and the extra folders you allow.
- Commands on the machine run in an OS sandbox unless you pick `full-access` or bypass, and checkpoints are taken before the first write of each session in an opened folder.
- Containers run as a non-root user with all capabilities dropped, and with a read-only root filesystem unless you pick `full-access` or bypass.
- The network is on or off per workspace, enforced by the sandbox or the container network.
- Secrets can be injected into a command by name but never read back.
- An approval covers one exact request and is used once.
- Sign in to the local dashboard with `vynodea dashboard --open`. A dashboard bound outside loopback also requires configuring `VYNODEA_DASHBOARD_TOKEN` and accepts that bearer token for API access.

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
