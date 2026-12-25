# Agent Activity Monitor

**[Install from the Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=Jkn.agent-activity-monitor)**

See what Claude Code, Codex and Kimi Code are actually running, right now, from
VS Code: every session of every project in one tree, the ones that wait for you
on top, and how much of the Claude and Codex plans is left in the status bar.
Nothing depends on the agent cooperating: the data comes from hooks the harness
fires on its own, from the agents' session files, and from the process table.

<img src="docs/screenshot.png" width="560" alt="Agent Activity Monitor in VS Code: sessions grouped by project, a running command unfolded to its processes, a sub-agent, a session waiting for a permission, one stopped on an error, and the plan quota in the status bar">

The screenshot shows demo sessions.

## What you get

- **Sessions grouped by project**, each under the title the agent gave it, the
  one its own panel shows. Until it has one, the last prompt you sent stands in.
- **Running calls**: shell commands, sub-agents, workflows, with elapsed time.
  A command and its process are one line: unfold it to see what really runs
  under it (`cargo test`, `python`, `sleep`, …), with a hint of the deepest
  program running.
- **Background commands** stay listed until their process actually exits.
- **Other processes** of a `claude` / `codex` process, those no running call
  accounts for, are listed under `Processes`, compacted without paths.
- **Needs you**: a session blocked on a permission prompt or a question turns
  orange and jumps to the top; the status bar says so. Click a session to open
  it: one that lives in another VS Code window is opened there, and that window
  comes forward.
- **Stopped on an error**: a turn that ended on a rate limit, an authentication
  error or a refused request says so, instead of spinning forever.
- **Sub-agents** named by the task they were given, with their own calls nested.
- **Recent calls** per session, with duration, exit code and error tail on
  failure, `bg` and `agent` tags. Click to open the file or copy the command.
- **Turn info**: elapsed time since your last prompt on the row; the number of
  calls, the last call and the last prompt in the tooltip. A `compacting
  context` state.
- **CPU** of the busiest process under each command, so a stuck job is obvious.
- **Status bar**: `Agents: 2 cmd · 1 agent · 1 proc` or `Agents: idle`, counted
  as the tree lists things.
- **Plan quota** in the status bar: `Claude 84% · Fable 72% · Codex 68% left`,
  what is left of every window: the weekly one under the tool's name, a
  per-model one under the model's. Claude Code's own panel shows what is used,
  so 84% left reads 16% there; the tooltip gives both, and the reset times.
- Process actions: pause (SIGSTOP), resume (SIGCONT), kill (SIGTERM), copy the
  command. Sessions can be hidden from the view.

## Getting started

