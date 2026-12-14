# Modes

`vynodea ws open` lets agents work in a folder you already have, in place. Nothing is copied. Commands run on this machine by default, or in a container with the folder mounted at `/workspace/repo` with `--docker`. On macOS with Colima or Docker Desktop, the folder must be under your home folder.

```bash
cd ~/code/app
vynodea ws open
```

Agents can also ask for a folder with `workspace_manage action=open path=/abs/path`, and the dashboard has an Open folder button on the Workspaces page. Removing the workspace later keeps the folder.

## Which folders

`vynodea allow add ~/code` lets agents open folders under `~/code` with the default settings without asking. Full access and enabling the network on the machine still need your approval. Any other folder needs your approval, and the approval card shows the full path. Approving can add the folder to the list (`vynodea approvals approve <id> --allow-root`, or the checkbox on the card).

Paths are resolved with realpath, so a symlink inside the folder that points outside it is refused. Each workspace can have extra readable and writable folders: `vynodea ws access app --read ~/notes --write ~/scratch`, or Extra folders on the Access card. In Docker only file tools reach them; commands see just the container. The Vynodea data folder, the filesystem root and secret folders can't be opened or added.

Reads of `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.netrc`, `~/.docker`, `~/.kube`, the keychains and `.env*` files (except `.env.example` and friends) are denied unless a rule allows them.

In `read-only` and `workspace-write`, sandboxed commands can read only the folder, its extra folders, temp, and what a toolchain needs: `/usr`, `/bin`, `/System`, `/Library`, `/opt/homebrew`, the Node install, `~/.npm`, `~/.cache` and a few more. If a tool needs another folder, add it with `vynodea ws access app --read <dir>`. When the sandbox blocks a command, its output says so. `--no-restrict-reads`, or the toggle on the Access card, lets commands read anywhere except the secret paths and the data folder. Folders opened before 0.2.1 keep their old setting.

## Modes

A workspace runs either on this machine or in a Docker container, and the same four modes apply in both.

| Mode | On this machine | In Docker | Network |
| --- | --- | --- | --- |
| `read-only` | OS sandbox, no writes | folder mounted read-only | the setting |
| `workspace-write` (default) | OS sandbox, writes only to the folder, extra writable folders and temp | read-only root filesystem, writes to the folder and a small `/tmp` | the setting |
| `full-access` | no OS sandbox | writable root filesystem, `/tmp` allows exec | on |
| `bypass` | no OS sandbox, no approvals | as `full-access`, no approvals | on |

In every mode rules decide what asks; in bypass only deny rules apply. In `read-only` the file tools and git writes are refused up front in both environments. Containers always run as a non-root user with all capabilities dropped and `no-new-privileges`, never privileged.

The network setting is on or off (`open` or `offline` in the API), and means the same in both places: in the sandbox or the container's network, nothing matches command text, so `cat go.mod` runs offline. With the network off, the container has only a loopback interface, and installs, previews and sidecar services are refused up front. `full-access` and bypass always have the network; `workspace_inspect access` then reports `network: true` and keeps the setting in `savedNetworkPolicy`.

On macOS a command on this machine can serve on localhost even with the network off, so an agent can run a dev server and look at it with the browser tools. The browser then opens only a port that a process the workspace started (`exec_manage start`) listens on; with the network on, any local port. On Linux the sandbox gives commands their own network when it's off, so previews there need the network on.

On the machine, commands run with `/bin/sh -c`, which reads no profile or rc file; `PATH` is the runtime's own plus `/etc/paths`. The sandbox is `sandbox-exec` on macOS and bubblewrap on Linux. Child processes inherit it, so an agent that starts another agent (say `claude --dangerously-skip-permissions`) stays inside the outer folder's limits. On Linux, Vynodea checks that bubblewrap can start with the requested network setting. If the host cannot run the sandbox, Vynodea refuses that mode. Use Docker to keep isolation. Vynodea never switches to full access automatically.

In Docker the mount, root filesystem and network are fixed when the container is made, so changing the mode or the network replaces the container. The folder is a bind mount and caches are named volumes, so files and caches stay; running processes stop. Bypass starting or running out does the same at the next command.

Vynodea doesn't judge commands. The mode is the safety decision, and within a mode only rules decide. Switching to `full-access` needs an approval when an agent asks.

The approval policy is per workspace: `rules-only` (default; only rules ask) or `ask-writes` (every edit and command asks).

Choose the environment and mode when you create or open a workspace, and change them later from the Access card on the workspace page or the CLI:

```bash
vynodea ws open ~/code/app --docker --mode read-only
vynodea ws create demo --machine --mode workspace-write
vynodea ws mode app full-access
vynodea ws access app --approvals ask-writes --network on
```

## Rules

```bash
vynodea permissions
vynodea permissions add allow "exec(npm test*)"
vynodea permissions add deny "write(**/migrations/**)" --workspace app
```

