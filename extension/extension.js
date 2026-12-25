// Agent Activity Monitor — VS Code extension (plain JavaScript, no dependencies).
// Two data sources, both fed without the agent's cooperation:
//   1. ~/.agent-activity/events.jsonl, appended by Claude Code / Codex hooks (tool calls, sub-agents, sessions)
//   2. `ps`, scanned every few seconds for descendants of every `claude` / `codex` process
// Kimi Code needs no hooks: its own session logs say all of it (see "Kimi Code").
// And, apart from the tree, the plan quota of both in the status bar (see "Plan quota").
'use strict';

let vscode;
try { vscode = require('vscode'); } catch { vscode = require('./vscode-stub'); }
const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');
const https = require('https');

// ---------------------------------------------------------------------------
// Config helpers
// ---------------------------------------------------------------------------
function cfg() {
  return vscode.workspace.getConfiguration('agentActivity');
}
function logPath() {
  const p = cfg().get('logPath', '');
  return p && p.trim() ? p.replace(/^~/, os.homedir()) : path.join(os.homedir(), '.agent-activity', 'events.jsonl');
}

// ---------------------------------------------------------------------------
// Event log state (from hooks)
// ---------------------------------------------------------------------------
function blankSession(id, kind) {
  return { id, kind: kind || 'claude', cwd: '', agentPid: null, running: new Map(), agents: new Map(), recent: [], lastTs: 0, ended: false, idle: true,
    attention: null, failure: null, compacting: false, turnStart: 0, turnCalls: 0, turnId: null, transcript: null, permissionMode: null, effort: null };
}
function hasForeground(s) {
  for (const r of s.running.values()) if (!r.bg) return true;
  return false;
}
function isBlocked(s) {
  return !!(s.attention && s.attention.level === 'blocked');
}
// What a session has in flight, counted as the tree lists it: an Agent call and the sub-agent it started are
// one line, so one thing. Used by the session, its project and the status bar, which must agree.
function inFlight(s) {
  let calls = 0;
  for (const r of s.running.values()) if (!(r.agentId && s.agents.has(r.agentId))) calls += 1;
  return { calls, agents: s.agents.size, total: calls + s.agents.size };
}

// New complete lines of an append-only file since the last call. A line still being written is left for next
// time, cut at a byte boundary so a multi-byte character is never split. On truncation, start over (cursor.reset).
function readAppended(file, cursor) {
  let st;
  try { st = fs.statSync(file); } catch { return []; }
  cursor.reset = st.size < cursor.offset;
  if (cursor.reset) cursor.offset = 0;
  if (st.size === cursor.offset) return [];
  const fd = fs.openSync(file, 'r');
  try {
    const len = st.size - cursor.offset;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, cursor.offset);
    const nl = buf.lastIndexOf(0x0a);
    if (nl < 0) return [];
    cursor.offset += nl + 1;
    return buf.subarray(0, nl).toString('utf8').split('\n').filter((l) => l.trim());
  } finally { fs.closeSync(fd); }
}

// Does a task from Claude Code's Stop `background_tasks` stand for this background call?
function sameTask(task, call) {
  if (task.description && call.summary && task.description === call.summary) return true;
  if (!task.command || !call.command) return false;
  const a = normCmd(task.command.replace(/…\s*\[\+\d+ chars\]$/, ''));
  const b = normCmd(call.command);
  const n = Math.min(a.length, b.length, 500); // both sides may be clipped
  return n > 0 && a.slice(0, n) === b.slice(0, n) && (a.length === b.length || n >= 80);
}

class EventState {
  constructor() {
    this.sessions = new Map(); // session id -> session
    this.cursor = { offset: 0 };
  }

  session(id, ev) {
    let s = this.sessions.get(id);
    if (!s) {
      s = blankSession(id, ev.kind);
      this.sessions.set(id, s);
    }
    if (ev.cwd) s.cwd = ev.cwd;
    const pid = ev.agent_pid || ev.claude_pid; // claude_pid: logs written before 0.1.2
    if (pid) s.agentPid = pid;
    if (ev.permission_mode) s.permissionMode = ev.permission_mode;
    if (ev.transcript) s.transcript = ev.transcript;
    if (ev.effort) s.effort = typeof ev.effort === 'object' ? ev.effort.level : ev.effort; // older logs: {level}
    const t = Date.parse(ev.ts || '') || Date.now();
    if (t > s.lastTs) s.lastTs = t;
    return s;
  }

  pushRecent(s, r) {
    s.recent.unshift(r);
    const max = cfg().get('recentCount', 8);
    if (s.recent.length > max) s.recent.length = max;
  }

  // The turn is over: foreground calls are all finished; background ones live on as processes.
  finishTurn(s) {
    s.idle = true;
    s.compacting = false;
    if (s.attention && s.attention.level !== 'idle') s.attention = null;
    for (const [k, r] of s.running) if (!r.bg) s.running.delete(k);
  }

  // A question or permission prompt is answered once the agent that asked moves on.
  // Without an agent context (Notification), any call but the sub-agent wait answers it, as before.
  answered(s, ev) {
    const a = s.attention;
    if (!a || a.level !== 'blocked' || a.source === 'status') return false;
    if (!a.ctx) return ev.tool !== 'Agent';
    return (ev.agent_id || null) === a.ctx.agentId && ev.tool !== 'Agent';
  }

  apply(ev) {
    if (!ev || !ev.session) return;
    const s = this.session(ev.session, ev);
    const t = Date.parse(ev.ts || '') || Date.now();
    switch (ev.event) {
      case 'SessionStart':
        s.ended = false;
        break;
      case 'UserPromptSubmit':
        s.ended = false;
        s.idle = false;
        s.attention = null;
        s.failure = null;
        s.turnStart = t;
        s.turnCalls = 0;
        s.turnId = ev.turn_id || null; // Codex: matched against the turns of its rollout file
        // Prompts injected by the harness (background task notifications, system tags) are not the user's words.
        if (ev.summary && !/^\s*</.test(ev.summary)) s.title = ev.summary.replace(/\s+/g, ' ').trim();
        break;
      case 'SessionEnd':
        s.ended = true;
        s.attention = null;
        s.running.clear();
        s.agents.clear();
        break;
      case 'Stop':
      case 'StopFailure': // Claude Code: the turn ended on an API error (rate limit, authentication...) instead of Stop
      case 'Interrupt': // Codex: the user interrupted the turn
        this.finishTurn(s);
        if (ev.event === 'StopFailure') s.failure = { msg: ev.error || 'API error', t };
        // Claude Code lists the background work still in flight: a background call missing from it has finished.
        if (Array.isArray(ev.background_tasks)) {
          for (const [k, r] of s.running) {
            if (!r.bg || t - r.launched < 4000 || ev.background_tasks.some((b) => sameTask(b, r))) continue;
            s.running.delete(k);
            this.pushRecent(s, { ...r, end: t, ok: true });
          }
        }
        break;
      case 'PreCompact':
        s.compacting = true;
        break;
      case 'PostCompact':
        s.compacting = false;
        break;
      case 'PermissionRequest':
        // Fires just before the approval prompt. Answered once the agent that asked makes its next call.
        s.attention = { level: 'blocked', msg: `permission: ${ev.summary || ev.tool || 'tool call'}`, t, ctx: { agentId: ev.agent_id || null } };
        break;
      case 'Notification': {
        // permission_prompt / elicitation_dialog / agent_needs_input: the agent is blocked on you. idle_prompt: it finished and waits.
        const kind = ev.notification || '';
        if (/permission|elicit|question|input/.test(kind)) {
          // Keep the PermissionRequest that came first: it knows which agent asked.
          if (!(s.attention && s.attention.level === 'blocked' && s.attention.ctx)) s.attention = { level: 'blocked', msg: ev.summary || kind, t };
        } else if (/idle/.test(kind)) s.attention = { level: 'idle', msg: ev.summary || 'waiting for your input', t };
        break;
      }
      case 'PreToolUse': {
        s.idle = false;
        s.ended = false;
        s.compacting = false;
        s.failure = null;
        s.turnCalls += 1;
        if (ev.turn_id) s.turnId = ev.turn_id;
        if (s.attention && (s.attention.level === 'idle' || (s.attention.ctx && this.answered(s, ev)))) s.attention = null;
        const key = ev.tool_use_id || `${ev.tool}-${t}`;
        // Async hooks can land out of order: this call's PostToolUse may already be in.
        if (s.endedFirst && s.endedFirst.delete(key)) break;
        s.running.set(key, { ...ev, start: t, key });
        if (ev.tool === 'AskUserQuestion') s.attention = { level: 'blocked', msg: 'asks you a question', t, ctx: { agentId: ev.agent_id || null } };
        break;
      }
      case 'PostToolUse':
      case 'PostToolUseFailure':
      case 'PermissionDenied': {
        s.idle = false;
        let key = ev.tool_use_id;
        if (!key || !s.running.has(key)) {
          // No id: close the oldest running call of the same tool.
          for (const [k, r] of s.running) if (r.tool === ev.tool) { key = k; break; }
        }
        const started = key ? s.running.get(key) : null;
        if (this.answered(s, { ...ev, tool: started ? started.tool : ev.tool })) s.attention = null;
        if (!started && ev.tool_use_id) {
          // A call we closed without its result (see reconcile) can still report it: keep only the real one.
          s.recent = s.recent.filter((x) => x.tool_use_id !== ev.tool_use_id);
          // Or its PreToolUse has not landed yet (async hooks): remember it ended, so that one opens nothing.
          s.endedFirst = s.endedFirst || new Set();
          s.endedFirst.add(ev.tool_use_id);
          if (s.endedFirst.size > 200) s.endedFirst.delete(s.endedFirst.values().next().value);
        }
        const bg = !!(ev.background || (started && started.background));
        if (bg && started && ev.event === 'PostToolUse' && ev.tool === 'Agent' && !started.agentId) {
          // Background Agent call: its sub-agent starts after this; keep the description for pairing.
          s.pendingAgents = (s.pendingAgents || []).filter((c) => t - c.start < 10 * 60 * 1000);
          s.pendingAgents.push(started);
        }
        if (bg && started && ev.event === 'PostToolUse' && ev.tool !== 'Agent') {
          // Launched in the background: keep it "running" until its process disappears (see reconcile()).
          started.bg = true;
          started.launched = t;
          break;
        }
        if (key) s.running.delete(key);
        const dur = ev.duration_ms != null ? ev.duration_ms : (started ? t - started.start : 0);
        this.pushRecent(s, { ...ev, start: t - dur, end: t, ok: ev.event === 'PostToolUse', denied: ev.event === 'PermissionDenied',
          summary: ev.summary || (started && started.summary) || '', command: ev.command || (started && started.command) || null,
          background: bg, agent_id: ev.agent_id || (started && started.agent_id) || null });
        break;
      }
      case 'SubagentStart': {
        // Pair with the oldest running Agent call that has no sub-agent yet: that call's description names the task.
        let call = null;
        for (const r of s.running.values()) if (r.tool === 'Agent' && !r.agentId) { call = r; break; }
        if (!call && s.pendingAgents && s.pendingAgents.length) call = s.pendingAgents.shift();
        const id = ev.agent_id || `agent-${t}`;
        // SubagentStart fires again each time the parent resumes the same agent: keep its task and first start.
        s.agentTasks = s.agentTasks || new Map();
        if (call) { call.agentId = id; s.agentTasks.set(id, call.summary); }
        const prev = s.agents.get(id);
        s.agents.set(id, { ...ev, start: prev ? prev.start : t, resumed: prev ? t : 0, task: s.agentTasks.get(id) || null });
        break;
      }
      case 'SubagentStop': {
        const id = ev.agent_id && s.agents.has(ev.agent_id) ? ev.agent_id : s.agents.keys().next().value;
        if (id) s.agents.delete(id);
        // The sub-agent is done, so are its calls (Codex sends no PostToolUse for a failed one).
        for (const [k, r] of s.running) if (!r.bg && r.agent_id === id) s.running.delete(k);
        break;
      }
      default:
        break;
    }
  }

  // Background calls: finished once no process under the session's agent runs that command any more.
  reconcile(procs, procChildrenAll) {
    const now = Date.now();
    const codexClaimed = new Map(); // app-server pid -> pids claimed by a call (one app-server hosts many threads)
    for (const s of this.sessions.values()) {
      const root = s.agentPid ? procs.byPid.get(s.agentPid) : null;
      const live = root ? procChildrenAll(root) : [];
      const claimed = new Set();
      // Oldest first, so an older call keeps its process when a newer one has the same command text.
      const bgCalls = [...s.running].filter(([, r]) => r.bg).sort((x, y) => x[1].start - y[1].start);
      for (const [k, r] of bgCalls) {
        if (now - r.launched < 4000) continue; // give the process time to show up in ps
        const p = matchProcess(r, live, claimed);
        if (p) { r.pid = p.pid; claimed.add(p.pid); continue; }
        s.running.delete(k);
        this.pushRecent(s, { ...r, end: now, ok: true });
      }
      // Codex sends no PostToolUse for a shell command that fails, nor for one still running when the tool
      // returns (it only does if a later poll sees it finish). Such a call is over once no process it started
      // is left under the agent. Newest first: each call takes the closest process started after it.
      if (s.kind !== 'codex' || !root || !procs.available) continue;
      if (!codexClaimed.has(root.pid)) codexClaimed.set(root.pid, new Set());
      const taken = codexClaimed.get(root.pid);
      const cmds = codexCommandProcs(root);
      const shell = [...s.running].filter(([, r]) => !r.bg && r.tool === 'Bash').sort((x, y) => y[1].start - x[1].start);
      for (const [k, r] of shell) {
        if (now - r.start < 10000) continue; // a command that ends normally reports within this
        const p = cmds.filter((q) => !taken.has(q.pid) && startedWith(r, q, now))
          .sort((a, b) => (etimeMs(b.etime) || 0) - (etimeMs(a.etime) || 0))[0];
        if (p) { r.pid = p.pid; taken.add(p.pid); continue; }
        s.running.delete(k);
        this.pushRecent(s, { ...r, end: now, ok: true, lost: true });
      }
    }
  }

  // What the agents say about themselves (see AgentMeta) corrects what lost or missing hook events got wrong:
  // a turn that ended without Stop, a prompt that was answered elsewhere.
  reconcileState(meta) {
    for (const s of this.sessions.values()) {
      const m = meta.get(s.id);
      if (!m || s.ended) continue;
      if (m.kind === 'claude') this.reconcileClaude(s, m);
      else if (m.kind === 'codex') this.reconcileCodex(s, m, meta);
    }
  }

