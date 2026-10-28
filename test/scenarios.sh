#!/usr/bin/env bash
# Scenario tests: a throwaway HOME, the real hook script, payloads shaped like the hook inputs of
# Claude Code 2.1.301 and Codex 0.160, fake claude/codex processes, and the tree as `--dump` prints it.
#   test/scenarios.sh              run with node from PATH
#   DUMP_NODE=<binary> test/scenarios.sh   run the extension with another runtime, e.g. VS Code's:
#   DUMP_NODE="/Applications/Visual Studio Code.app/Contents/MacOS/Code" (ELECTRON_RUN_AS_NODE is set for you)
# Requires jq, and node:sqlite (Node 22.5+) for the Codex database scenarios.
set -u
REPO="$(cd "$(dirname "$0")/.." && pwd)"
T=$(mktemp -d); export HOME=$T
LOGDIR=$T/.agent-activity
mkdir -p $T/.claude/sessions $T/.codex/sessions/2026/10/16 $T/bin
hook() { AGENT_ACTIVITY_DIR=$LOGDIR "$REPO/hooks/log-event.sh" "$@"; }
c() { echo "$2" | hook "$1"; }            # Claude Code event
x() { echo "$2" | hook "$1" codex; }      # Codex event
dump() { ELECTRON_RUN_AS_NODE=1 "${DUMP_NODE:-node}" "$REPO/extension/extension.js" --dump; }
group() { dump | awk -v g="$1" 'index($0, g "  ") == 1 { f = 1; print; next } /^[^ ]/ { f = 0 } f'; } # one project's lines
nowms() { node -e 'console.log(Date.now())'; }
pass=0; fail=0
check() { if grep -qF -- "$2" <<<"$OUT"; then pass=$((pass+1)); echo "ok   $1"; else fail=$((fail+1)); echo "FAIL $1: expected [$2]"; echo "$OUT" | sed 's/^/     /'; fi; }
checknot() { if grep -qF -- "$2" <<<"$OUT"; then fail=$((fail+1)); echo "FAIL $1: unexpected [$2]"; echo "$OUT" | sed 's/^/     /'; else pass=$((pass+1)); echo "ok   $1"; fi; }
PIDS=()
trap 'kill "${PIDS[@]}" 2>/dev/null; rm -rf "$T"' EXIT

# --- 1. effort object is logged as its level; empty fields are dropped
c UserPromptSubmit '{"hook_event_name":"UserPromptSubmit","session_id":"s-eff","cwd":"/p/eff","prompt":"effort test","effort":{"level":"high"},"permission_mode":"default"}'
OUT=$(jq -r 'select(.session=="s-eff") | .effort' $LOGDIR/events.jsonl); check "effort level logged" "high"
OUT=$(jq -c 'select(.session=="s-eff")' $LOGDIR/events.jsonl); checknot "null fields dropped" '"tool":null'

# --- 2. StopFailure ends the turn and shows the error
c UserPromptSubmit '{"hook_event_name":"UserPromptSubmit","session_id":"s-fail","cwd":"/p/fail","prompt":"will hit rate limit"}'
c PreToolUse '{"hook_event_name":"PreToolUse","session_id":"s-fail","cwd":"/p/fail","tool_name":"Bash","tool_use_id":"tu1","tool_input":{"command":"make","description":"Build it"}}'
c StopFailure '{"hook_event_name":"StopFailure","session_id":"s-fail","cwd":"/p/fail","error":"rate_limit","error_details":"429 Too Many Requests","last_assistant_message":"..."}'
OUT=$(group fail); check "StopFailure state" "stopped: rate_limit: 429 Too Many Requests"; checknot "StopFailure clears running call" "Build it"

