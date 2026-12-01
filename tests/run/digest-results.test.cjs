'use strict';
require('../helpers/tmp.cjs');
// digest-results.test.cjs — a digest line says what the step came to (a review's verdict, an integration's checks, who the work was handed
// to), read from the rows the step made and never invented; and on the interactive path a step that finished before a delivered exception or
// done wake is not listed by a later wake.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const D = require('../../src/run/run-digest.cjs');
const R = require('../../src/run/digest-result.cjs');
const { startWakePublisher, wakePipeName } = require('../../src/run/wake-pipe.cjs');
const { cleanup } = require('../core/helpers.cjs');

const RUN = 'r1';
const fwd = (p) => String(p).split(path.sep).join('/');
const bytes = (s) => Buffer.byteLength(s, 'utf8');
const row = (seq, step, taskId, ref, over = {}) => ({ seq, run_id: RUN, step, task_id: taskId, outcome: 'done', row_ref: ref, error: null, worker_id: 'bld-1', trigger_table: 'task', trigger_id: taskId, trigger_seq: 1, finished_at: 1000 + seq, ...over });
const review = (verdict, findings) => ({ id: 'rv', state: 'done', results: { checks: [{ kind: 'verdict', executable: true, passed: verdict === 'holds', detail: { verdict, summary: 's', findings } }] } });
const fnd = (severity) => ({ severity, title: 't' });
const cmd = (argv, passed, exit_code) => ({ kind: 'command', argv, passed, exit_code });

function coreOf({ tasks = {}, integrations = {}, steps = [] } = {}) {
  return {
    task: { get: async ({ task_id: id }) => { if (!tasks[id]) throw new Error('E_NOT_FOUND'); return tasks[id]; } },
    integration: { get: async ({ id }) => { if (!integrations[id]) throw new Error('E_NOT_FOUND'); return integrations[id]; } },
    policy: { list: async () => ({ rows: steps.slice() }) },
  };
}
const resultOf = (core, r) => R.resultOf(core, r);

test('a review step says its verdict and the counts of its findings', async () => {
  const core = coreOf({ tasks: {
    a: review('refuted', [fnd('blocking'), fnd('should-fix'), fnd('should-fix')]),
    b: review('holds', []),
    c: review('holds', [fnd('should-fix')]),
    d: { id: 'd', state: 'released', results: null },
  } });
  assert.strictEqual(await resultOf(core, row(1, 'review', 'W', 'task:a')), 'refuted, 1 blocking, 2 should-fix');
  assert.strictEqual(await resultOf(core, row(2, 're_review', 'W', 'task:b')), 'holds');
  assert.strictEqual(await resultOf(core, row(3, 're_review', 'W', 'task:c')), 'holds, 1 should-fix');
  assert.strictEqual(await resultOf(core, row(4, 'review', 'W', 'task:d', { worker_id: 'rev-9' })), 'assigned to rev-9, no verdict recorded yet', 'a verdict that is not recorded is not guessed');
  assert.strictEqual(await resultOf(core, row(5, 'review', 'W', 'task:gone')), null, 'an unreadable row leaves the step its own outcome');
});

