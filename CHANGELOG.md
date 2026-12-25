# Changelog

## 0.4.0 - 2026-12-25

- Kimi Code sessions, next to those of Claude Code and Codex: running commands
  with their processes, background tasks, sub-agents, approvals and questions,
  recent calls with their exit code. No hooks to install: it is read from Kimi
  Code's own session files (`~/.kimi-code`), read-only. If their format changes,
  what is not understood is ignored and the other agents are not affected. Its
  plan quota is not read.
- Status bar: `Agents: ...` is now the last item on the left, after the plan
  quota and VS Code's errors and warnings. Its text changes length all the
  time, and it moved the quota each time.
- README: "For agents", how an agent can read the plan quota and the view from
  `~/.agent-activity/`.

## 0.3.4 - 2026-12-19

- The extension's page on the Marketplace: the description is shorter (it was
  cut at 300 characters, in the middle of a parenthesis), and the end of the
  README is back (a `<event>` outside code hid everything after it). No change
  in behaviour.

## 0.3.3 - 2026-12-19

- The hooks are installed from the extension: **Agent Activity: Install hooks**
  copies the hook script to `~/.agent-activity/hooks/log-event.sh` and
  registers it in `~/.claude/settings.json` and, if Codex is installed,
  `~/.codex/hooks.json`. Other hooks are kept and a `.bak` is written.
  **Agent Activity: Remove hooks** undoes it. The extension offers the install
  once, at its first start, when no hook of ours is registered. A VSIX install
  no longer needs a clone of the repository; `install.sh` still works.
