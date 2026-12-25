'use strict';
require('../helpers/tmp.cjs');
// cut-checks.test.cjs: a stop that ends belay's checks of handed-back work says which tasks were not checked: the wake about an operator's stop, the answer to
// the call that made the stop, and the lines the CLI prints.

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const RE = require('../../src/run/release-eval.cjs');
const CC = require('../../src/run/cut-checks.cjs');
const { diffWorkers, wakeText } = require('../../src/run/wake.cjs');
const { createWorkerControl } = require('../../src/run/control.cjs');
const { Client } = require('../../src/core/client.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { callerFor } = require('../core/helpers.cjs');
const { rig, until, fwd, RUN } = require('./sd-rig.cjs');

const released = (id, over = {}) => ({ id, run_id: 'r', state: 'released', handoff: { by: 'w1', at: 10 }, results: null, ...over });
const turnEnd = () => ({ worker_id: 'w1', event: 'turn_end', turn: 1, seq: 1 });
const stopped = () => ({ worker_id: 'w1', event: 'operator_stop', turn: 1, seq: 2 });
const failed = (task_id, code) => ({ id: `f-${task_id}`, seq: 5, kind: 'release_failed', ok: 0, code, task_id, worker_id: 'w1', written_at: 20, message: JSON.stringify({ turn: 1 }) });
function polls(tasks, fails = []) {
  const s = { fails, t: 1000 }, seen = new Map();
  const core = { task: { list: async () => ({ tasks }) }, memory: { events: async () => ({ events: s.fails }) } };
  return { s, seen, poll: (events) => RE.enrichWakes(core, 'r', events, seen, { holdMs: 30000, now: () => s.t, forecaster: async () => null }) };
}

test('the wake about an operator\'s stop names the hand-back whose checks it cut, also after a wake that promised the result', async () => {
  for (const promised of [true, false]) {
    const p = polls([released('t1')]);
    assert.deepStrictEqual(await p.poll([turnEnd()]), [], 'held while the checks run');
    if (promised) { p.s.t += 30000; assert.match(wakeText((await p.poll([]))[0]), /a wake follows with the result/); }
    const out = (await p.poll([stopped()])).map(wakeText); // the stop's own record of the cancel may not be written yet
    assert.match(out.pop(), /stopped by the operator.*hand-back of t1 was not checked: call task_evaluate\.$/);
    assert.deepStrictEqual(out, promised ? [] : ['belay: worker w1 finished turn 1.'], 'a turn end still held promises nothing');
    p.s.fails = [failed('t1', 'E_CANCELLED')];
    assert.deepStrictEqual(await p.poll([]), [], 'told once');
  }
});

test('that wake leaves out work that was checked and work whose failure has its own wake', async () => {
  const checked = released('t2', { results: { evaluated_at: 15, passed: false, executable: true, checks: [] } });
  const p = polls([released('t1'), checked, released('t3')], [failed('t1', 'E_CANCELLED'), failed('t3', 'E_NOT_STARTED')]);
  const out = await p.poll([turnEnd(), stopped()]);
  assert.match(wakeText(out[0]), /task t3 could not be evaluated at release \(E_NOT_STARTED\); call task_evaluate/);
  assert.deepStrictEqual(out[1].not_checked, ['t1']);
});

// The worker is in a turn when the stop cuts the checks (E_CANCELLED), and that turn ends while the stop waits, which records the same work as E_NOT_STARTED.
test('no wake goes out without a name: with both records there in one poll, the later one brings the wake that names the work', async () => {
  const p = polls([released('t1')]);
  await p.poll([turnEnd()]);
  p.s.t += 30000; await p.poll([]);
  p.s.fails = [{ ...failed('t1', 'E_CANCELLED'), message: JSON.stringify({ turn: 1, operator_move: true }) }, { ...failed('t1', 'E_NOT_STARTED'), id: 'late', message: JSON.stringify({ turn: 2 }) }];
  assert.deepStrictEqual((await p.poll([])).map(wakeText), []);
  assert.match((await p.poll([{ ...turnEnd(), turn: 2, seq: 3 }])).map(wakeText).join('\n'), /^[^\n]*task t1 could not be evaluated at release \(E_NOT_STARTED\); call task_evaluate to run it\.$/);
});

test('the names give way to a count, and the wake stays inside its budget', () => {
  const ids = ['a', 'b', 'c'].map((x) => x.repeat(40));
  const text = wakeText({ ...stopped(), not_checked: ids });
  assert.match(text, /hand-backs of a+ \+2 were not checked: call task_evaluate\.$/);
  assert.ok(Buffer.byteLength(text, 'utf8') <= RE.WAKE_TEXT_MAX);
  assert.match(CC.tail(ids, 60), /^ 3 hand-backs were not checked/);
});

for (const byOperator of [false, true]) test(`a holder that has to be stopped when its task is moved: the answer names its other work, whose checks were cut, and ${byOperator ? 'the operator\'s move wakes the orchestrator' : 'the orchestrator\'s own move does not'}`, { timeout: 90000 }, async (t) => {
  const r = await rig(t, { gated: true, FAKE_ANSWER_GATE_ONCE: '1', BELAY_INTERRUPT_MS: '300' });
  const A = await r.core.task.create({ spec: 'A', files_owned: ['a.js'], acceptance: { commands: [{ argv: [process.execPath, '-e', 'setTimeout(() => {}, 60000)'], timeout_ms: 90000 }] } });
  const B = await r.task('B', 'b.js');
  await r.spawn('w1', A.id);
  const worker = await openCore({ dataDir: r.dir, caller: callerFor('worker', { worker_id: 'w1', run_id: RUN }), embed: false });
  r.atEnd(() => worker.close());
  await worker.lease.release({ lease_id: (await r.core.task.get({ task_id: A.id })).lease.id, reason: 'done', result: { branch: 'b' } });
  require('node:fs').writeFileSync(`${process.env.FAKE_ANSWER_GATE_FILE}.1`, ''); // turn 1 ends and the checks of A begin; no later turn is let go
  await until(() => r.m._worker('w1').evaluation);
  await r.compose.assign({ task_id: B.id, worker_id: 'w1' });
  const seen = new Map(), poll = (events) => RE.enrichWakes(r.core, RUN, events, seen, { holdMs: 0, forecaster: async () => null });
  assert.match(wakeText((await poll([turnEnd()]))[0]), /a wake follows with the result/);
  const sd = byOperator ? await overThePipe(r, B.id) : (await r.compose.cancel({ task_id: B.id, reason: 'not needed' })).previous_holder;
  await until(async () => (await r.core.memory.events({ run_id: RUN, kinds: ['release_failed'] })).events.length); // the check's process is gone
  assert.strictEqual(sd.how, 'stopped');
  assert.deepStrictEqual(sd.not_checked.tasks, [A.id]);
  assert.match(sd.not_checked.next, /task_evaluate/);
  assert.strictEqual((await r.core.worker.get({ worker_id: 'w1' })).stopped_by, 'reassign');
  const texts = (await poll([])).map(wakeText);
  assert.strictEqual(texts.length, byOperator ? 1 : 0, JSON.stringify(texts));
  if (byOperator) assert.match(texts[0], new RegExp(`stopped because the operator moved another task.*hand-back of ${A.id} was not checked: call task_evaluate`));
  assert.deepStrictEqual(await poll([]), [], 'told once');
});

// The operator's CLI moves the lease itself, then asks for the stand-down over the adapter's pipe.
async function overThePipe(r, taskId) {
  await r.core.task.cancel({ task_id: taskId });
  const control = createWorkerControl({ redeem: null, dataDir: r.dir, manager: r.m });
  await control.listen();
  const client = new Client(r.dir, { pipe: control.pipe, elect: false });
  try {
    await client.connect();
    return await client.call('worker.standDown', { worker_id: 'w1', task_id: taskId, kind: 'cancelled', caller: { role: 'operator', run_id: 'cli', pid: process.pid } });
  } finally { await client.close(); await control.close(); }
}

test('a Codex worker stopped in mid-turn because the operator moved its task, with no checks cut, wakes nobody', { timeout: 90000 }, async (t) => {
  const fake = (n) => fwd(path.join(__dirname, 'fakes', n));
  const r = await rig(t, { FAKE_CODEX_GATE_FILE: 'C:/none/never' }, { paths: { claudeExe: fake('fake-claude.cjs'), codexExe: fake('fake-codex.cjs'), userSettings: fwd(path.join(__dirname, 'fixtures', 'user-settings.json')) } });
  const T = await r.task('T', 'a.js');
  await r.m.spawn({ substrate: 'codex', worktree: fwd(r.wt), prompt: 'go', worker_id: 'w1', task_id: T.id });
  const rows = async () => (await r.core.worker.list({})).workers;
  const prev = diffWorkers({ prev: {}, rows: await rows(), runId: RUN }).next;
  const sd = await overThePipe(r, T.id);
  assert.deepStrictEqual([sd.how, sd.not_checked], ['stopped', undefined]);
  const [row] = await rows();
  assert.deepStrictEqual([row.state, row.stopped_by], ['stopped', 'reassign']);
  const { events } = diffWorkers({ prev, rows: [row], runId: RUN });
  assert.deepStrictEqual((await RE.enrichWakes(r.core, RUN, events, new Map(), { holdMs: 0 })).map(wakeText), []);
});

test('that wake is sent under a plan too, once for all the work of the worker', async () => {
  const cut = (id) => ({ ...failed(id, 'E_CANCELLED'), message: JSON.stringify({ turn: 1, operator_move: true }) });
  const planned = (id) => released(id, { policy: { review: { worker: 'rv' } } });
  const p = polls([planned('t1'), planned('t2')]);
  assert.deepStrictEqual(await p.poll([turnEnd()]), [], 'routine under a plan');
  p.s.fails = [cut('t1')]; // the record of t2 is written a moment later
  assert.match((await p.poll([])).map(wakeText).join('\n'), /^[^\n]*hand-backs of t1, t2 were not checked: call task_evaluate\.$/);
  p.s.fails.push(cut('t2'));
  assert.deepStrictEqual(await p.poll([]), []);
});

test('belay worker stop and belay task assign print the work that was not checked', () => {
  const cut = CC.withCut({ cancelled_evaluation: { task_ids: ['t1', 't2'], by: 'stop of worker w1' } }).not_checked;
  const stop = require('../../src/cli/cmd-worker.cjs').renderStopText({ stopped: true, worker_id: 'w1', pid: 7, exit_code: 0, ms_to_exit: 5, graceful: true, established_by: 'x', not_checked: cut });
  assert.match(stop, /\nnot checked: t1, t2\..*task_evaluate\n$/);
  const assign = require('../../src/cli/cmd-task.cjs').renderText({ assigned: true, task: { id: 't3', state: 'assigned' }, new_lease: { id: 'L2', holder: 'w2', expires_at: 'x' }, previous_holder: { worker_id: 'w1', how: 'stopped', not_checked: cut } });
  assert.match(assign, /\nnot checked: t1, t2\./);
});
