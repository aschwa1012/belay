'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// status-view.test.cjs — what the operator is told about belay's own work: `belay tasks` says why a task waits (the plan executor's own gate),
// `belay agents --json` carries the `belay` field the band and the panel read, `belay status` carries it too, and a worker's row says what it is
// doing from its stream. Every invocation is bracketed by the data dir listing (reading never writes, invariant 6).

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');

const P = require('../../src/run/process.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { ROOT, CLI, sandbox, cleanup, listRecursive } = require('./stop-helpers.cjs');

let dir = null; let dataDir = null; let liveProc = null; const ids = {};

const cli = (args) => {
  const before = listRecursive(dataDir);
  const r = spawnSync(process.execPath, [CLI, ...args, '--data', dataDir], { cwd: ROOT, windowsHide: true, encoding: 'utf8' });
  assert.deepStrictEqual(listRecursive(dataDir), before, `${args.join(' ')} changed the data dir listing`);
  return r;
};

before(async () => {
  dir = sandbox(); dataDir = `${dir}/.belay`;
  liveProc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
  await new Promise((resolve) => liveProc.once('spawn', resolve));
  let c = null;
  try {
    c = await openCore({ dataDir, caller: { role: 'orchestrator', run_id: 'run-view', pid: process.pid } });
    await c.run.attach({ adapter_pid: liveProc.pid });
    ids.a = (await c.task.create({ spec: 'first task', policy: { build: { worker: 'b1' } } })).id;
    ids.b = (await c.task.create({ spec: 'second task', depends_on: [ids.a], policy: { build: { worker: 'b1' } } })).id;
    ids.plain = (await c.task.create({ spec: 'plain task' })).id;
    await c.worker.write({ id: 'w1', substrate: 'claude-code', pid: liveProc.pid, pid_image: 'node.exe', state: 'running', turns: 1, mid_turn: 1, started_at: Date.now() });
    await c.worker.write({ id: 'w2', substrate: 'claude-code', state: 'starting', started_at: Date.now() });
  } finally { if (c) { try { await c.shutdownOwner(); } catch { /* best effort */ } try { await c.close(); } catch { /* best effort */ } } }
  // w1's stream: a Bash call still open, written a little while ago.
  fs.mkdirSync(`${dataDir}/workers/w1`, { recursive: true });
  const ts = new Date(Date.now() - 125000).toISOString();
  fs.writeFileSync(`${dataDir}/workers/w1/stream.jsonl`, [
    JSON.stringify({ type: 'assistant', timestamp: ts, message: { id: 'm1', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'npm test -- tests/run/policy-exec.test.cjs' } }], usage: { input_tokens: 5, output_tokens: 5 } } }),
  ].join('\n') + '\n');
});

after(() => {
  if (liveProc && P.pidAlive(liveProc.pid)) { try { require('../crash.cjs').crash(liveProc); } catch { /* best effort */ } }
  if (dir) cleanup(dir);
});

test('belay tasks says what holds a task that is not started, in the gate\'s own words', () => {
  const r = cli(['tasks', 'run-view', '--json']);
  assert.strictEqual(r.status, 0, r.stderr);
  const rows = new Map(JSON.parse(r.stdout).tasks.map((t) => [t.id, t]));
  assert.strictEqual(rows.get(ids.a).ready, true, 'a planned task nothing holds says so');
  assert.strictEqual(rows.get(ids.a).blocked_by, undefined);
  const b = rows.get(ids.b).blocked_by;
  assert.strictEqual(b.code, 'dep_not_done');
  assert.strictEqual(b.for, 'build');
  assert.match(b.text, new RegExp(`waiting for task ${ids.a} to be done \\(it is open\\)`));
  assert.strictEqual(rows.get(ids.plain).blocked_by.code, 'no_plan', 'a task with no plan is assigned by the orchestrator, and says so');
  const text = cli(['tasks', 'run-view']);
  assert.match(text.stdout, new RegExp(`blocked: waiting for task ${ids.a} to be done`));
});

test('belay agents and belay status carry the belay field; an idle run adds no text line', () => {
  const a = cli(['agents', 'run-view', '--json']);
  assert.strictEqual(a.status, 0, a.stderr);
  const j = JSON.parse(a.stdout);
  assert.ok(j.belay && typeof j.belay.idle === 'boolean' && Array.isArray(j.belay.steps), 'the field the band and the panel read');
  assert.match(j.belay.established_by, /claims|integration rows/);
  const s = JSON.parse(cli(['status', 'run-view', '--json']).stdout);
  assert.deepStrictEqual(s.belay.line, j.belay.line);
  assert.strictEqual(j.belay.idle, true, 'a wait on a worker (a dependency still being built) is not belay working');
  assert.ok(!/^belay /m.test(cli(['agents', 'run-view']).stdout), 'an idle belay has no line of its own');
});

test('belay agents says what a worker is doing: the open tool call and how long, from its stream', () => {
  const j = JSON.parse(cli(['agents', 'run-view', '--json']).stdout);
  const w = j.agents.find((x) => x.id === 'w1');
  assert.strictEqual(w.doing.turn, 'in_turn');
  assert.strictEqual(w.doing.open_tool.name, 'Bash');
  assert.strictEqual(w.doing.open_tool.summary, 'npm test -- tests/run/policy-exec.test.cjs');
  assert.ok(w.doing.open_tool.open_ms >= 120000 && w.doing.open_tool.open_ms < 600000, `the call has been open about two minutes: ${w.doing.open_tool.open_ms}`);
  assert.match(cli(['agents', 'run-view']).stdout, /doing: in a turn; Bash npm test -- tests\/run\/policy-exec\.test\.cjs open 2m/);
});

test('a worker still starting reads as not yet known, not as a fault, in agents and receipts', () => {
  const a = cli(['agents', 'run-view']).stdout;
  assert.match(a, /^w2  .*model not yet known \(starting\)/m);
  assert.match(a, /context not yet known \(starting\)/);
  assert.match(cli(['receipts', 'run-view']).stdout, /worker w2[^\n]*\n  model not yet known \(starting\)/);
});
