'use strict';
require('../helpers/tmp.cjs');
// Sentences belay sends or prints that named a remedy which does not work, and what they say now. Each test makes the call the new text names, in the state the text
// is about, and shows the old remedy was refused (or, where nothing can be done, that the text says so).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { rig, until, fwd } = require('./sd-rig.cjs');
const { createCompose } = require('../../src/mcp/compose.cjs');
const tools = require('../../src/mcp/tools.cjs');

// task_assign names a worker this session did not launch (another adapter's, or an earlier run's). Its row is the only fact belay has, and the state of that row picks the remedy.
const REASON = /was not launched by this session, so belay has no channel to it, and worker_message gives it no task \(a Claude Code worker takes none, a Codex worker only while it rests\); to move the task, call task_assign for \S+ to a worker this session launched: belay sends it at once unless ghost may still be running, and then that answer names the stop it needs$/;
async function ghostRig(t, state) {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js');
  await r.spawn('w2', null, 'wait');
  await r.m._waitTurn('w2', 20000);
  await r.core.worker.write({ id: 'ghost', substrate: 'claude-code', pid: process.pid, worktree: fwd(r.dir), task_id: T.id, state });
  const a = await r.compose.assign({ task_id: T.id, worker_id: 'ghost' });
  assert.strictEqual(a.delivered.sent, false);
  assert.match(a.delivered.reason, REASON);
  assert.doesNotMatch(a.delivered.reason, /worker kill|send the task with worker_message/, 'no kill is named in this answer: it is not needed in every state');
  return { r, T };
}
// The old remedy, made last (it adopts the row into the manager, which changes what a later assign sees): worker_message gives a Claude Code worker of another session no task.
const messageRefused = (r) => assert.rejects(r.m.message({ worker_id: 'ghost', text: 'the task' }), (e) => e.code === 'E_SUBSTRATE' && /no live stdin to take a message/.test(e.message));

test('a not-launched worker whose row says idle (or stopped, dead): task_assign to a launched worker sends the task with no kill', async (t) => {
  const { r, T } = await ghostRig(t, 'idle');
  const b = await r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  assert.strictEqual(b.delivered.sent, true, JSON.stringify(b.delivered));
  assert.strictEqual(b.previous_holder.how, 'not_running');
  assert.strictEqual(r.m._worker('w2').taskId, T.id);
  await until(() => r.linesOf('w2').some((l) => l.kind === 'turn' && /Task: do T/.test(l.text || '')));
  await messageRefused(r);
});

test('a not-launched worker whose row says running: task_assign to a launched worker is withheld and that answer names the stop', async (t) => {
  const { r, T } = await ghostRig(t, 'running');
  const b = await r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  assert.strictEqual(b.delivered.sent, false);
  assert.strictEqual(b.previous_holder.how, 'no_channel');
  assert.match(b.delivered.reason, /belay worker kill ghost \(by exact pid[^)]*\), then call task_assign for \S+ to w2 again/);
  assert.strictEqual(r.m._worker('w2').taskId, null, 'the new holder was sent nothing');
  await messageRefused(r);
});

test('a task the worker could not be sent names task_assign again, which sends it once the worker can take it', async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js');
  await r.spawn('w2', null, 'wait');
  await r.m._waitTurn('w2', 20000);
  const real = r.m.message;
  let fail = true;
  r.m.message = async (a) => { if (fail) { fail = false; throw Object.assign(new Error('the queue is full'), { code: 'E_BUSY' }); } return real.call(r.m, a); };
  const a = await r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  assert.strictEqual(a.delivered.sent, false);
  assert.match(a.delivered.reason, /the queue is full; once w2 can take a message, call task_assign for \S+ to w2 again, which sends it$/);
  const b = await r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  assert.strictEqual(b.delivered.sent, true, JSON.stringify(b.delivered));
});

test('a fix leased to a worker this session did not launch: the note and the reason agree, and neither sends the reader to worker_message', async () => {
  const callCore = async (m, a) => {
    if (m === 'task.fixFromReview') return { id: 'F1', spec: 'fix it', state: 'assigned', assigned: { new_lease: { id: 'L1', holder: 'ghost' }, task: { id: 'F1' } } };
    if (m === 'task.get') return { id: 'F1', state: 'assigned', lease: { id: 'L1' } };
    return { text: 'task F1 lease=L1.' };
  };
  const mgr = { _worker: () => null, message: async () => { throw new Error('nothing may be sent'); } };
  const out = await createCompose({ callCore, manager: () => mgr }).fixFromReview({ review_id: 'R1', worker_id: 'ghost' });
  assert.strictEqual(out.assigned.delivered.sent, false);
  assert.match(out.assigned.delivered.reason, /worker_message gives it no task/);
  assert.strictEqual(out.assigned.note, 'the fix is leased to the worker but the task was not sent to it; the lease stands: delivered.reason says why; task_assign the fix again, to the same worker once it can take a message, else to a worker this session launched');
  assert.doesNotMatch(out.assigned.note, /worker_message/);
});