  // Claude Code: status busy | waiting | idle, and what it waits for, from ~/.claude/sessions/<pid>.json.
  reconcileClaude(s, m) {
    const at = m.statusUpdatedAt || 0;
    if (m.status === 'waiting') {
      if (!isBlocked(s)) s.attention = { level: 'blocked', msg: m.waitingFor || 'waiting for you', t: at, source: 'status' };
    } else if (s.attention && s.attention.source === 'status') s.attention = null;
    // Idle since after our last event (ts has one-second resolution): whatever we think still runs in the foreground is over.
    const stale = !s.idle || s.compacting || hasForeground(s) || isBlocked(s);
    if (m.status === 'idle' && at > s.lastTs + 2000 && stale) this.finishTurn(s);
  }

  // Codex: what its rollout files say. A call whose end is recorded there is over: Codex sends no PostToolUse
  // for a failed call (an MCP tool returning isError, a command exiting non-zero). Sub-agents write their own rollout.
  // The last turn says how the turn ended; Codex has no StopFailure, so a failed turn only shows there.
  reconcileCodex(s, m, meta) {
    for (const [k, r] of s.running) {
      if (r.bg || !r.tool_use_id) continue;
      const sub = r.agent_id ? meta.get(r.agent_id) : null;
      const e = (m.calls && m.calls.get(r.tool_use_id)) || (sub && sub.calls && sub.calls.get(r.tool_use_id));
      if (!e) continue;
      s.running.delete(k);
      this.pushRecent(s, { ...r, end: e.at, ok: e.ok, error: e.error || null, exit_code: e.exitCode != null ? e.exitCode : null });
    }
    const turn = m.turn;
    if (!turn || turn.status === 'inProgress') return;
    // Not our turn (an older one): the rollout has not caught up with the prompt yet.
    if (s.turnId ? turn.id !== s.turnId : turn.at < s.turnStart) return;
    if (turn.status === 'failed' && !s.failure) s.failure = { msg: turn.error || 'turn failed', t: turn.at };
    if (!s.idle || s.compacting || hasForeground(s) || isBlocked(s)) this.finishTurn(s);
  }

  // Read only what was appended since last time. On truncation, start over.
  readNew() {
    const lines = readAppended(logPath(), this.cursor);
    if (this.cursor.reset) this.sessions.clear();
    for (const line of lines) {
      try { this.apply(JSON.parse(line)); } catch { /* skip malformed line */ }
    }
    return lines.length > 0;
  }

  // First load: only the tail, so a big log does not freeze the extension. The first line may be partial; it is skipped.
  loadInitial() {
    let st;
    try { st = fs.statSync(logPath()); } catch { return; }
    const MAX = 2 * 1024 * 1024;
    this.cursor = { offset: st.size > MAX ? st.size - MAX : 0 };
    this.readNew();
  }

  reset() {
    this.sessions.clear();
    this.cursor = { offset: 0 };
  }
}

// ---------------------------------------------------------------------------
// Process scan
// ---------------------------------------------------------------------------
function normCmd(c) { return (c || '').replace(/\\012/g, ' ').replace(/\s+/g, ' ').trim(); }

// Does this logged call correspond to this process? Compare the agent's command with the eval'd part of the wrapper.
function sameCommand(call, proc, exact = false) {
  if (!call.command) return false;
  const a = normCmd(call.command);
  const b = cleanCommand(proc.command);
  if (!a || !b) return false;
  if (a === b) return true;
  if (exact) return false;
  // ps may truncate very long commands: accept a long common prefix.
  const n = 120;
  return (a.length > n && b.startsWith(a.slice(0, n))) || (b.length > n && a.startsWith(b.slice(0, n)));
}
function matchProcess(call, procs, claimed = new Set()) {
  return procs.find((p) => !claimed.has(p.pid) && sameCommand(call, p, true))
    || procs.find((p) => !claimed.has(p.pid) && sameCommand(call, p))
    || null;
}
// Which agent owns this process, if it is an agent root: 'claude', 'codex' or null.
function rootKind(command) {
  // macOS/Linux native binary, npm install (node .../claude-code/cli.js), Windows claude.exe
  if (/native-binary[\/\\]claude(\.exe)?(\s|$)/.test(command) || /(^|[\/\\])claude(\.exe)?(\s|$)/.test(command) || /claude-code[\/\\]cli\.js/.test(command)) return 'claude';
  if (/(^|[\/\\])codex(\.exe)?(\s|$)/.test(command)) return 'codex';
  return null;
}
const IS_WINDOWS = process.platform === 'win32';
function isAgentRoot(command) { return rootKind(command) !== null; }
// Long-lived helper processes that are not tasks themselves; their children are shown in their place.
function isHelper(command) {
  return /codex-code-mode-host/.test(command);
}

function cleanCommand(command) {
  // Claude Code's Bash tool wraps commands in: /bin/zsh -c source <snapshot> ... && eval '<cmd>' < /dev/null && pwd -P >| ...
  const m = command.match(/eval '([\s\S]*?)'(?= < \/dev\/null| && pwd -P|$)/);
  let c = m ? m[1].replace(/'"'"'/g, "'") : command;
  c = c.replace(/\\012/g, ' ').replace(/\s+/g, ' ').trim(); // ps prints newlines as \012
  return c;
}

// Shorten a command for display: drop env exports, keep only basenames of paths, trim.
function compactCommand(command, max = 160) {
  let c = cleanCommand(command);
  c = c.replace(/^(export\s+[^;]*;\s*)+/, '');
  c = c.replace(/^([A-Za-z_][A-Za-z0-9_]*=\S+;?\s*)+/, '');
  c = c.replace(/~?(?:\/[\w.@+%~-]+){2,}/g, (m) => m.split('/').pop());
  c = c.replace(/(?:[A-Za-z]:)?(?:\\[\w.@+%~ -]+){2,}/g, (m) => m.split('\\').pop()); // Windows paths
  c = c.replace(/2>&1|< \/dev\/null|>\s*\S+/g, '').replace(/\s+/g, ' ').trim();
  c = c.replace(/^(\/bin\/|\/usr\/bin\/)/, '');
  c = c.replace(/-[0-9a-f]{16}\b/g, '');
  return middleEllipsis(c, max);
}

// Labels are cut to a character budget, because an extension cannot know the panel width.
// `agentActivity.labelChars` is that budget at the top level; each indentation level costs about two
// characters. 0 disables it (VS Code clips at the end). A sentence (a title, a description) is cut at its end.
// A command, a path or any single word is cut in the middle: its end says which one it is.
function fit(text, depth = 0, command = false) {
  const budget = cfg().get('labelChars', 42);
  if (!budget) return text;
  const max = Math.max(16, budget - 2 * depth);
  return command || !/\s/.test(text) ? middleEllipsis(text, max) : endEllipsis(text, max);
}
function endEllipsis(text, max) {
  return text.length <= max ? text : text.slice(0, max - 1).trimEnd() + '…';
}

// "cargo test --offline -p afsplus-check …matrix_clone --nocapture": keep both ends, cut the middle.
function middleEllipsis(text, max) {
  if (text.length <= max) return text;
  const head = Math.ceil((max - 1) * 0.6);
  const tail = max - 1 - head;
  return text.slice(0, head) + '…' + text.slice(text.length - tail);
}

// ps etime "[[dd-]hh:]mm:ss" -> milliseconds, or null (Windows rows carry a display string instead).
function etimeMs(etime) {
  const m = String(etime).match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return null;
  return ((+(m[1] || 0)) * 86400 + (+(m[2] || 0)) * 3600 + (+m[3]) * 60 + (+m[4])) * 1000;
}
// ps etime -> "14s", "2m05", "1h12"
function shortEtime(etime) {
  const ms = etimeMs(etime);
  return ms == null ? etime : ago(ms);
}

// Processes Codex started for shell commands: its own children, and those of its helpers.
function codexCommandProcs(root) {
  const out = [];
  for (const k of root.kids) {
    if (rootKind(k.command) || !interesting(k)) continue;
    if (isHelper(k.command)) out.push(...k.kids.filter(interesting));
    else out.push(k);
  }
  return out;
}

// Was this process started by this Codex shell call? It started after the call (ps and the log both have
// one-second resolution), and its command fits the call's: Codex runs `zsh -lc <cmd>`, and the shell often
// execs the last program, so only that program's arguments or name may be left.
function startedWith(call, proc, now) {
  const age = etimeMs(proc.etime);
  if (age != null && now - age < call.start - 3000) return false;
  const c = normCmd(call.command || '');
  const pc = cleanCommand(proc.command).replace(/^\/bin\/(?:ba|z)?sh -l?c /, '');
  if (!c || !pc) return false;
  if (c.includes(pc) || pc.includes(c)) return true;
  const [argv0, ...rest] = pc.split(' ');
  const args = rest.join(' ');
  if (args.length >= 6) return c.includes(args); // real arguments must be in the call's command
  const base = (w) => w.split('/').pop().toLowerCase().replace(/[\d.]+$/, '');
  const b = base(argv0);
  return !!b && c.split(/[\s;&|()]+/).some((w) => base(w) === b);
}

// Deepest running descendant, for wrappers: what is actually executing right now.
function leafProgram(p) {
  let cur = p;
  while (cur.kids.length) {
    const next = cur.kids.filter(interesting);
    if (!next.length) break;
    cur = next[next.length - 1];
  }
  if (cur === p) return '';
  const first = cleanCommand(cur.command).split(' ')[0] || '';
  return first.split('/').pop().replace(/-[0-9a-f]{16}$/, '');
}
function cpuOf(p) {
  // CPU of the busiest process in the subtree: what tells a stuck job from a working one.
  let best = p.cpu || 0;
  const walk = (q) => { for (const k of q.kids) { if ((k.cpu || 0) > best) best = k.cpu; walk(k); } };
  walk(p);
  return best;
}
function cpuLabel(p) {
  const c = cpuOf(p);
  return c >= 1 ? `${Math.round(c)}% ` : '';
}

// Raw process rows: [{pid, ppid, etime, command}]. `ps` on macOS/Linux, PowerShell on Windows.
function listProcesses() {
  return new Promise((resolve) => {
    if (IS_WINDOWS) {
      const script = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CreationDate,CommandLine | ConvertTo-Json -Compress';
      cp.execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
        if (err) return resolve(null);
        let rows;
        try { rows = JSON.parse(stdout); } catch { return resolve(null); }
        if (!Array.isArray(rows)) rows = rows ? [rows] : [];
        const now = Date.now();
        resolve(rows.map((r) => {
          const m = String(r.CreationDate || '').match(/(\d{13})/); // "/Date(1699999999999)/"
          const start = m ? +m[1] : null;
          return { pid: +r.ProcessId, ppid: +r.ParentProcessId, etime: start ? ago(now - start) : '', command: r.CommandLine || '' };
        }));
      });
      return;
    }
    cp.execFile('ps', ['-axo', 'pid=,ppid=,etime=,%cpu=,command='], { maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      const rows = [];
      for (const line of stdout.split('\n')) {
        const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+(.*)$/);
        if (m) rows.push({ pid: +m[1], ppid: +m[2], etime: m[3], cpu: +m[4], command: m[5] });
      }
      resolve(rows);
    });
  });
}

function scanProcesses() {
  return listProcesses().then((rows) => {
      // available=false: no process table on this platform; sessions are then judged by their events only.
      if (!rows) return { roots: [], byPid: new Map(), available: false };
      const byPid = new Map();
      const children = new Map();
      for (const r of rows) {
        if (!r.pid || quotaProbes.has(r.pid)) continue; // not the codex we start to read the quota
        const p = { ...r, kids: [] };
        byPid.set(p.pid, p);
        if (!children.has(p.ppid)) children.set(p.ppid, []);
        children.get(p.ppid).push(p);
      }
      for (const p of byPid.values()) p.kids = children.get(p.pid) || [];
      const roots = [];
      for (const p of byPid.values()) {
        if (!rootKind(p.command)) continue;
        const parent = byPid.get(p.ppid);
        if (parent && rootKind(parent.command)) continue; // nested agent binary: not a root
        p.kind = rootKind(p.command);
        roots.push(p);
      }
      return { roots, byPid, available: true };
  });
}