# --- 3. Claude says idle after our last event: the stuck turn is closed
c UserPromptSubmit '{"hook_event_name":"UserPromptSubmit","session_id":"s-stuck","cwd":"/p/stuck","prompt":"stuck turn"}'
c PreToolUse '{"hook_event_name":"PreToolUse","session_id":"s-stuck","cwd":"/p/stuck","tool_name":"Bash","tool_use_id":"tu2","tool_input":{"command":"sleep 1","description":"Lost call"}}'
OUT=$(group stuck); check "stuck before reconcile" "Lost call"
later=$(( $(nowms) + 5000 ))
echo "{\"pid\":999991,\"sessionId\":\"s-stuck\",\"cwd\":\"/p/stuck\",\"name\":\"stuck-1\",\"status\":\"idle\",\"statusUpdatedAt\":$later,\"updatedAt\":$later}" > $T/.claude/sessions/999991.json
OUT=$(group stuck); check "idle status closes turn" "[idle"; checknot "idle status drops call" "Lost call"

# --- 4. status waiting / waitingFor -> needs you; then busy clears it
c UserPromptSubmit '{"hook_event_name":"UserPromptSubmit","session_id":"s-wait","cwd":"/p/wait","prompt":"waits"}'
echo "{\"pid\":999992,\"sessionId\":\"s-wait\",\"cwd\":\"/p/wait\",\"status\":\"waiting\",\"waitingFor\":\"permission prompt\",\"statusUpdatedAt\":$later}" > $T/.claude/sessions/999992.json
OUT=$(group wait); check "waiting status" "needs you: permission prompt"
echo "{\"pid\":999992,\"sessionId\":\"s-wait\",\"cwd\":\"/p/wait\",\"status\":\"busy\",\"statusUpdatedAt\":$((later+1000))}" > $T/.claude/sessions/999992.json
touch -m -t 203001010000 $T/.claude/sessions/999992.json
OUT=$(group wait); checknot "busy clears status attention" "needs you"

# --- 5. PermissionRequest from a sub-agent: other agents' calls do not clear it; the asking agent's next call does
c UserPromptSubmit '{"hook_event_name":"UserPromptSubmit","session_id":"s-perm","cwd":"/p/perm","prompt":"perm"}'
c PreToolUse '{"hook_event_name":"PreToolUse","session_id":"s-perm","cwd":"/p/perm","agent_id":"a1","agent_type":"Explore","tool_name":"Bash","tool_use_id":"tp1","tool_input":{"command":"rm -rf build","description":"Clean build"}}'
c PermissionRequest '{"hook_event_name":"PermissionRequest","session_id":"s-perm","cwd":"/p/perm","agent_id":"a1","agent_type":"Explore","tool_name":"Bash","tool_input":{"command":"rm -rf build","description":"Clean build"}}'
c Notification '{"hook_event_name":"Notification","session_id":"s-perm","cwd":"/p/perm","notification_type":"permission_prompt","message":"Claude needs your permission to use Bash"}'
c PreToolUse '{"hook_event_name":"PreToolUse","session_id":"s-perm","cwd":"/p/perm","agent_id":"a2","agent_type":"Explore","tool_name":"Read","tool_use_id":"tp2","tool_input":{"file_path":"/p/perm/x"}}'
c PostToolUse '{"hook_event_name":"PostToolUse","session_id":"s-perm","cwd":"/p/perm","agent_id":"a2","agent_type":"Explore","tool_name":"Read","tool_use_id":"tp2","tool_input":{"file_path":"/p/perm/x"},"tool_response":{}}'
OUT=$(group perm); check "permission kept across other agent" "needs you: permission: Clean build"
c PostToolUse '{"hook_event_name":"PostToolUse","session_id":"s-perm","cwd":"/p/perm","agent_id":"a1","agent_type":"Explore","tool_name":"Bash","tool_use_id":"tp1","tool_input":{"command":"rm -rf build","description":"Clean build"},"tool_response":{}}'
OUT=$(group perm); checknot "asking agent's call answers it" "needs you"

