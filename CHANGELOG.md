# Changelog

## 0.2.6 (unreleased)

- `vynodea remote connect` replaces a failed Cloudflare quick tunnel under the same public URL. It recognizes the new URL even when cloudflared prints it in parts, backs off repeated crashes and cleans up a pending restart on shutdown. It stops when access is denied and asks you to sign in again if the saved token is rejected.
- Remote now checks in every five minutes when the relay supports it. The Worker updates one row per heartbeat, allows larger bursts of parallel calls and supports an optional daily tool limit per account.
- The Remote machine picker marks stale machines offline and prefers a machine with a recent heartbeat.
- The CLI reuses a local dashboard only when it recognizes the same signing key. It skips older dashboards and those using a different data folder. IPv6 loopback URLs now work in Remote and the dashboard.
- Linux checks that bubblewrap can start with the requested network setting before reporting the sandbox available.
- The CLI and server declare the Node versions required by the notification library. Use Node 22.22.2+ on 22.x, 24.15.0+ on 24.x, or 26+.

## 0.2.5 (2026-12-11)

- `vynodea remote login` no longer needs Chrome's "access other apps and services on this device" permission. The setup page now sends the browser to the CLI's page on 127.0.0.1 with a one-time code, the way OAuth hands a code to a native app, and the CLI trades the code for the runtime's details. If the browser can't reach the CLI, or you're setting up another computer, choose "Use a code instead" and paste the code into the terminal. A code works once, for 10 minutes, and the one the browser hands over works only for the CLI that asked for it.
- Command output past the cap keeps its first and last lines, with `[... cut ...]` between them, so errors at the end of a long build log aren't lost. Caps under 200 characters keep only the start.
- Browser tools use Google Chrome when Playwright's Chromium isn't installed, and Playwright is pinned so an update can't ask for a browser build you don't have.
- Git tools no longer run programs named in a workspace's own `.git/config` or hooks. Git runs outside the workspace sandbox, and a command in the sandbox could write those files. Hooks are off for agent commits, and filters, diff drivers, `core.fsmonitor` and similar settings from the repository's config are ignored. Your global git config still applies.
- `fs_inspect` search passes the query to ripgrep as a pattern, so a query starting with `-` can't set ripgrep options. The grep fallback no longer follows symlinks, and `git_inspect` diff shows an untracked symlink's target path instead of the file it points to.
- On Linux, `bwrap` is started from the runtime's own PATH, never from a folder the workspace can write.
- Changing a workspace's provider and permission mode in one call puts both on the approval card. Before, the mode change rode along unasked.
- Saving a browser screenshot into the workspace follows the same mode and rules as other writes. With the network off, the browser loads only local pages.
- A local MCP HTTP session answers only to a token for the client and scopes that opened it.
- Process logs rotate at 10 MB. Workspace templates ship in the npm package; before, an installed CLI found none.
- Starting a process on the machine runs the whole command; `a && b` used to stop after `a`.
- `vynodea remote connect` cleans up when cloudflared exits during startup, instead of crashing.

## 0.2.4 (2026-12-10)

- `https://mcp.vynodea.dev/mcp` is one MCP URL for every Vynodea Remote account, for client directories. When you sign in, vynodea.dev asks which of your machines the client should use, and the token works only on that machine. Runtimes need 0.2.4 to accept these tokens.
- Claude Code and Codex can install Vynodea as a plugin from this repo: `claude plugin marketplace add Oct4Pie/vynodea` and then `claude plugin install vynodea@vynodea`, or `codex plugin marketplace add Oct4Pie/vynodea` and then `codex plugin add vynodea@vynodea`.
- Every area now has a read-only `*_inspect` tool next to its `*_manage` tool. New: `service_inspect`, `preview_inspect`, `browser_inspect`, `secrets_inspect`, `approval_inspect`, `network_inspect` and `task_inspect`. Their reads moved out of the `*_manage` tools, so clients that run read-only tools without asking no longer ask before a browser snapshot or a task list. Browser screenshots saved into the workspace are now `browser_manage action=save_screenshot`.
- Tools have plain titles, such as "Run commands" and "Read files", and the `exec_manage` description says where commands run and what limits them.

## 0.2.3 (2026-12-09)

