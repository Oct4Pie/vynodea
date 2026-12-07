# Changelog

## Unreleased

- Approvals are on by default. First run sets an approval password and an Ask, Allow or Block rule per category (`vynodea onboard`). Each approval covers one exact request.
- Added `vynodea approvals list|approve|deny` and an approvals inbox in the dashboard.
- The local dashboard needs a session from `vynodea dashboard --open`, checks the Host header and rejects cross-origin writes.
- On-device workspaces no longer inherit the host environment. The macOS sandbox hides the Vynodea data directory and common credential folders.
- Browser tools only open the workspace's own preview URLs.
- Dashboard controls for secrets, setup, services, stashes and PR review.
- Control plane: password reset and email verification, refresh token family revocation on reuse, and pruning of unused OAuth clients and expired grants.
- Removed `/api/config/approval-secret` and `/api/config/approval-threshold` in favor of `/api/onboarding` and `/api/approvals/policy`.

## 0.1.2 (2026-06-12)

- Worker proxy: challenge on connector registration, MCP schema checks on requests and responses, `application/json` required on `POST /mcp`, 120 requests per minute per runtime.
- The npm package of `@vynodea/server` includes the dashboard.
- `--version` reads from `package.json`.

## 0.1.1 (2026-06-12)

- Fixed `workspace:*` versions in the published npm packages.

## 0.1.0 (2026-06-09)

First release.
