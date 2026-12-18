// Demo data for the screenshot (see capture.sh): in the folder given, used as HOME, fake agent processes, an event
// log, Claude Code session files, a Codex database and a quota cache. Nothing here touches the real HOME.
//   node build.js <demo home>          start the processes and write the files
//   node build.js --stop <demo home>   stop the processes
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const D = fs.realpathSync(process.argv[process.argv.length - 1]);
const pidFile = path.join(D, 'pids.json');
if (process.argv.includes('--stop')) {
  for (const p of JSON.parse(fs.readFileSync(pidFile, 'utf8'))) { try { process.kill(-p, 'SIGKILL'); } catch { /* gone */ } }
  process.exit(0);
}
const W = path.join(D, 'work');
const dirs = { shop: path.join(W, 'webshop'), data: path.join(W, 'data-pipeline'), app: path.join(W, 'mobile-app'), docs: path.join(W, 'docs-site') };
for (const d of [...Object.values(dirs), path.join(D, '.claude', 'sessions'), path.join(D, '.codex'), path.join(D, '.agent-activity')]) fs.mkdirSync(d, { recursive: true });

// A process tree whose names are what ps shows. spec: [name, 'busy' | null, [children]]
const perl = `
sub tree { my ($n, $busy, $kids) = @_; $0 = $n;
  for my $k (@$kids) { my $p = fork; if (!$p) { tree(@$k); exit } }
  if ($busy) { while (1) { my $x = 0; $x++ for 1..400000; select(undef, undef, undef, 0.004) } }
  sleep 3600 }
tree(@{ eval $ARGV[0] });`;
function root(spec) {
  const c = cp.spawn('/usr/bin/env', ['-i', '/usr/bin/perl', '-e', perl, spec], { detached: true, stdio: 'ignore' });
  c.unref();
  return c.pid;
}
const pids = {
  A: root(`['claude', 0, [['npm test -- payments', 0, [['jest-worker 2', 0, []], ['jest --runInBand payments', 1, []]]], ['npm run dev', 0, [['vite --port 5173', 0, []]]], ['tail -f logs/server.log', 0, []]]]`),
  B: root(`['claude', 0, []]`),
  C: root(`['claude', 0, []]`),
  D: root(`['codex', 0, [['cargo test -p pruning --offline', 0, [['rustc --crate-name pruning --edition=2021', 1, []]]]]]`),
  E: root(`['claude', 0, []]`),
  F: root(`['claude', 0, []]`),
};
fs.writeFileSync(pidFile, JSON.stringify(Object.values(pids)));

const T0 = Date.now();
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
const lines = [];
const ev = (at, o) => lines.push(JSON.stringify({ ts: iso(T0 + at * 1000), kind: 'claude', ...o }));
// A finished call: its PreToolUse, then its end `dur` seconds later.
let n = 0;
const done = (at, dur, base, o, fail) => {
  const id = `tu${++n}`;
  ev(at, { ...base, event: 'PreToolUse', tool_use_id: id, ...o });
  ev(at + dur, { ...base, event: fail ? 'PostToolUseFailure' : 'PostToolUse', tool_use_id: id, duration_ms: dur * 1000, ...o, ...(fail || {}) });
};

// A: busy in the current workspace
const a = { session: 'demo-a', agent_pid: pids.A, cwd: dirs.shop };
ev(-171, { ...a, event: 'UserPromptSubmit', summary: 'the totals are off by a cent on some orders, find out why and fix it' });
done(-165, 0, a, { tool: 'Read', summary: `${dirs.shop}/src/checkout/totals.ts` });
done(-150, 4, a, { tool: 'Bash', summary: 'Reproduce the rounding error on a failing order', command: 'npm test -- totals' }, { error: 'Exit code 1', exit_code: 1 });
done(-120, 0, a, { tool: 'Read', summary: `${dirs.shop}/src/checkout/tax.ts` });
done(-95, 0, a, { tool: 'Edit', summary: `${dirs.shop}/src/checkout/totals.ts` });
done(-80, 0, a, { tool: 'Edit', summary: `${dirs.shop}/test/totals.test.ts` });
done(-70, 6, a, { tool: 'Bash', summary: 'Run the totals tests again', command: 'npm test -- totals' });
ev(-48, { ...a, event: 'PreToolUse', tool: 'Agent', tool_use_id: 'ag-call', summary: 'Explore the tax rounding rules [Explore]' });
ev(-47, { ...a, event: 'SubagentStart', agent_id: 'ag1', agent_type: 'Explore' });
ev(-9, { ...a, event: 'PreToolUse', tool: 'Bash', tool_use_id: 'sub1', agent_id: 'ag1', agent_type: 'Explore', summary: 'Search the orders service for VAT handling', command: 'grep -rn vat services/orders' });
ev(0, { ...a, event: 'PreToolUse', tool: 'Bash', tool_use_id: 'run1', summary: 'Run the payment test suite', command: 'npm test -- payments' });
ev(0, { ...a, event: 'PreToolUse', tool: 'Bash', tool_use_id: 'bg1', background: true, summary: 'Start the dev server', command: 'npm run dev' });
ev(0, { ...a, event: 'PostToolUse', tool: 'Bash', tool_use_id: 'bg1', background: true, summary: 'Start the dev server', command: 'npm run dev' });