- Several agents or processes using Vynodea at once no longer trip over each other. A read could see the permission settings and their signature from two different moments and treat the workspace as tampered for that call, so a plain command asked for approval or a write was refused. Processes starting together could also fail with "database is locked".
- Tool calls are audited in the runtime's own data folder. Before, MCP tools always wrote to `~/.vynodea/audit.log`, even for a runtime using another folder.
- Command output past the cap is cut at a line break, and the default cap is now 20000 characters, which fits what Claude Code and Antigravity accept. The full output is still saved to a file.
- `fs_manage` `apply_patch` also takes `*** Begin Patch` blocks, the format Codex writes.
- Approvals show which agent asked (claude-code, codex-mcp-client and so on) in the dashboard, `vynodea approvals` and notifications.
- Reading a file that doesn't exist says "No such file or folder" instead of a raw ENOENT error.

## 0.2.2 (2026-12-08)

- Upgrading from 0.1.x no longer fails with "no such column: device_access_mode". Workspace and approval columns added since 0.1.2 are now migrated.

## 0.2.1 (2026-12-08)

- New folders on this machine limit command reads to the folder, its extra folders, temp and toolchain paths. When the sandbox blocks a command, the output says how to allow another folder. Onboarding no longer asks how long approvals stay valid; change it in Settings.
- Setup explains more. Onboarding says what each approval covers in plain words, and onboarding, `vynodea start` and `vynodea doctor` print the exact command to add Vynodea to Claude Code, Codex or Antigravity. `doctor` treats Docker and the browser as optional and checks the folder sandbox. `start` no longer prints runtime info logs to the terminal; they stay in the runtime log. The vynodea.dev approval page says in plain words what a client can and can't do.
- The approval password is optional and off by default. Onboarding asks whether to use one, `vynodea onboard --preset <name>` works without one, and with none set, approving, bypass, its lock, reseal and approval settings ask for no password. Add, change or remove it later with `vynodea onboard` or in the dashboard settings.
- A new approval shows a desktop notification on macOS, Windows and Linux (through node-notifier). Clicking it opens the approvals page in the dashboard, where you see the whole request. Turn it off in the dashboard Settings or with `VYNODEA_NOTIFICATIONS=off`.
- Browser tools work in workspaces on this machine. A preview is the port on 127.0.0.1. On macOS a dev server can listen on localhost with the network off, and the browser then opens only a server the workspace started. With read limits on, `node` can read the `package.json` files above the folder, so scripts in folders without one no longer fail.
- New Apps page in the dashboard and `vynodea apps` to limit which workspaces each OAuth app can use, or block it. Apps can use every workspace until you change that. See [docs/clients.md](docs/clients.md).
- Gemini CLI is gone from the dashboard, vynodea.dev and the docs. Antigravity (`agy`) replaces it.
- The dashboard Access card can add and remove extra readable and writable folders. Workspace pages have a Rules card for rules that apply to that workspace only, and the Settings rule form can add a rule for one workspace.

## 0.2.0 (2026-12-08)

- Docker workspaces take the same modes as workspaces on the machine. `read-only` mounts the folder read-only, `full-access` and bypass get the network and a writable root filesystem, and a mode or network change replaces the container and keeps the files. `vynodea ws create|open` take `--docker`, `--machine` and `--mode`, the dashboard Access card can switch the environment, and `workspace_inspect access` reports `environment`. See [docs/modes.md](docs/modes.md).
- The network policy is `offline` or `open`. `deps` and `dev` are gone (stored values read as `open`), commands are no longer blocked by their text, and `VYNODEA_STRICT_CONTAINERS` is replaced by the mode.
- Commands are decided by permission rules only, kept in `$VYNODEA_HOME/permissions.json`. The risk classifier, the command risk threshold and the `ask-risky` approval mode are gone. Rules match each part of a compound command from its first word, so `cat docker-compose.yml` no longer trips a docker rule.
- `git_manage commit` and other git writes fail up front in a read-only workspace.
- Each MCP session gets an agent id (`agt_` plus six characters), returned by `runtime_status` and stored in every audit entry with the client name from `initialize`. Agents active in the same workspace in the last 10 minutes show up as `otherAgents`: in full on attach, open and create, as a short summary on later calls, and through `workspace_inspect agents`. The dashboard workspace page, `vynodea ws show` and `vynodea` list them.
- Writing a file another agent changed since you last read or wrote it still works but returns a warning naming that agent.
- Tasks record `createdBy`, `updatedBy` and `owner`. `task_manage claim` marks a task in progress and makes you its owner. `workspace_manage detach` clears the session's workspace.
- Concurrent sessions no longer lose each other's state: database writes only touch changed rows, task and checkpoint index updates take turns, edits to one file wait for each other, and an approval can only be spent once. Each agent gets its own browser page per workspace, and a runtime no longer marks processes another live runtime started as `unknown`.