1. Install the extension from the
   [Marketplace](https://marketplace.visualstudio.com/items?itemName=Jkn.agent-activity-monitor)
   or the Extensions view of VS Code (search "Agent Activity Monitor"), or download the
   `.vsix` from the
   [GitHub releases](https://github.com/jonx/agent-activity-monitor/releases)
   and run `Extensions: Install from VSIX...`. The view appears in the activity
   bar.
2. Run **Agent Activity: Install hooks** from the Command Palette. The
   extension offers it once at its first start. It needs `bash` and
   [`jq`](https://jqlang.org) (`brew install jq`, `apt install jq`).
3. Codex only: start the Codex TUI once, run `/hooks` and trust the entries
   named "Agent Activity: …". Codex does not run a hook before that, and its VS
   Code extension never asks.

Kimi Code needs no hooks and no setup: its sessions are read from its own logs.

Sessions started after step 2 report their calls. Without the hooks the
extension still lists live sessions, read from their transcripts, with less
detail: no sub-agents, and no processes attributed to a Codex session.

What **Install hooks** does:

- copies the hook script to `~/.agent-activity/hooks/log-event.sh`, a path that
  stays the same when the extension updates;
- adds one entry per event to `~/.claude/settings.json` and, if Codex is
  installed, to `~/.codex/hooks.json`. Your other hooks are kept, and a backup
  of each file is written next to it (`.bak`);
- changes nothing else. **Agent Activity: Remove hooks** takes the entries and
  the script out again.

## Compatibility

| | Tested with | Notes |
|---|---|---|
| VS Code | 1.151 | the package declares 1.85 as its minimum; older than 1.151 is not tested |
| Claude Code | CLI 2.1.195, VS Code extension 2.1.284, 2.1.289, 2.1.301 and 2.1.352 | all hook events listed under [How it works](#how-it-works); `StopFailure` and `background_tasks` checked against 2.1.301; session titles and plan quota checked against 2.1.352 |
| Codex | 0.155, 0.160 and 0.179, as bundled in the ChatGPT VS Code extension (26.917, 26.930, 26.1007, 26.1215) | hooks must be trusted first; no `PostToolUseFailure`, `PermissionDenied` or `Notification` events, so failed and refused calls are not marked; a failed turn is read from the rollout file; plan quota checked against 0.179 |
| Kimi Code | VS Code extension 0.11.4 | read from its session logs, without hooks; sub-agents, questions and compaction are written from its source and tested on made-up logs only; a click opens its panel, not the session (it has no command for that); the CLI writes the same files but is not tested; its plan quota is not read |

Other versions may work: the hooks only rely on the documented hook input
fields. Codex before 0.154 has no hook trust step and has not been tested.

A changed hook is ignored by Codex until you trust it again. Meanwhile a
recently active Codex session is read from its rollout file: turn state, the
call in progress, finished commands with their exit code. On Codex the hooks
also cover `Interrupt`; `PostToolUseFailure`, `PermissionDenied`,
`Notification` and `StopFailure` do not exist there.

### Platforms

- **macOS**: developed and tested here.
- **Linux**: same code paths (`ps`, bash, jq). npm installs of Claude Code
  (`node …/claude-code/cli.js`) are recognised as agent roots. Not yet tested.
- **Windows**: hooks need Git Bash and `jq` on PATH (Claude Code runs hooks
  through bash when it is installed). The process table comes from PowerShell
  (`Get-CimInstance Win32_Process`); pause/resume are not available. Untested,
  reports welcome. WSL behaves like Linux.

## What it reads, and what leaves your machine

Everything is read on your machine, and one thing is sent out: the request for
your plan quota.

- **Plan quota.** Every five minutes the extension reads the login token Claude
  Code stored (macOS keychain item `Claude Code-credentials`, or
  `~/.claude/.credentials.json`) and sends it to
  `https://api.anthropic.com/api/oauth/usage`, the Anthropic endpoint behind
  Claude Code's own *Account and usage* panel. The answer is your usage
  percentages. For Codex it starts `codex app-server` locally and asks it for
  `account/rateLimits/read`; Codex talks to OpenAI with its own login. The
  token goes to Anthropic only, and is never logged, stored or shown. Set
  `agentActivity.quotaMinutes` to 0 and none of this happens.
- **Read locally**: the event log written by the hooks, the process table
  (`ps`), and the files Claude Code and Codex keep about their sessions (see
  [How it works](#how-it-works)). All read-only.
- **Written locally**, in `~/.agent-activity/` only: the event log
  (`events.jsonl`, with the first 240 characters of each prompt and 600 of each
  shell command), a text mirror of the view (`tree.txt`), and the last quota
  figures (`quota.json`). The hook entries are written to the agents' settings
  when you run **Install hooks**.
- **No telemetry**, no account, no server of ours. The source is in
  [this repository](https://github.com/jonx/agent-activity-monitor): one
  JavaScript file, no dependencies.

## How it works

1. The hook script is registered for PreToolUse, PostToolUse,
   PostToolUseFailure, PermissionRequest, PermissionDenied, Notification,
   PreCompact, PostCompact, SubagentStart/Stop, SessionStart/End,
   UserPromptSubmit, Stop and StopFailure. Each event appends one JSON line to
   `~/.agent-activity/events.jsonl`. Hooks run async, so the agent is not
   slowed down.
2. The extension tails that file and scans `ps` every two seconds for
   descendants of every agent process. Background calls are matched to their
   process by command text, and closed when Claude Code's `Stop` event no
   longer lists them as in flight.
3. It also reads what the agents write about themselves, read-only, to correct
   what a lost or missing hook event got wrong:
   - Claude Code: `~/.claude/sessions/<pid>.json` (the files `claude agents
     --json` reads): session name, `busy` / `waiting` / `idle` and what it
     waits for.
   - Codex: `~/.codex/state_N.sqlite` (thread name, model, tokens, git branch,
     sub-agent nicknames), `session_index.jsonl` (renames) and the tail of each
     thread's rollout file (how its last turn ended, with the error if it
     failed). SQLite is read with VS Code's built-in `node:sqlite`; without it
     these details are simply missing.

   - Kimi Code: `~/.kimi-code/locks/sessions/` (which sessions are open, and in
     which process), and each open session's `state.json` (title, last prompt)
     and `wire.jsonl` (turns, calls and results, approvals, background tasks).
     All of its view comes from there. A record the extension does not know is
     ignored, and a session it cannot read is left out.

   A session that never sent a hook event (started before the hooks were
   installed, Codex hooks not trusted yet) is listed from these files too,
   with its calls read from its transcript (Claude Code,
   `~/.claude/projects/…/<session>.jsonl`) or rollout file (Codex).
4. A text mirror of the view is written to `~/.agent-activity/tree.txt`, so an
   agent (or `tail -f`) can read what you see: see [For agents](#for-agents).
5. The plan quota is read as
   [claude-codex-quota](https://github.com/jonx/claude-codex-quota) does. The
   figures are kept in `~/.agent-activity/quota.json`, which all VS Code
   windows share, so the services are asked once however many windows are
   open. A plan that cannot be read is left out of the status bar, and the
   tooltip says why. Click the item to read both again.

None of the agents' files is a documented format, and neither is Anthropic's
usage endpoint: each read is guarded, and a change there costs detail, not the
view.

Plain JavaScript, no dependencies, no build step.

## For agents

The extension has already read the quota and the state of every session, so an
agent can read two files instead of asking for them again. Both are plain files
in `~/.agent-activity/`, kept current while a VS Code window is open.

**`quota.json`**: what is left of both plans.

```json
{
  "at": 1797654330484,
  "rows": [
    { "tool": "claude", "window": "weekly", "used": 18.0, "left": 82.0, "resetsAt": 1798257600000 },
    { "tool": "claude", "window": "weekly-fable", "used": 32.0, "left": 68.0, "resetsAt": 1798257600000 },
    { "tool": "codex", "window": "weekly", "used": 32.0, "left": 68.0, "resetsAt": 1798153200000 }
  ],
  "errors": []
}
```

- `used` and `left` are percentages of the window. `window` is `weekly`, `5h`,
  or a per-model one such as `weekly-fable`.
- `at` is when the figures were read and `resetsAt` when the window starts
  again, both in milliseconds since 1970.
- A plan that could not be read has no row and one line in `errors`: its quota
  is unknown, not unlimited.
- The file is renewed every `agentActivity.quotaMinutes` (five by default). An
  older `at` means no VS Code window is open, or the quota is turned off.

```sh
jq -r '.rows[] | "\(.tool) \(.window): \(.left)% left"' ~/.agent-activity/quota.json
```

**`tree.txt`**: the view as text, one line per project, session, running call
and process, rewritten whenever the view changes.

Agents do not know these files exist. To tell yours, add a line to your
`CLAUDE.md` or `AGENTS.md`, for example:

```
Plan quota: ~/.agent-activity/quota.json holds what is left of the Claude and
Codex plans (rows[].left, in percent). Read it when you need to know; if "at"
(milliseconds) is more than ten minutes old, the figures are stale.
```

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `agentActivity.quotaMinutes` | 5 | how often the plan quota is read; 0 never reads it and hides it |
| `agentActivity.labelChars` | 42 | label width; a longer sentence is cut at its end, a longer command or path in the middle. Tune to your panel width, 0 disables |
| `agentActivity.pollIntervalMs` | 2000 | process scan interval |
| `agentActivity.recentCount` | 8 | finished calls kept per session |
| `agentActivity.staleMinutes` | 15 | hide sessions with no live process after this |
| `agentActivity.logPath` | `~/.agent-activity/events.jsonl` | event log location |

## Colors

Theme colors, pastel by default, overridable in `workbench.colorCustomizations`:
`agentActivity.working`, `agentActivity.attention`, `agentActivity.error`,
`agentActivity.denied`, `agentActivity.idle`, `agentActivity.background`.

A live session's icon takes the color of its agent, `agentActivity.claude`
(orange), `agentActivity.codex` (green) or `agentActivity.kimi` (pink); its shape gives the state. The idle
and compacting icons are image files and keep their default agent colors.

## Limits

- Sub-agents are API calls, not processes: they only show up through hooks.
- Cloud jobs (scheduled routines, cloud reviews) leave no local trace.
- The log stores the first 240 characters of each prompt and 600 of each shell
  command. It rotates above 5 MB (`AGENT_ACTIVITY_MAX_BYTES` in the hook's
  environment changes that; `AGENT_ACTIVITY_DIR` moves the log); one previous file, `events.jsonl.1`, is kept.
  Clear it with *Agent Activity: Clear event log* if it should not stick
  around.

## From source

```sh
git clone https://github.com/jonx/agent-activity-monitor ~/agent-activity-monitor
~/agent-activity-monitor/install.sh              # hooks from the clone + the extension as a symlink
~/agent-activity-monitor/install.sh --hooks-only # hooks only
```

`install.sh` registers the same hooks as the extension does, pointing to the
clone, and needs `jq`. Without `--hooks-only` it also symlinks the extension
into `~/.vscode/extensions`, which is handy while hacking on it. Do not combine
the symlink and an installed VSIX: remove the symlink first. To build the VSIX:

```sh
cd extension && npm run package     # writes ../agent-activity-monitor-<version>.vsix
code --install-extension ../agent-activity-monitor-*.vsix
```

`extension/README.md`, `CHANGELOG.md`, `LICENSE` and `hooks/log-event.sh` are
symlinks to the files at the root, so the package carries them; relative links
point to GitHub.

The hook commands are short (`~/…/log-event.sh <event>`), because Claude Code
prints them in its compaction summary and in hook errors. In Codex each hook is
named `Agent Activity: <event>`.

### Tests

`test/scenarios.sh` drives the real hook script and the extension's text dump
through scenarios shaped like Claude Code and Codex hook inputs, in a throwaway
HOME. Set `DUMP_NODE` to run the extension under VS Code's own runtime.

### Command line

```sh
node extension/extension.js --dump            # print the tree as text
node extension/extension.js --dump --status   # print the status bar line
node extension/extension.js --quota           # print the plan quota, as quota.py does
node extension/extension.js --install-hooks   # what "Agent Activity: Install hooks" does
node extension/extension.js --remove-hooks
tail -f ~/.agent-activity/events.jsonl | jq -r '"\(.ts) \(.event) \(.tool // "") \(.summary)"'
```

### Screenshot

`docs/demo/capture.sh` rebuilds `docs/screenshot.png`: it starts a second VS
Code on a throwaway HOME filled with demo sessions and fake agent processes,
and captures its window. Nothing of your own sessions is in the picture.

## Not affiliated

An independent project, not affiliated with or endorsed by Anthropic, OpenAI
or Moonshot AI.
Claude, Codex and Kimi are trademarks of their owners.

## License

[MIT](LICENSE)
