'use strict';
require('../helpers/tmp.cjs');
// release-eval-home-review.test.cjs -- a review handed back by a worker launched from a home folder (<data>/workers/<id>/home) is evaluated in the tree it judged
// (the reviewed task's tree), never in the home, and becomes done or refuted. The rule that no worker reviews its own work stands: a home builder is
// still refused its own work's review. A home worker's tree-less non-review task still ends E_NO_TREE, and the text names remedies the orchestrator has.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { guarded, makeRepo, rejectsCode } = require('../core/worktree-helpers.cjs');
const { cleanup } = require('../core/helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const RE = require('../../src/run/release-eval.cjs');

const test = guarded(nodeTest);
const home = (e, id) => { const h = path.join(e.dir, 'workers', id, 'home').split(path.sep).join('/'); fs.mkdirSync(h, { recursive: true }); return h; };
const exits = (code) => ({ commands: [{ argv: [process.execPath, '-e', `process.exit(${code})`], timeout_ms: 20000 }] });
// A built, done work in its own tree, by a home builder.
async function work(e) {
  const t = await e.orch.task.create({ spec: 'the work', acceptance: exits(0), files_owned: [] });
  const tree = (await e.orch.task.worktreeCreate({ task_id: t.id })).worktree.path;
  const b = await e.worker('builder', home(e, 'builder'));
  const a = await e.orch.task.assign({ task_id: t.id, worker_id: 'builder' });
  await b.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
  const hb = { id: 'builder', substrate: 'claude-code', worktree: home(e, 'builder'), turns: 1, releaseIds: { turn: 1, ids: [t.id] } };
  const out = await RE.startRelease(hb, { core: e.h }).promise;
  assert.strictEqual(out[0].state, 'done', JSON.stringify(out));
  return { t, tree };
}
// A command that passes only where MARKER exists: the marker is written into the reviewed tree and nowhere else, so a review's command passes only if it ran there.
const MARKER = 'only-in-the-reviewed-tree.txt';
const needsMarker = { commands: [{ argv: [process.execPath, '-e', `process.exit(require('fs').existsSync('${MARKER}') ? 0 : 1)`], timeout_ms: 20000 }] };
const reviewOf = (e, w, verdict) => async () => {
  const { t, tree } = await work(e);
  fs.writeFileSync(path.join(tree, MARKER), 'here\n');
  const r = await e.orch.task.create({ spec: 'review it', acceptance: { verdict: true, ...needsMarker }, depends_on: [t.id], files_owned: [] });
  const rv = await e.worker('rv', home(e, 'rv'));
  const a = await e.orch.task.assign({ task_id: r.id, worker_id: 'rv' });
  await rv.lease.release({ lease_id: a.new_lease.id, reason: 'reviewed', result: { verdict, summary: 'looked at it', findings: [] } });
  return { t, tree, r };
};

for (const [verdict, state] of [['holds', 'done'], ['refuted', 'released']]) {
  test(`a home worker's review (${verdict}) is evaluated in the reviewed tree, not the home`, async () => {
    const dir0 = require('../core/helpers.cjs').sandbox(); const repo = makeRepo(dir0);
    const e = await M.env({ label: `rel-home-review-${verdict}`, attach: { project_dir: repo } });
    try {
      const { r, tree } = await reviewOf(e, null, verdict)();
      const row = { id: 'rv', substrate: 'claude-code', worktree: home(e, 'rv'), turns: 1, releaseIds: { turn: 1, ids: [r.id] } };
      const out = await RE.startRelease(row, { core: e.h }).promise;
      assert.notStrictEqual(out[0].error, 'E_NO_TREE', JSON.stringify(out));
      assert.ok(!out[0].error, JSON.stringify(out));
      const after = await M.rowOf(e, r.id);
      const ck = after.results.checks.find((c) => c.kind === 'command');
      assert.ok(ck, 'the review\'s command ran');
      assert.strictEqual(String(ck.detail.cwd).split(path.sep).join('/').toLowerCase(), tree.split(path.sep).join('/').toLowerCase(), 'in the reviewed tree');
      assert.strictEqual(ck.exit_code, 0, 'and passed there, where the marker is');
      assert.ok(after.results.checks.some((c) => c.kind === 'verdict'), 'the verdict check ran');
      assert.strictEqual(after.state === 'done', verdict === 'holds', `${after.state}`);
      assert.strictEqual(after.results.passed, verdict === 'holds');
      void state;
    } finally { await e.close(); cleanup(dir0); }
  });
}

test('a home builder is still refused the review of its own work', async () => {
  const dir0 = require('../core/helpers.cjs').sandbox(); const repo = makeRepo(dir0);
  const e = await M.env({ label: 'rel-home-self-review', attach: { project_dir: repo } });
  try {
    const { t } = await work(e);
    const r = await e.orch.task.create({ spec: 'review it', acceptance: { verdict: true, ...exits(0) }, depends_on: [t.id], files_owned: [] });
    await rejectsCode(e.orch.task.assign({ task_id: r.id, worker_id: 'builder' }), 'E_SELF_REVIEW');
  } finally { await e.close(); cleanup(dir0); }
});

test('E_NO_TREE for a home worker\'s tree-less task names only remedies the orchestrator can carry out, inside the 150-byte cut', async () => {
  const e = await M.env({ label: 'rel-home-notree-text' });
  try {
    const t = await e.orch.task.create({ spec: 'no tree', acceptance: exits(0), files_owned: [] });
    const w = await e.worker('builder', home(e, 'builder'));
    const a = await e.orch.task.assign({ task_id: t.id, worker_id: 'builder' });
    await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    const row = { id: 'builder', substrate: 'claude-code', worktree: home(e, 'builder'), turns: 1, releaseIds: { turn: 1, ids: [t.id] } };
    const out = await RE.startRelease(row, { core: e.h }).promise;
    assert.strictEqual(out[0].error, 'E_NO_TREE');
    assert.ok(!/worktree_create|task_worktree/.test(out[0].message), out[0].message);
    assert.match(out[0].message, /task_assign it to a worker in a tree/);
    assert.ok(Buffer.byteLength(out[0].message) <= 150, `${Buffer.byteLength(out[0].message)} bytes`);
  } finally { await e.close(); }
});

test('the E_NO_TREE remedy survives the 150-byte cut for a 64-character task id', async () => {
  const e = await M.env({ label: 'rel-home-notree-long' });
  try {
    const t = await e.orch.task.create({ id: 'a'.repeat(64), spec: 'no tree', acceptance: exits(0), files_owned: [] });
    const w = await e.worker('builder', home(e, 'builder'));
    const a = await e.orch.task.assign({ task_id: t.id, worker_id: 'builder' });
    await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    const row = { id: 'builder', substrate: 'claude-code', worktree: home(e, 'builder'), turns: 1, releaseIds: { turn: 1, ids: [t.id] } };
    const out = await RE.startRelease(row, { core: e.h }).promise;
    assert.strictEqual(out[0].error, 'E_NO_TREE', JSON.stringify(out));
    for (const n of [150, 200]) assert.match(out[0].message.slice(0, n), /task_assign it to a worker in a tree, or task_cancel it and task_create a new one/);
  } finally { await e.close(); }
});
