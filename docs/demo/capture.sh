#!/usr/bin/env bash
# Rebuilds docs/screenshot.png from demo sessions, so that nothing of your own work is in the picture.
# A second VS Code is started on a throwaway HOME: fake agent processes and the files the extension reads
# (build.js), then its window is captured (capture.js). The window shows for about fifteen seconds.
#   docs/demo/capture.sh [seconds the demo runs before the capture, default 100]
# Requires the `code` command, Node 22.5 or later, perl, curl and jq. Builds the VSIX if there is none.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
PORT=9333
AGE="${1:-100}"
VERSION=$(jq -r .version "$REPO/extension/package.json")
VSIX="$REPO/agent-activity-monitor-$VERSION.vsix"
[ -f "$VSIX" ] || (cd "$REPO/extension" && npm run package >/dev/null)

D=$(cd "$(mktemp -d)" && pwd -P)
cleanup() {
  node "$HERE/build.js" --stop "$D" 2>/dev/null || true
  pkill -f "user-data-dir[= ]$D/ud" 2>/dev/null || true
  sleep 2
  rm -rf "$D"
}
trap cleanup EXIT

mkdir -p "$D/ud/User" "$D/ext"
cat > "$D/ud/User/settings.json" <<'JSON'
{
  "workbench.startupEditor": "none",
  "workbench.colorTheme": "Default Dark Modern",
  "workbench.secondarySideBar.defaultVisibility": "hidden",
  "workbench.tips.enabled": false,
  "workbench.enableExperiments": false,
  "window.commandCenter": false,
  "window.restoreWindows": "none",
  "security.workspace.trust.enabled": false,
  "chat.disableAIFeatures": true,
  "git.enabled": false,
  "telemetry.telemetryLevel": "off",
  "update.mode": "none",
  "extensions.autoUpdate": false,
  "extensions.autoCheckUpdates": false,
  "extensions.ignoreRecommendations": true
}
JSON
code --user-data-dir "$D/ud" --extensions-dir "$D/ext" --install-extension "$VSIX" >/dev/null 2>&1

node "$HERE/build.js" "$D" >/dev/null
echo "demo sessions running; capture in $AGE s"
sleep "$AGE"
HOME="$D" code --user-data-dir "$D/ud" --extensions-dir "$D/ext" --remote-debugging-port=$PORT -n "$D/work/webshop" >/dev/null 2>&1 &
NO_PROXY=127.0.0.1 node "$HERE/capture.js" $PORT "$REPO/docs/screenshot.png"
echo "written: docs/screenshot.png"
