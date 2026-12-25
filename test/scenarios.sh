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
runnode() { ELECTRON_RUN_AS_NODE=1 "${DUMP_NODE:-node}" "$@"; }
dump() { runnode "$REPO/extension/extension.js" --dump; }
only() { awk -v g="$1" 'index($0, g "  ") == 1 { f = 1; print; next } /^[^ ]/ { f = 0 } f'; } # one project's lines
group() { dump | only "$1"; }
nowms() { node -e 'console.log(Date.now())'; }
pass=0; fail=0
check() { if grep -qF -- "$2" <<<"$OUT"; then pass=$((pass+1)); echo "ok   $1"; else fail=$((fail+1)); echo "FAIL $1: expected [$2]"; echo "$OUT" | sed 's/^/     /'; fi; }
checknot() { if grep -qF -- "$2" <<<"$OUT"; then fail=$((fail+1)); echo "FAIL $1: unexpected [$2]"; echo "$OUT" | sed 's/^/     /'; else pass=$((pass+1)); echo "ok   $1"; fi; }
checkcount() { local n; n=$(grep -cF -- "$2" <<<"$OUT"); if [ "$n" -eq "$3" ]; then pass=$((pass+1)); echo "ok   $1"; else fail=$((fail+1)); echo "FAIL $1: [$2] found $n times, expected $3"; echo "$OUT" | sed 's/^/     /'; fi; }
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

# --- 16. a sub-agent and the Agent call that started it are one line, and count once
c UserPromptSubmit '{"hook_event_name":"UserPromptSubmit","session_id":"s-one","cwd":"/p/one","prompt":"explore"}'
c PreToolUse '{"hook_event_name":"PreToolUse","session_id":"s-one","cwd":"/p/one","tool_name":"Agent","tool_use_id":"ag1","tool_input":{"description":"Explore drivers","subagent_type":"Explore","prompt":"x"}}'
c SubagentStart '{"hook_event_name":"SubagentStart","session_id":"s-one","cwd":"/p/one","agent_id":"a1","agent_type":"Explore"}'
OUT=$(group one); check "one sub-agent: project counts 1" "one  [1 session · 1 running]"; check "one sub-agent: session counts 1" "explore  [1 running ·"
checkcount "one sub-agent: one line" "Explore drivers" 1
c PreToolUse '{"hook_event_name":"PreToolUse","session_id":"s-one","cwd":"/p/one","agent_id":"a1","agent_type":"Explore","tool_name":"Bash","tool_use_id":"sb1","tool_input":{"command":"grep -r usb drivers","description":"Search usb"}}'
OUT=$(group one); check "sub-agent with a call: 2 lines, 2 running" "explore  [2 running ·"

# --- 17. the session title: the name the agent generated, not the last prompt
c UserPromptSubmit '{"hook_event_name":"UserPromptSubmit","session_id":"s-name","cwd":"/p/name","prompt":"first real question"}'
echo "{\"pid\":999993,\"sessionId\":\"s-name\",\"cwd\":\"/p/name\",\"name\":\"name-3c\",\"status\":\"busy\",\"statusUpdatedAt\":$(nowms)}" > $T/.claude/sessions/999993.json
OUT=$(group name); check "no title yet: the last prompt stands in" "first real question  ["
echo "{\"pid\":999993,\"sessionId\":\"s-name\",\"cwd\":\"/p/name\",\"name\":\"Fix the network stack\",\"nameSource\":\"auto\",\"status\":\"busy\",\"statusUpdatedAt\":$(nowms)}" > $T/.claude/sessions/999993.json
c Stop '{"hook_event_name":"Stop","session_id":"s-name","cwd":"/p/name"}'
c UserPromptSubmit '{"hook_event_name":"UserPromptSubmit","session_id":"s-name","cwd":"/p/name","prompt":"continue"}'
OUT=$(group name); check "generated title shown" "Fix the network stack  ["; checknot "\"continue\" does not replace the title" "continue  ["