- Plan quota of Claude Code and Codex in the status bar: `Claude 84% · Fable
  72% · Codex 68% left`, what is left of every window. The tooltip gives what
  is used too, and the reset times. Read every five minutes with the method of
  [claude-codex-quota](https://github.com/jonx/claude-codex-quota): Claude
  Code's stored login token is sent to Anthropic's usage endpoint, and `codex
  app-server` is asked for its rate limits. Shared between VS Code windows
  through `~/.agent-activity/quota.json`. `agentActivity.quotaMinutes` sets the
  interval, 0 turns it off. `node extension.js --quota` prints the same rows.
- A Claude Code session is listed under the title Claude Code generated for
  it, as Codex threads already were, instead of the last prompt: a "continue"
  no longer renames it. The last prompt is in the tooltip, and still stands in
  until there is a title.
- Clicking a session that lives in another VS Code window opens it there and
  brings that window forward, instead of opening it in the current window.
- A running command and its process are one line. The command unfolds to its
  process tree and carries the pause and kill actions. `Processes` only lists
  what no running call accounts for.
- Fixed: a sub-agent was counted twice ("2 running" for one line), once as the
  Agent call and once as the sub-agent. The session, its project and the status
  bar now count what the tree lists. The status bar leaves out what is zero.
- Shorter rows: `2 running · 2m34` instead of `2 running · turn 2m34 · 12
  calls`, `idle · 13m38 ago` without the tool name, no "this workspace" on the
  project. What left the row is in the tooltip.
- A long sentence (title, description) is cut at its end. Commands and paths
  are still cut in the middle.
- Codex sessions stay visible when their hooks do not run (not trusted yet, or
  trusted before `install.sh` changed them: Codex then ignores them without
  saying so). Recently active threads are read from their rollout file: turn
  state, the call in progress (named by its shell command for code-mode
  cells), finished commands with their exit code, and a failed turn's error.
  Their processes stay under "Other agent processes": a thread has none of its
  own. Approving the hooks with `/hooks` brings back live calls and processes.
- Same for Claude Code: a live session with no hook events (started before
  the hooks were installed, or hooks turned off) is read from its transcript.
  It shows its open calls, its last finished ones (failures included) and its
  last prompt, and keeps its process tree, since its pid is known.
- The scenario tests live in `test/scenarios.sh`.
- Shorter hook commands: `~/agent-activity-monitor/hooks/log-event.sh PreCompact`
  instead of the full path and a long comment. Claude Code prints this command
  for each hook in its compaction summary and in hook errors. `install.sh` now
  rewrites its Claude Code entries too, so an older form is replaced.
- Codex hooks are named ("Agent Activity: PreToolUse") through `statusMessage`,
  so they no longer appear as "Hook 1, 2, 3" when Codex asks to trust them.
  After running `install.sh`, Codex asks to trust the 12 hooks once more.

## 0.3.1 - 2026-10-16

- Fixed: Codex calls that never end in the view. Codex sends no PostToolUse
  for a call that fails (an MCP tool returning an error, a command exiting
  non-zero) or for a shell command still running when the tool returns.
  - A call whose end is in the rollout file (MCP, patch, web search; commands
    in paginated threads) is closed with its result; sub-agents' rollouts are
    read too.
  - A foreground shell call is closed ("no result") once no process started
    with it is left under Codex.
- Fixed: async hooks can land out of order; a PostToolUse logged before its
  PreToolUse no longer leaves the call running forever (Claude Code and Codex).
- Fixed: a sub-agent's open calls are dropped when it stops, and calls of a
  sub-agent the view does not know are shown instead of only counted.

## 0.3.0 - 2026-10-16

- A turn that ends on an error no longer spins forever: Claude Code's
  `StopFailure` hook is registered, and a failed Codex turn is read from its
  rollout file (Codex has no such hook). The session shows `stopped: <error>`.
- The agents' own state corrects lost hook events: Claude Code's
  `~/.claude/sessions/<pid>.json` (`busy` / `waiting` / `idle`, `waitingFor`)
  and the last turn of each Codex rollout. A turn the agent reports as over
  is closed; a session the agent reports as waiting shows "needs you".
- Claude Code: `PermissionRequest` is registered. A prompt is answered when the
  agent that asked moves on; calls from other sub-agents no longer clear it.
- Background calls are closed when Claude Code's `Stop` no longer lists them in
  `background_tasks`, instead of only when their process disappears.
- Sessions with no hook events (started before the hooks were installed, Codex
  hooks not trusted) are listed from the agents' own files.
- Codex: thread name, model, tokens and git branch from `state_N.sqlite`;
  sub-agents named by their nickname ("Laplace (explorer)").
- Fixed: the effort showed as `[object Object]` in the tooltip.
- Lighter refresh: one scan at a time, hook bursts coalesced, session files
  re-read only when they change, `session_index.jsonl` read incrementally.
  The hook drops empty fields from each log line.
- Codex: `PermissionRequest` and `Interrupt` hooks are registered. A session
  waiting for your approval shows as "needs you"; an interrupted turn goes
  back to idle.
- Codex sessions are titled with their thread name (from
  `~/.codex/session_index.jsonl`); the last prompt moves to the tooltip.
- `install.sh` rewrites its Codex hook entries on every run instead of keeping
  old ones, and registers them as `async`. Codex asks to trust them again after
  such a change.
- README: Codex hooks stay inactive until trusted with `/hooks` in the Codex
  TUI; the VS Code extension never asks.
- Agent colors: a live session's icon is orange for Claude Code and green for
  Codex (`agentActivity.claude`, `agentActivity.codex`); the icon's shape still
  gives the state. The "codex ·" text prefix is gone.
- Less text in the tree: Claude Code session names lose the project prefix
  ("session 21" instead of "aros-apple-silicon-21"), commands without a
  description are shown compacted (no leading `var=path;`, no directories), and
  a session with nothing under it has no arrow and no "nothing running" line.
- The "Recent" group of a session is folded by default.
- Tested versions are listed in the README.

## 0.2.1 - 2026-09-17

- Labels are cut in the middle to a configurable width (`agentActivity.labelChars`).
- Zzz icon for idle sessions, animated icon while the context is compacted.
- Sub-agents keep their task name across resumes; background sub-agents are
  paired with their task, and each background call claims one process.
- Stable node ids: expand/collapse survives refreshes.
- Hook commands say what they are and where they come from; Claude Code no
  longer lists the compaction hooks in its summary.

## 0.2.0 - 2026-09-16

- "Needs you" state for sessions blocked on a permission prompt or a question.
- Sub-agents named by their task, CPU of the busiest process, exit codes,
  turn duration and call count.
- Pastel theme colors, click actions on sessions and calls.

## 0.1.3 - 2026-09-16

- Windows process scan through PowerShell.
- npm and `.exe` installs of Claude Code are recognised as agent processes.

## 0.1.2 - 2026-09-16

- Neutral names: `AGENT_ACTIVITY_*` environment variables, `~/.agent-activity`
  log directory, `agent_pid` field, "Agent Activity" commands.

## 0.1.1 - 2026-09-16

- The event log rotates above 5 MB.
- Settings and commands renamed to `agentActivity.*`.

## 0.1.0 - 2026-09-16

- First release: hooks for Claude Code and Codex, VS Code tree of sessions
  grouped by project, running and recent calls, background commands tracked
  until their process exits, process tree with pause/resume/kill, text dump.
