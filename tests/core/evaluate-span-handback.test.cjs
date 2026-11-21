'use strict';
// An evaluation that starts while the worker holds its lease and would write after the worker's hand-back is not that hand-back's
// evaluation: its evidence is of the earlier tree. The acceptance command reads a.txt when it starts, then waits on a socket this
// test owns, so the hand-back lands inside the evaluation deterministically. X: a.txt "good" (passes); Y: a.txt "bad" (fails).
require('../helpers/tmp.cjs');
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, write, commit, git } = require('./worktree-helpers.cjs');
const { openCore } = core('index.cjs');

let dir, orch, op, w1, server, port;
let hold = null; // when set, the next connection is handed to it; otherwise the command is answered at once
before(async () => {
  dir = sandbox();
  server = net.createServer((s) => { s.on('error', () => {}); if (hold) { const h = hold; hold = null; h(s); } else s.write('go'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
  op = await openCore({ dataDir: `${dir}/data`, caller: callerFor('operator'), embed: false });
});
after(async () => {
  server.close();
  if (w1) await w1.close();
  await op.close();
  try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); }
});

const SCRIPT = `const fs=require('fs');const c=fs.existsSync('a.txt')?fs.readFileSync('a.txt','utf8').trim():'(none)';const s=require('net').connect(Number(process.argv[1]),'127.0.0.1');s.on('data',()=>process.exit(c==='good'?0:1));s.on('error',()=>process.exit(c==='good'?0:1));`;

// A task assigned to w1 with X committed, and an orchestrator evaluation whose command has started (it read "good") and is held.
async function spanning(spec) {
  const repo = makeRepo(dir);
  const t = await orch.task.create({ spec, acceptance: { commands: [{ argv: [process.execPath, '-e', SCRIPT, String(port)], timeout_ms: 60000 }] } });
  const wt = (await op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
  write(wt.path, 'a.txt', 'good\n'); commit(wt.path, 'X: a good');
  await orch.worker.write({ id: 'w1', substrate: 'claude-code', pid: process.pid, state: 'running', session_id: 's-w1', last_event_at: Date.now(), worktree: wt.path });
  if (!w1) w1 = await openCore({ dataDir: `${dir}/data`, caller: callerFor('worker', { worker_id: 'w1' }), embed: false });
  const a = await orch.task.assign({ task_id: t.id, worker_id: 'w1' });
  const started = new Promise((r) => { hold = r; });
  const ev = orch.task.evaluate({ task_id: t.id }).then((row) => ({ row }), (e) => ({ e }));
  const sock = await started;
  // the worker keeps working, commits Y and hands back while the evaluation runs
  write(wt.path, 'a.txt', 'bad\n'); write(wt.path, 'y.txt', 'later work\n'); commit(wt.path, 'Y: a bad, y added');
  const treeY = git(wt.path, 'rev-parse', 'HEAD^{tree}');
  await w1.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { summary: 'Y is my hand-back' } });
  return { t, wt, ev, sock, treeY };
}

test('an evaluation that began before the hand-back writes nothing after it; the next one judges the handed-back tree', { timeout: 240000 }, async () => {
  const { t, ev, sock, treeY } = await spanning('write a.txt');
  sock.write('go');
  const out = await ev;
  assert.ok(out.e, `the spanning evaluation wrote a row: state ${out.row && out.row.state}`);
  assert.strictEqual(out.e.code, 'E_BUSY');
  assert.strictEqual(out.e.detail.handoff_moved, true);
  assert.match(out.e.message, /handed back while it was evaluated.*nothing was written\. Evaluate it again/);
  const after1 = await orch.task.get({ task_id: t.id });
  assert.strictEqual(after1.state, 'released');
  assert.ok(!after1.results, 'nothing was written');
  assert.strictEqual(after1.handoff.result.summary, 'Y is my hand-back');
  const again = await orch.task.evaluate({ task_id: t.id }); // the remedy the refusal names
  assert.strictEqual(again.state, 'released');
  assert.strictEqual(again.results.passed, false);
  assert.strictEqual(again.results.tree_sha, treeY);
});

test('a release evaluation that joined the spanning one runs again on the hand-back', { timeout: 240000 }, async () => {
  const { t, wt, ev, sock, treeY } = await spanning('write a.txt (release)');
  const relEv = orch.task.evaluate({ task_id: t.id, worktree: wt.path, trigger: 'release', cancel_key: 'release:w1:span' }).then((row) => ({ row }), (e) => ({ e }));
  await new Promise((r) => setImmediate(r));
  sock.write('go');
  const [m, rl] = await Promise.all([ev, relEv]);
  assert.ok(m.e && m.e.detail && m.e.detail.handoff_moved, 'the spanning evaluation is refused');
  assert.ok(!rl.e, `the release evaluation was refused: ${rl.e && rl.e.code} ${rl.e && rl.e.message}`);
  assert.ok(!rl.row.joined_evaluation, 'the release result is its own run, not the spanning one');
  assert.strictEqual(rl.row.results.trigger, 'release');
  assert.strictEqual(rl.row.results.tree_sha, treeY);
  assert.strictEqual(rl.row.results.passed, false);
  assert.strictEqual(rl.row.state, 'released');
});