# --- 6. Stop background_tasks closes finished background calls, even while a process with that command lives on
c UserPromptSubmit '{"hook_event_name":"UserPromptSubmit","session_id":"s-bg","cwd":"/p/bg","prompt":"bg"}'
for n in A B; do
  (exec -a sleepy-$n sleep 300) & PIDS+=($!)
  c PreToolUse "{\"hook_event_name\":\"PreToolUse\",\"session_id\":\"s-bg\",\"cwd\":\"/p/bg\",\"tool_name\":\"Bash\",\"tool_use_id\":\"b$n\",\"tool_input\":{\"command\":\"sleepy-$n 300\",\"description\":\"Job $n\",\"run_in_background\":true}}"
  c PostToolUse "{\"hook_event_name\":\"PostToolUse\",\"session_id\":\"s-bg\",\"cwd\":\"/p/bg\",\"tool_name\":\"Bash\",\"tool_use_id\":\"b$n\",\"tool_input\":{\"command\":\"sleepy-$n 300\",\"description\":\"Job $n\",\"run_in_background\":true},\"tool_response\":{}}"
done
sleep 5  # past the 4 s grace given to a new background process
OUT=$(group bg | sed '/Recent/,$d'); check "both jobs running before Stop" "Job B  [Bash bg pid"
c Stop '{"hook_event_name":"Stop","session_id":"s-bg","cwd":"/p/bg","stop_hook_active":false,"background_tasks":[{"id":"bk1","type":"shell","status":"running","description":"Job A","command":"sleepy-A 300"}],"session_crons":[]}'
OUT=$(jq -c 'select(.session=="s-bg" and .event=="Stop") | .background_tasks' $LOGDIR/events.jsonl); check "background_tasks logged" '"description":"Job A"'
OUT=$(group bg | sed '/Recent/,$d'); check "listed task stays running" "Job A  [Bash bg pid"; checknot "unlisted task no longer running" "Job B  [Bash bg pid"
OUT=$(group bg | sed -n '/Recent/,$p'); check "Job B is in Recent" "Job B"

# --- 7. a live Claude session with no hook events is adopted
ln -sf /bin/sleep $T/bin/claude; ln -sf /bin/sleep $T/bin/codex
$T/bin/claude 300 & CPID=$!; PIDS+=($CPID)
echo "{\"pid\":$CPID,\"sessionId\":\"s-nohook\",\"cwd\":\"/p/nohook\",\"name\":\"nohook-7f\",\"status\":\"busy\",\"statusUpdatedAt\":$(nowms),\"startedAt\":$(nowms)}" > $T/.claude/sessions/$CPID.json
OUT=$(group nohook); check "adopted Claude session" "session 7f  [thinking"
OUT=$(dump | sed -n '/^Other agent/,$p'); checknot "adopted session is not an orphan" "pid $CPID "

# --- 8. Codex: failed turn read from the rollout, no Stop hook; name and model from state_5.sqlite
R=$T/.codex/sessions/2026/10/16/rollout-x-th1.jsonl
R2=$T/.codex/sessions/2026/10/16/rollout-y-th2.jsonl
x SessionStart "{\"hook_event_name\":\"SessionStart\",\"session_id\":\"th1\",\"cwd\":\"/p/codex\",\"transcript_path\":\"$R\",\"model\":\"gpt-6-astra\",\"source\":\"startup\"}"
x UserPromptSubmit "{\"hook_event_name\":\"UserPromptSubmit\",\"session_id\":\"th1\",\"turn_id\":\"tA\",\"cwd\":\"/p/codex\",\"transcript_path\":\"$R\",\"prompt\":\"codex prompt\",\"model\":\"gpt-6-astra\",\"permission_mode\":\"default\"}"
x PreToolUse '{"hook_event_name":"PreToolUse","session_id":"th1","turn_id":"tA","cwd":"/p/codex","tool_name":"Bash","tool_use_id":"cx1","tool_input":{"command":"cargo build"}}'
ts=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
{ echo "{\"timestamp\":\"$ts\",\"type\":\"session_meta\",\"payload\":{\"id\":\"th1\"}}"
  echo "{\"timestamp\":\"$ts\",\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\",\"turn_id\":\"tA\"}}"; } > $R