// B: idle in the current workspace
const b = { session: 'demo-b', agent_pid: pids.B, cwd: dirs.shop };
ev(-1500, { ...b, event: 'UserPromptSubmit', summary: 'document the new refund endpoints' });
done(-1480, 0, b, { tool: 'Read', summary: `${dirs.shop}/docs/api.md` });
done(-1300, 0, b, { tool: 'Edit', summary: `${dirs.shop}/docs/api.md` });
done(-760, 9, b, { tool: 'Bash', summary: 'Build the documentation site', command: 'npm run docs' });
ev(-745, { ...b, event: 'Stop' });

// C: blocked on a permission prompt
const c = { session: 'demo-c', agent_pid: pids.C, cwd: dirs.data };
ev(-410, { ...c, event: 'UserPromptSubmit', summary: 'move the nightly export to parquet' });
done(-400, 0, c, { tool: 'Read', summary: `${dirs.data}/jobs/nightly_export.py` });
done(-330, 0, c, { tool: 'Edit', summary: `${dirs.data}/jobs/nightly_export.py` });
done(-200, 38, c, { tool: 'Bash', summary: 'Run the export on a sample day', command: 'python jobs/nightly_export.py --day 2026-12-01' });
const drop = { tool: 'Bash', summary: 'Drop the staging table', command: "psql -c 'DROP TABLE staging_export'" };
ev(-21, { ...c, event: 'PreToolUse', tool_use_id: 'drop1', ...drop });
ev(-21, { ...c, event: 'PermissionRequest', ...drop });

// D: a Codex thread, running a command
const d = { kind: 'codex', session: 'demo-d', agent_pid: pids.D, cwd: dirs.data };
ev(-95, { ...d, event: 'UserPromptSubmit', turn_id: 't1', summary: 'check that pruning still skips cold partitions' });
done(-80, 1, d, { tool: 'Bash', turn_id: 't1', summary: 'rg -n "prune_partitions" crates', command: 'rg -n "prune_partitions" crates' });
ev(0, { ...d, event: 'PreToolUse', turn_id: 't1', tool: 'Bash', tool_use_id: 'cx1', summary: 'cargo test -p pruning --offline', command: 'cargo test -p pruning --offline' });

// E: stopped on an API error
const e = { session: 'demo-e', agent_pid: pids.E, cwd: dirs.app };
ev(-900, { ...e, event: 'UserPromptSubmit', summary: 'the login test fails one run in ten' });
done(-880, 52, e, { tool: 'Bash', summary: 'Run the login test twenty times', command: 'for i in $(seq 20); do npm test -- login; done' });
ev(-312, { ...e, event: 'StopFailure', error: 'rate_limit: 429 Too Many Requests' });
fs.writeFileSync(path.join(D, '.agent-activity', 'events.jsonl'), lines.join('\n') + '\n');

// What Claude Code says about its sessions (F never sent a hook event: it is listed from this file alone).
const sess = (pid, id, cwd, name, status, at, extra = {}) => fs.writeFileSync(path.join(D, '.claude', 'sessions', `${pid}.json`),
  JSON.stringify({ pid, sessionId: id, cwd, name, nameSource: 'auto', entrypoint: 'claude-vscode', kind: 'interactive', status, statusUpdatedAt: T0 + at * 1000, updatedAt: T0 + at * 1000, startedAt: T0 - 7200e3, ...extra }));
sess(pids.A, 'demo-a', dirs.shop, 'Fix checkout rounding bug', 'busy', 0);
sess(pids.B, 'demo-b', dirs.shop, 'Document the refund endpoints', 'idle', -745);
sess(pids.C, 'demo-c', dirs.data, 'Move the nightly export to Parquet', 'waiting', -21, { waitingFor: 'permission prompt' });
sess(pids.E, 'demo-e', dirs.app, 'Fix the flaky login test', 'idle', -312);
sess(pids.F, 'demo-f', dirs.docs, 'Rewrite the install guide', 'idle', -4000);

// Hooks count as installed, so the extension does not offer to install them in the picture.
fs.writeFileSync(path.join(D, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: '~/.agent-activity/hooks/log-event.sh Stop' }] }] } }));

// Codex: the thread's generated title.
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(path.join(D, '.codex', 'state_5.sqlite'));
db.exec('create table threads (id text primary key, rollout_path text, source text, cwd text, title text, first_user_message text default "", model text, tokens_used integer default 0, git_branch text, agent_nickname text, agent_role text, reasoning_effort text, updated_at_ms integer, name text, archived integer default 0)');
db.prepare('insert into threads (id, rollout_path, source, cwd, title, first_user_message, model, tokens_used, git_branch, reasoning_effort, updated_at_ms) values (?,?,?,?,?,?,?,?,?,?,?)')
  .run('demo-d', '', 'vscode', dirs.data, 'Review partition pruning', 'check that pruning still skips cold partitions', 'gpt-6', 48211, 'main', 'medium', T0);
db.close();

// Plan quota: a cache stamped in the future, so the extension shows it and reads no service.
const week = (days) => T0 + days * 86400e3;
const row = (tool, window, used, resetsAt) => ({ tool, window, used, left: Math.round((100 - used) * 10) / 10, resetsAt });
fs.writeFileSync(path.join(D, '.agent-activity', 'quota.json'), JSON.stringify({ at: T0 + 3600e3, errors: [],
  rows: [row('claude', 'weekly', 18, week(2.2)), row('claude', 'weekly-fable', 32, week(2.2)), row('codex', 'weekly', 32, week(4.9))] }));
console.log(JSON.stringify({ home: D, workspace: dirs.shop, pids }));
