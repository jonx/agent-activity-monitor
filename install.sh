#!/usr/bin/env bash
# Install claude-activity: hooks for Claude Code (and Codex, if present) + the VS Code extension.
# Safe to re-run. Requires jq. Existing hooks in your settings are kept.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
HOOK="$HERE/hooks/log-event.sh"
# Shown by the agent whenever it lists a hook (errors, compaction summary): say what this is and where it comes from.
NOTE="  # Agent Activity Monitor: records this event for the VS Code activity view (github.com/jonx/agent-activity-monitor)"
chmod +x "$HOOK"
command -v jq >/dev/null || { echo "jq is required (brew install jq)"; exit 1; }

EVENTS="PreToolUse PostToolUse PostToolUseFailure PermissionRequest PermissionDenied Notification PreCompact PostCompact SubagentStart SubagentStop SessionStart SessionEnd UserPromptSubmit Stop StopFailure"

# --- Claude Code: ~/.claude/settings.json ---------------------------------
CLAUDE="$HOME/.claude/settings.json"
mkdir -p "$HOME/.claude"
[ -f "$CLAUDE" ] || echo '{}' > "$CLAUDE"
cp "$CLAUDE" "$CLAUDE.bak"
tmp=$(mktemp)
jq --arg hook "$HOOK" --arg events "$EVENTS" --arg note "$NOTE" '
  def entry($ev): {hooks: [{type: "command", command: ($hook + " " + $ev + $note), async: true, timeout: 10}]};
  def has($list; $ev): any($list[]?; .hooks[]?.command | tostring | test("log-event\\.sh " + $ev + "( |$)"));
  reduce ($events | split(" "))[] as $ev (.;
    .hooks[$ev] = (if has((.hooks[$ev] // []); $ev) then .hooks[$ev] else ((.hooks[$ev] // []) + [entry($ev)]) end))
' "$CLAUDE" > "$tmp" && mv "$tmp" "$CLAUDE"
echo "Claude Code hooks: $CLAUDE (backup in $CLAUDE.bak)"

# --- Codex: ~/.codex/hooks.json (same hook protocol) ------------------------
if [ -d "$HOME/.codex" ]; then
  CODEX="$HOME/.codex/hooks.json"
  [ -f "$CODEX" ] || echo '{}' > "$CODEX"
  cp "$CODEX" "$CODEX.bak"
  # Codex has no PostToolUseFailure / PermissionDenied / Notification / StopFailure; it has Interrupt instead.
  # Our entries are rewritten on each run (Codex asks to trust a hook again whenever its definition changes).
  jq --arg hook "$HOOK" --arg events "$EVENTS Interrupt" --arg note "$NOTE" '
    def entry($ev): {hooks: [{type: "command", command: ($hook + " " + $ev + " codex" + $note), async: ($ev != "SessionEnd"),
      timeout: (if $ev == "SessionEnd" or $ev == "Interrupt" then 3 else 10 end)}]};
    def ours: any(.hooks[]?; .command | tostring | test("log-event\\.sh "));
    reduce ($events | split(" ") | map(select(IN("PostToolUseFailure", "PermissionDenied", "Notification", "StopFailure") | not)))[] as $ev (.;
      .hooks[$ev] = ((.hooks[$ev] // []) | map(select(ours | not))) + [entry($ev)])
  ' "$CODEX" > "$tmp" && mv "$tmp" "$CODEX"
  echo "Codex hooks: $CODEX (they stay inactive until you trust them: run /hooks in the Codex TUI)"
fi

# --- VS Code extension (dev install via symlink) ---------------------------
if [ "${1:-}" = "--hooks-only" ]; then echo "Hooks installed. Install the extension from the VSIX on the releases page."; exit 0; fi
EXT_DIR="$HOME/.vscode/extensions"
mkdir -p "$EXT_DIR"
ln -sfn "$HERE/extension" "$EXT_DIR/Jkn.agent-activity-monitor"
echo "VS Code extension linked: $EXT_DIR/Jkn.agent-activity-monitor"
echo "Now run 'Developer: Reload Window' in VS Code (or restart it)."