# --- 18. a call and its process are one line; other processes stay under Processes; labels; the status bar.
# In a HOME of its own, so that the status bar line counts this session only. A fake claude (a bash script named
# claude) fires the hooks itself, so it is their agent root, then starts the processes the calls stand for.
H2=$T/h2; mkdir -p $H2/bin
h2dump() { HOME=$H2 runnode "$REPO/extension/extension.js" --dump "$@"; }
printf '(exec -a worker sleep 300) &\nwait\n' > $H2/job.sh
cat > $H2/bin/claude <<'SH'
#!/bin/bash
for f in "$@"; do "$HOOK_SCRIPT" "$(jq -r .hook_event_name "$f")" < "$f"; done
bash "$JOB" &
(exec -a sleepy-G sleep 300) &
(exec -a stray sleep 300) &
wait
SH
chmod +x $H2/bin/claude
echo '{"hook_event_name":"UserPromptSubmit","session_id":"s-merge","cwd":"/p/merge","prompt":"Review the cache invalidation logic and then run the whole test suite"}' > $H2/1.json
echo "{\"hook_event_name\":\"PreToolUse\",\"session_id\":\"s-merge\",\"cwd\":\"/p/merge\",\"tool_name\":\"Bash\",\"tool_use_id\":\"m1\",\"tool_input\":{\"command\":\"bash $H2/job.sh\",\"description\":\"Wait for the detached gate\"}}" > $H2/2.json
echo '{"hook_event_name":"PreToolUse","session_id":"s-merge","cwd":"/p/merge","tool_name":"Bash","tool_use_id":"m2","tool_input":{"command":"sleepy-G 300","description":"Run integration tests","run_in_background":true}}' > $H2/3.json
echo '{"hook_event_name":"PostToolUse","session_id":"s-merge","cwd":"/p/merge","tool_name":"Bash","tool_use_id":"m2","tool_input":{"command":"sleepy-G 300","description":"Run integration tests","run_in_background":true},"tool_response":{}}' > $H2/4.json
echo '{"hook_event_name":"PreToolUse","session_id":"s-merge","cwd":"/p/merge","tool_name":"Bash","tool_use_id":"m3","tool_input":{"command":"cargo test --offline -p afsplus-check matrix_clone_roundtrip -- --nocapture"}}' > $H2/5.json
AGENT_ACTIVITY_DIR=$H2/.agent-activity HOOK_SCRIPT="$REPO/hooks/log-event.sh" JOB=$H2/job.sh $H2/bin/claude $H2/1.json $H2/2.json $H2/3.json $H2/4.json $H2/5.json 2>/dev/null & FAKE2=$!; PIDS+=($FAKE2)
sleep 6  # past the 4 s grace given to a new background process
OUT=$(h2dump | only merge)
checkcount "foreground call and its process: one line" "Wait for the detached gate" 1
checkcount "background call and its process: one line" "Run integration tests" 1
check "the call shows what runs under it" "Wait for the detached gate  [Bash"; check "...by its deepest program" "→ worker"
check "its process tree is under the call" "      worker 300  ["
check "background call keeps its pid" "Run integration tests  [Bash bg pid"
check "a process without a call stays under Processes" "Processes  [1]"; check "...by its command" "stray 300  ["
check "session counts its 3 calls" "[3 running ·"; checknot "no call count on the row" " calls"
check "a sentence is cut at its end" "Review the cache invalidation logic and…  ["
check "a command is cut in the middle" "…-- --nocapture  [Bash"; checknot "...not at its end" "matrix_clone_roundtrip -- --nocapture"
OUT=$(h2dump --status); check "status bar counts what the tree lists" "Agents: 3 cmd · 1 proc"
for p in $(pgrep -P $FAKE2); do pkill -P $p 2>/dev/null; done; pkill -P $FAKE2 2>/dev/null

