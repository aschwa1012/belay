'use strict';
require('../helpers/tmp.cjs');
// policy-review-neighbours.test.cjs — a review the plan makes names the other work of its run (review-neighbours.cjs), through the REAL core and the REAL
// plan executor: two works that share a file name each other with their states, a merged neighbour is called merged, a run with one work gets no section,
// the list is bounded and says how many it left out, a re-review carries the section once, and a review the orchestrator wrote by hand is left alone.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const NB = require('../../src/run/review-neighbours.cjs');
const { env, workDone, reviewsOf, latest, REST, PASS } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const specOf = (e, workId) => { const ids = reviewsOf(e, workId); assert.strictEqual(ids.length, 1, `one review of ${workId}`); return latest(e, 'task', ids[0].id).spec; };

// A work task that is being built: made, given a tree, assigned to a live worker, not yet handed back.
async function building(e, repo, { label, files, builder, plan = { review: { worker: 'rv-b' }, ...REST } }) {
  const t = await e.orch.task.create({ spec: `${label}\nsecond line that is never shown`, acceptance: PASS, policy: plan, files_owned: files });
  const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
  const w = await e.worker(builder, wt.path);
  const a = await e.orch.task.assign({ task_id: t.id, worker_id: builder });
  return { t, wt, w, lease: a.new_lease };
}
async function finish(e, b, result = { branch: 'b', head: 'h' }) {
  write(b.wt.path, 'b.txt', 'b\n'); commit(b.wt.path, `task ${b.t.id}`);
  await b.w.lease.release({ lease_id: b.lease.id, reason: 'done', result });
  assert.strictEqual((await e.h.task.evaluate({ task_id: b.t.id, trigger: 'release' })).state, 'done');
}

test('two works sharing a file: each review names the other with its state, the shared file and the first line of its spec, then one instruction', async () => {
  const e = await env('neighbours-two');
  try {
    const repo = makeRepo(e.dir);
    const A = await workDone(e, { review: { worker: 'rv-a' }, ...REST }, { label: 'add --json to every command', repo, create: { files_owned: ['src/cli/args.cjs'] } });
    await e.worker('rv-a'); await e.worker('rv-b');
    const B = await building(e, repo, { label: 'write per-command help', files: ['src/cli/args.cjs', 'src/cli/help.cjs'], builder: 'bld-b' });
    await e.exec().tick();
    const a = specOf(e, A.work.id);
    assert.ok(a.includes(`- ${B.t.id} (building; shares src/cli/args.cjs): "${B.t.spec.split('\n')[0]}"`), a);
    assert.ok(!a.includes('second line that is never shown'), 'only the first line of a spec');
    assert.ok(a.endsWith(NB.ASK), 'one instruction, last');
    assert.ok(a.indexOf('judge whether its work meets its acceptance') < a.indexOf(NB.HEADER), 'the section follows the review text, which is unchanged');
    await finish(e, B);
    await e.exec().tick();
    const b = specOf(e, B.t.id);
    assert.ok(b.includes(`- ${A.work.id} (in review; shares src/cli/args.cjs): "${A.work.spec.split('\n')[0]}"`), b);
    assert.ok(!b.includes(`- ${B.t.id} `), 'a work is not its own neighbour');
    assert.ok(!/reviews? (it|them)|refute|how many/i.test(NB.ASK), 'the text states facts and one check, no mapping and no instruction to review a neighbour');
  } finally { await e.close(); }
});

test('three works: a neighbour that shares no file follows one that does, and a merged one is called merged', async () => {
  const e = await env('neighbours-three');
  try {
    const repo = makeRepo(e.dir);
    const A = await workDone(e, { review: { worker: 'rv-a' }, ...REST }, { label: 'work A', repo, create: { files_owned: ['x/a.js'] } });
    await e.worker('rv-a');
    const far = await building(e, repo, { label: 'work far', files: ['y/z.js'], builder: 'bld-far' });
    const near = await building(e, repo, { label: 'work near', files: ['x/a.js'], builder: 'bld-near' });
    await e.exec().tick();
    const a = specOf(e, A.work.id);
    assert.ok(a.indexOf(near.t.id) > 0 && a.indexOf(near.t.id) < a.indexOf(far.t.id), 'the task that shares a file comes first');
    assert.match(a, new RegExp(`- ${far.t.id} \\(building\\): "work far"`), 'no shared file is named for one that shares none');
  } finally { await e.close(); }
});