OUT=$(group codex); check "Codex turn in progress" "cargo build"
echo "{\"timestamp\":\"$ts\",\"type\":\"event_msg\",\"payload\":{\"type\":\"task_complete\",\"turn_id\":\"tA\",\"last_agent_message\":null,\"error\":{\"message\":\"You have hit your usage limit.\",\"codex_error_info\":\"usageLimitExceeded\"}}}" >> $R
node -e '
const {DatabaseSync}=require("node:sqlite"); const db=new DatabaseSync(process.argv[1]);
db.exec(`create table threads (id text primary key, rollout_path text, created_at integer, updated_at integer, source text, model_provider text, cwd text, title text, sandbox_policy text, approval_mode text, tokens_used integer default 0, has_user_event integer default 0, archived integer default 0, archived_at integer, git_sha text, git_branch text, git_origin_url text, cli_version text default "", first_user_message text default "", agent_nickname text, agent_role text, memory_mode text default "enabled", model text, reasoning_effort text, agent_path text, created_at_ms integer, updated_at_ms integer, name text)`);
const ins=db.prepare("insert into threads (id, rollout_path, source, cwd, title, first_user_message, model, tokens_used, git_branch, agent_nickname, agent_role, reasoning_effort, updated_at_ms, name, archived) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)");
const now=Date.now();
ins.run("th1", process.argv[2], "vscode", "/p/codex", "Fix the build", "codex prompt", "gpt-6-astra", 123456, "main", null, null, "medium", now, null);
ins.run("child1", "", JSON.stringify({subagent:{thread_spawn:{parent_thread_id:"th1"}}}), "/p/codex", "", "", "gpt-6-astra", 0, "main", "Laplace", "explorer", "low", now, null);
ins.run("th2", process.argv[3], "vscode", "/p/codex2", "Untrusted hooks thread", "hello", "gpt-6-astra", 42, "dev", null, null, "high", now, "Renamed thread");
' $T/.codex/state_5.sqlite "$R" "$R2"
x SubagentStart '{"hook_event_name":"SubagentStart","session_id":"th1","turn_id":"tA","cwd":"/p/codex","agent_id":"child1","agent_type":"explorer","model":"gpt-6-astra","permission_mode":"default","transcript_path":"/x"}'
OUT=$(group codex); check "Codex failed turn from rollout" "stopped: usageLimitExceeded: You have hit your usage limit."; checknot "Codex failed turn clears call" "cargo build"
check "Codex name from state DB" "Fix the build"

# --- 9. Codex sub-agent named by its nickname (a fresh turn so the session is busy again)
x UserPromptSubmit "{\"hook_event_name\":\"UserPromptSubmit\",\"session_id\":\"th1\",\"turn_id\":\"tB\",\"cwd\":\"/p/codex\",\"transcript_path\":\"$R\",\"prompt\":\"again\"}"
x SubagentStart '{"hook_event_name":"SubagentStart","session_id":"th1","turn_id":"tB","cwd":"/p/codex","agent_id":"child1","agent_type":"explorer","model":"gpt-6-astra","permission_mode":"default","transcript_path":"/x"}'
OUT=$(group codex); check "Codex sub-agent nickname" "Laplace (explorer)"; checknot "new turn clears old failure" "stopped:"

# --- 10. Codex thread with no hook events (hooks not trusted): read from its rollout alone
$T/bin/codex 300 & XPID=$!; PIDS+=($XPID)
echo "{\"timestamp\":\"$ts\",\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\",\"turn_id\":\"tZ\"}}" > $R2
OUT=$(group codex2); check "adopted Codex thread" "Renamed thread  [thinking"
echo "{\"timestamp\":\"$ts\",\"type\":\"response_item\",\"payload\":{\"type\":\"custom_tool_call\",\"name\":\"exec\",\"call_id\":\"call_c1\",\"input\":\"text(await tools.exec_command({cmd:\\\"cargo test --workspace\\\",\\\"workdir\\\":\\\"/p\\\"}))\"}}" >> $R2
OUT=$(group codex2); check "rollout-only: running cell named by its command" "cargo test --workspace  [Bash"
{ echo "{\"timestamp\":\"$ts\",\"type\":\"response_item\",\"payload\":{\"type\":\"custom_tool_call_output\",\"call_id\":\"call_c1\",\"output\":[{\"type\":\"input_text\",\"text\":\"done\"}]}}"
  echo "{\"timestamp\":\"$ts\",\"type\":\"event_msg\",\"payload\":{\"type\":\"item_completed\",\"turn_id\":\"tZ\",\"started_at_ms\":1,\"completed_at_ms\":2,\"item\":{\"type\":\"CommandExecution\",\"id\":\"exec-c1\",\"command\":[\"/bin/zsh\",\"-lc\",\"cargo test --workspace\"],\"status\":\"failed\",\"exit_code\":\"101\",\"stderr\":\"test failed\"}}}"
  echo "{\"timestamp\":\"$ts\",\"type\":\"event_msg\",\"payload\":{\"type\":\"task_complete\",\"turn_id\":\"tZ\"}}"; } >> $R2