# --- 19. plan quota: rows from the answers of both services, in the format of quota.py
OUT=$(TZ=UTC runnode -e '
const x = require(process.argv[1]);
const claude = { five_hour: null, seven_day: { utilization: 16.0, utilization_precise: 15.2, resets_at: "2026-12-19T04:00:00+00:00" }, seven_day_opus: null,
  limits: [{ kind: "weekly_all", group: "weekly", percent: 16, percent_precise: 15.2, resets_at: "2026-12-19T04:00:00+00:00", scope: null },
    { kind: "weekly_model", group: "weekly", percent: 28, percent_precise: 27.3, resets_at: "2026-12-19T04:00:00+00:00", scope: { model: { display_name: "Fable" } } }] };
const codex = { rateLimits: { limitId: "codex", primary: { usedPercent: 32, windowDurationMins: 10080, resetsAt: 1797892112 }, secondary: null } };
const rows = x.claudeRows(claude).concat(x.codexRows(codex));
for (const r of rows) console.log(x.quotaLine(r));
console.log(x.quotaText(rows));
console.log("none:[" + x.quotaText([]) + "]");
' "$REPO/extension/extension.js" 2>&1)
check "quota: Claude weekly window" "claude weekly           84.8% left   resets 2026-12-19 04:00"
check "quota: Claude per-model limit" "claude weekly-fable     72.7% left   resets 2026-12-19 04:00"
check "quota: Codex weekly window" "codex  weekly           68.0% left   resets 2026-12-21 22:28"
check "quota: status bar shows what is left of every window" "Claude 84% · Fable 72% · Codex 68% left"; check "quota: nothing read, nothing shown" "none:[]"

# --- 20. plan quota: the Codex app-server exchange, against a stand-in that also sends a request of its own
cat > $T/bin/codex-quota <<'JS'
#!/usr/bin/env node
if (process.argv.slice(2).join(' ') !== 'app-server --listen stdio://') process.exit(2);
const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
let asked = null, declined = false;
const answer = () => {
  if (asked == null || !declined) return;
  out({ id: asked, result: { rateLimitsByLimitId: {
    codex: { limitId: 'codex', limitName: null, primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1797892112 }, secondary: { usedPercent: 12.5, windowDurationMins: 10080, resetsAt: 1797892112 } },
    spark: { limitId: 'spark', limitName: 'GPT Spark', primary: { usedPercent: 3, windowDurationMins: 10080, resetsAt: null }, secondary: null } } } });
};
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') { out({ id: m.id, result: {} }); out({ id: 77, method: 'server/asks', params: {} }); }
  else if (m.id === 77 && m.error) { declined = true; answer(); }
  else if (m.method === 'account/rateLimits/read') { asked = m.id; answer(); }
});
JS
chmod +x $T/bin/codex-quota
OUT=$(CODEX_BIN=$T/bin/codex-quota TZ=UTC runnode "$REPO/extension/extension.js" --quota codex 2>&1; echo "exit $?")
check "quota: Codex 5-hour window" "codex  5h               60.0% left   resets 2026-12-21 22:28"
check "quota: Codex weekly window (secondary)" "codex  weekly           87.5% left"
check "quota: Codex named limit" "codex  weekly-gpt-spark 97.0% left   resets unknown"; check "quota: read ends with status 0" "exit 0"
OUT=$(runnode -e 'const x = require(process.argv[1]); console.log(x.quotaText(x.codexRows(JSON.parse(process.argv[2]))));' "$REPO/extension/extension.js" '{"rateLimits":{"primary":{"usedPercent":40,"windowDurationMins":300},"secondary":{"usedPercent":12.5,"windowDurationMins":10080}}}')
check "quota: a window that is not weekly is named" "Codex 5h 60% · Codex 87% left"
OUT=$(CODEX_BIN=$T/bin/no-such-codex runnode "$REPO/extension/extension.js" --quota codex 2>&1; echo "exit $?")
check "quota: unreadable is said, not shown as a figure" "quota: codex: cannot start codex"; check "quota: ...with status 1" "exit 1"

# --- 21. the extension installs its own hooks: ours are rewritten, the others kept, and the registered command logs
H3=$T/h3; mkdir -p $H3/.claude
ext() { HOME=$H3 runnode "$REPO/extension/extension.js" "$@" 2>&1; }
echo '{"model":"some-model","hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"echo mine"}]},{"hooks":[{"type":"command","command":"~/old-clone/hooks/log-event.sh PreToolUse","async":true}]}]}}' > $H3/.claude/settings.json
OUT=$(ext --install-hooks); check "hooks: installed for the agent present" "hooks installed for Claude Code"; checknot "hooks: Codex is not there" "Codex"
OUT=$(jq -c '.hooks.PreToolUse' $H3/.claude/settings.json); check "hooks: another hook is kept" '"command":"echo mine"'; checknot "hooks: an older entry of ours is replaced" "old-clone"
check "hooks: registered with the short command" '"command":"~/.agent-activity/hooks/log-event.sh PreToolUse","async":true,"timeout":10'
OUT=$(jq -r '"\(.model) \(.hooks | length) events"' $H3/.claude/settings.json); check "hooks: other settings kept, every event registered" "some-model 15 events"
OUT=$(ls $H3/.claude/; [ -x $H3/.agent-activity/hooks/log-event.sh ] && echo "script executable"); check "hooks: backup written" "settings.json.bak"; check "hooks: script copied" "script executable"
mkdir -p $H3/.codex
OUT=$(ext --install-hooks); check "hooks: Codex too once it is there" "hooks installed for Claude Code and Codex"
OUT=$(jq -c '.hooks.PreToolUse | length' $H3/.claude/settings.json); check "hooks: a second run adds nothing" "2"
OUT=$(jq -c '[.hooks.SessionEnd[0].hooks[0], (.hooks | has("Interrupt")), (.hooks | has("Notification"))]' $H3/.codex/hooks.json)
check "hooks: Codex entry" '{"type":"command","command":"~/.agent-activity/hooks/log-event.sh SessionEnd codex","statusMessage":"Agent Activity: SessionEnd","async":false,"timeout":3},true,false]'
echo '{"hook_event_name":"Stop","session_id":"s-h3","cwd":"/p/h3"}' | HOME=$H3 bash -c "$(jq -r '.hooks.Stop[0].hooks[0].command' $H3/.claude/settings.json)"
OUT=$(jq -c 'select(.session=="s-h3") | [.event, .kind]' $H3/.agent-activity/events.jsonl 2>&1); check "hooks: the registered command logs the event" '["Stop","claude"]'
OUT=$(ext --remove-hooks; jq -c . $H3/.claude/settings.json $H3/.codex/hooks.json; ls $H3/.agent-activity)
check "hooks: removed" "hooks removed"; checknot "hooks: none of ours left" "log-event.sh"; check "hooks: the other hook and settings survive removal" '{"model":"some-model","hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"echo mine"}]}]}}'
check "hooks: the event log survives removal" "events.jsonl"
echo '{ not json' > $H3/.claude/settings.json
OUT=$(ext --install-hooks; echo "exit $?"; cat $H3/.claude/settings.json); check "hooks: a settings file that is not JSON is left untouched" "left untouched"; check "hooks: ...with status 1" "exit 1"; check "hooks: ...and unchanged" "{ not json"

