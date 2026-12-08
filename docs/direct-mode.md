# Direct mode

Direct mode lets agents work in a folder you already have, in place. Nothing is copied. Docker workspaces are still there when you want full isolation; direct mode is for when you want the agent in your real checkout.

```bash
cd ~/code/app
vynodea ws open
```

Agents can also ask for a folder with `workspace_manage action=open path=/abs/path`, and the dashboard has an Open folder button on the Workspaces page. Removing the workspace later keeps the folder.

## Which folders

`vynodea allow add ~/code` lets agents open folders under `~/code` without asking. Any other folder needs your approval, and the approval card shows the full path. Approving can add the folder to the list (`vynodea approvals approve <id> --allow-root`, or the checkbox on the card).

Paths are resolved with realpath, so a symlink inside the folder that points outside it is refused. Each workspace can have extra readable and writable folders: `vynodea ws access app --read ~/notes --write ~/scratch`. The Vynodea data folder, the filesystem root and secret folders can't be opened or added.

Reads of `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.netrc`, `~/.docker`, `~/.kube`, the keychains and `.env*` files (except `.env.example` and friends) are denied unless a rule allows them.

The OS sandbox limits writes, not reads, so sandboxed commands can still read files outside the folder, apart from those secret paths and the data folder. `vynodea ws access app --restrict-reads`, or the toggle on the Access card, limits them to the folder, its extra folders, temp, and what a toolchain needs: `/usr`, `/bin`, `/System`, `/Library`, `/opt/homebrew`, the Node install, `~/.npm`, `~/.cache` and a few more. If a tool needs another folder, add it with `--read`.

## Modes

| Mode | Commands | What asks |
| --- | --- | --- |
| `read-only` | OS sandbox, no writes | rules |
| `workspace-write` (default) | OS sandbox, writes only to the folder, extra writable folders and temp, network off unless turned on | rules |
| `full-access` | no OS sandbox | rules |
| `bypass` | no OS sandbox | none; only deny rules |

Without the sandbox, commands reach the network whatever the network setting says. `workspace_inspect access` then reports `network: true` and keeps the setting in `savedNetworkPolicy`. Commands run with `/bin/sh -c`, which reads no profile or rc file; `PATH` is the runtime's own plus `/etc/paths`.

The sandbox is `sandbox-exec` on macOS and bubblewrap on Linux. Child processes inherit it, so an agent that starts another agent (say `claude --dangerously-skip-permissions`) stays inside the outer folder's limits. Without a sandbox on the machine, only `full-access` and Docker are available. Switching to `full-access` needs an approval when an agent asks.

Vynodea doesn't judge commands. The mode is the safety decision: sandboxed modes keep commands inside the folder, and giving an agent `full-access` is your call. Within a mode, only rules decide. A classifier or a local approval model may come later.

The approval policy is per workspace: `rules-only` (default; only rules ask) or `ask-writes` (every edit and command asks).

Change both with `vynodea ws access <ws> --mode <mode> --approvals <policy> --network on`, or from the Access card on the workspace page.

## Rules

```bash
vynodea permissions
vynodea permissions add allow "exec(npm test*)"
vynodea permissions add deny "write(**/migrations/**)" --workspace app
```

Rules live in `$VYNODEA_HOME/permissions.json`, which you can also edit by hand:

```json
{
  "deny": ["exec(sudo *)", "write(**/migrations/**)"],
  "ask": ["exec(git push*)"],
  "allow": ["exec(npm test*)"],
  "workspaces": { "ws_1a2b": { "deny": ["exec(make deploy*)"] } }
}
```

The file is signed. After editing it, run `vynodea permissions reseal` (it asks for the approval password); until then the default rules apply.