- Approvals are on by default. First run sets an approval password and an Ask, Allow or Block rule per category (`vynodea onboard`). Each approval covers one exact request.
- Added `vynodea approvals list|approve|deny` and an approvals inbox in the dashboard.
- `vynodea` with no arguments shows what is running and what to do next. `vynodea approvals` lets you pick requests from a list in a terminal, and ids can be shortened to a unique prefix.
- New `vynodea ws`, `vynodea tasks` and `vynodea audit`. List commands and `status` take `--json`.
- CLI help is grouped, errors are one line plus a fix (`--verbose` for the stack), and color is off when output isn't a terminal or `NO_COLOR` is set.
- `vynodea doctor` prints the right stdio command for the install.
- The local dashboard needs a session from `vynodea dashboard --open`, checks the Host header and rejects cross-origin writes.
- On-device workspaces no longer inherit the host environment. The macOS sandbox hides the Vynodea data directory and common credential folders.
- Browser tools only open the workspace's own preview URLs.
- Dashboard controls for secrets, setup, services, stashes and PR review.
- Control plane: password reset and email verification, refresh token family revocation on reuse, and pruning of unused OAuth clients and expired grants.
- Removed `/api/config/approval-secret` and `/api/config/approval-threshold` in favor of `/api/onboarding` and `/api/approvals/policy`.
- Removed compatibility aliases from the CLI and MCP tools, and migrations for older state files. The `*_manage` tools only change things; reads go through `workspace_inspect`, `fs_inspect`, `git_inspect` and `exec_inspect`.
- `vynodea ws` gained `storage`, `snapshots`, `snapshot` and `restore`. `tunnel cloudflare` and `proxy` take `--host` and `--port`.
- A timed-out `exec_manage run` is now an MCP error (`TIMED_OUT`). Non-zero exits stay normal results with `ok: false`.
- `exec_inspect list` lost `all` and only lists the workspace's own processes.
- Each workspace gets its own browser session, up to four at once, closed after 15 idle minutes.
- Schema errors, bad paths and policy blocks return the error envelope with a specific code and `nextAction`.
- The audit log stores public tool names such as `browser_manage`.
- Tool arguments are checked per action. Unknown or misplaced ones return `INVALID_ARGUMENTS` with the accepted arguments and a "did you mean" hint, which also covers wrong action names.
- Renamed `cmd` to `command` in `exec_manage` and `secrets_manage`, `maxOutputBytes` to `maxBytes`, and `maxOutputChars` and `maxTextBytes` to `maxChars`. `service_manage logs` takes `maxBytes` instead of `tail`. `service_manage`, `preview_manage` and `browser_manage` lost an unused `approvalId`.
- Capped output reports `truncation`: which end was kept, original and kept sizes, and `savedTo` when the full output was saved. Logs keep their end and everything else its start. `fs_inspect read` past `maxBytes` returns the start of the file instead of failing. Character caps no longer split grapheme clusters.
- `fs_manage` diffs show only the edit, for tracked and untracked files alike.
- `exec_manage run` answers about one `docker exec` after its timeout. The command gets SIGTERM, then SIGKILL a second later if it is still running.
- `preview_manage list` probes open previews and adds `reachable`, `httpStatus` and `checkedAt`.
- Audit entries record `failed` for a non-zero exit and `timed_out` for a timeout, apart from `error`.
- `task_manage create` takes `status`.

## 0.1.2 (2026-06-12)

- Worker proxy: challenge on connector registration, MCP schema checks on requests and responses, `application/json` required on `POST /mcp`, 120 requests per minute per runtime.
- The npm package of `@vynodea/server` includes the dashboard.
- `--version` reads from `package.json`.

## 0.1.1 (2026-06-12)

- Fixed `workspace:*` versions in the published npm packages.

## 0.1.0 (2026-06-09)

First release.
