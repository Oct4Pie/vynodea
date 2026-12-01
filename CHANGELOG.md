# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Approvals are on by default for agent actions. First-run onboarding (dashboard or `vynodea onboard`) sets an approval password and per-category Ask/Allow/Block rules. Approvals are single-use and bound to the exact request.
- The local dashboard requires a session opened with `vynodea dashboard --open`, checks the Host header, and rejects cross-origin writes.
- On-device workspaces no longer inherit the host environment, and the macOS sandbox hides the Vynodea data directory and common credential folders.
- Browser tools only open this workspace's preview URLs.
- MCP tool names, scopes, and approval actions are typed; dashboard API calls infer response types from the server routes.

### Added

- Approvals inbox in the dashboard and `vynodea approvals list|approve|deny`.

### Removed

- `/api/config/approval-secret` and `/api/config/approval-threshold` (replaced by `/api/onboarding` and `/api/approvals/policy`).

## [0.1.2] — 2026-06-12

### Security

- **Tunnel abuse prevention**: Challenge-response handshake at runtime
  registration — only genuine Vynodea runtimes can connect to the control
  plane proxy.
- **MCP protocol enforcement**: Worker proxy validates all POST `/mcp`
  traffic against `ClientRequestSchema` and `ClientNotificationSchema`
  from `@modelcontextprotocol/sdk` — only known MCP methods with correct
  params pass through.
- **Response validation**: Runtime responses are validated against
  `ServerResultSchema` and `ServerNotificationSchema` — non-MCP responses
  are logged for abuse detection.
- **Rate limiting**: 120 POST `/mcp` requests per runtime per 60-second
  window at the Worker proxy.
- **Content-Type enforcement**: POST `/mcp` requires `application/json`.

### Fixed

- Dashboard now works when installed via npm (`@vynodea/server` bundles
  the web app in its package).
- CLI `--version` and MCP server implementation info now read from
  `package.json` at runtime instead of hardcoded strings.

## [0.1.1] — 2026-06-12

### Fixed

- `@vynodea/shared`, `@vynodea/server`, and `@vynodea/cli` published to
  npm with correct `workspace:*` → exact version conversion.

## [0.1.0] — 2026-06-09

Initial open-source release of Vynodea.

### Added

- Local stdio and Streamable HTTP MCP servers with OAuth support.
- Docker-backed isolated workspaces with network policy enforcement.
- Workspace lifecycle: create, list, attach, start, stop, archive, delete.
- Workspace snapshots with approval-gated rollback and retention pruning.
- Template-seeded workspaces (Blank Node.js, Blank Python, Blank Full Stack,
  Next.js + Express + Postgres, Vite + FastAPI + Postgres).
- Guarded workspace-relative filesystem tools: read, write, patch, move,
  delete, search, tree, MCP media attachment.
- Exec tools for commands, long-running processes, and dependency management.
- Git tools: status, diff, branch, checkout, commit, restore, stash.
- GitHub repo sources with credential-free local workspace preparation.
- Internal PR draft proposals with dashboard review and publishing.
- Approval system with risk classification and password-gated responses.
- Workspace-scoped secrets with command injection but no raw secret reads.
- Runtime-managed browser tools for local preview inspection.
- Service, log, and preview tools for dev containers and template sidecars.
- Local dashboard for workspaces, approvals, audit log, and git diff review.
- Hosted control plane with central MCP OAuth, runtime connector dispatch,
  and Cloudflare Worker proxying.
- CLI: `doctor`, `login`, `start`, `dashboard`, `runtime`, `git`, and
  advanced commands for Docker-like operations.
- Central Vynodea GitHub App integration for repository management.
- Strict dev-container security: read-only rootfs, non-root user, dropped
  capabilities, no-new-privileges.
- Path policy enforcement with symlink escape blocking.
- Audit JSONL logging for all runtime actions.
- MCP tool profiles (`compact` and `full`) with cross-client-safe names.
- Open-source release scaffolding: `LICENSE` (Apache-2.0), `CONTRIBUTING.md`,
  `SECURITY.md`, `CODE_OF_CONDUCT.md`, issue/PR templates, and Dependabot.
- `.editorconfig`, `.nvmrc`, `.env.example`, plus `engines` constraint for
  Node and pnpm.
- Branded favicons for the control plane and local dashboards.

### Changed

- README clarifies that everything is open source and self-hostable, with
  Vynodea Cloud as an optional, free convenience.
- Control-plane dashboard content is centered on wide screens.
- Local dashboard navigation uses consistent, semantic icons across the
  sidebar and mobile navigation.

### Fixed

- Local dashboard now bundles its browser code (esbuild), so a fresh build
  loads correctly instead of failing on an unresolved workspace import.
- API error handling no longer surfaces raw HTML error pages in the UI.
- The control-plane auth rate limiter is scoped per server instance.