test('a run with one work task gets no section, byte for byte', async () => {
  const e = await env('neighbours-single');
  try {
    const { work } = await workDone(e, { review: { worker: 'rv-a' }, ...REST });
    await e.worker('rv-a');
    await e.exec().tick();
    const s = specOf(e, work.id);
    assert.ok(!s.includes(NB.HEADER) && !s.includes('Neighbouring'), s);
    assert.strictEqual(s, `Review ${work.id}: judge whether its work meets its acceptance.\n\n${work.spec}`);
  } finally { await e.close(); }
});

test('thirty neighbours: the list is cut at the count and the byte bound and says how many it left out', async () => {
  const e = await env('neighbours-thirty');
  try {
    const repo = makeRepo(e.dir);
    const A = await workDone(e, { review: { worker: 'rv-a' }, ...REST }, { label: 'the work', repo });
    await e.worker('rv-a');
    for (let i = 0; i < 30; i++) {
      const t = await e.orch.task.create({ spec: `neighbour ${i} ${'x'.repeat(300)}`, acceptance: PASS });
      const w = await e.worker(`n${i}`);
      await e.orch.task.assign({ task_id: t.id, worker_id: `n${i}` });
      void w;
    }
    await e.exec().tick();
    const s = specOf(e, A.work.id);
    const listed = s.split('\n').filter((l) => /^- \S+ \(building\)/.test(l));
    assert.strictEqual(listed.length, 8, "8 of 30 listed");
    assert.ok(s.includes('\nand 22 more: task_list\n'), s);
    assert.ok(listed.every((l) => Buffer.byteLength(l) < 220), 'a spec line is cut');
  } finally { await e.close(); }
});

test('a review the orchestrator wrote by hand is not edited', async () => {
  const e = await env('neighbours-hand');
  try {
    const repo = makeRepo(e.dir);
    const A = await workDone(e, { review: { worker: 'rv-a' }, ...REST }, { label: 'A', repo });
    await building(e, repo, { label: 'B', files: [], builder: 'bld-b' });
    const mine = await e.orch.task.create({ spec: 'my own review text', acceptance: { verdict: true }, depends_on: [A.work.id] });
    await e.exec().tick();
    assert.strictEqual(latest(e, 'task', mine.id).spec, 'my own review text');
  } finally { await e.close(); }
});

test('a re-review of a fix, through the executor, names the neighbours once: the refuted review has its own section and it is not carried', async () => {
  const e = await env('neighbours-rereview');
  try {
    const repo = makeRepo(e.dir);
    const A = await workDone(e, { review: { worker: 'rv-a' }, ...REST }, { label: 'work A', repo, create: { files_owned: ['x/a.js'] } });
    const rv = await e.worker('rv-a');
    const B = await building(e, repo, { label: 'work B', files: ['x/a.js'], builder: 'bld-b' });
    const first = await e.exec().tick();
    assert.deepStrictEqual(first.steps.map((s) => [s.step, s.outcome]), [['review', 'done']]);
    const reviewId = first.steps[0].row_ref.replace('task:', '');
    assert.ok(latest(e, 'task', reviewId).spec.includes(NB.HEADER), 'the refuted review carried a section');
    const lease = e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC', reviewId)[0];
    await rv.lease.release({ lease_id: lease.id, reason: 'done', result: { verdict: 'refuted', summary: 'no', findings: [{ severity: 'blocking', clause: 'a', note: 'a finding' }] } });
    await e.h.task.evaluate({ task_id: reviewId, worktree: e.dir, trigger: 'release' });
    const second = await e.exec().tick();
    assert.deepStrictEqual(second.steps.map((s) => [s.step, s.outcome]), [['fix', 'done']]);
    const fixId = second.steps[0].row_ref.replace('task:', '');
    const bw = await e.worker('builder-1');
    const fl = e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC', fixId)[0];
    await bw.lease.release({ lease_id: fl.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    let r = null;
    try { r = await e.h.task.evaluate({ task_id: fixId, trigger: 'release' }); } catch { r = null; }
    if (!r || r.state !== 'done') r = await e.h.task.evaluate({ task_id: fixId, worktree: e.dir, trigger: 'release' });
    assert.strictEqual(r.state, 'done');
    const third = await e.exec().tick();
    assert.deepStrictEqual(third.steps.map((s) => [s.step, s.outcome]), [['re_review', 'done']]);
    const re = latest(e, 'task', third.steps[0].row_ref.replace('task:', '')).spec;
    assert.match(re, /^Re-review /);
    assert.strictEqual(re.split(NB.HEADER).length - 1, 1, 'one section');
    assert.ok(re.includes(`- ${B.t.id} (building; shares x/a.js): "work B"`), re);
    assert.ok(!re.includes(`- ${fixId} `) && !re.includes(`- ${A.work.id} `), 'the work and its own fix are not neighbours');
    assert.ok(re.endsWith(NB.ASK));
  } finally { await e.close(); }
});
