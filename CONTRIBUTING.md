# Contributing to Vynodea

Thanks for your interest in contributing. Vynodea is fully open source under the
[Apache-2.0 license](LICENSE), and it is designed to be self-hosted. Vynodea Cloud
is only an optional, free convenience for fast setup — every feature works without it.

## Development setup

Requirements: Node.js 22+, [pnpm](https://pnpm.io) 9.15.4, and Docker (for the
runtime/workspace integration paths).

```bash
pnpm install
pnpm build
```

Common tasks:

```bash
pnpm test        # build + run the Node test suite
pnpm lint        # eslint across the workspace
pnpm dashboard   # run the local dashboard
pnpm doctor      # check the local machine
```

## Pull requests

1. Fork the repo and create a topic branch off `main`.
2. Keep changes focused; one logical change per PR.
3. Add or update tests for behavior changes (`tests/*.test.mjs`).
4. Run `pnpm lint` and `pnpm test` locally before opening the PR.
5. Write a clear PR description: what changed, why, and how you verified it.

CI runs lint, the test suite, and the Docker setup integration job on every PR.

## Reporting bugs and requesting features

Use the GitHub issue templates. For security issues, do **not** open a public
issue — follow [SECURITY.md](SECURITY.md) instead.

## Code style

- TypeScript across `apps/*` and `packages/*`.
- Follow the existing ESLint config (`eslint.config.mjs`); do not add new
  dependencies or patterns without discussion.
- Match the conventions of the file you are editing.

By contributing, you agree that your contributions are licensed under the
Apache-2.0 license.
