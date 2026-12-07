# Contributing

You need Node 22+, pnpm 9 and Docker.

```bash
pnpm install
pnpm lint
pnpm typecheck
pnpm test
```

`pnpm test` builds every package first and needs a running Docker daemon. The dashboard tests skip unless Playwright's Chromium is installed (`pnpm exec playwright install chromium`).

Keep pull requests to one change, add a test in `tests/` when behavior changes, and follow the existing ESLint config. For security issues, see [SECURITY.md](SECURITY.md).

Contributions are licensed under Apache-2.0.
