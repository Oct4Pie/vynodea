# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Open-source release scaffolding: `LICENSE` (Apache-2.0), `CONTRIBUTING.md`,
  `SECURITY.md`, `CODE_OF_CONDUCT.md`, issue/PR templates, and Dependabot.
- `.editorconfig` and `.nvmrc`, plus an `engines` constraint for Node and pnpm.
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
