# Vynodea

Vynodea is a safe workspace runtime for AI-assisted development. It gives MCP clients an isolated place to edit files, run commands, inspect previews, manage GitHub-backed workspaces, and draft pull requests with policy, approvals, and audit logs.

[![CI](https://github.com/Oct4Pie/vynodea/actions/workflows/ci.yml/badge.svg)](https://github.com/Oct4Pie/vynodea/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

## Open Source and Self-Hosting

Vynodea is fully open source under the [Apache-2.0 license](LICENSE), and **everything runs on your own machines**. The runtime, CLI, dashboards, and control plane in this repository are all you need to self-host the complete product — see [Cloudflare deployment](docs/deployment-cloudflare.md) or [VPS deployment](docs/deployment-vps.md) to run your own control plane.

**Vynodea Remote is optional.** It is a free, hosted convenience that gives you a stable public runtime URL and a one-command setup so you can skip running your own control plane and tunnel. It is not required, and no feature is locked behind it. If you prefer, run entirely locally or host the control plane yourself — the flows below show both paths.

## Quick Start

Build the project:

```bash
pnpm install
pnpm build
```

### Option A — Local only (no hosted services)

Run the full runtime and dashboard on loopback, with no external dependencies:

```bash
node apps/cli/dist/index.js start --open-dashboard
```

### Option B — Vynodea Remote (optional, fastest setup)

Use the free hosted connector for a stable public URL without running your own tunnel:

```bash
node apps/cli/dist/index.js remote login
node apps/cli/dist/index.js remote connect
```

`remote login` opens Vynodea Remote in the browser and configures this machine. `remote connect` starts the local runtime, connects the stable public runtime URL, and starts the local dashboard.

This hosted flow does not create a named Cloudflare Tunnel or DNS record in the Vynodea Remote account. It reserves a stable `*-rt.vynodea.dev` Worker-dispatched URL and registers the current local Quick Tunnel target when you start the connector, so Cloudflare's named-tunnel account quota is not the limiting factor. Vynodea Remote still enforces its own hosted capacity; revoking unused Remote runtimes frees slots, and the CLI checks capacity before setup and tells users to use `vynodea tunnel cloudflare` when hosted slots are full.

The dashboard shows client-specific setup cards for Claude, ChatGPT, Cursor, Gemini CLI, and stdio clients, so the normal flow is copy-from-UI rather than assemble-from-docs.

Open the local dashboard:

```bash
node apps/cli/dist/index.js dashboard --open
```

Check the machine:

```bash
node apps/cli/dist/index.js doctor
node apps/cli/dist/index.js remote doctor
```

## Local-Only Mode

For a local runtime without the hosted connector:

```bash
node apps/cli/dist/index.js start --open-dashboard
```

The dashboard runs on loopback by default and is the preferred place to create workspaces, connect GitHub, view logs, review changes, approve sensitive actions, and publish draft PRs.

## User-Owned Cloudflare Mode

For a durable custom domain, use your own Cloudflare account and let Vynodea create a project-local named tunnel:

```bash
node apps/cli/dist/index.js tunnel cloudflare \
  --hostname runtime.example.com \
  --bootstrap-secret change-me
```

Named tunnels count against the Cloudflare account that owns them. If that account is full, `cloudflared tunnel login` can still refresh the local origin certificate, then you can retry with opt-in cleanup for old inactive Vynodea-created tunnels:

```bash
node apps/cli/dist/index.js tunnel cloudflare \
  --hostname runtime.example.com \
  --bootstrap-secret change-me \
  --prune-stale
```

Vynodea only prunes inactive tunnels whose names start with `vynodea-`; arbitrary Cloudflare tunnels are left alone.

## GitHub

The default path is a local GitHub App configured on this machine.

1. Open the dashboard.
2. Go to GitHub.
3. Configure the local GitHub App ID and private key in Settings > GitHub.
4. Install the app on selected repositories in GitHub.
5. Return to GitHub and sync installed repositories.

If GitHub shows Configure because the app is already installed, use Sync installed repositories in the local dashboard. Vynodea Remote is optional connection infrastructure for exposing the local runtime; it is not required for local GitHub App ownership or repository sync.

## CLI Shape

The normal CLI surface is intentionally small:

```bash
vynodea remote login
vynodea remote connect
vynodea remote status
vynodea remote doctor
vynodea tunnel cloudflare
vynodea dashboard --open
```

Advanced automation commands still exist for scripts and local development:

```bash
node apps/cli/dist/index.js advanced
```

Local runtime controls are available from the CLI when you want Docker-like operations without opening the dashboard. Most commands take a workspace id, name, or slug (`demo` below):

```bash
vynodea runtime ps
vynodea runtime status demo
vynodea runtime restart demo
vynodea runtime services demo
vynodea runtime logs dev --workspace demo --tail 100
vynodea runtime exec --workspace demo -- pnpm test
vynodea runtime shell demo
```

Runtime profiles can be managed from the dashboard or CLI. The profile controls the container image, network policy, environment variables, package presets, additional apt packages, and setup secrets:

```bash
vynodea runtime profile show demo
vynodea runtime profile images
vynodea runtime profile set demo --image node:22-bookworm --network dev --preset git python --package ripgrep jq
vynodea runtime setup presets
vynodea runtime setup templates
vynodea runtime setup run demo
vynodea runtime setup cache-list
vynodea runtime setup cache-prune
vynodea runtime setup doctor demo
vynodea runtime maintenance set demo --script "pnpm --version >/workspace/repo/.runtime/maintenance-pnpm.txt" --enabled
vynodea runtime maintenance run demo
vynodea runtime cleanup --orphans
vynodea runtime cleanup --prune-orphans
```

User setup scripts run as the workspace user. Runtime image presets, package presets, and setup script templates are server-owned metadata shared by the CLI, MCP tools, and dashboard; additional package names are installed by the runtime before the user script runs. Workspace secrets are write-only and can be injected into setup by name. Maintenance scripts run as the workspace user before commands and long-running processes, with a configurable continue-or-block failure policy. When profile or setup inputs change, the dashboard marks cached setup images as stale and offers the direct repair actions: run setup, clear cache, recreate runtime, run doctor, cleanup stale process/cache state, or prune orphaned Docker runtime resources for deleted workspaces.

GitHub workspace recovery and draft review are also available without opening the dashboard:

```bash
vynodea github source-status --workspace demo
vynodea github refresh --workspace demo --local-changes stash
vynodea github pr-draft list --workspace demo
vynodea github pr-draft show prdraft_...
vynodea github pr-draft update prdraft_...
vynodea github pr-draft delete prdraft_...
vynodea git stash list --workspace demo
vynodea git stash push --workspace demo --message "before refresh" --include-untracked
vynodea git stash show stash@{0} --workspace demo
vynodea git stash pop stash@{0} --workspace demo
```

`vynodea github` is a hidden command group; `vynodea github --help` lists all of it.

## MCP Runtime

The default MCP tool surface is compact and action-oriented:

- `workspace_manage` creates, attaches MCP sessions to explicit workspaces, starts, stops, snapshots, restores, and inspects workspaces.
- `fs_manage` reads, writes, replaces text, applies unified diffs, moves, deletes, searches, and attaches files.
- `exec_manage` runs commands, installs dependencies, tracks long-running processes, and streams logs through policy checks.
- `git_manage` reports status, scoped diffs, branch changes, commits, and restore operations.
- `github_manage` prepares approved repo sources as local workspaces and drafts PR metadata.
- `service_manage`, `preview_manage`, and `browser_*` support app previews and browser inspection.

Tools publish structured MCP metadata and output schemas where supported, and the runtime enforces scopes, filesystem boundaries, network policy, approvals, and audit logging server-side.

## Security Model

- Workspaces are isolated in Docker-backed project directories.
- Prepared GitHub workspaces do not keep GitHub tokens or origin remotes.
- GitHub PR publishing uses short-lived app tokens held by the local runtime.
- Approvals are on by default. Agent actions in gated categories (risky commands, recursive deletes, discarding git changes, on-device workspaces, loosening network policy, deleting workspaces, restoring snapshots, secrets) wait for approval. Your own dashboard and CLI actions are not gated.
- The first run asks you to set an approval password and choose Ask, Allow, or Block per category, in the dashboard or with `vynodea onboard`. Change it later in Settings > Security; changes need the current password.
- An approval covers one exact request and is used up when the agent retries with it. Agents cannot approve unless you allow it, and even then need the password.
- Review requests in the dashboard under Approvals, or with `vynodea approvals list|approve|deny`.
- The local dashboard needs a session from `vynodea dashboard --open` (a one-time sign-in link), so processes and containers that can reach the port cannot use the API.
- Secrets are stored as local sensitive state and are never returned raw by list/read APIs.
- Hosted Vynodea runtime routes only proxy runtime MCP, OAuth metadata, and health paths, so quick tunnels are not general-purpose hosting endpoints.

## Development

Run the test suite:

```bash
pnpm test
```

Useful docs:

- [MCP compatibility](docs/mcp-compatibility.md)
- [Control plane](docs/control-plane.md)
- [Cloudflare deployment](docs/deployment-cloudflare.md)
- [Client setup](docs/client-setup)

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, tests, and the PR flow, and [SECURITY.md](SECURITY.md) for reporting vulnerabilities privately. By participating you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

Vynodea is licensed under the [Apache-2.0 license](LICENSE).