test('a fix step says who the work was handed to, and an integrate step what the merge and its checks came to', async () => {
  const core = coreOf({ integrations: {
    ok: { state: 'evaluated', passed: true, checks: [cmd(['npm', 'test'], true, 0)] },
    red: { state: 'evaluated', passed: false, checks: [cmd(['npm', 'test'], false, 1), cmd(['node', 'x.js'], true, 0)] },
    none: { state: 'merged', passed: null, checks: [] },
    cf: { state: 'conflict', conflict: { task_id: 'W', files: ['a.js', 'b.js', 'c.js'] } },
    bad: { state: 'failed', error: { message: 'E_GIT: boom' } },
  } });
  assert.strictEqual(await resultOf(core, row(1, 'fix', 'W', 'task:f1')), 'handed to bld-1');
  assert.strictEqual(await resultOf(core, row(2, 'fix_conflict', 'W', 'task:f2')), 'conflict handed to bld-1');
  assert.strictEqual(await resultOf(core, row(3, 'fix_checks', 'W', 'task:f3')), 'failed checks handed to bld-1');
  assert.strictEqual(await resultOf(core, row(4, 'fix', 'W', 'task:f4', { worker_id: null })), null, 'no worker recorded: nothing is claimed');
  assert.strictEqual(await resultOf(core, row(5, 'integrate', 'W', 'integration:ok', { worker_id: null })), 'merged, checks passed');
  assert.strictEqual(await resultOf(core, row(6, 'integrate', 'W', 'integration:red', { worker_id: null })), 'merged, checks failed: npm test exit 1');
  assert.strictEqual(await resultOf(core, row(7, 'integrate', 'W', 'integration:none', { worker_id: null })), 'merged, no check result recorded');
  assert.strictEqual(await resultOf(core, row(8, 'integrate', 'W', 'integration:cf', { worker_id: null })), 'conflict: "a.js", "b.js"');
  assert.strictEqual(await resultOf(core, row(9, 'integrate', 'W', 'integration:bad', { worker_id: null })), 'failed: "E_GIT: boom"');
  assert.strictEqual(await resultOf(core, row(10, 'integrate', 'W', 'integration:gone', { worker_id: null })), null);
  assert.strictEqual(await resultOf(core, row(11, 'integrate', 'W', 'integration:ok', { outcome: 'exception', error: 'E_GIT: x' })), null, 'a step that did not finish keeps its outcome and error');
});

