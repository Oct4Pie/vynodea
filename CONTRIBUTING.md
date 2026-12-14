# Contributing

Use the latest Node 22.x (at least 22.22.2), pnpm 9 and Docker. On Linux, install bubblewrap to run the offline folder test.

```bash
pnpm install
pnpm lint
pnpm typecheck
pnpm test
```

`pnpm test` builds every package first and needs a running Docker daemon. The dashboard tests skip unless Playwright's Chromium is installed (`pnpm exec playwright install chromium`).

Keep pull requests to one change, add a test in `tests/` when behavior changes, and follow the existing ESLint config. For security issues, see [SECURITY.md](SECURITY.md).

## Releasing the plugin

Publish shared, server, then CLI at the same version. Once the CLI version is available from npm, update the exact package version in `plugins/vynodea/.mcp.json` and the versions in both plugin manifests together. The marketplaces read the plugin directory from the repository, so an unpublished version would break new installs.

Contributions are licensed under Apache-2.0.