OUT=$(group codex2); check "rollout-only: finished thread listed idle" "Renamed thread  [idle"; check "rollout-only: command in Recent with exit code" "exit 101 · Bash"
checknot "rollout-only: finished cell not running" "cargo test --workspace  [Bash 0"

# --- 11. async hooks out of order: a PostToolUse logged before its PreToolUse opens nothing
c UserPromptSubmit '{"hook_event_name":"UserPromptSubmit","session_id":"s-ooo","cwd":"/p/ooo","prompt":"ooo"}'
c PostToolUse '{"hook_event_name":"PostToolUse","session_id":"s-ooo","cwd":"/p/ooo","tool_name":"Read","tool_use_id":"o1","tool_input":{"file_path":"/p/ooo/late.txt"},"tool_response":{}}'
c PreToolUse '{"hook_event_name":"PreToolUse","session_id":"s-ooo","cwd":"/p/ooo","tool_name":"Read","tool_use_id":"o1","tool_input":{"file_path":"/p/ooo/late.txt"}}'
OUT=$(group ooo | sed '/Recent/,$d'); checknot "late PreToolUse opens no call" "late.txt"

# --- 12. Codex: an MCP call that returned isError (no PostToolUse) is closed from the rollout, marked failed
R3=$T/.codex/sessions/2026/10/16/rollout-z-th3.jsonl
x UserPromptSubmit "{\"hook_event_name\":\"UserPromptSubmit\",\"session_id\":\"th3\",\"turn_id\":\"tC\",\"cwd\":\"/p/codex3\",\"transcript_path\":\"$R3\",\"prompt\":\"mcp\"}"
x PreToolUse '{"hook_event_name":"PreToolUse","session_id":"th3","turn_id":"tC","cwd":"/p/codex3","tool_name":"mcp__board__board_claim","tool_use_id":"exec-mcp1","tool_input":{"paths":["a"]}}'
{ echo "{\"timestamp\":\"$ts\",\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\",\"turn_id\":\"tC\"}}"
  echo "{\"timestamp\":\"$ts\",\"type\":\"event_msg\",\"payload\":{\"type\":\"mcp_tool_call_end\",\"call_id\":\"exec-mcp1\",\"result\":{\"Ok\":{\"isError\":true,\"content\":[{\"type\":\"text\",\"text\":\"conflict: already claimed\"}]}}}}"; } > $R3
OUT=$(group codex3); check "MCP error closed from rollout" "failed · mcp__board__board_claim"; checknot "MCP error not running" "  [mcp__board__board_claim "

# --- 13. Codex: a shell call with no process left is closed after 10 s; one whose process lives stays.
# A fake app-server (a bash script named codex) fires the hooks itself, so it is their agent root, then keeps
# a "python3" child alive that starts after the calls.
mkdir -p $T/bin2
cat > $T/bin2/codex <<'SH'
#!/bin/bash
for f in "$@"; do "$HOOK_SCRIPT" PreToolUse codex < "$f"; done
sleep 1
(exec -a python3 sleep 300) &
sleep 300
SH
chmod +x $T/bin2/codex
echo '{"hook_event_name":"UserPromptSubmit","session_id":"th5","turn_id":"tE","cwd":"/p/codex5","prompt":"shell"}' | hook UserPromptSubmit codex
echo '{"hook_event_name":"PreToolUse","session_id":"th5","turn_id":"tE","cwd":"/p/codex5","tool_name":"Bash","tool_use_id":"exec-gone","tool_input":{"command":"false && echo never"}}' > $T/e1.json
echo '{"hook_event_name":"PreToolUse","session_id":"th5","turn_id":"tE","cwd":"/p/codex5","tool_name":"Bash","tool_use_id":"exec-live","tool_input":{"command":"python3 - <<PY\nprint(1)\nPY"}}' > $T/e2.json
AGENT_ACTIVITY_DIR=$LOGDIR HOOK_SCRIPT="$REPO/hooks/log-event.sh" $T/bin2/codex $T/e1.json $T/e2.json & FAKE=$!; PIDS+=($FAKE)
sleep 12
OUT=$(jq -r 'select(.session=="th5" and .event=="PreToolUse") | .agent_pid' $LOGDIR/events.jsonl | sort -u); check "hooks rooted at the fake codex" "$FAKE"
OUT=$(group codex5); check "gone shell call closed" "no result · Bash"; check "live shell call kept" "python3 - <<PY print(1) PY  [Bash"
pkill -P $FAKE 2>/dev/null