test('the lines of the wait, the headless digest and the wake tail carry the result', async () => {
  const core = coreOf({ tasks: { a: review('refuted', [fnd('blocking')]) }, integrations: { ok: { state: 'evaluated', passed: true, checks: [] } } });
  const steps = [row(1, 'review', 'W', 'task:a', { worker_id: 'rev-1' }), row(2, 'fix', 'W', 'task:f'), row(3, 'integrate', 'W', 'integration:ok', { worker_id: null })];
  core.policy.list = async () => ({ rows: steps });
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-dres-'));
  try {
    const dataDir = fwd(base);
    const fold = await D.foldDigest({ core, dataDir, runId: RUN, cap: 221 - 60 });
    assert.ok(fold && fold.text.startsWith(' | belay did: '), fold && fold.text);
    assert.match(fold.text, /#3 integrate W: merged, checks passed/);
    assert.doesNotMatch(fold.text, /\bdone\b/, 'no bare "done"');
    const rec = D.claimDigest({ dataDir, runId: RUN, rows: await D.listFresh(core, dataDir, RUN), via: 'wait' });
    assert.strictEqual(rec, null, 'every step the fold showed or counted is taken');
    steps.push(row(4, 'review', 'W', 'task:a', { worker_id: 'rev-2' }));
    const wait = D.claimDigest({ dataDir, runId: RUN, rows: await D.listFresh(core, dataDir, RUN), via: 'wait' });
    assert.strictEqual(wait.lines[0].text, '#4 review W: refuted, 1 blocking, 0 should-fix -> task:a by rev-2');
  } finally { cleanup(base); }
});

test('a wake with no room for a step line claims nothing: a pointer says how many wait, and the next wake with room shows them with their results', async () => {
  const core = coreOf({ tasks: { a: review('refuted', [fnd('blocking'), fnd('blocking')]) }, integrations: { red: { state: 'evaluated', passed: false, checks: [cmd(['npm', 'test'], false, 1)] } } });
  const steps = [row(1, 'review', 'T1', 'task:a', { worker_id: 'rev-1' }), row(2, 'integrate', 'T2', 'integration:red', { worker_id: null })];
  core.policy.list = async () => ({ rows: steps });
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-dres-'));
  try {
    const dataDir = fwd(base);
    assert.strictEqual(await D.foldDigest({ core, dataDir, runId: RUN, cap: 10 }), null, 'no room even for a pointer');
    assert.strictEqual(await D.foldDigest({ core, dataDir, runId: RUN, cap: bytes(' | +2 steps: status steps_since') - 1 }), null, 'a room one byte short of the pointer for the real count');
    const ptr = await D.foldDigest({ core, dataDir, runId: RUN, cap: 40 });
    assert.deepStrictEqual(ptr, { text: ' | +2 steps: status steps_since', n: null });
    assert.deepStrictEqual(D.readDigests(dataDir, RUN), [], 'nothing claimed');
    const fold = await D.foldDigest({ core, dataDir, runId: RUN, cap: 161 });
    assert.match(fold.text, /#1 review T1: refuted, 2 blocking, 0 should-fix/);
    assert.match(fold.text, /#2 integrate T2: merged, checks failed: npm test exit 1/);
    assert.strictEqual(await D.foldDigest({ core, dataDir, runId: RUN, cap: 40 }), null, 'and once shown, not listed or pointed at again');
  } finally { cleanup(base); }
});

test('a failed node --test check names its test files', async () => {
  const argv = ['node', '--test', '--require', './tests/helpers/tmp.cjs', 'tests/run/a.test.cjs', 'tests/run/b.test.cjs', 'tests/c/c.test.cjs'];
  const core = coreOf({ integrations: { red: { state: 'evaluated', passed: false, checks: [cmd(argv, false, 1)] } } });
  assert.strictEqual(await resultOf(core, row(1, 'integrate', 'W', 'integration:red', { worker_id: null })), 'merged, checks failed: node --test a.test.cjs b.test.cjs +1 exit 1');
});

const until = async (f) => { for (let i = 0; i < 400; i += 1) { if (f()) return true; await new Promise((r) => setTimeout(r, 25)); } return false; };
const dead = (id, now) => ({ id, run_id: RUN, state: 'dead', turns: 1, pid: 999991, pid_created: '1', exited_at: now + 60000, exit_code: 1 });
async function life(dataDir, steps, workerIds, tag) {
  const now = Date.now();
  const core = {
    worker: { list: async () => ({ workers: workerIds.map((id) => dead(id, now)) }) },
    run: { get: async () => ({ run: { id: RUN, policy_default: { review: true } } }) },
    task: { list: async () => ({ tasks: [] }), get: async () => { throw new Error('none'); } },
    policy: { list: async () => ({ rows: steps.slice() }) },
  };
  const pub = startWakePublisher({ core, runId: RUN, dataDir, pipeName: wakePipeName(dataDir, RUN, tag), pollMs: 20 });
  await pub.listening;
  const out = []; let buf = '';
  const c = net.connect(wakePipeName(dataDir, RUN, tag));
  c.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { try { out.push(JSON.parse(buf.slice(0, i))); } catch { /* torn */ } buf = buf.slice(i + 1); } });
  c.on('error', () => {});
  return { out, stop: async () => { c.destroy(); await pub.stop(); } };
}
test('interactive: a restarted publisher does not list again a step the last one delivered', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-dres-i-'));
  const dataDir = fwd(path.join(base, 'data')); fs.mkdirSync(dataDir);
  const steps = [row(1, 'fix', 'first', 'task:f1')];
  try {
    const one = await life(dataDir, steps, ['c1'], 'n-res1');
    try { assert.ok(await until(() => one.out.some((l) => l.id && /belay did: #1 fix first: handed to bld-1/.test(l.text))), JSON.stringify(one.out)); } finally { await one.stop(); }
    steps.push(row(2, 'fix', 'second', 'task:f2'));
    const two = await life(dataDir, steps, ['c2'], 'n-res2');
    try {
      assert.ok(await until(() => two.out.some((l) => l.id && /worker c2 died/.test(l.text))), JSON.stringify(two.out));
      const w = two.out.find((l) => l.id && /worker c2 died/.test(l.text));
      assert.match(w.text, /belay did: #2 fix second: handed to bld-1/);
      assert.doesNotMatch(w.text, /#1 /, 'the step the first life delivered is not listed again');
    } finally { await two.stop(); }
  } finally { cleanup(base); }
});

test('the pointer is sized from the real count: 100 owed steps do not fit the room of one', async () => {
  const rows = Array.from({ length: 100 }, (_, i) => row(i + 1, 'fix', `t${i}`, `task:f${i}`));
  const core = coreOf({ steps: rows });
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-dres-'));
  try {
    const dataDir = fwd(base);
    const text = ' | +100 steps: status steps_since';
    assert.strictEqual(await D.foldDigest({ core, dataDir, runId: RUN, cap: bytes(text) - 1 }), null);
    assert.deepStrictEqual(await D.foldDigest({ core, dataDir, runId: RUN, cap: bytes(text) }), { text, n: null });
  } finally { cleanup(base); }
});
