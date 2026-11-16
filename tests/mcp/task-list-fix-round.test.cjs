'use strict';
require('../helpers/tmp.cjs');
// task-list-fix-round.test.cjs -- what the orchestrator reads, through the real adapter (the fake executable stands in for Claude Code), on a
// WORK task after its review was refuted and the fix that repairs it was handed back: from the work's own row, the newest refutation and the
// fix's hand-back, without a second read.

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
const X = randomUUID(), R1 = randomUUID();
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };

async function rig(t, second = false, sibling = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-fix-round-')).split(path.sep).join('/');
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
  await core.task.create({ id: X, spec: 'x', acceptance: PASS });
  await handBack(X, { branch: 'b', summary: 'ORIGINAL-WORK-HANDBACK' });
  await core.task.create({ id: R1, spec: 'review x', depends_on: [X], acceptance: { verdict: true } });
  await handBack(R1, { verdict: 'refuted', summary: 's', findings: [{ severity: 'blocking', clause: 'a', note: 'REFUTING-FINDING-NOTE' }] });
  const fix = await core.task.fixFromReview({ review_id: R1 });
  await handBack(fix.id, { branch: 'b', summary: 'FIX-HANDBACK-SUMMARY' });
  let fix2 = null;
  if (second) { // a second round: R2 reviews fix-1 and refutes it, fix-2 is made and stays open
    const R2 = randomUUID();
    await core.task.create({ id: R2, spec: 'review fix', depends_on: [fix.id], acceptance: { verdict: true } });
    await handBack(R2, { verdict: 'refuted', summary: 's', findings: [{ severity: 'blocking', clause: 'a', note: 'SECOND-FINDING' }] });
    fix2 = await core.task.fixFromReview({ review_id: R2 });
  }
  let sib = null;
  if (sibling) { // a newer sibling fix of the work (not of the first fix), assigned, with no hand-back yet
    sib = randomUUID();
    await core.task.create({ id: sib, spec: 'second fix', depends_on: [X], repairs: X, acceptance: PASS });
    await core.worker.write({ id: 'w-sib', substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: 's-sib', last_event_at: Date.now(), worktree: dir });
    await core.task.assign({ task_id: sib, worker_id: 'w-sib' });
  }
  await core.shutdownOwner(); await core.close();
  const ad = launch({ role: 'orchestrator', run: 'live-1', data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  t.after(() => teardown(ad, dir));
  await ad.initialize();
  return { ad, fixId: fix.id, fix2Id: fix2 && fix2.id, sib };
}

const rows = async (ad, args) => { const r = (await ad.call('task_list', args)).structuredContent; return r.tasks || r; };

for (const [name, args] of [['listing', {}], ['task_ids detail', { task_ids: [X] }]]) {
  test(`${name}: the work's own row names the refuted review and the fix's hand-back`, async (t) => {
    const { ad, fixId } = await rig(t);
    const w = (await rows(ad, args)).find((x) => x.id === X);
    const s = JSON.stringify(w);
    assert.ok(s.includes(R1), `the refuting review ${R1} is named on the work row: ${s}`);
    assert.ok(s.includes('REFUTING-FINDING-NOTE'), `a refuting finding is on the work row: ${s}`);
    assert.ok(s.includes(fixId), `the fix ${fixId} is named on the work row: ${s}`);
    assert.ok(s.includes('FIX-HANDBACK-SUMMARY'), `the fix's hand-back is on the work row: ${s}`);
  });
}

for (const [name, args] of [['listing', {}], ['task_ids detail', { task_ids: [X] }]]) {
  test(`${name}: in a second round the row names the open fix, not the one the second review refuted`, async (t) => {
    const { ad, fix2Id } = await rig(t, true);
    const w = (await rows(ad, args)).find((x) => x.id === X);
    assert.ok(JSON.stringify(w.fix_round.refuted).includes('SECOND-FINDING'), JSON.stringify(w));
    assert.strictEqual(w.fix_round.fix.id, fix2Id, JSON.stringify(w.fix_round));
  });
}

for (const [name, args] of [['listing', {}], ['task_ids detail', { task_ids: [X] }]]) {
  test(`${name}: a newer sibling fix with no hand-back is the row's fix, not the older finished one`, async (t) => {
    const { ad, sib } = await rig(t, false, true);
    const w = (await rows(ad, args)).find((x) => x.id === X);
    assert.strictEqual(w.fix_round.fix.id, sib, JSON.stringify(w.fix_round));
    assert.ok(!w.fix_round.fix.handoff, JSON.stringify(w.fix_round));
    assert.ok(JSON.stringify(w.fix_round.refuted).includes(R1), `the newer fix (task_create repairs, no answers) answers the refutation R1 that preceded it: ${JSON.stringify(w.fix_round)}`);
  });
}