# --- 22. Kimi Code: no hooks, everything from its lock, state and wire.jsonl; its pid is a host it shares with others
H4=$T/h4; K=$H4/.kimi-code; KS=$K/sessions/wd_kimi_1/session_k1; mkdir -p $K/locks/sessions $KS/agents/main $KS/agents/sub-1 $H4/.claude/sessions
kdump() { HOME=$H4 runnode "$REPO/extension/extension.js" --dump "$@" 2>&1; }
w() { echo "$2" >> $KS/agents/$1/wire.jsonl; }       # w <agent> <record>
call() { w "$1" "{\"type\":\"context.append_loop_event\",\"event\":{\"type\":\"tool.call\",\"toolCallId\":\"$2\",\"name\":\"$3\",\"args\":$4},\"time\":$(nowms)}"; }
result() { w "$1" "{\"type\":\"context.append_loop_event\",\"event\":{\"type\":\"tool.result\",\"toolCallId\":\"$2\",\"result\":$3},\"time\":$(nowms)}"; }
cat > $H4/host.sh <<'SH'
(exec -a unrelated-server sleep 300) &
(exec -a sleepy-K sleep 300) & echo $! > "$1/bg.pid"
until [ -e "$1/go" ]; do sleep 0.1; done
sh -c "cd '/' && sleep 299; true" &
trap 'for p in $(jobs -p); do pkill -P $p; kill $p; done 2>/dev/null; exit' TERM
wait
SH
t0=$(nowms)
bash $H4/host.sh $H4 & KP=$!; PIDS+=($KP)
sleep 1; BG=$(cat $H4/bg.pid)
echo "{\"version\":1,\"pid\":$KP,\"startedAt\":$(nowms),\"clientIdentity\":\"kimi_code_vscode\"}" > $K/locks/sessions/session_k1.lock
echo '{"id":"session_k1","version":2,"cwd":"/p/kimi","title":"Port the set list","lastPrompt":"go on","updatedAt":'$t0',"agents":{"main":{"type":"main"},"sub-1":{"type":"sub","labels":{"profileName":"explore"}}}}' > $KS/state.json
w main "{\"type\":\"turn.prompt\",\"input\":[{\"type\":\"text\",\"text\":\"go on\"}],\"turnId\":1,\"time\":$(nowms)}"
call main k1 Read '{"path":"/p/kimi/list.md"}'; result main k1 '{"output":"x"}'
call main k2 Bash '{"command":"false","description":"Check the list"}'; result main k2 '{"output":"boom\nCommand failed with exit code: 3.","isError":true}'
call main k3 Bash '{"command":"sleepy-K 300","description":"Fetch videos","run_in_background":true}'
w main "{\"type\":\"task.started\",\"info\":{\"taskId\":\"bash-1\",\"description\":\"Fetch videos\",\"detached\":true,\"kind\":\"process\",\"command\":\"sleepy-K 300\",\"pid\":$BG,\"startedAt\":$(nowms),\"parentToolCallId\":\"k3\"},\"time\":$(nowms)}"
result main k3 '{"output":"task_id: bash-1"}'
touch $H4/go
call main k4 Bash '{"command":"sleep 299; true","description":"Wait a while"}'
call main k5 Agent '{"prompt":"Find every tax rule","description":"Explore tax rules","subagent_type":"explore"}'
w sub-1 "{\"type\":\"turn.prompt\",\"input\":[{\"type\":\"text\",\"text\":\"Find every tax rule\"}],\"turnId\":0,\"time\":$(nowms)}"
call sub-1 u1 Grep '{"pattern":"vat"}'
sleep 1
OUT=$(kdump | only kimi); check "kimi: session under its title" "Port the set list  [4 running"
check "kimi: background task with its process" "Fetch videos  [Bash bg pid $BG"; checkcount "kimi: ...listed once" "Fetch videos" 1
OUT2=$OUT; OUT=$(grep "Wait a while" <<<"$OUT"); check "kimi: foreground command paired with its process" "· → sleep"; OUT=$OUT2; checknot "kimi: other children of the host are not the session's" "unrelated-server"
check "kimi: sub-agent" "Explore tax rules  [explore"; checkcount "kimi: ...on one line with its Agent call" "Explore tax rules" 1; check "kimi: ...with its calls" "vat  [Grep"
check "kimi: finished call" "list.md  [Read"; check "kimi: failed call with its exit code" "Check the list  [exit 3"
OUT=$(kdump --status); check "kimi: status bar" "Agents: 3 cmd · 1 agent"
w main "{\"type\":\"interaction.request\",\"id\":\"ap1\",\"kind\":\"approval\",\"request\":{\"toolName\":\"Bash\",\"action\":\"Running: rm\",\"display\":{\"description\":\"Clean the folder\"}},\"time\":$(nowms)}"
OUT=$(kdump); check "kimi: approval asked" "needs you: permission: Clean the folder"
w main "{\"type\":\"interaction.resolved\",\"id\":\"ap1\",\"response\":{},\"time\":$(nowms)}"
OUT=$(kdump | only kimi); checknot "kimi: approval answered" "needs you"
# Records of another shape, unknown ones and broken lines change nothing.
cp $KS/agents/main/wire.jsonl $H4/good.jsonl
w main '{"type":"tool.call"}'; w main '{"type":"turn.ended'; w main '{"type":"task.started","info":7}'; w main '{"type":"context.append_loop_event","event":{"type":"tool.call","toolCallId":"z","name":{"a":1},"args":"?"}}'
w main '{"type":"interaction.request","request":null}'; w main '{"type":"interaction.resolved"}'; w main '{"type":"brand.new","x":[]}'; w main 'null'
OUT=$(kdump); check "kimi: malformed records are ignored" "Port the set list  ["; check "kimi: ...and the rest is still read" "Fetch videos  [Bash bg pid $BG"
cp $H4/good.jsonl $KS/agents/main/wire.jsonl
w main "{\"type\":\"task.terminated\",\"info\":{\"taskId\":\"bash-1\",\"status\":\"failed\",\"exitCode\":1,\"endedAt\":$(nowms)},\"time\":$(nowms)}"
w sub-1 "{\"type\":\"turn.ended\",\"reason\":\"completed\",\"time\":$(nowms)}"
w main "{\"type\":\"turn.ended\",\"reason\":\"failed\",\"error\":{\"code\":\"rate_limit\",\"message\":\"quota used up\"},\"time\":$(nowms)}"
OUT=$(kdump | only kimi); check "kimi: failed turn" "stopped: quota used up"; check "kimi: background task ended" "Fetch videos  [exit 1 · Bash bg"; checknot "kimi: nothing left running" "running"
# A Claude session next to it: whatever happens to Kimi's files, it stays, and the dump succeeds.
echo "{\"pid\":$$,\"sessionId\":\"s-beside\",\"cwd\":\"/p/beside\",\"name\":\"Beside Kimi\",\"status\":\"idle\",\"updatedAt\":$t0}" > $H4/.claude/sessions/$$.json
for broken in 'echo "[]" > $KS/state.json' 'echo "{ no" > $KS/state.json' 'echo "null" > $K/locks/sessions/session_k1.lock' 'rm -rf $K/sessions' 'rm -rf $K/locks; echo x > $K/locks'; do
  eval "$broken"; OUT=$(kdump; echo "exit $?")
  check "kimi: ignored after: $broken" "Beside Kimi"; checknot "kimi: ...session left out" "Port the set list"; check "kimi: ...no crash" "exit 0"
done

echo "---- $pass passed, $fail failed"
[ "$fail" -eq 0 ]