test('a lease move that waits too long names tools that exist', async () => {
  const LM = require('../../src/run/lease-move.cjs');
  const keep = [process.env.BELAY_TEST_MODE, process.env.BELAY_MOVE_WAIT_MS];
  process.env.BELAY_TEST_MODE = '1'; process.env.BELAY_MOVE_WAIT_MS = '30';
  const first = await LM.hold('true-remedies-key', 'the first move');
  try {
    await assert.rejects(LM.hold('true-remedies-key', 'the second move'), (e) => {
      assert.strictEqual(e.code, 'E_BUSY');
      assert.match(e.message, /\(status and task_list; from the CLI, belay workers and belay tasks\); once it ends, retry$/);
      assert.doesNotMatch(e.message, /worker_list/);
      return true;
    });
  } finally { first.release(); process.env.BELAY_TEST_MODE = keep[0]; if (keep[1] === undefined) delete process.env.BELAY_MOVE_WAIT_MS; else process.env.BELAY_MOVE_WAIT_MS = keep[1]; if (keep[0] === undefined) delete process.env.BELAY_TEST_MODE; }
  const names = tools.toolsFor('orchestrator').map((x) => x.name);
  for (const n of ['status', 'task_list']) assert.ok(names.includes(n), `${n} is an orchestrator tool`);
  assert.ok(!names.includes('worker_list'));
  const src = fs.readFileSync(path.join(__dirname, '../../src/cli/belay.cjs'), 'utf8');
  for (const c of ['workers', 'tasks']) assert.match(src, new RegExp(`^  ${c}:\\s+\\{ mode: 'R', module: './cmd-${c}\\.cjs'`, 'm'), `belay ${c} is a command`);
});

test('the multi-task review rule says a task left out leaves the whole review unjudged, and the core does that', async () => {
  const HB = require('../../src/run/handback.cjs');
  const RV = require('../../src/core/review-verdicts.cjs');
  const text = HB.rule({ new_lease: { id: 'L9' }, task: { acceptance: { verdict: true }, depends_on: ['A', 'B'] } });
  assert.match(text, /each judged on its own; leaving one out, or naming a task that is not under review, leaves the whole review unjudged\./);
  assert.doesNotMatch(text, /a task you leave out is not judged/);
  const left = RV.parse({ A: { verdict: 'holds' } }, ['A', 'B'], 10); // the form the sentence is about: one entry left out
  assert.deepStrictEqual([left.map, left.missing], [undefined, ['B']], 'no verdict map is kept, so no covered task is judged (verdict.cjs makes the check not executable on this error)');
  const extra = RV.parse({ A: { verdict: 'holds' }, B: { verdict: 'holds' }, Z: { verdict: 'holds' } }, ['A', 'B'], 10);
  assert.deepStrictEqual([extra.map, extra.unknown], [undefined, ['Z']], 'a task not under review is refused the same way');
  assert.ok(RV.parse({ A: { verdict: 'holds' }, B: { verdict: 'refuted' } }, ['A', 'B'], 10).map, 'a whole form is judged task by task');
});

test('the prune hint names the removal for a task tree and for an integration tree', () => {
  const { pruneText } = require('../../src/cli/cmd-worktree.cjs');
  const base = { dry_run: false, removed: [], would_remove: [], kept: [], failed: [{ path: 'C:/t/i1', id: 'i1', run_id: 'r', branch: 'b', code: 'E_BUSY', error: 'held' }], runs: [{ run_id: 'r' }], pins: [], pins_dropped: [], integration_removed: [{ id: 'i0', path: 'C:/t/i0', branch: 'b', run_id: 'r', head: 'a'.repeat(40) }] };
  const t = pruneText(base);
  assert.match(t, /the tree is then reported failed; once the process is gone, belay worktree remove <task-id> finishes a task's tree and belay worktree remove --integration <id> finishes an integration tree\./);
  assert.doesNotMatch(t, /finishes it once/);
  const { parse } = require('../../src/cli/cmd-worktree.cjs');
  const p = parse(['--integration', 'i1']);
  assert.strictEqual(p.opts.integration, 'i1'); // the form the hint names parses; tests/cli/worktree.test.cjs removes a real integration tree with it
});