// Prune noise: hook scripts, the ps we just ran, and empty wrappers.
function interesting(p) {
  const c = p.command;
  if (/log-event\.sh/.test(c)) return false;
  if (/^ps -axo/.test(c)) return false;
  if (/^\/bin\/zsh -c source .*shell-snapshots.* && eval '(true|pwd -P|ls .*)' /.test(c)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Tree
// ---------------------------------------------------------------------------
function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
}

// A call whose summary is the agent's own description, not just the start of its command.
function isDescribed(ev) {
  return !!ev.summary && !(ev.command && normCmd(ev.command).startsWith(normCmd(ev.summary)));
}

// A call shown by its command text, for want of a description.
function isCommandText(ev) {
  return !!ev.command && !isDescribed(ev);
}

// File tools: show only the file name; undescribed commands: compacted; everything else: as logged.
function shortSummary(ev) {
  const sum = ev.summary || '';
  if (isCommandText(ev)) return compactCommand(ev.command);
  if (['Read', 'Edit', 'Write', 'NotebookEdit', 'Glob', 'Grep'].includes(ev.tool) && sum.startsWith('/')) return sum.split('/').pop();
  return sum || ev.tool || '';
}

// Theme colors contributed in package.json (pastel defaults, overridable in workbench.colorCustomizations).
const COLOR = {
  working: () => new vscode.ThemeColor('agentActivity.working'),
  attention: () => new vscode.ThemeColor('agentActivity.attention'),
  error: () => new vscode.ThemeColor('agentActivity.error'),
  denied: () => new vscode.ThemeColor('agentActivity.denied'),
  idle: () => new vscode.ThemeColor('agentActivity.idle'),
  background: () => new vscode.ThemeColor('agentActivity.background'),
  claude: () => new vscode.ThemeColor('agentActivity.claude'),
  codex: () => new vscode.ThemeColor('agentActivity.codex'),
  kimi: () => new vscode.ThemeColor('agentActivity.kimi'),
};
// A live session's icon takes its agent's color; the icon's shape says what the session is doing.
const AGENTS = ['claude', 'codex', 'kimi'];
function agentColor(kind) { return (AGENTS.includes(kind) ? COLOR[kind] : COLOR.working)(); }

function currentWorkspaceRoots() {
  const folders = (vscode.workspace && vscode.workspace.workspaceFolders) || [];
  return folders.map((f) => (f.uri && f.uri.fsPath) || '').filter(Boolean);
}
function isCurrent(cwd, roots) {
  return roots.some((r) => cwd === r || cwd.startsWith(r + path.sep) || r.startsWith(cwd + path.sep));
}

class Node extends vscode.TreeItem {
  constructor(label, state, opts = {}) {
    super(label, state);
    Object.assign(this, opts);
  }
}

class Provider {
  constructor(events) {
    this.events = events;
    this.procs = { roots: [], byPid: new Map(), available: true };
    this.hidden = new Set(); // session ids hidden by the user (until the extension restarts)
    this.meta = new Map(); // session id -> what the agent says about it (AgentMeta)
    this.adopted = []; // live sessions with no hook events (adoptSessions)
    this.mediaDir = null; // set by activate(); custom SVG icons live there
    this.paused = new Set(); // pids we sent SIGSTOP to
    this._em = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._em.event;
  }
  refresh() { this._em.fire(); }
  getTreeItem(n) { return n; }

  liveSessions() {
    const stale = cfg().get('staleMinutes', 15) * 60 * 1000;
    const now = Date.now();
    const out = [];
    for (const s of [...this.events.sessions.values(), ...this.adopted]) {
      if (this.hidden.has(s.id)) continue;
      const known = this.procs.available && s.agentPid;
      const alive = known ? this.procs.byPid.has(s.agentPid) : !s.ended; // no process table: trust the events
      if (s.ended && !alive) continue;
      if (known && !alive && now - s.lastTs > stale) continue;
      out.push({ ...s, alive });
    }
    out.sort((a, b) => b.lastTs - a.lastTs);
    return out;
  }

  procChildrenAll(root) {
    const out = [];
    const walk = (p) => { for (const k of p.kids) { out.push(k); walk(k); } };
    walk(root);
    return out;
  }

  // Which logged call (running or recent) launched this process, if any.
  callFor(p) {
    for (const s of this.events.sessions.values()) {
      for (const r of s.running.values()) if (sameCommand(r, p)) return r;
      for (const r of s.recent) if (sameCommand(r, p)) return r;
    }
    return null;
  }

  // The processes under a session's agent, each paired with the running call that started it: such a call and
  // its process are one line in the tree. `rest` are the processes no running call accounts for.
  sessionProcs(s) {
    const root = s.agentPid ? this.procs.byPid.get(s.agentPid) : null;
    const procs = root ? this.procChildren(root) : [];
    const byCall = new Map();
    const claimed = new Set();
    // Oldest call first, so it keeps its process when a newer one has the same command text.
    for (const r of s.running.values()) {
      const p = procs.find((q) => q.pid === r.pid && !claimed.has(q.pid)) || matchProcess(r, procs, claimed);
      if (p) { claimed.add(p.pid); byCall.set(r, p); }
    }
    // A shared host (VS Code's extension host, for Kimi Code) has children that are not this session's.
    return { byCall, rest: s.sharedHost ? [] : procs.filter((p) => !claimed.has(p.pid)) };
  }

  procChildren(root) {
    const out = [];
    for (const k of root.kids) {
      if (!interesting(k)) continue;
      if (isHelper(k.command)) { out.push(...this.procChildren(k)); continue; }
      if (compactCommand(k.command) === compactCommand(root.command)) { out.push(...this.procChildren(k)); continue; }
      out.push(k);
    }
    return out;
  }

  getChildren(n) {
    if (!n) return this.topLevel();
    if (n.kind === 'session') return this.sessionChildren(n.s);
    if (n.kind === 'group') return n.items;
    if (n.kind === 'process') return this.procChildren(n.p).map((k) => this.procNode(k, n.id));
    return [];
  }

  topLevel() {
    const sessions = this.liveSessions();
    const claimed = new Set(sessions.map((s) => s.agentPid));
    // Group sessions by working directory (one node per project).
    const byProject = new Map();
    for (const s of sessions) {
      const key = s.cwd || '?';
      if (!byProject.has(key)) byProject.set(key, []);
      byProject.get(key).push(s);
    }
    const nodes = [];
    const here = currentWorkspaceRoots();
    const entries = [...byProject].sort((a, b) => Number(isCurrent(b[0], here)) - Number(isCurrent(a[0], here)));
    for (const [cwd, list] of entries) {
      const running = list.reduce((n, s) => n + inFlight(s).total, 0);
      const blocked = list.filter(isBlocked).length;
      list.sort((a, b) => Number(isBlocked(b)) - Number(isBlocked(a)) || b.lastTs - a.lastTs);
      const items = list.map((s) => this.sessionNode(s));
      const current = isCurrent(cwd, here);
      const color = blocked ? COLOR.attention() : running ? COLOR.working() : current ? COLOR.working() : COLOR.idle();
      nodes.push(new Node(path.basename(cwd) || cwd, vscode.TreeItemCollapsibleState.Expanded, {
        kind: 'group', items, id: `project:${cwd}`,
        description: `${list.length} session${list.length > 1 ? 's' : ''}${running ? ' · ' + running + ' running' : ''}${blocked ? ' · ' + blocked + ' needs you' : ''}`,
        tooltip: current ? `${cwd}\nthis workspace` : cwd,
        iconPath: new vscode.ThemeIcon(blocked ? 'bell' : running ? 'sync~spin' : current ? 'folder-active' : 'folder', color),
      }));
    }
    // Agent processes that never emitted a hook event (older sessions, other tools).
    const orphans = this.procs.roots.filter((r) => !claimed.has(r.pid) && this.procChildren(r).length);
    if (orphans.length) {
      nodes.push(new Node('Other agent processes', vscode.TreeItemCollapsibleState.Expanded, {
        kind: 'group', id: 'orphans',
        items: orphans.map((r) => this.procNode(r, 'orphans')),
        iconPath: new vscode.ThemeIcon('server-process'),
      }));
    }
    if (!nodes.length) {
      nodes.push(new Node('Nothing running', vscode.TreeItemCollapsibleState.None, {
        kind: 'leaf', id: 'empty',
        description: fs.existsSync(logPath()) ? '' : 'no event log yet: run "Agent Activity: Install hooks"',
        iconPath: new vscode.ThemeIcon('check'),
      }));
    }
    return nodes;
  }

  // Custom SVG icons (media/<name>-light.svg, media/<name>-dark.svg); null when not one of ours or outside VS Code.
  svgIcon(name, kind) {
    if (!this.mediaDir || !['zzz', 'compact'].includes(name)) return null;
    const base = AGENTS.includes(kind) ? `${name}-${kind}` : name;
    return { light: vscode.Uri.file(path.join(this.mediaDir, `${base}-light.svg`)), dark: vscode.Uri.file(path.join(this.mediaDir, `${base}-dark.svg`)) };
  }

  sessionNode(s) {
    const running = inFlight(s).total;
    const meta = this.meta.get(s.id);
    // Until it has a title, Claude Code names a session "<project>-<xx>"; under the project node the project part is noise.
    const dir = path.basename(s.cwd || '');
    const placeholder = !!(meta && meta.name && dir && meta.name.startsWith(dir + '-') && !/\s/.test(meta.name));
    const name = meta && meta.name ? (placeholder ? `session ${meta.name.slice(dir.length + 1)}` : meta.name) : '';
    // The title the agent gave the session is the one its own panel shows, and it stays put. The last prompt
    // changes with every "continue": it only stands in until there is a title, and is in the tooltip.
    const prompt = s.title ? endEllipsis(s.title, 240) : ''; // a transcript's prompt has no length limit
    const title = name && !placeholder ? name : prompt || name || `session ${s.id.slice(0, 6)}`;
    const now = Date.now();
    let state, icon, color;
    if (isBlocked(s)) { state = `needs you: ${s.attention.msg}`; icon = 'bell'; color = COLOR.attention(); }
    else if (s.failure && s.idle && !s.ended) { state = `stopped: ${middleEllipsis(s.failure.msg, 60)}`; icon = 'error'; color = COLOR.error(); }
    else if (s.ended) { state = 'ended'; icon = 'circle-outline'; color = COLOR.idle(); }
    else if (!s.alive) { state = 'no process'; icon = 'circle-outline'; color = COLOR.idle(); }
    else if (s.compacting) { state = 'compacting context'; icon = 'compact'; color = agentColor(s.kind); }
    else if (running) { state = `${running} running`; icon = 'sync~spin'; color = agentColor(s.kind); }
    else if (s.idle || (meta && meta.status === 'idle')) { state = s.attention ? 'waiting for you' : 'idle'; icon = 'zzz'; color = agentColor(s.kind); }
    else { state = 'thinking'; icon = 'sync~spin'; color = agentColor(s.kind); }
    // The row says how long; how many calls and which one was last are in the tooltip.
    const inTurn = !s.idle && !s.ended && s.turnStart;
    const turn = inTurn ? ` · ${ago(now - s.turnStart)}` : '';
    const last = s.recent[0];
    const lastHint = last && !s.ended && !turn ? ` · ${ago(now - last.end)} ago` : '';
    const m = meta || {};
    const tip = [s.cwd, prompt ? `last prompt: ${prompt}` : '', inTurn ? `turn ${ago(now - s.turnStart)} · ${s.turnCalls} calls` : '',
      last && !s.ended ? `last call: ${last.tool} ${ago(now - last.end)} ago` : '', `session ${s.id}`, `${s.kind} pid ${s.agentPid || '?'}`, m.name ? `name ${m.name}` : '',
      m.model ? `model ${m.model}` : '', m.tokens ? `tokens ${m.tokens.toLocaleString()}` : '', m.branch ? `branch ${m.branch}` : '',
      s.permissionMode ? `permissions ${s.permissionMode}` : '', s.effort || m.effort ? `effort ${s.effort || m.effort}` : '',
      s.adopted && s.kind !== 'kimi' ? (s.kind === 'codex' ? 'no hook events: read from its rollout file (approve the Codex hooks with /hooks for live calls and processes)'
        : 'no hook events: read from its transcript and session file') : '',
      s.attention ? `\n${s.attention.msg}` : '', s.failure ? `\n${s.failure.msg}` : ''].filter(Boolean).join('\n');
    // Nothing to show under it: no arrow, no "nothing running" line.
    const root = s.agentPid ? this.procs.byPid.get(s.agentPid) : null;
    const empty = !running && !s.recent.length && !(root && !s.sharedHost && this.procChildren(root).length);
    return new Node(fit(title, 1), empty ? vscode.TreeItemCollapsibleState.None : running || isBlocked(s) ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed, {
      kind: 'session', s, id: `session:${s.id}`,
      description: `${state}${turn}${lastHint}`,
      tooltip: tip,
      iconPath: this.svgIcon(icon, s.kind) || new vscode.ThemeIcon({ zzz: 'circle-outline', compact: 'fold' }[icon] || icon, color),
      contextValue: 'session',
      command: { command: 'agentActivity.openSession', title: 'Open session', arguments: [s] },
    });
  }

  // A running call. With its process `p` (see sessionProcs) it is that process too: what runs under it, its CPU,
  // and the pause and kill actions.
  callNode(r, now, base, p) {
    const isBg = !!r.bg;
    const icon = r.tool === 'Bash' ? 'terminal' : r.tool === 'Agent' ? 'hubot' : r.tool === 'Workflow' ? 'type-hierarchy' : r.tool === 'AskUserQuestion' ? 'question' : 'tools';
    const kids = p ? this.procChildren(p) : [];
    const paused = !!p && this.paused.has(p.pid);
    const leaf = p ? leafProgram(p) : '';
    const live = p ? `${leaf ? ' → ' + leaf : ''}${cpuOf(p) >= 1 ? ' ' + Math.round(cpuOf(p)) + '%' : ''}` : '';
    return new Node(fit(shortSummary(r), base.includes('/agent:') ? 3 : 2, isCommandText(r)), kids.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None, {
      kind: p ? 'process' : 'leaf', p, ev: r, id: `${base}/call:${r.key || r.tool_use_id || r.start}`,
      description: `${paused ? 'PAUSED · ' : ''}${r.tool}${isBg ? ' bg' + (r.pid ? ' pid ' + r.pid : '') : ''} ${ago(now - r.start)}${live ? ' ·' + live : ''}`,
      tooltip: `${r.tool}\n${r.summary}\nstarted ${new Date(r.start).toLocaleTimeString()}${r.command ? '\n\n' + r.command : ''}${p ? `\n\npid ${p.pid}  ppid ${p.ppid}  elapsed ${p.etime}` : ''}`,
      iconPath: new vscode.ThemeIcon(paused ? 'debug-pause' : icon, paused ? COLOR.denied() : isBg ? COLOR.background() : COLOR.working()),
      contextValue: !p ? 'tool' : paused ? 'pausedProcess' : IS_WINDOWS ? 'processNoPause' : 'process',
      command: { command: 'agentActivity.openItem', title: 'Open', arguments: [r] },
    });
  }

  sessionChildren(s) {
    const now = Date.now();
    const out = [];
    // Direct calls (not made by a sub-agent, and not the Agent call that a sub-agent node already represents).
    const base = `session:${s.id}`;
    const { byCall, rest: procs } = this.sessionProcs(s);
    for (const r of s.running.values()) {
      if ((r.agent_id && s.agents.has(r.agent_id)) || (r.agentId && s.agents.has(r.agentId))) continue;
      out.push(this.callNode(r, now, base, byCall.get(r)));
    }
    for (const [id, a] of s.agents) {
      const calls = [...s.running.values()].filter((r) => r.agent_id === id);
      // Codex names its sub-agents ("Laplace"); the nickname stands in when no Agent call gave a task.
      const am = this.meta.get(id) || {};
      const nick = am.nickname ? `${am.nickname}${am.role ? ' (' + am.role + ')' : ''}` : '';
      const label = a.task ? a.task.replace(/\s*\[[^\]]*\]$/, '') : nick || `agent ${a.agent_type || ''}`.trim();
      out.push(new Node(fit(label, 2), calls.length ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None, {
        kind: 'group', id: `${base}/agent:${id}`, items: calls.map((r) => this.callNode(r, now, `${base}/agent:${id}`, byCall.get(r))),
        description: `${a.agent_type || 'sub-agent'} ${ago(now - a.start)}${calls.length ? ' · ' + calls.length + ' running' : ''}`,
        tooltip: `sub-agent ${a.agent_id || ''}\n${a.agent_type || ''}\n${a.task || ''}`,
        iconPath: new vscode.ThemeIcon('hubot', COLOR.working()),
      }));
    }
    // Processes no running call accounts for: left by a finished call, or started outside a call.
    if (procs.length) {
      out.push(new Node('Processes', vscode.TreeItemCollapsibleState.Expanded, {
        kind: 'group', id: `${base}/procs`, items: procs.map((p) => this.procNode(p, base)),
        description: String(procs.length),
        iconPath: new vscode.ThemeIcon('server-process'),
      }));
    }
    if (s.recent.length) {
      out.push(new Node('Recent', vscode.TreeItemCollapsibleState.Collapsed, {
        kind: 'group', id: `${base}/recent`,
        items: s.recent.map((r) => {
          const status = r.denied ? 'denied' : r.lost ? 'no result' : !r.ok ? (r.exit_code != null ? `exit ${r.exit_code}` : r.interrupted ? 'interrupted' : 'failed') : '';
          const tag = `${r.tool}${r.background ? ' bg' : ''}${r.agent_id ? ' agent' : ''}`;
          return new Node(fit(shortSummary(r), 3, isCommandText(r)), vscode.TreeItemCollapsibleState.None, {
            kind: 'leaf', ev: r, id: `${base}/recent:${r.tool_use_id || r.end}`,
            description: `${status ? status + ' · ' : ''}${tag} ${ago(r.end - r.start)} · ${new Date(r.end).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
            tooltip: r.denied ? `PERMISSION DENIED\n${r.summary}` : r.error ? `${r.tool} ${status}\n${r.summary}\n\n${r.error}` : `${r.tool}\n${r.summary}${r.command ? '\n\n' + r.command : ''}`,
            iconPath: new vscode.ThemeIcon(r.lost ? 'circle-outline' : r.ok ? 'check' : r.denied ? 'circle-slash' : 'error', r.ok ? COLOR.idle() : r.denied ? COLOR.denied() : COLOR.error()),
            contextValue: 'tool',
            command: { command: 'agentActivity.openItem', title: 'Open', arguments: [r] },
          });
        }),
        iconPath: new vscode.ThemeIcon('history'),
      }));
    }
    if (!out.length) {
      out.push(new Node('nothing running', vscode.TreeItemCollapsibleState.None, { kind: 'leaf', id: `${base}/empty`, iconPath: new vscode.ThemeIcon('check', COLOR.idle()) }));
    }
    return out;
  }

  procNode(p, base = '') {
    const cmd = cleanCommand(p.command);
    const kids = this.procChildren(p);
    const leaf = leafProgram(p);
    const rk = rootKind(p.command);
    const paused = this.paused.has(p.pid);
    const call = rk ? null : this.callFor(p);
    const described = !rk && call && isDescribed(call);
    const label = rk ? `${rk}${/app-server/.test(p.command) ? ' app-server' : ''}` : described ? call.summary : compactCommand(p.command);
    const depth = 3 + (base.match(/\/pid:/g) || []).length;
    return new Node(fit(label, depth, !described), kids.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None, {
      kind: 'process', p, id: `${base}/pid:${p.pid}`,
      description: `${paused ? 'PAUSED · ' : ''}${rk ? 'pid ' + p.pid + ' · ' : ''}${call && call.bg ? 'bg · ' : ''}${leaf ? '→ ' + leaf + ' ' : ''}${cpuLabel(p)}${shortEtime(p.etime)}`,
      tooltip: `${cmd}\n\npid ${p.pid}  ppid ${p.ppid}  elapsed ${p.etime}`,
      iconPath: new vscode.ThemeIcon(paused ? 'debug-pause' : isAgentRoot(p.command) ? 'circle-filled' : 'terminal', paused ? COLOR.denied() : call && call.bg ? COLOR.background() : cpuOf(p) >= 1 ? COLOR.working() : COLOR.idle()),
      contextValue: rk ? 'agentProcess' : paused ? 'pausedProcess' : IS_WINDOWS ? 'processNoPause' : 'process',
    });
  }
}

// The status bar line, counted as the tree lists things: a call and its process are one command, and only the
// processes no call accounts for are "proc".
function statusSummary(provider) {
  let cmds = 0, agents = 0, procs = 0, blocked = 0;
  for (const s of provider.liveSessions()) {
    const f = inFlight(s);
    cmds += f.calls;
    agents += f.agents;
    if (isBlocked(s)) blocked += 1;
    procs += provider.sessionProcs(s).rest.length;
  }
  const parts = [[cmds, 'cmd'], [agents, 'agent'], [procs, 'proc']].filter(([n]) => n).map(([n, w]) => `${n} ${w}`);
  const text = blocked ? `Agents: ${blocked} need${blocked > 1 ? '' : 's'} you` : parts.length ? `Agents: ${parts.join(' · ')}` : 'Agents: idle';
  return { text, blocked: blocked > 0, busy: parts.length > 0 };
}

// ---------------------------------------------------------------------------
// Text rendering (tree.txt next to the log, and `node extension.js --dump`)
// ---------------------------------------------------------------------------
function renderTree(provider) {
  const lines = [];
  const walk = (nodes, depth) => {
    for (const n of nodes) {
      const label = typeof n.label === 'string' ? n.label : (n.label && n.label.label) || '';
      lines.push(`${'  '.repeat(depth)}${label}${n.description ? '  [' + n.description + ']' : ''}`);
      if (n.collapsibleState !== vscode.TreeItemCollapsibleState.None) walk(provider.getChildren(n), depth + 1);
    }
  };
  walk(provider.getChildren(), 0);
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// What the agents publish about themselves, read without their help. None of it is a documented
// format: every read is guarded, and a missing or changed file only means less detail.
//   Claude Code: ~/.claude/sessions/<pid>.json, one per live session (what `claude agents --json` reads):
//     name, status busy | waiting | idle, waitingFor.
//   Codex: ~/.codex/session_index.jsonl (thread renames), state_N.sqlite (threads: name, model, tokens,
//     branch, sub-agent nicknames), and each thread's rollout file (how its last turn ended).
// ---------------------------------------------------------------------------
const ROLLOUT_TAIL = 16 * 1024 * 1024; // first read of a rollout: enough to reach the start of a long turn
const ROLLOUT_CALLS = 2000;
const ROLLOUT_RECENT = 20; // finished calls kept per rollout, for a session seen through its rollout only
// Tool calls as the model makes them, and their outputs: what a session without hooks is running right now.
const ROLLOUT_RESPONSES = /"type":"(custom_tool_call|function_call|custom_tool_call_output|function_call_output)"/;

// What a rollout tool call is about. Code-mode cells (`exec`) are JavaScript calling tools: show the first
// shell command, else the first tool called.
function rolloutCall(p) {
  const name = p.name || '';
  let args = p.arguments || p.input || '';
  if (name === 'exec_command' || name === 'shell') {
    try { const a = JSON.parse(args); return { tool: 'Bash', summary: String(a.cmd || a.command || name) }; } catch { return { tool: 'Bash', summary: name }; }
  }
  if (name !== 'exec') return { tool: name || 'tool', summary: name || 'tool' };
  const cmd = args.match(/cmd:\s*"((?:[^"\\]|\\.)*)"/);
  if (cmd) {
    let c = cmd[1];
    try { c = JSON.parse('"' + c + '"'); } catch { /* keep it escaped */ }
    return { tool: 'Bash', summary: c };
  }
  const t = args.match(/tools\.([\w$]+)\(/);
  return { tool: t ? t[1] : 'exec', summary: t ? t[1] : 'code cell' };
}

// A finished call worth listing under Recent, from a rollout item_completed.
function rolloutRecent(p, at) {
  const it = p.item || {};
  const end = p.completed_at_ms || at;
  const start = p.started_at_ms || end;
  const code = it.exit_code != null && it.exit_code !== '' ? Number(it.exit_code) : null;
  const ok = it.status !== 'failed' && (code == null || code === 0);
  const base = { tool_use_id: it.id, start, end, ok, exit_code: code };
  if (it.type === 'CommandExecution') {
    const c = Array.isArray(it.command) ? it.command[it.command.length - 1] : String(it.command || '');
    return { ...base, tool: 'Bash', summary: c, command: c, error: ok ? null : String(it.stderr || '').slice(-400) };
  }
  if (it.type === 'FileChange') {
    const files = it.changes && typeof it.changes === 'object' ? Object.keys(it.changes) : [];
    return { ...base, tool: 'apply_patch', summary: files[0] || 'patch' };
  }
  if (it.type === 'McpToolCall') return { ...base, tool: [it.server, it.tool].filter(Boolean).join('__') || 'mcp', summary: it.tool || 'mcp' };
  if (it.type === 'WebSearch') return { ...base, tool: 'web_search', summary: it.query || 'web search' };
  return null;
}
const ROLLOUT_EVENTS = /"(task_started|task_complete|turn_aborted|mcp_tool_call_end|patch_apply_end|web_search_end|exec_command_end|item_completed)"/;

// A rollout event_msg that records the end of a tool call, as {id, ok, error, exitCode}. Legacy threads write
// <kind>_end events (shell commands have none in practice: the process scan covers them); paginated threads
// write item_completed.
function callEnd(p) {
  const text = (x) => (typeof x === 'string' ? x : x == null ? '' : JSON.stringify(x)).slice(-400);
  switch (p.type) {
    case 'mcp_tool_call_end': {
      const res = p.result || {};
      const ok = !!res.Ok && !res.Ok.isError;
      const content = res.Ok && Array.isArray(res.Ok.content) && res.Ok.content[0] ? res.Ok.content[0].text : null;
      return p.call_id ? { id: p.call_id, ok, error: ok ? null : text(res.Err || content || 'tool error') } : null;
    }
    case 'patch_apply_end':
      return p.call_id ? { id: p.call_id, ok: p.success !== false, error: p.success === false ? text(p.stderr || 'patch failed') : null } : null;
    case 'web_search_end':
      return p.call_id ? { id: p.call_id, ok: true } : null;
    case 'exec_command_end':
      return p.call_id ? { id: p.call_id, ok: p.exit_code === 0, exitCode: p.exit_code, error: p.exit_code === 0 ? null : text(p.stderr) } : null;
    case 'item_completed': {
      const it = p.item || {};
      if (!it.id || !['CommandExecution', 'McpToolCall', 'FileChange', 'WebSearch'].includes(it.type)) return null;
      const code = it.exit_code != null && it.exit_code !== '' ? Number(it.exit_code) : null;
      const ok = it.status !== 'failed' && (code == null || code === 0);
      return { id: it.id, ok, exitCode: code, error: ok ? null : text(it.stderr || it.error || 'failed') };
    }
    default:
      return null;
  }
}

// Claude Code transcript: ~/.claude/projects/<cwd with every non-alphanumeric as "-">/<session id>.jsonl
function claudeTranscript(cwd, sessionId) {
  if (!cwd || !sessionId) return null;
  return path.join(os.homedir(), '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), `${sessionId}.jsonl`);
}
// What a Claude Code tool call is about: the same choice the hook makes for its summary.
function claudeSummary(name, input) {
  const i = input || {};
  const clip = (x) => String(x == null ? '' : x).slice(0, 240);
  if (name === 'Bash' || name === 'Monitor') return clip(i.description || i.command);
  if (name === 'Agent') return clip(`${i.description || 'agent'} [${i.subagent_type || 'general'}]`);
  if (name === 'Workflow') return clip(i.name || 'workflow');
  if (name === 'Skill') return clip(i.skill);
  return clip(i.file_path || i.pattern || i.path || i.url || '');
}
const TRANSCRIPT_LINE_MAX = 4 * 1024 * 1024; // longer lines (huge tool results) are only scanned for their ids

// ---------------------------------------------------------------------------
// Kimi Code (CLI and VS Code extension), read without hooks from ~/.kimi-code:
//   locks/sessions/<id>.lock: {pid, startedAt, clientIdentity}, while a process holds the session open.
//   sessions/<workspace>/<id>/state.json: title, lastPrompt, cwd, agents.
//   sessions/<workspace>/<id>/agents/<main | sub-agent>/wire.jsonl: one record per line, append-only. Turns, tool
//     calls and results, approvals and questions, background tasks with their pid.
// The VS Code extension has no process of its own: its pid is VS Code's extension host.
// Not a documented format: an unknown record is ignored, and a session that cannot be read is left out.
// ---------------------------------------------------------------------------
const KIMI_RECORDS = /"type":\s*"(turn\.prompt|turn\.ended|tool\.call|tool\.result|interaction\.request|interaction\.resolved|task\.started|task\.terminated|full_compaction\.\w+|context\.apply_compaction|usage\.record)"/;
const text = (x) => (typeof x === 'string' ? x : '');

// Applies one wire.jsonl record to what is known of that agent (see readKimiLog).
function applyKimi(r, j) {
  const at = Number(j.time) || Date.now();
  const done = (c) => { r.recent = [c, ...r.recent.filter((x) => x.tool_use_id !== c.tool_use_id)].slice(0, ROLLOUT_RECENT); };
  const over = () => { r.open.clear(); r.asks.clear(); r.compacting = false; };
  const e = j.type === 'context.append_loop_event' ? j.event || {} : j;
  switch (e.type) {
    case 'turn.prompt':
      over();
      r.turn = { status: 'inProgress', at, error: null };
      r.turnCalls = 0;
      r.input = (Array.isArray(j.input) ? j.input : []).map((c) => text(c && c.text)).join(' ');
      break;
    case 'turn.ended': {
      over();
      const err = j.error || {};
      const failed = j.reason === 'failed' || j.reason === 'blocked';
      r.turn = { status: failed ? 'failed' : 'completed', at, error: failed ? text(err) || text(err.message) || text(err.code) || `turn ${j.reason}` : null };
      break;
    }
    case 'tool.call': {
      if (!text(e.toolCallId)) break;
      const args = e.args && typeof e.args === 'object' ? e.args : {};
      const tool = text(e.name) || 'tool';
      r.open.set(e.toolCallId, { tool, tool_use_id: e.toolCallId, key: e.toolCallId, start: at, summary: claudeSummary(tool, args) || text(args.query).slice(0, 240),
        command: tool === 'Bash' ? text(args.command).slice(0, 600) : null, prompt: tool === 'Agent' ? text(args.prompt) : '' });
      if (r.open.size > 50) r.open.delete(r.open.keys().next().value);
      r.turnCalls += 1;
      break;
    }
    case 'tool.result': {
      const c = r.open.get(e.toolCallId);
      r.open.delete(e.toolCallId);
      // A background command answers at once: it ends with its task.
      if (!c || [...r.tasks.values()].some((t) => t.tool_use_id === c.tool_use_id)) break;
      const res = e.result || {};
      const ok = res.isError !== true;
      const out = typeof res.output === 'string' ? res.output : JSON.stringify(res.output || '');
      const code = ok ? null : out.match(/exit code:? (\d+)\D*$/i);
      done({ ...c, end: at, ok, error: ok ? null : out.slice(-400), exit_code: code ? Number(code[1]) : null });
      break;
    }
    case 'interaction.request': {
      const q = j.request || {};
      const what = text(q.display && q.display.description) || text(q.action) || text(q.toolName);
      r.asks.set(j.id, { t: at, msg: j.kind === 'approval' ? `permission: ${what.replace(/\s+/g, ' ').slice(0, 240)}` : j.kind === 'question' ? 'question' : 'waiting for you' });
      break;
    }
    case 'interaction.resolved':
      r.asks.delete(j.id);
      break;
    case 'task.started': {
      const t = j.info || {};
      if (t.kind !== 'process' || !t.detached || !t.taskId) break;
      const id = text(t.parentToolCallId) || String(t.taskId);
      r.tasks.set(t.taskId, { tool: 'Bash', tool_use_id: id, key: String(t.taskId), start: Number(t.startedAt) || at, summary: (text(t.description).replace(/^Bash: [\s\S]*/, '') || text(t.command)).slice(0, 240), // "Bash: <command>" when it was given none
        command: text(t.command).slice(0, 600), bg: true, background: true, pid: Number(t.pid) || null });
      r.open.delete(id);
      r.recent = r.recent.filter((x) => x.tool_use_id !== id);
      break;
    }
    case 'task.terminated': {
      const t = j.info || {};
      const c = r.tasks.get(t.taskId);
      r.tasks.delete(t.taskId);
      if (c) done({ ...c, bg: false, end: Number(t.endedAt) || at, ok: t.status === 'completed', exit_code: t.exitCode != null && t.exitCode !== 0 ? Number(t.exitCode) : null });
      break;
    }
    case 'full_compaction.begin':
      r.compacting = true;
      break;
    case 'full_compaction.complete':
    case 'full_compaction.cancel':
    case 'context.apply_compaction':
      r.compacting = false;
      break;
    case 'usage.record':
      r.model = text(j.model).split('/').pop() || r.model;
      break;
    default: // a record of another kind that quotes one of these types
  }
}

// A live Kimi Code session as the tree shows it, or null when the process that held it is gone.
function kimiSession(m, procs) {
  const now = Date.now();
  const host = procs.available ? procs.byPid.get(m.pid) : null;
  if (!host) return null;
  const age = etimeMs(host.etime);
  if (age != null && m.lockedAt && now - age > m.lockedAt + 5000) return null; // left by a crash, and the pid was reused
  // A turn from before the lock was cut short with the process that ran it.
  const busy = (log) => !!log.turn && log.turn.status === 'inProgress' && log.turn.at >= m.lockedAt - 2000;
  const { log } = m;
  const s = blankSession(m.id, 'kimi');
  Object.assign(s, { cwd: m.cwd, agentPid: m.pid, adopted: true, sharedHost: true, idle: !busy(log), title: /^\s*</.test(m.prompt) ? '' : m.prompt.replace(/\s+/g, ' ').trim(),
    lastTs: Math.max(m.updatedAt, log.turn ? log.turn.at : 0), recent: log.recent.slice(0, cfg().get('recentCount', 8)) });
  if (!s.idle) Object.assign(s, { turnStart: log.turn.at, turnCalls: log.turnCalls, compacting: log.compacting });
  if (log.turn && log.turn.status === 'failed') s.failure = { msg: log.turn.error, t: log.turn.at };
  const asks = [];
  const add = (l, agentId) => {
    if (busy(l)) {
      for (const c of l.open.values()) s.running.set(c.key, { ...c, agent_id: agentId });
      asks.push(...l.asks.values());
    }
    for (const t of l.tasks.values()) if (t.pid ? procs.byPid.has(t.pid) : t.start >= m.lockedAt) s.running.set(t.key, { ...t, agent_id: agentId });
  };
  add(log, null);
  for (const sub of m.subs) {
    if (!busy(sub.log)) continue;
    // The Agent call that started it carries the same prompt; it and the sub-agent are one line.
    const calls = [...s.running.values()].filter((c) => c.tool === 'Agent' && !c.agentId);
    const call = calls.find((c) => c.prompt && sub.log.input.includes(c.prompt.slice(0, 200)));
    if (call) call.agentId = sub.id;
    s.agents.set(sub.id, { agent_id: sub.id, agent_type: sub.role, start: sub.log.turn.at, task: call ? call.summary : '' });
    add(sub.log, sub.id);
  }
  if (asks.length) s.attention = { level: 'blocked', msg: asks[0].msg, t: asks[0].t, source: 'status' };
  // Foreground commands carry no pid: newest first, each takes the closest process started after it.
  const cmds = codexCommandProcs(host);
  const taken = new Set([...s.running.values()].map((c) => c.pid));
  for (const c of [...s.running.values()].filter((x) => x.command && !x.pid).sort((a, b) => b.start - a.start)) {
    const p = cmds.filter((q) => !taken.has(q.pid) && startedWith(c, q, now)).sort((a, b) => (etimeMs(b.etime) || 0) - (etimeMs(a.etime) || 0))[0];
    if (p) { c.pid = p.pid; taken.add(p.pid); }
  }
  return s;
}

class AgentMeta {
  constructor() {
    this.claudeFiles = new Map(); // file name -> {mtimeMs, meta}
    this.indexCursor = { offset: 0 };
    this.indexNames = new Map(); // Codex thread id -> latest thread_name
    this.rollouts = new Map(); // rollout path -> {cursor, turn}
    this.transcripts = new Map(); // Claude Code transcript path -> what it says (readTranscript)
    this.kimiDirs = new Map(); // Kimi Code session id -> its folder
    this.kimiLogs = new Map(); // Kimi Code wire.jsonl path -> what it says (readKimiLog)
    this.db = null; // Codex state_N.sqlite, read only
    this.dbFile = '';
    this.dbCheckedAt = 0;
  }

  // Map session id -> meta, for the Claude Code sessions alive now and the Codex threads asked for or recently active.
  read(codexIds = []) {
    const out = new Map();
    for (const [id, m] of this.claude()) out.set(id, m);
    for (const [id, m] of this.codex(codexIds)) out.set(id, m);
    try { for (const [id, m] of this.kimi()) out.set(id, m); } catch { /* format changed: no Kimi Code sessions */ }
    return out;
  }

  // Kimi Code: the sessions some process holds open, one lock file each, with their state and logs.
  kimi() {
    const out = new Map();
    const home = process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code');
    let locks = [];
    try { locks = fs.readdirSync(path.join(home, 'locks', 'sessions')).filter((f) => f.endsWith('.lock')); } catch { /* not installed */ }
    const used = new Set();
    const recent = Date.now() - cfg().get('staleMinutes', 15) * 60 * 1000;
    for (const f of locks) {
      try {
        const lock = JSON.parse(fs.readFileSync(path.join(home, 'locks', 'sessions', f), 'utf8'));
        const id = f.slice(0, -'.lock'.length);
        const dir = this.kimiDir(home, id);
        if (!dir || !lock || !lock.pid) continue;
        const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
        const read = (agent) => {
          const file = path.join(dir, 'agents', path.basename(agent), 'wire.jsonl');
          // A sub-agent that ended long ago is not worth reading again.
          const known = this.kimiLogs.get(file);
          if (agent !== 'main' && !(known && known.turn && known.turn.status === 'inProgress') && !(fs.statSync(file).mtimeMs > recent)) return null;
          used.add(file);
          return this.readKimiLog(file);
        };
        const log = read('main');
        if (!log || typeof state.cwd !== 'string' || !state.cwd) continue;
        const subs = [];
        for (const [agent, a] of Object.entries(state.agents || {})) {
          if (agent === 'main') continue;
          try {
            const l = read(agent);
            if (l) subs.push({ id: agent, role: text(a && a.labels && a.labels.profileName), log: l });
          } catch { /* no log yet */ }
        }
        out.set(id, { kind: 'kimi', id, name: text(state.title).replace(/\s+/g, ' ').trim(), prompt: text(state.lastPrompt), cwd: state.cwd, pid: Number(lock.pid),
          lockedAt: Number(lock.startedAt) || 0, updatedAt: Number(state.updatedAt) || 0, model: log.model,
          entrypoint: lock.clientIdentity === 'kimi_code_vscode' ? 'vscode' : text(lock.clientIdentity), log, subs });
      } catch { /* half written, or not the format we know: this session is left out */ }
    }
    for (const f of this.kimiLogs.keys()) if (!used.has(f)) this.kimiLogs.delete(f);
    return out;
  }

  // ~/.kimi-code/sessions/<workspace>/<session id>
  kimiDir(home, id) {
    const known = this.kimiDirs.get(id);
    if (known && fs.existsSync(known)) return known;
    const base = path.join(home, 'sessions');
    for (const w of fs.readdirSync(base)) {
      const dir = path.join(base, w, id);
      if (fs.existsSync(dir)) { this.kimiDirs.set(id, dir); return dir; }
    }
    return null;
  }

  readKimiLog(file) {
    let r = this.kimiLogs.get(file);
    if (!r) {
      const size = fs.statSync(file).size;
      r = { cursor: { offset: Math.max(0, size - ROLLOUT_TAIL) }, turn: null, input: '', open: new Map(), tasks: new Map(), asks: new Map(), recent: [], turnCalls: 0, compacting: false, model: '' };
      this.kimiLogs.set(file, r);
    }
    for (const line of readAppended(file, r.cursor)) {
      if (!KIMI_RECORDS.test(line)) continue;
      try { applyKimi(r, JSON.parse(line)); } catch { /* partial first line, or a record of another shape */ }
    }
    return r;
  }

  claude() {
    const out = new Map();
    const dir = path.join(os.homedir(), '.claude', 'sessions');
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return out; }
    const seen = new Set(files);
    for (const f of this.claudeFiles.keys()) if (!seen.has(f)) this.claudeFiles.delete(f);
    for (const f of files) {
      const file = path.join(dir, f);
      let cached = this.claudeFiles.get(f);
      try {
        const st = fs.statSync(file);
        if (!cached || cached.mtimeMs !== st.mtimeMs) {
          const j = JSON.parse(fs.readFileSync(file, 'utf8'));
          cached = { mtimeMs: st.mtimeMs, meta: j && j.sessionId ? {
            kind: 'claude', id: j.sessionId, name: j.name, status: j.status, waitingFor: j.waitingFor, statusUpdatedAt: j.statusUpdatedAt,
            pid: j.pid, cwd: j.cwd, startedAt: j.startedAt, updatedAt: j.updatedAt, sessionKind: j.kind, version: j.version, entrypoint: j.entrypoint } : null };
          this.claudeFiles.set(f, cached);
        }
      } catch { continue; /* partial write: keep the previous read, try again next time */ }
      if (cached && cached.meta) out.set(cached.meta.id, cached.meta);
    }
    return out;
  }

  codexHome() { return process.env.CODEX_HOME || path.join(os.homedir(), '.codex'); }

  // The highest-numbered state_N.sqlite, re-checked every minute (Codex bumps N on schema changes).
  codexDb() {
    const now = Date.now();
    if (now - this.dbCheckedAt < 60 * 1000) return this.db;
    this.dbCheckedAt = now;
    let sqlite;
    try { sqlite = require('node:sqlite'); } catch { return null; } // VS Code before Node 22.5
    const dir = process.env.CODEX_SQLITE_HOME || this.codexHome();
    let best = '', n = -1;
    try {
      for (const f of fs.readdirSync(dir)) {
        const m = f.match(/^state_(\d+)\.sqlite$/);
        if (m && +m[1] > n) { n = +m[1]; best = path.join(dir, f); }
      }
    } catch { return this.db; }
    if (best && best !== this.dbFile) {
      this.close();
      try { this.db = new sqlite.DatabaseSync(best, { readOnly: true }); this.dbFile = best; } catch { this.db = null; this.dbFile = ''; }
    }
    return this.db;
  }

  codexThreads(ids, since) {
    const db = this.codexDb();
    if (!db) return [];
    const cols = 'id, name, title, first_user_message, model, tokens_used, git_branch, agent_nickname, agent_role, reasoning_effort, cwd, rollout_path, updated_at_ms, source';
    try {
      const rows = ids.length ? db.prepare(`select ${cols} from threads where id in (${ids.map(() => '?').join(',')})`).all(...ids) : [];
      // Recently active top-level threads, for sessions whose hooks never fired (not trusted yet).
      const recent = db.prepare(`select ${cols} from threads where archived = 0 and updated_at_ms > ? and source not like '%"subagent"%'`).all(since);
      return rows.concat(recent);
    } catch { return []; } // schema changed: no thread details
  }

  codex(ids) {
    const out = new Map();
    // ~/.codex/session_index.jsonl: one line per thread rename, append-only; the last one wins.
    const index = path.join(this.codexHome(), 'session_index.jsonl');
    const lines = readAppended(index, this.indexCursor);
    if (this.indexCursor.reset) this.indexNames.clear();
    for (const line of lines) {
      try { const j = JSON.parse(line); if (j.id && j.thread_name) this.indexNames.set(j.id, j.thread_name); } catch { /* skip malformed line */ }
    }
    const since = Date.now() - cfg().get('staleMinutes', 15) * 60 * 1000;
    for (const r of this.codexThreads(ids.map((x) => x.id), since)) {
      if (out.has(r.id)) continue;
      // The title Codex generated; until it has one, `title` is just the first prompt.
      const generated = r.title && r.title !== r.first_user_message ? r.title : '';
      out.set(r.id, { kind: 'codex', id: r.id, name: r.name || this.indexNames.get(r.id) || generated, model: r.model, tokens: r.tokens_used,
        branch: r.git_branch, nickname: r.agent_nickname, role: r.agent_role, effort: r.reasoning_effort, cwd: r.cwd,
        rollout: r.rollout_path, updatedAt: r.updated_at_ms, subagent: /"subagent"/.test(r.source || ''), entrypoint: r.source });
    }
    for (const [id, name] of this.indexNames) if (!out.has(id)) out.set(id, { kind: 'codex', id, name });
    for (const x of ids) if (!out.has(x.id)) out.set(x.id, { kind: 'codex', id: x.id }); // no database: the hooks' rollout path still works
    // How each thread's last turn ended, for the sessions that need it and for threads recently active without hooks.
    // The hook's transcript path is the file being written; the database's may be an older one.
    const want = new Map(ids.filter((x) => x.needTurn).map((x) => [x.id, x.transcript]));
    const hooked = new Set(ids.map((x) => x.id));
    const used = new Set();
    for (const [id, m] of out) {
      if (m.subagent && !want.has(id)) continue; // a sub-agent's rollout is only read while it has calls open
      const file = want.has(id) ? want.get(id) || m.rollout : !hooked.has(id) && m.updatedAt > since ? m.rollout : null;
      if (file) { const r = this.readRollout(file); if (r) { m.turn = r.turn; m.calls = r.ended; m.rolloutState = r; } used.add(file); }
    }
    for (const p of this.rollouts.keys()) if (!used.has(p)) this.rollouts.delete(p);
    return out;
  }

  // What a rollout file says: its last turn {id, status: inProgress | completed | failed | interrupted, at, error},
  // and the calls whose end it recorded (call id -> {ok, at, error, exitCode}), the most recent ROLLOUT_CALLS of them.
  readRollout(file) {
    let r = this.rollouts.get(file);
    if (!r) {
      // First read: only the tail. Its first line is probably partial and fails to parse.
      let size = 0;
      try { size = fs.statSync(file).size; } catch { return null; }
      r = { cursor: { offset: Math.max(0, size - ROLLOUT_TAIL) }, turn: null, ended: new Map(), open: new Map(), recent: [], turnCalls: 0 };
      this.rollouts.set(file, r);
    }
    for (const line of readAppended(file, r.cursor)) {
      if (line.includes('"response_item"') && ROLLOUT_RESPONSES.test(line)) {
        if (/"type":"(custom_tool_call|function_call)_output"/.test(line)) {
          // Outputs can be huge: only their call id is needed, and it comes first.
          const id = line.match(/"call_id":"([^"]+)"/);
          if (id) r.open.delete(id[1]);
          continue;
        }
        let j;
        try { j = JSON.parse(line); } catch { continue; }
        const p = j.payload || {};
        if (!p.call_id) continue;
        r.open.set(p.call_id, { ...rolloutCall(p), tool_use_id: p.call_id, key: p.call_id, start: Date.parse(j.timestamp || '') || Date.now() });
        if (r.open.size > 50) r.open.delete(r.open.keys().next().value);
        r.turnCalls += 1;
        continue;
      }
      if (!line.includes('"event_msg"') || !ROLLOUT_EVENTS.test(line)) continue;
      let j;
      try { j = JSON.parse(line); } catch { continue; }
      const p = j.payload || {};
      const at = Date.parse(j.timestamp || '') || Date.now();
      const end = callEnd(p);
      if (end) {
        r.ended.set(end.id, { ...end, at });
        if (r.ended.size > ROLLOUT_CALLS) r.ended.delete(r.ended.keys().next().value);
        const done = p.type === 'item_completed' ? rolloutRecent(p, at) : null;
        if (done) { r.recent.unshift(done); if (r.recent.length > ROLLOUT_RECENT) r.recent.length = ROLLOUT_RECENT; }
        continue;
      }
      // A turn that starts or ends leaves no call of the previous one running.
      if (/^(task_started|task_complete|turn_aborted)$/.test(p.type)) r.open.clear();
      if (p.type === 'task_started') { r.turn = { id: p.turn_id, status: 'inProgress', at }; r.turnCalls = 0; }
      else if (p.type === 'turn_aborted') r.turn = { id: p.turn_id, status: 'interrupted', at };
      else if (p.type === 'task_complete') {
        const e = p.error;
        r.turn = { id: p.turn_id, status: e ? 'failed' : 'completed', at,
          error: e ? [e.codex_error_info || e.codexErrorInfo, e.message].filter((x) => typeof x === 'string').join(': ') || 'turn failed' : null };
      }
    }
    return r;
  }

  // A Claude Code transcript, for a session whose hooks never fired: the calls still open (tool_use without its
  // tool_result), the last ones finished, the last prompt and when the turn started.
  readTranscript(file) {
    let r = this.transcripts.get(file);
    if (!r) {
      let size = 0;
      try { size = fs.statSync(file).size; } catch { return null; }
      r = { cursor: { offset: Math.max(0, size - ROLLOUT_TAIL) }, open: new Map(), recent: [], prompt: '', title: '', turnStart: 0, turnCalls: 0 };
      this.transcripts.set(file, r);
    }
    for (const line of readAppended(file, r.cursor)) {
      const uses = line.includes('"tool_use"');
      const results = line.includes('"tool_result"');
      if (!uses && !results && !line.includes('"last-prompt"') && !line.includes('"ai-title"') && !line.includes('"type":"user"')) continue;
      let j = null;
      if (line.length <= TRANSCRIPT_LINE_MAX) { try { j = JSON.parse(line); } catch { /* partial first line */ } }
      if (!j) {
        // Too long to parse (or cut): its results still close their calls.
        if (results) for (const m of line.matchAll(/"tool_use_id":"([^"]+)"/g)) r.open.delete(m[1]);
        continue;
      }
      const at = Date.parse(j.timestamp || '') || Date.now();
      if (j.type === 'last-prompt') { r.prompt = String(j.lastPrompt || ''); continue; }
      if (j.type === 'ai-title') { r.title = String(j.aiTitle || ''); continue; }
      const content = j.message && j.message.content;
      if (j.type === 'user' && !j.isSidechain && (typeof content === 'string' || (Array.isArray(content) && content.some((c) => c.type === 'text')))) {
        // The user's own words start a turn; tool results and harness notes do not.
        const text = typeof content === 'string' ? content : content.filter((c) => c.type === 'text').map((c) => c.text).join(' ');
        if (text && !/^\s*</.test(text)) { r.turnStart = at; r.turnCalls = 0; }
      }
      // Only the conversation itself: other records (api-request-blob) replay the same tool_use blocks.
      if (!Array.isArray(content) || j.isSidechain || (j.type !== 'assistant' && j.type !== 'user')) continue;
      for (const c of content) {
        if (c.type === 'tool_use' && c.id && j.type === 'assistant') {
          const input = c.input || {};
          r.open.set(c.id, { tool: c.name, tool_use_id: c.id, key: c.id, start: at, summary: claudeSummary(c.name, input),
            command: c.name === 'Bash' || c.name === 'Monitor' ? String(input.command || '').slice(0, 600) : null, background: !!input.run_in_background });
          if (r.open.size > 50) r.open.delete(r.open.keys().next().value);
          r.turnCalls += 1;
        } else if (c.type === 'tool_result' && c.tool_use_id && j.type === 'user') {
          const call = r.open.get(c.tool_use_id);
          r.open.delete(c.tool_use_id);
          if (call) {
            const text = Array.isArray(c.content) ? c.content.map((x) => x.text || '').join(' ') : String(c.content || '');
            r.recent.unshift({ ...call, end: at, ok: !c.is_error, error: c.is_error ? text.slice(-400) : null });
            if (r.recent.length > ROLLOUT_RECENT) r.recent.length = ROLLOUT_RECENT;
          }
        }
      }
    }
    return r;
  }

  pruneTranscripts(used) {
    for (const f of this.transcripts.keys()) if (!used.has(f)) this.transcripts.delete(f);
  }

  close() {
    if (this.db) { try { this.db.close(); } catch { /* ignore */ } }
    this.db = null;
    this.dbFile = '';
  }
}

// Sessions the agents report as live but that never reached the event log (started before the hooks were
// installed, or Codex hooks not trusted yet). Rebuilt on every scan, never stored.
function adoptSessions(meta, events, procs, agentMeta) {
  const out = [];
  const codexRunning = procs.roots.some((r) => r.kind === 'codex');
  const transcripts = new Set();
  for (const m of meta.values()) {
    if (events.sessions.has(m.id)) continue;
    if (m.kind === 'kimi') {
      try { const s = kimiSession(m, procs); if (s) out.push(s); } catch { /* format changed: left out */ }
      continue;
    }
    if (m.kind === 'claude') {
      if (!m.pid || !procs.available || !procs.byPid.has(m.pid)) continue;
      const s = blankSession(m.id, 'claude');
      Object.assign(s, { cwd: m.cwd || '', agentPid: m.pid, lastTs: m.updatedAt || m.startedAt || 0, idle: m.status !== 'busy', adopted: true });
      if (m.status === 'waiting') s.attention = { level: 'blocked', msg: m.waitingFor || 'waiting for you', t: m.statusUpdatedAt || 0, source: 'status' };
      // Its transcript gives what the hooks would have: open calls, the last finished ones, the last prompt.
      const file = agentMeta && claudeTranscript(m.cwd, m.id);
      const t = file ? agentMeta.readTranscript(file) : null;
      if (t) {
        transcripts.add(file);
        if (t.prompt && !/^\s*</.test(t.prompt)) s.title = t.prompt.replace(/\s+/g, ' ').trim();
        if (!s.idle) { s.turnStart = t.turnStart; s.turnCalls = t.turnCalls; }
        // A background command answers at once: its process, not its result, says whether it still runs.
        for (const c of t.open.values()) if (!s.idle || c.tool === 'AskUserQuestion') s.running.set(c.key, c);
        s.recent = t.recent.slice(0, cfg().get('recentCount', 8));
      }
      out.push(s);
    } else if (m.kind === 'codex' && codexRunning && m.cwd && !m.subagent && m.turn && m.rolloutState) {
      // A Codex thread whose hooks do not run (not trusted yet): everything comes from its rollout file. It has no
      // process of its own (the app-server hosts them all), so its commands' processes stay under "Other agent processes".
      // Listed while recently active (the database query already limits that) or while a turn runs.
      const r = m.rolloutState;
      const busy = m.turn.status === 'inProgress';
      const s = blankSession(m.id, 'codex');
      Object.assign(s, { cwd: m.cwd, lastTs: Math.max(m.updatedAt || 0, m.turn.at), idle: !busy, adopted: true,
        turnStart: busy ? m.turn.at : 0, turnCalls: busy ? r.turnCalls : 0, effort: m.effort || null });
      if (busy) for (const c of r.open.values()) s.running.set(c.key, { ...c, command: c.tool === 'Bash' ? c.summary : null });
      s.recent = r.recent.slice(0, cfg().get('recentCount', 8));
      if (m.turn.status === 'failed') s.failure = { msg: m.turn.error || 'turn failed', t: m.turn.at };
      out.push(s);
    }
  }
  if (agentMeta) agentMeta.pruneTranscripts(transcripts);
  return out;
}

// Codex sessions and sub-agents the meta reader should look up, with the rollout file each hook reported.
// Only a session that may still be running, or ended its turn recently (a failure to show), needs its last turn.
function codexLookups(events) {
  const out = [];
  const recent = Date.now() - cfg().get('staleMinutes', 15) * 60 * 1000;
  for (const s of events.sessions.values()) {
    if (s.kind !== 'codex' || s.ended) continue;
    out.push({ id: s.id, transcript: s.transcript, needTurn: !s.idle || hasForeground(s) || s.lastTs > recent });
    // A sub-agent's rollout is read while it has calls open: their end is recorded there.
    const open = new Set([...s.running.values()].filter((r) => !r.bg && r.agent_id).map((r) => r.agent_id));
    for (const id of new Set([...s.agents.keys(), ...open])) out.push({ id, transcript: null, needTurn: open.has(id) });
  }
  return out;
}

// One scan: new events, what the agents say about themselves, processes; then reconcile all three.
async function refreshState(events, provider, agentMeta) {
  events.readNew();
  provider.meta = agentMeta.read(codexLookups(events));
  provider.procs = await scanProcesses();
  events.reconcile(provider.procs, (r) => provider.procChildrenAll(r));
  events.reconcileState(provider.meta);
  provider.adopted = adoptSessions(provider.meta, events, provider.procs, agentMeta);
}

async function dumpMain() {
  const events = new EventState();
  events.loadInitial();
  const provider = new Provider(events);
  const agentMeta = new AgentMeta();
  await refreshState(events, provider, agentMeta);
  agentMeta.close();
  // --status: the status bar line instead of the tree.
  process.stdout.write(process.argv.includes('--status') ? statusSummary(provider).text + '\n' : renderTree(provider));
}

// ---------------------------------------------------------------------------
// Hooks. The package carries hooks/log-event.sh, and "Agent Activity: Install hooks" registers it for Claude Code
// (~/.claude/settings.json) and Codex (~/.codex/hooks.json) with the entries install.sh writes: keep the two in
// step. The script is copied to ~/.agent-activity/hooks/: that path does not change with the extension's
// version, so the registered commands, and Codex's trust in them, survive an update.
// ---------------------------------------------------------------------------
const HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'PermissionDenied', 'Notification', 'PreCompact',
  'PostCompact', 'SubagentStart', 'SubagentStop', 'SessionStart', 'SessionEnd', 'UserPromptSubmit', 'Stop', 'StopFailure'];
// Codex has no PostToolUseFailure / PermissionDenied / Notification / StopFailure; it has Interrupt instead.
const CODEX_EVENTS = HOOK_EVENTS.filter((e) => !['PostToolUseFailure', 'PermissionDenied', 'Notification', 'StopFailure'].includes(e)).concat('Interrupt');
// What the agents print for a hook (compaction summary, errors): short, and ~ for the home folder (they run it through a shell).
const HOOK_COMMAND = '~/.agent-activity/hooks/log-event.sh';
const bundledHook = () => path.join(__dirname, 'hooks', 'log-event.sh');
const installedHook = () => path.join(os.homedir(), '.agent-activity', 'hooks', 'log-event.sh');
const hookFiles = () => ({ claude: path.join(os.homedir(), '.claude', 'settings.json'), codex: path.join(os.homedir(), '.codex', 'hooks.json') });
// An entry of ours, whichever copy of the script it points to (this one, or a clone's through install.sh).
const isOurHook = (entry) => !!entry && Array.isArray(entry.hooks) && entry.hooks.some((h) => /log-event\.sh /.test(String(h && h.command)));

// Rewrites the hooks of one settings file: our entries are replaced by entryFor(event), or removed without it.
// Every other hook is kept, and a backup is written next to the file. A file that is not JSON is left untouched.
function rewriteHooks(file, events, entryFor) {
  let j = {};
  let mode = null;
  try {
    j = JSON.parse(fs.readFileSync(file, 'utf8'));
    mode = fs.statSync(file).mode;
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`${file} cannot be read as JSON: left untouched`);
    if (!entryFor) return; // nothing to remove
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error(`${file} is not a JSON object: left untouched`);
  if (mode != null) fs.copyFileSync(file, file + '.bak');
  const hooks = j.hooks && typeof j.hooks === 'object' && !Array.isArray(j.hooks) ? j.hooks : {};
  const others = (ev) => (Array.isArray(hooks[ev]) ? hooks[ev] : []).filter((x) => !isOurHook(x));
  if (entryFor) for (const ev of events) hooks[ev] = others(ev).concat(entryFor(ev));
  else for (const ev of Object.keys(hooks)) { hooks[ev] = others(ev); if (!hooks[ev].length) delete hooks[ev]; }
  if (Object.keys(hooks).length) j.hooks = hooks; else delete j.hooks;
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(j, null, 2) + '\n', mode != null ? { mode } : undefined);
  fs.renameSync(tmp, file);
}

// Which agents have our hooks: true, false, or null when the agent's folder does not exist (not installed).
function hooksRegistered() {
  const out = {};
  for (const [agent, file] of Object.entries(hookFiles())) {
    if (!fs.existsSync(path.dirname(file))) { out[agent] = null; continue; }
    try { out[agent] = Object.values(JSON.parse(fs.readFileSync(file, 'utf8')).hooks || {}).some((list) => Array.isArray(list) && list.some(isOurHook)); } catch { out[agent] = false; }
  }
  return out;
}

// Copies the script and registers it for the agents present. Returns their names.
function installHooks() {
  const dest = installedHook();
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(bundledHook(), dest);
  fs.chmodSync(dest, 0o755);
  const files = hookFiles();
  const done = [];
  if (fs.existsSync(path.dirname(files.claude))) {
    rewriteHooks(files.claude, HOOK_EVENTS, (ev) => ({ hooks: [{ type: 'command', command: `${HOOK_COMMAND} ${ev}`, async: true, timeout: 10 }] }));
    done.push('Claude Code');
  }
  if (fs.existsSync(path.dirname(files.codex))) {
    // statusMessage is the name Codex shows for a hook when it asks you to trust it, and in /hooks.
    rewriteHooks(files.codex, CODEX_EVENTS, (ev) => ({ hooks: [{ type: 'command', command: `${HOOK_COMMAND} ${ev} codex`, statusMessage: `Agent Activity: ${ev}`,
      async: ev !== 'SessionEnd', timeout: ev === 'SessionEnd' || ev === 'Interrupt' ? 3 : 10 }] }));
    done.push('Codex');
  }
  return done;
}

// Takes our entries out of both files and deletes the copied script. The event log stays.
function removeHooks() {
  const files = hookFiles();
  rewriteHooks(files.claude, [], null);
  rewriteHooks(files.codex, [], null);
  try { fs.rmSync(path.dirname(installedHook()), { recursive: true, force: true }); } catch { /* not there */ }
}

// The copied script follows the extension: a new version of the package brings its own.
function refreshInstalledHook() {
  try {
    const dest = installedHook();
    if (!fs.existsSync(dest) || fs.readFileSync(dest).equals(fs.readFileSync(bundledHook()))) return;
    fs.copyFileSync(bundledHook(), dest);
    fs.chmodSync(dest, 0o755);
  } catch { /* the registered script keeps working as it is */ }
}

// The hook script is bash and jq: without jq it logs nothing.
function hasJq() {
  try { cp.execFileSync('jq', ['--version'], { stdio: 'ignore', timeout: 5000, windowsHide: true }); return true; } catch { return false; }
}

// `node extension.js --install-hooks | --remove-hooks`
function hooksMain() {
  try {
    if (process.argv.includes('--remove-hooks')) { removeHooks(); process.stdout.write('hooks removed\n'); return; }
    const done = installHooks();
    process.stdout.write(done.length ? `hooks installed for ${done.join(' and ')}${hasJq() ? '' : ' (jq not found: the hook script needs it)'}\n` : 'neither ~/.claude nor ~/.codex exists: nothing to register\n');
  } catch (e) { process.stderr.write(`hooks: ${e.message}\n`); process.exitCode = 1; }
}

// ---------------------------------------------------------------------------
// Plan quota: how much of the Claude Code and Codex plans is left, read as github.com/jonx/claude-codex-quota does.
//   Claude Code: the OAuth token it stored at login (macOS keychain item "Claude Code-credentials", else
//     ~/.claude/.credentials.json) is sent to one endpoint of Anthropic, the one behind its "Account and usage"
//     panel. Not documented: a change there costs the figure, nothing else.
//   Codex: `codex app-server` is started, asked for account/rateLimits/read over stdio (its documented
//     protocol; no message goes to a model) and stopped.
// The token goes nowhere else and is never logged or stored. What leaves these functions is rows of
// {tool, window, used, left, resetsAt}: windows are named 5h, weekly, weekly-<model>; percent; ms since the epoch.
// ---------------------------------------------------------------------------
const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const QUOTA_TOOLS = ['claude', 'codex'];
const QUOTA_TIMEOUT = 20000;
const QUOTA_LOW = 20; // percent left under which the status bar item turns to its warning color
const quotaProbes = new Set(); // pids of the codex processes started here: the process scan leaves them out

function quotaRow(tool, window, used, resetsAt) {
  const u = Math.max(0, Math.min(100, Number(used) || 0));
  return { tool, window, used: Math.round(u * 10) / 10, left: Math.round((100 - u) * 10) / 10, resetsAt: resetsAt || null };
}

// Rows from the answer of the usage endpoint.
function claudeRows(data) {
  const rows = [];
  const pick = (precise, plain) => (precise != null ? precise : plain);
  for (const [key, window] of [['five_hour', '5h'], ['seven_day', 'weekly'], ['seven_day_opus', 'weekly-opus'], ['seven_day_sonnet', 'weekly-sonnet']]) {
    const e = data && data[key];
    if (e && e.utilization != null) rows.push(quotaRow('claude', window, pick(e.utilization_precise, e.utilization), Date.parse(e.resets_at || '')));
  }
  const seen = new Set(rows.map((r) => r.window));
  for (const l of (data && Array.isArray(data.limits) ? data.limits : [])) { // per-model limits, e.g. Fable
    const model = l && l.scope && l.scope.model && l.scope.model.display_name;
    if (!model || l.percent == null) continue;
    const window = `${l.group || 'limit'}-${String(model).toLowerCase()}`;
    if (seen.has(window)) continue;
    seen.add(window);
    rows.push(quotaRow('claude', window, pick(l.percent_precise, l.percent), Date.parse(l.resets_at || '')));
  }
  return rows;
}

// The OAuth token Claude Code stored at login. Never logged.
function claudeToken() {
  return new Promise((resolve, reject) => {
    const fromFile = () => {
      try { return fs.readFileSync(path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), '.credentials.json'), 'utf8'); } catch { return ''; }
    };
    const pick = (blobs) => {
      for (const b of blobs) {
        try { const t = JSON.parse(b).claudeAiOauth.accessToken; if (t) return resolve(t); } catch { /* try the next one */ }
      }
      reject(new Error('no Claude Code login found (run `claude` and sign in)'));
    };
    if (process.platform !== 'darwin') return pick([fromFile()]);
    cp.execFile('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { timeout: QUOTA_TIMEOUT }, (_err, stdout) => pick([stdout || '', fromFile()]));
  });
}

function claudeQuota() {
  return claudeToken().then((token) => new Promise((resolve, reject) => {
    const headers = { Authorization: 'Bearer ' + token, 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'agent-activity-monitor' };
    const req = https.get(CLAUDE_USAGE_URL, { headers, timeout: QUOTA_TIMEOUT }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          return reject(new Error(`Anthropic answered HTTP ${res.statusCode}${res.statusCode === 401 ? ' (login expired: start `claude` once to refresh it)' : ''}`));
        }
        try { resolve(claudeRows(JSON.parse(body))); } catch { reject(new Error('Anthropic sent an answer that cannot be read')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('no answer in time')));
    req.on('error', (e) => reject(new Error(`cannot reach Anthropic: ${e.message}`)));
  }));
}

// The codex binary: CODEX_BIN, PATH, else the most recent one bundled with the ChatGPT VS Code extension or the app.
function codexBinary() {
  if (process.env.CODEX_BIN) return process.env.CODEX_BIN;
  const exe = IS_WINDOWS ? 'codex.exe' : 'codex';
  const isFile = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } };
  for (const dir of (process.env.PATH || '').split(path.delimiter)) if (dir && isFile(path.join(dir, exe))) return path.join(dir, exe);
  const found = ['/Applications/Codex.app/Contents/Resources/codex'];
  const ext = path.join(os.homedir(), '.vscode', 'extensions');
  try {
    for (const d of fs.readdirSync(ext)) {
      if (!d.startsWith('openai.chatgpt-')) continue;
      try { for (const arch of fs.readdirSync(path.join(ext, d, 'bin'))) found.push(path.join(ext, d, 'bin', arch, exe)); } catch { /* no bin folder */ }
    }
  } catch { /* no extensions folder */ }
  let best = null, at = -1;
  for (const f of found) {
    try { const st = fs.statSync(f); if (st.isFile() && st.mtimeMs > at) { best = f; at = st.mtimeMs; } } catch { /* not there */ }
  }
  return best;
}

// Ask `codex app-server` for account/rateLimits/read. No model turn is started.
function codexRateLimits() {
  return new Promise((resolve, reject) => {
    const bin = codexBinary();
    if (!bin) return reject(new Error('codex not found (install the Codex CLI or set CODEX_BIN)'));
    let child;
    try {
      child = cp.spawn(bin, ['app-server', '--listen', 'stdio://'], { cwd: os.homedir(), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch (e) { return reject(new Error(`cannot start codex: ${e.message}`)); }
    if (child.pid) quotaProbes.add(child.pid);
    let done = false;
    let buf = '';
    let hardKill = null;
    const finish = (err, result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child.exitCode == null && child.signalCode == null) {
        try { child.kill(); } catch { /* already gone */ }
        hardKill = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, 3000);
      }
      if (err) reject(err); else resolve(result);
    };
    const timer = setTimeout(() => finish(new Error('codex did not answer in time')), QUOTA_TIMEOUT);
    const send = (m) => { try { child.stdin.write(JSON.stringify(m) + '\n'); } catch { /* it stopped: the exit handler reports it */ } };
    child.on('error', (e) => finish(new Error(`cannot start codex: ${e.message}`)));
    child.on('exit', () => {
      quotaProbes.delete(child.pid);
      if (hardKill) clearTimeout(hardKill);
      finish(new Error('codex stopped before answering'));
    });
    child.stdin.on('error', () => { /* same */ });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (!m || typeof m !== 'object') continue;
        if (m.method && 'id' in m) { send({ id: m.id, error: { code: -32601, message: 'unsupported' } }); continue; } // a request to us: decline
        if (m.id !== 1 && m.id !== 2) continue;
        if (m.error) return finish(new Error(`codex: ${m.error.message || 'error'} (check \`codex login status\`)`));
        if (m.id === 2) return finish(null, m.result);
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/rateLimits/read', params: null });
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-activity-monitor', title: 'Agent Activity Monitor', version: '1.0.0' } } });
  });
}

// Rows from the result of account/rateLimits/read.
function codexRows(result) {
  let buckets = (result && result.rateLimitsByLimitId) || {};
  if (!Object.keys(buckets).length && result && result.rateLimits) buckets = { codex: result.rateLimits };
  const rows = [];
  for (const [key, bucket] of Object.entries(buckets)) {
    for (const field of ['primary', 'secondary']) {
      const e = bucket && bucket[field];
      if (!e || e.usedPercent == null) continue;
      const mins = e.windowDurationMins;
      let window = mins === 10080 ? 'weekly' : mins === 1440 ? 'daily' : mins && mins % 60 === 0 ? `${mins / 60}h` : mins ? `${mins}m` : field;
      if (key !== 'codex') window += '-' + String(bucket.limitName || key).toLowerCase().replace(/ /g, '-');
      rows.push(quotaRow('codex', window, e.usedPercent, e.resetsAt != null ? e.resetsAt * 1000 : null));
    }
  }
  if (!rows.length) throw new Error('codex reported no quota window for this account');
  return rows;
}

// Both tools, each on its own: {at, rows, errors}. A tool that cannot be read is an error line: unknown, not unlimited.
async function readQuota(tools = QUOTA_TOOLS) {
  const read = { claude: claudeQuota, codex: () => codexRateLimits().then(codexRows) };
  const rows = [];
  const errors = [];
  const results = await Promise.allSettled(tools.map((t) => read[t]()));
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') rows.push(...r.value);
    else errors.push(`${tools[i]}: ${r.reason && r.reason.message ? r.reason.message : r.reason}`);
  });
  return { at: Date.now(), rows, errors };
}

// The quota every VS Code window shows comes from one file next to the event log, quota.json: a window reads
// the services only when that file is older than `maxAgeMs`, so ten windows do not ask ten times.
// While one window reads them, quota.json.lock tells the others to keep what they have (null: nothing yet) and
// look again at their next check. A lock older than a minute was left behind and is ignored.
async function sharedQuota(maxAgeMs, force = false) {
  const file = path.join(path.dirname(logPath()), 'quota.json');
  const lock = file + '.lock';
  let cached = null;
  try {
    const q = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (q && q.at && Array.isArray(q.rows) && Array.isArray(q.errors)) cached = q;
  } catch { /* none yet, or half written */ }
  if (!force) {
    if (cached && Date.now() - cached.at < maxAgeMs) return cached;
    try { if (Date.now() - fs.statSync(lock).mtimeMs < 60 * 1000) return cached; } catch { /* no lock */ }
  }
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(lock, String(process.pid)); } catch { /* read anyway */ }
  try {
    const q = await readQuota();
    try { fs.writeFileSync(file, JSON.stringify(q)); } catch { /* shown in this window only */ }
    return q;
  } finally {
    try { fs.unlinkSync(lock); } catch { /* already gone */ }
  }
}

function localTime(ms) {
  if (!ms) return 'unknown';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
// "claude weekly-fable     72.7% left   resets 2026-12-19 05:00", as quota.py prints it.
function quotaLine(r) {
  return `${r.tool.padEnd(7)}${r.window.padEnd(16)}${r.left.toFixed(1).padStart(5)}% left   resets ${localTime(r.resetsAt)}`;
}
// "Claude 84% · Fable 72% · Codex 68% left": what is left of every window, rounded down. '' when nothing was read.
// The weekly window goes by the tool's name, a per-model one by the model's, any other by tool and window ("Claude 5h").
function quotaText(rows) {
  const cap = (w) => w[0].toUpperCase() + w.slice(1);
  const label = (r) => (r.window === 'weekly' ? cap(r.tool) : r.window.startsWith('weekly-') ? cap(r.window.slice(7)) : `${cap(r.tool)} ${r.window}`);
  const parts = QUOTA_TOOLS.flatMap((tool) => rows.filter((r) => r.tool === tool)).map((r) => `${label(r)} ${Math.floor(r.left)}%`);
  return parts.length ? `${parts.join(' · ')} left` : '';
}
// A tooltip line: used and left. Claude Code's own panel shows what is used, the status bar what is left.
function quotaTip(r) {
  return `${r.tool.padEnd(7)}${r.window.padEnd(16)}${r.used.toFixed(1).padStart(5)}% used  ${r.left.toFixed(1).padStart(5)}% left   resets ${localTime(r.resetsAt)}`;
}

// `node extension.js --quota [claude|codex]`: the rows as text; exit status 1 when nothing could be read.
async function quotaMain() {
  const tools = QUOTA_TOOLS.filter((t) => process.argv.includes(t));
  const q = await readQuota(tools.length ? tools : QUOTA_TOOLS);
  for (const e of q.errors) process.stderr.write(`quota: ${e}\n`);
  for (const r of q.rows) process.stdout.write(quotaLine(r) + '\n');
  process.exitCode = q.rows.length ? 0 : 1;
}

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------
function activate(context) {
  const events = new EventState();
  events.loadInitial();
  const provider = new Provider(events);
  provider.mediaDir = path.join(context.extensionPath, 'media');
  const tree = vscode.window.createTreeView('agentActivity.tree', { treeDataProvider: provider, showCollapseAll: true });
  context.subscriptions.push(tree);

  // Hooks: keep the copied script current, and offer to register it where an agent has none of ours.
  // Offered once per machine, not once per window: only the window that creates the marker file asks.
  refreshInstalledHook();
  const missing = Object.entries(hooksRegistered()).filter(([, has]) => has === false).map(([agent]) => (agent === 'claude' ? 'Claude Code' : 'Codex'));
  if (missing.length) {
    let first = false;
    try {
      fs.mkdirSync(path.dirname(logPath()), { recursive: true });
      fs.writeFileSync(path.join(path.dirname(logPath()), 'hooks-offered'), new Date().toISOString(), { flag: 'wx' });
      first = true;
    } catch { /* another window asked, or it was asked before */ }
    if (first) {
      vscode.window.showInformationMessage(`Agent Activity: its hooks are not installed for ${missing.join(' and ')}. Without them a session is read from its transcript, with less detail. Install them?`, 'Install hooks', 'Not now')
        .then((answer) => { if (answer === 'Install hooks') vscode.commands.executeCommand('agentActivity.installHooks'); });
    }
  }

  // Last of the left-hand items: its text changes length all the time, and would shift whatever came after it.
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, -1000);
  status.command = 'workbench.view.extension.agentActivity';
  context.subscriptions.push(status);

  function updateStatus() {
    const st = statusSummary(provider);
    status.text = `$(${st.blocked ? 'bell' : st.busy ? 'sync~spin' : 'check'}) ${st.text}`;
    status.backgroundColor = st.blocked ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    status.tooltip = 'Agent Activity Monitor — click to open';
    status.show();
  }

  // Plan quota, before VS Code's own errors and warnings item (priority 50). Checked every minute against the
  // shared quota.json, which is renewed every `agentActivity.quotaMinutes`; a click reads the services at once.
  const quota = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 51);
  quota.command = 'agentActivity.refreshQuota';
  context.subscriptions.push(quota);
  let quotaTimer = null;
  let quotaBusy = false;
  async function refreshQuota(force = false) {
    const minutes = cfg().get('quotaMinutes', 5);
    if (!(minutes > 0) || quotaBusy) return;
    quotaBusy = true;
    try {
      const q = await sharedQuota(minutes * 60 * 1000, force);
      if (!q) return; // another window is reading it
      const text = quotaText(q.rows);
      if (!text || !(cfg().get('quotaMinutes', 5) > 0)) { quota.hide(); return; }
      quota.text = `$(pie-chart) ${text}`;
      quota.backgroundColor = Math.min(...q.rows.map((r) => r.left)) < QUOTA_LOW ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
      const tip = new vscode.MarkdownString(`Plan quota, read at ${new Date(q.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. Click to read it again.`);
      tip.appendCodeblock(q.rows.map(quotaTip).concat(q.errors.map((e) => `not read: ${e}`)).join('\n'), 'text');
      quota.tooltip = tip;
      quota.show();
    } catch { /* next minute retries */ } finally { quotaBusy = false; }
  }
  function scheduleQuota() {
    if (quotaTimer) clearInterval(quotaTimer);
    quotaTimer = null;
    if (!(cfg().get('quotaMinutes', 5) > 0)) { quota.hide(); return; }
    quotaTimer = setInterval(refreshQuota, 60 * 1000);
    refreshQuota();
  }
  scheduleQuota();

  const agentMeta = new AgentMeta();
  let timer = null;
  let lastText = '';
  // One scan at a time: a burst of hook events asks for a scan while one runs, and gets exactly one more after it.
  let scanning = null;
  let again = false;
  async function scan() {
    await refreshState(events, provider, agentMeta);
    for (const pid of provider.paused) if (!provider.procs.byPid.has(pid)) provider.paused.delete(pid);
    provider.refresh();
    updateStatus();
    // Mirror of what the view shows, for reading from a terminal or by the agent itself.
    try {
      const text = renderTree(provider);
      if (text !== lastText) { fs.writeFileSync(path.join(path.dirname(logPath()), 'tree.txt'), text); lastText = text; }
    } catch { /* ignore */ }
  }
  function tick() {
    if (scanning) { again = true; return scanning; }
    scanning = scan().catch(() => { /* next tick retries */ }).finally(() => {
      scanning = null;
      if (again) { again = false; tick(); }
    });
    return scanning;
  }
  let soon = null;
  function tickSoon() {
    if (soon) return;
    soon = setTimeout(() => { soon = null; tick(); }, 150);
  }
  function schedule() {
    if (timer) clearInterval(timer);
    timer = setInterval(tick, Math.max(500, cfg().get('pollIntervalMs', 2000)));
  }
  schedule();
  tick();

  async function openHere(s) {
    // Claude Code: its editor.open command takes a session id and focuses an already-open panel for it.
    const attempts = s.kind === 'codex'
      ? [['chatgpt.openSidebar']]
      : s.kind === 'kimi' ? [['kimi.openInSideBar']] // it has no command to open a given session
      : [['claude-vscode.editor.open', s.id], ['claude-vscode.editor.openLast'], ['claude-vscode.focus']];
    for (const [cmd, ...args] of attempts) {
      try { await vscode.commands.executeCommand(cmd, ...args); return; } catch { /* try the next one */ }
    }
    vscode.window.showInformationMessage(`Session ${s.id.slice(0, 8)} in ${s.cwd}`);
  }
  // open.json, next to the event log: "open this session", left by the window where it was clicked for the
  // window that has its folder (see agentActivity.openSession). Acted on once, and only while it is fresh:
  // a window that had to be started reads it when the extension activates.
  const openNotePath = () => path.join(path.dirname(logPath()), 'open.json');
  let lastNote = 0;
  function readOpenNote() {
    let j;
    try { j = JSON.parse(fs.readFileSync(openNotePath(), 'utf8')); } catch { return; }
    if (!j || !j.id || !j.cwd || !(j.at > lastNote) || Date.now() - j.at > 30000) return;
    if (!isCurrent(j.cwd, currentWorkspaceRoots())) return;
    lastNote = j.at;
    openHere(j);
  }
  readOpenNote();

  // React quickly to new hook events instead of waiting for the next poll.
  let watcher = null;
  function watchLog() {
    if (watcher) { watcher.close(); watcher = null; }
    const dir = path.dirname(logPath());
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
    try {
      watcher = fs.watch(dir, (_e, name) => {
        if (name === 'open.json') readOpenNote();
        else if (!name || name === path.basename(logPath())) tickSoon();
      });
    } catch { /* fall back to polling only */ }
  }
  watchLog();

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('agentActivity')) { schedule(); watchLog(); events.reset(); events.loadInitial(); tick(); scheduleQuota(); }
    }),
    vscode.commands.registerCommand('agentActivity.refresh', tick),
    vscode.commands.registerCommand('agentActivity.refreshQuota', () => refreshQuota(true)),
    vscode.commands.registerCommand('agentActivity.installHooks', async () => {
      if (!hasJq()) {
        const answer = await vscode.window.showWarningMessage('The hook script needs jq, and jq was not found. Install it (brew install jq, apt install jq), then run this command again.', 'Install anyway');
        if (answer !== 'Install anyway') return;
      }
      try {
        const done = installHooks();
        if (!done.length) { vscode.window.showWarningMessage('Neither ~/.claude nor ~/.codex exists: there is no agent to register the hooks for.'); return; }
        vscode.window.showInformationMessage(`Hooks installed for ${done.join(' and ')}: sessions started from now on report their calls.${done.includes('Codex') ? ' Codex ignores them until you trust them: run /hooks in its TUI.' : ''}`);
        tick();
      } catch (e) { vscode.window.showErrorMessage(`Hooks not installed: ${e.message}`); }
    }),
    vscode.commands.registerCommand('agentActivity.removeHooks', async () => {
      const ok = await vscode.window.showWarningMessage('Remove the Agent Activity hooks from Claude Code and Codex? Other hooks are kept.', { modal: true }, 'Remove');
      if (ok !== 'Remove') return;
      try { removeHooks(); vscode.window.showInformationMessage('Agent Activity hooks removed. Sessions are now read from their transcripts.'); } catch (e) { vscode.window.showErrorMessage(`Hooks not removed: ${e.message}`); }
    }),
    vscode.commands.registerCommand('agentActivity.openLog', () => {
      vscode.workspace.openTextDocument(logPath()).then((d) => vscode.window.showTextDocument(d), () => vscode.window.showWarningMessage('No event log yet: ' + logPath()));
    }),
    vscode.commands.registerCommand('agentActivity.clearLog', async () => {
      const ok = await vscode.window.showWarningMessage('Clear the event log?', { modal: true }, 'Clear');
      if (ok !== 'Clear') return;
      try { fs.writeFileSync(logPath(), ''); } catch { /* ignore */ }
      events.reset();
      tick();
    }),
    vscode.commands.registerCommand('agentActivity.kill', async (node) => {
      if (!node || !node.p) return;
      const ok = await vscode.window.showWarningMessage(`Kill process ${node.p.pid}?\n${cleanCommand(node.p.command).slice(0, 200)}`, { modal: true }, 'Kill');
      if (ok !== 'Kill') return;
      try { process.kill(node.p.pid, 'SIGTERM'); } catch (e) { vscode.window.showErrorMessage(`kill failed: ${e.message}`); }
      setTimeout(tick, 500);
    }),
    vscode.commands.registerCommand('agentActivity.openSession', async (s) => {
      if (!s) return;
      // A session started in the VS Code window of another folder is opened there: opening a folder that a
      // window already has brings that window forward, and the note tells the extension there which session.
      const from = (provider.meta.get(s.id) || {}).entrypoint;
      if (s.cwd && (from === 'claude-vscode' || from === 'vscode') && !isCurrent(s.cwd, currentWorkspaceRoots())) {
        try {
          fs.writeFileSync(openNotePath(), JSON.stringify({ id: s.id, kind: s.kind, cwd: s.cwd, at: Date.now() }));
          await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(s.cwd), { forceNewWindow: true });
          return;
        } catch { /* open it here instead */ }
      }
      openHere(s);
    }),
    vscode.commands.registerCommand('agentActivity.openItem', async (r) => {
      if (!r) return;
      const sum = r.summary || '';
      if (['Read', 'Edit', 'Write', 'NotebookEdit'].includes(r.tool) && /^([A-Za-z]:)?[\/\\]/.test(sum)) {
        try { await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(sum)); } catch (e) { vscode.window.showWarningMessage(`Cannot open ${sum}: ${e.message}`); }
        return;
      }
      const text = r.command || sum;
      if (text) { await vscode.env.clipboard.writeText(text); vscode.window.setStatusBarMessage('$(clippy) command copied', 2000); }
    }),
    vscode.commands.registerCommand('agentActivity.pause', (node) => {
      if (!node || !node.p) return;
      try { process.kill(node.p.pid, 'SIGSTOP'); provider.paused.add(node.p.pid); } catch (e) { vscode.window.showErrorMessage(`pause failed: ${e.message}`); }
      tick();
    }),
    vscode.commands.registerCommand('agentActivity.resume', (node) => {
      if (!node || !node.p) return;
      try { process.kill(node.p.pid, 'SIGCONT'); } catch (e) { vscode.window.showErrorMessage(`resume failed: ${e.message}`); }
      provider.paused.delete(node.p.pid);
      tick();
    }),
    vscode.commands.registerCommand('agentActivity.hideSession', (node) => {
      if (!node || !node.s) return;
      provider.hidden.add(node.s.id);
      provider.refresh();
    }),
    vscode.commands.registerCommand('agentActivity.copy', (node) => {
      const text = node && node.p ? cleanCommand(node.p.command) : node && node.ev ? node.ev.summary : '';
      if (text) vscode.env.clipboard.writeText(text);
    }),
    { dispose: () => { if (timer) clearInterval(timer); if (quotaTimer) clearInterval(quotaTimer); if (soon) clearTimeout(soon); if (watcher) watcher.close(); agentMeta.close(); } },
  );
}

function deactivate() {}

module.exports = { activate, deactivate, renderTree, compactCommand, claudeRows, codexRows, quotaLine, quotaText };

if (require.main === module && process.argv.includes('--dump')) dumpMain();
if (require.main === module && process.argv.includes('--quota')) quotaMain();
if (require.main === module && (process.argv.includes('--install-hooks') || process.argv.includes('--remove-hooks'))) hooksMain();