# --- 14. SubagentStop drops the sub-agent's open calls
x UserPromptSubmit "{\"hook_event_name\":\"UserPromptSubmit\",\"session_id\":\"th4\",\"turn_id\":\"tD\",\"cwd\":\"/p/codex4\",\"prompt\":\"sub\"}"
x SubagentStart '{"hook_event_name":"SubagentStart","session_id":"th4","turn_id":"tD","cwd":"/p/codex4","agent_id":"kid","agent_type":"default"}'
x PreToolUse '{"hook_event_name":"PreToolUse","session_id":"th4","turn_id":"tD","cwd":"/p/codex4","agent_id":"kid","agent_type":"default","tool_name":"collaborationsend_message","tool_use_id":"call_k1","tool_input":{}}'
OUT=$(group codex4); check "sub-agent call open" "collaborationsend_message"
x SubagentStop '{"hook_event_name":"SubagentStop","session_id":"th4","turn_id":"tD","cwd":"/p/codex4","agent_id":"kid","agent_type":"default"}'
OUT=$(group codex4); checknot "SubagentStop drops its calls" "collaborationsend_message"

# --- 15. Claude session with no hook events: calls, title and failures read from its transcript
TR=$T/.claude/projects/-p-nohook; mkdir -p $TR
now=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
{ echo '{"type":"user","timestamp":"'$now'","sessionId":"s-nohook","isSidechain":false,"message":{"role":"user","content":"run the build please"}}'
  echo '{"type":"assistant","timestamp":"'$now'","sessionId":"s-nohook","isSidechain":false,"message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_r1","name":"Read","input":{"file_path":"/p/nohook/missing.txt"}}]}}'
  echo '{"type":"user","timestamp":"'$now'","sessionId":"s-nohook","isSidechain":false,"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_r1","is_error":true,"content":"File does not exist."}]}}'
  echo '{"type":"api-request-blob","timestamp":"'$now'","message":{"content":[{"type":"tool_use","id":"toolu_r1","name":"Read","input":{"file_path":"/p/nohook/missing.txt"}}]}}'
  echo '{"type":"assistant","timestamp":"'$now'","sessionId":"s-nohook","isSidechain":false,"message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_b1","name":"Bash","input":{"command":"make test","description":"Run the suite"}}]}}'
  echo '{"type":"last-prompt","lastPrompt":"run the build please","sessionId":"s-nohook"}'; } > $TR/s-nohook.jsonl
OUT=$(group nohook); check "transcript: title from last prompt" "run the build please  [1 running"
check "transcript: open call running" "Run the suite  [Bash"; checknot "transcript: replayed tool_use not reopened" "missing.txt  [Read"
OUT=$(group nohook | sed -n '/Recent/,$p'); check "transcript: failed call in Recent" "missing.txt"
echo '{"type":"user","timestamp":"'$now'","sessionId":"s-nohook","isSidechain":false,"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_b1","is_error":false,"content":"ok"}]}}' >> $TR/s-nohook.jsonl
OUT=$(group nohook | sed '/Recent/,$d'); checknot "transcript: answered call closed" "Run the suite  [Bash"

echo "---- $pass passed, $fail failed"
[ "$fail" -eq 0 ]
