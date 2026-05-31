# Security Policy

Vynodea runs untrusted code in isolated, Docker-backed workspaces and brokers
GitHub credentials and approvals, so we take security reports seriously.

## Reporting a vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Instead, use GitHub's private vulnerability reporting:

1. Go to the **Security** tab of the repository.
2. Click **Report a vulnerability**.

Please include:

- A description of the issue and its impact.
- Steps to reproduce or a proof of concept.
- Affected version/commit and environment (self-hosted or Vynodea Cloud).

We aim to acknowledge reports within 72 hours and will keep you informed as we
investigate and prepare a fix. Please give us a reasonable window to release a
fix before any public disclosure.

## Supported versions

Vynodea is pre-1.0. Security fixes are applied to the `main` branch and the
latest release. Older releases are not maintained.

## Scope

In scope: the runtime, CLI, control plane, dashboards, and workspace isolation
model in this repository. Out of scope: vulnerabilities in third-party
dependencies (report those upstream) and issues that require already-privileged
local access beyond Vynodea's documented threat model.