In the dashboard, add rules under Settings, Permissions (for all workspaces or one), or on the Rules card of a workspace page.

Rules live in `$VYNODEA_HOME/permissions.json`, which you can also edit by hand:

```json
{
  "deny": ["exec(sudo *)", "write(**/migrations/**)"],
  "ask": ["exec(git push*)"],
  "allow": ["exec(npm test*)"],
  "workspaces": { "ws_1a2b": { "deny": ["exec(make deploy*)"] } }
}
```

The file is signed. After editing it, run `vynodea permissions reseal` (it asks for the approval password if you set one); until then the default rules apply.

`exec(...)` matches commands from their first word, with `*` matching anything. Commands are split with a small shell tokenizer, so every part of `a && b | c` is checked, and so is what runs inside `$(...)`, backticks, subshells and `sh -c`. `cat docker-compose.yml` is a `cat` command, not a `docker` one. `read(...)` and `write(...)` match paths; relative patterns are relative to the folder. deny beats ask, and ask beats allow. Rules for one workspace are checked together with the rules for all workspaces, so an allow for one workspace can't override an ask or deny for all. A command no rule matches runs. Approval cards and the audit log name the rule that decided.

Default rules: deny `sudo` and `git push --force`, deny reads and writes under `$VYNODEA_HOME`, ask before `git push` and `rm -rf` (cleaning build output such as `dist` or `node_modules` is allowed), and ask before starting an agent CLI in its own no-approval mode (`claude --dangerously-skip-permissions`, `claude --permission-mode bypassPermissions`, `codex --dangerously-bypass-approvals-and-sandbox`, `codex -s danger-full-access`, `agy --dangerously-skip-permissions`).

On the machine without a sandbox, path rules can only be checked against the command text. A command run by a plain reader such as `cat`, `grep` or `ls` only meets read rules; anything else meets write rules too. The data folder is always off limits. This catches `cat ~/.vynodea/approval.json` but not a determined workaround.

## Checkpoints

Before the first write of each agent session, Vynodea takes a checkpoint. In a git repo it writes a commit of the working tree, untracked files included, and of the index to `refs/vynodea/checkpoints/<id>`, using a temporary index, so your working tree, index and stash are not touched. It does not use `git stash create`, which leaves out untracked files. In other folders it copies each file before its first change.

```bash
vynodea ws checkpoints app
vynodea ws checkpoints app --restore ckpt_1a2b
```

Restoring saves the current state as a new checkpoint first. Agents need approval to restore. The last 20 are kept. Vynodea's own git tools never push from an opened folder.

## Bypass

Bypass is Vynodea's version of `--dangerously-skip-permissions`: `full-access` with no approval prompts.

```bash
vynodea ws mode app bypass --for 2h
vynodea ws mode app workspace-write   # back
vynodea start --bypass --for 1h       # every workspace, until the runtime stops
```

Only you can turn it on, from the CLI or the dashboard, and it asks for the approval password if you set one. MCP clients can't, even with an approval. If the runtime is reachable through Vynodea Remote, you are warned that anyone holding a connected client's token can then run any command on this machine, and asked again.

What still applies: your own deny rules (allow rules don't matter), the built-in deny rules unless you run `vynodea permissions keep-defaults off`, the audit log, checkpoints, and the folder limits of the file tools. Agents can't change any access setting while bypass is on, and get a `BYPASS_USER_ONLY` error naming the command that can. When `--for` runs out, the workspace goes back to its previous mode.

Bypass shows as a red banner on the dashboard, a line in `vynodea`, `bypass: true` in workspace status, and in `runtime_status`, which lists every workspace in bypass and any runtime-wide bypass with their end times. Turning it on, off or letting it expire is logged, and every audit entry made during bypass carries `bypass: true`. Audit entries also record the mode in effect.

`vynodea permissions lock-bypass` blocks every way of turning bypass on until `vynodea permissions unlock-bypass`; both ask for the approval password if you set one. Without a password, a command running as you outside the sandbox could run them too, so set one with `vynodea onboard` if you use bypass or `full-access`. Bypass and `full-access` are refused when Vynodea runs as root or under sudo, unless it is inside a container.

## Tampering

Modes, rules, allowed folders, the bypass lock and the approval settings are signed with a key in the data folder. If they change outside Vynodea, the runtime ignores them: every workspace becomes read-only with bypass locked, approvals fall back to the strict preset, and the dashboard and `vynodea` show a warning. After checking, run `vynodea onboard` (for approval settings) and `vynodea permissions reseal`. A hand edit to `permissions.json` only resets the rules to the defaults until you reseal.

Sandboxed commands can't see the data folder at all, and containers only see the folder. On the machine in `full-access` and bypass, commands run as your user and could read the key, so the signature catches mistakes and simple attempts, not a determined agent with an unsandboxed shell.