`exec(...)` matches commands from their first word, with `*` matching anything. Commands are split with a small shell tokenizer, so every part of `a && b | c` is checked, and so is what runs inside `$(...)`, backticks, subshells and `sh -c`. `cat docker-compose.yml` is a `cat` command, not a `docker` one. `read(...)` and `write(...)` match paths; relative patterns are relative to the folder. deny beats ask, and ask beats allow. A command no rule matches runs. Approval cards and the audit log name the rule that decided.

Default rules: deny `sudo` and `git push --force`, deny reads and writes under `$VYNODEA_HOME`, ask before `git push` and `rm -rf` (cleaning build output such as `dist` or `node_modules` is allowed), and ask before starting an agent CLI in its own no-approval mode (`claude --dangerously-skip-permissions`, `claude --permission-mode bypassPermissions`, `codex --dangerously-bypass-approvals-and-sandbox`, `codex -s danger-full-access`, `agy --dangerously-skip-permissions`).

Without a sandbox, path rules can only be checked against the command text. A command run by a plain reader such as `cat`, `grep` or `ls` only meets read rules; anything else meets write rules too. The data folder is always off limits. This catches `cat ~/.vynodea/approval.json` but not a determined workaround.

## Checkpoints

Before the first write of each agent session, Vynodea takes a checkpoint. In a git repo it writes a commit of the working tree, untracked files included, and of the index to `refs/vynodea/checkpoints/<id>`, using a temporary index, so your working tree, index and stash are not touched. It does not use `git stash create`, which leaves out untracked files. In other folders it copies each file before its first change.

```bash
vynodea ws checkpoints app
vynodea ws checkpoints app --restore ckpt_1a2b
```

Restoring saves the current state as a new checkpoint first. Agents need approval to restore. The last 20 are kept. Vynodea's own git tools never push from an opened folder.

## Bypass

Bypass is Vynodea's version of `--dangerously-skip-permissions`: no OS sandbox and no approval prompts.

```bash
vynodea ws mode app bypass --for 2h
vynodea ws mode app workspace-write   # back
vynodea start --bypass --for 1h       # every workspace, until the runtime stops
```

Only you can turn it on, from the CLI or the dashboard, with the approval password. MCP clients can't, even with an approval. If the runtime is reachable through Vynodea Remote, you are warned that anyone holding a connected client's token can then run any command on this machine, and asked again.

What still applies: your own deny rules (allow rules don't matter), the built-in deny rules unless you run `vynodea permissions keep-defaults off`, the audit log, checkpoints, and the folder limits of the file tools. Agents can't change any access setting while bypass is on, and get a `BYPASS_USER_ONLY` error naming the command that can. When `--for` runs out, the workspace goes back to its previous mode.

Bypass shows as a red banner on the dashboard, a line in `vynodea`, `bypass: true` in workspace status, and in `runtime_status`, which lists every workspace in bypass and any runtime-wide bypass with their end times. Turning it on, off or letting it expire is logged, and every audit entry made during bypass carries `bypass: true`. Audit entries for on-device workspaces also record the mode in effect.

`vynodea permissions lock-bypass` blocks every way of turning bypass on until `vynodea permissions unlock-bypass`; both need the password. Bypass and `full-access` are refused when Vynodea runs as root or under sudo, unless it is inside a container.

## Tampering

Modes, rules, allowed folders, the bypass lock and the approval settings are signed with a key in the data folder. If they change outside Vynodea, the runtime ignores them: every workspace becomes read-only with bypass locked, approvals fall back to the strict preset, and the dashboard and `vynodea` show a warning. After checking, run `vynodea onboard` (for approval settings) and `vynodea permissions reseal`. A hand edit to `permissions.json` only resets the rules to the defaults until you reseal.

Sandboxed commands can't see the data folder at all. In `full-access` and bypass they run as your user and could read the key, so the signature catches mistakes and simple attempts, not a determined agent with an unsandboxed shell.

## Docker

`vynodea ws open --docker` runs commands in a container with the folder mounted at `/workspace/repo`. On macOS with Colima or Docker Desktop, the folder must be under your home folder.
