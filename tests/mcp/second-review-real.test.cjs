'use strict';
require('../helpers/tmp.cjs');
// second-review-real.test.cjs -- what the orchestrator reads, through the real adapter (the fake executable stands in for Claude Code; no real
// session starts), when a second review it made of the work has not answered and a fix has since been reviewed and held: task_list shows the work
// `pending` with the review named and the panel counting it, not `holds`; once that review is cancelled the same read says `holds`, in the
// short row of a finished task.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { callerFor } = require('../core/helpers.cjs');
const { makeRepo } = require('../core/worktree-helpers.cjs');
const { randomUUID } = require('node:crypto');

const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const X = randomUUID(), R1 = randomUUID(), R2 = randomUUID(), R3 = randomUUID();
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };

async function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-second-review-')).split('\\').join('/');
  const data = `${dir}/data`;
  const repo = makeRepo(dir);
  const core = await openCore({ dataDir: data, caller: callerFor('orchestrator', { run_id: 'live-1' }), embed: false });
  await core.run.attach({ adapter_pid: process.pid, project_dir: repo });
  let n = 0;
  const handBack = async (taskId, result) => {
    const id = `w-${++n}`;
    await core.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree: dir });
    const c = await openCore({ dataDir: data, caller: callerFor('worker', { worker_id: id, run_id: 'live-1' }), embed: false });
    try { await c.lease.release({ lease_id: (await core.task.assign({ task_id: taskId, worker_id: id })).new_lease.id, reason: 'done', result }); } finally { await c.close(); }
    return core.task.evaluate({ task_id: taskId, worktree: dir });
  };
  const verdict = (id, v) => handBack(id, { verdict: v, summary: 's', findings: v === 'holds' ? [] : [{ severity: 'blocking', clause: 'a', note: 'finding' }] });
  await core.task.create({ id: X, spec: 'x', acceptance: PASS });
  await handBack(X, { branch: 'b' });
  await core.task.create({ id: R1, spec: 'review x', depends_on: [X], acceptance: { verdict: true } });
  await core.task.create({ id: R2, spec: 'second opinion on x', depends_on: [X], acceptance: { verdict: true } }); // never answers
  await verdict(R1, 'refuted');
  const fix = await core.task.fixFromReview({ review_id: R1 });
  await handBack(fix.id, { branch: 'b' });
  await core.task.create({ id: R3, spec: 'review the fix', depends_on: [fix.id], acceptance: { verdict: true } });
  await verdict(R3, 'holds');
  await core.shutdownOwner(); await core.close();
  const ad = launch({ role: 'orchestrator', run: 'live-1', data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  t.after(() => teardown(ad, dir));
  await ad.initialize();
  return { ad, fixId: fix.id };
}

const rowOf = async (ad, id) => { const r = (await ad.call('task_list', {})).structuredContent; return (r.tasks || r).find((x) => x.id === id); };

test('a second review that has not answered keeps the work pending in task_list, and cancelling it ends the wait', async (t) => {
  const { ad } = await rig(t);
  const before = (await rowOf(ad, X)).review;
  assert.strictEqual(before.state, 'pending', JSON.stringify(before));
  assert.strictEqual(before.id, R2, 'the review the work waits for is named');
  assert.deepStrictEqual(before.panel, { of: 2, holds: 1, pending: 1 }, 'the lean view counts the pending reviews');
  const c = await ad.call('task_cancel', { task_id: R2, reason: 'not wanted' });
  assert.notStrictEqual(c.isError, true, JSON.stringify(c.structuredContent || c.content));
  assert.deepStrictEqual(await rowOf(ad, X), { id: X, state: 'done', review: 'holds' }, 'nothing is left to do on the work, so its row is the short one');
  const whole = (await ad.call('task_list', { task_ids: [X] })).structuredContent.tasks[0].review;
  assert.strictEqual(whole.id, R3, `the review that holds is named in the whole row: ${JSON.stringify(whole)}`);
});
