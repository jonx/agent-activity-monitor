#!/usr/bin/env bash
# Install Agent Activity Monitor: hooks for Claude Code (and Codex, if present) + the VS Code extension.
# Safe to re-run. Requires jq. Other hooks in your settings are kept; ours are rewritten.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
HOOK="$HERE/hooks/log-event.sh"
chmod +x "$HOOK"
# The command is what Claude Code prints for a hook (compaction summary, errors): keep it short, ~ for $HOME.
# Both agents run it through a shell, which expands the ~.
case "$HOOK" in "$HOME"/*) CMD="~${HOOK#"$HOME"}" ;; *) CMD="$HOOK" ;; esac
command -v jq >/dev/null || { echo "jq is required (brew install jq)"; exit 1; }

EVENTS="PreToolUse PostToolUse PostToolUseFailure PermissionRequest PermissionDenied Notification PreCompact PostCompact SubagentStart SubagentStop SessionStart SessionEnd UserPromptSubmit Stop StopFailure"

# --- Claude Code: ~/.claude/settings.json ---------------------------------
CLAUDE="$HOME/.claude/settings.json"
mkdir -p "$HOME/.claude"
[ -f "$CLAUDE" ] || echo '{}' > "$CLAUDE"
cp "$CLAUDE" "$CLAUDE.bak"
tmp=$(mktemp)
# Our entries are rewritten on each run, so an older command form is replaced.
jq --arg cmd "$CMD" --arg events "$EVENTS" '
  def entry($ev): {hooks: [{type: "command", command: ($cmd + " " + $ev), async: true, timeout: 10}]};
  def ours: any(.hooks[]?; .command | tostring | test("log-event\\.sh "));
  reduce ($events | split(" "))[] as $ev (.;
    .hooks[$ev] = ((.hooks[$ev] // []) | map(select(ours | not))) + [entry($ev)])
' "$CLAUDE" > "$tmp" && mv "$tmp" "$CLAUDE"
echo "Claude Code hooks: $CLAUDE (backup in $CLAUDE.bak)"

# --- Codex: ~/.codex/hooks.json (same hook protocol) ------------------------
if [ -d "$HOME/.codex" ]; then
  CODEX="$HOME/.codex/hooks.json"
  [ -f "$CODEX" ] || echo '{}' > "$CODEX"
  cp "$CODEX" "$CODEX.bak"
  # Codex has no PostToolUseFailure / PermissionDenied / Notification / StopFailure; it has Interrupt instead.
  # Our entries are rewritten on each run (Codex asks to trust a hook again whenever its definition changes).
  # statusMessage is the name Codex shows for a hook when it asks you to trust it, and in /hooks.
  jq --arg cmd "$CMD" --arg events "$EVENTS Interrupt" '
    def entry($ev): {hooks: [{type: "command", command: ($cmd + " " + $ev + " codex"), statusMessage: ("Agent Activity: " + $ev),
      async: ($ev != "SessionEnd"), timeout: (if $ev == "SessionEnd" or $ev == "Interrupt" then 3 else 10 end)}]};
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
