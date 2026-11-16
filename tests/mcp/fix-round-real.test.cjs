'use strict';
require('../helpers/tmp.cjs');
// fix-round-real.test.cjs -- the work row's fix_round, through the real adapter, with a refuting review handed back in the shape belay asks
// reviewers for ({ severity, title, file, line }, src/run/handback.cjs): what was refuted reads on the work's row, in the listing and in the
// detail read, for one overall verdict and for a verdict for each task; and the row names the work's own newest fix and its own refutation
// whatever filter the listing is given.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { callerFor } = require('../core/helpers.cjs');
const { makeRepo } = require('../core/worktree-helpers.cjs');

const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
const id = () => randomUUID();
const finding = (title, file, line) => ({ severity: 'blocking', title, file, line });

// A store with a run, and the adapter over it once `build(helpers)` has written what the test needs.
async function rig(t, build) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-fix-round-real-')).split(path.sep).join('/');
  const data = `${dir}/data`;
  const repo = makeRepo(dir);
  const core = await openCore({ dataDir: data, caller: callerFor('orchestrator', { run_id: 'live-1' }), embed: false });
  await core.run.attach({ adapter_pid: process.pid, project_dir: repo });
  let n = 0;
  const worker = async (wid) => core.worker.write({ id: wid, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${wid}`, last_event_at: Date.now(), worktree: dir });
  const handBack = async (taskId, result) => {
    const wid = `w-${++n}`;
    await worker(wid);
    const c = await openCore({ dataDir: data, caller: callerFor('worker', { worker_id: wid, run_id: 'live-1' }), embed: false });
    try { await c.lease.release({ lease_id: (await core.task.assign({ task_id: taskId, worker_id: wid })).new_lease.id, reason: 'done', result }); } finally { await c.close(); }
    return core.task.evaluate({ task_id: taskId, worktree: dir });
  };
  const work = async (tid) => { await core.task.create({ id: tid, spec: `work ${tid}`, acceptance: PASS }); await handBack(tid, { branch: 'b', summary: `HANDBACK-${tid.slice(0, 4)}` }); return tid; };
  const review = async (rid, covers, result) => { await core.task.create({ id: rid, spec: `review ${covers.join(' ')}`, depends_on: covers, acceptance: { verdict: true } }); await handBack(rid, result); return rid; };
  let out;
  try { out = await build({ core, handBack, work, review, worker, dir }); } catch (e) { await core.shutdownOwner(); await core.close(); fs.rmSync(dir, { recursive: true, force: true }); throw e; }
  await core.shutdownOwner(); await core.close();
  const ad = launch({ role: 'orchestrator', run: 'live-1', data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  t.after(() => teardown(ad, dir));
  await ad.initialize();
  return { ad, ...out };
}

const read = async (ad, args) => { const r = (await ad.call('task_list', args)).structuredContent; return r.tasks || r; };
const texts = (fr) => (fr && fr.refuted ? fr.refuted.findings.map((f) => (typeof f === 'string' ? f : f.note)) : []);
const READS = [['listing', () => ({})], ['task_ids detail', (ids) => ({ task_ids: ids })]];

for (const [name, args] of READS) {
  test(`${name}: a refutation in the shape belay asks for (title, file, line) reads on the work's row, with the summary`, async (t) => {
    const r = await rig(t, async ({ core, work, review, handBack }) => {
      const x = await work(id());
      const rv = await review(id(), [x], { verdict: 'refuted', summary: 'REVIEW-SUMMARY the cap is not enforced', findings: [finding('TITLE-ONE retry cap missing', 'src/a.cjs', 7), { severity: 'should-fix', title: 'TITLE-TWO no file' }, 'BARE-STRING finding'] });
      const fix = await core.task.fixFromReview({ review_id: rv });
      await handBack(fix.id, { branch: 'b', summary: 'FIX-DONE' });
      return { x, rv, fix: fix.id };
    });
    const fr = (await read(r.ad, args([r.x]))).find((q) => q.id === r.x).fix_round;
    assert.strictEqual(fr.refuted.review, r.rv, JSON.stringify(fr));
    assert.match(fr.refuted.summary, /REVIEW-SUMMARY/, JSON.stringify(fr));
    const ts = texts(fr);
    assert.ok(ts[0].includes('TITLE-ONE') && ts[0].includes('src/a.cjs:7'), JSON.stringify(fr));
    assert.ok(ts[1].includes('TITLE-TWO'), JSON.stringify(fr));
    assert.ok(ts[2].includes('BARE-STRING'), JSON.stringify(fr));
    assert.strictEqual(fr.refuted.findings[0].severity, 'blocking', JSON.stringify(fr));
    assert.strictEqual(fr.fix.id, r.fix);
  });
}

for (const [name, args] of READS) {
  test(`${name}: a review with a verdict for each task shows, on each work's row, that task's own findings`, async (t) => {
    const r = await rig(t, async ({ core, work, review }) => {
      const x = await work(id()), y = await work(id()), z = await work(id());
      const rv = await review(id(), [x, y, z], { summary: 'overall', verdicts: {
        [x]: { verdict: 'refuted', summary: 'X-SUMMARY', findings: [finding('X-FINDING', 'src/x.cjs', 1)] },
        [y]: { verdict: 'refuted', summary: 'Y-SUMMARY', findings: [finding('Y-FINDING', 'src/y.cjs', 2)] },
        [z]: { verdict: 'holds', summary: 'Z-SUMMARY', findings: [] } } });
      const fx = await core.task.fixFromReview({ review_id: rv, repairs: x });
      const fy = await core.task.fixFromReview({ review_id: rv, repairs: y });
      return { x, y, z, rv, fx: fx.id, fy: fy.id };
    });
    const list = await read(r.ad, args([r.x, r.y, r.z]));
    const row = (tid) => list.find((q) => q.id === tid);
    const sx = JSON.stringify(row(r.x).fix_round), sy = JSON.stringify(row(r.y).fix_round);
    assert.ok(sx.includes('X-FINDING') && sx.includes('X-SUMMARY') && !sx.includes('Y-FINDING') && !sx.includes('Y-SUMMARY'), sx);
    assert.ok(sy.includes('Y-FINDING') && sy.includes('Y-SUMMARY') && !sy.includes('X-FINDING'), sy);
    assert.strictEqual(row(r.x).fix_round.fix.id, r.fx);
    assert.strictEqual(row(r.y).fix_round.fix.id, r.fy);
    assert.ok(!row(r.z).fix_round, 'a task the review held has no fix round');
  });
}

test('findings: more than five are counted, long titles and summaries are cut, the row stays small', async (t) => {
  const r = await rig(t, async ({ core, work, review }) => {
    const x = await work(id());
    const rv = await review(id(), [x], { verdict: 'refuted', summary: 'S'.repeat(800), findings: Array.from({ length: 8 }, (_, i) => finding(`F${i} ${'t'.repeat(300)}`, 'src/long.cjs', i + 1)) });
    await core.task.fixFromReview({ review_id: rv });
    return { x };
  });
  const fr = (await read(r.ad, { task_ids: [r.x] })).find((q) => q.id === r.x).fix_round;
  assert.strictEqual(fr.refuted.findings.length, 5);
  assert.strictEqual(fr.refuted.more, 3);
  assert.ok(fr.refuted.summary.length <= 160 && fr.refuted.findings.every((f) => f.note.length <= 160), JSON.stringify(fr).slice(0, 400));
  assert.ok(Buffer.byteLength(JSON.stringify(fr)) < 1500, `${Buffer.byteLength(JSON.stringify(fr))} bytes`);
});

// B: the row's fix is the work's newest of ALL its fixes and its refutation the one that fix answers, whatever the listing is filtered to.
const FILTERS = [['states done', (x) => ({ states: ['done'] })], ['states done, assigned', () => ({ states: ['done', 'assigned'] })], ['states done with task_ids', (x) => ({ states: ['done'], task_ids: [x] })],
  ['states, every state', () => ({ states: ['open', 'assigned', 'released', 'done', 'cancelled'] })], ['task_ids', (x) => ({ task_ids: [x] })], ['no filter', () => ({})]];
for (const [name, args] of FILTERS) {
  test(`filter ${name}: the work's row names its newest fix, not the newest the filter shows`, async (t) => {
    const r = await rig(t, async ({ core, work, review, handBack, worker }) => {
      const x = await work(id());
      const rv = await review(id(), [x], { verdict: 'refuted', summary: 'S', findings: [finding('B-FINDING', 'src/b.cjs', 3)] });
      const f1 = await core.task.fixFromReview({ review_id: rv });
      await handBack(f1.id, { branch: 'b', summary: 'FIRST-FIX' });
      const f2 = id(); // a newer fix of the same work, assigned and not handed back: not done
      await core.task.create({ id: f2, spec: 'second fix', depends_on: [x], repairs: x, acceptance: PASS });
      await worker('w-f2');
      await core.task.assign({ task_id: f2, worker_id: 'w-f2' });
      return { x, rv, f1: f1.id, f2 };
    });
    const w = (await read(r.ad, args(r.x))).find((q) => q.id === r.x);
    assert.ok(w, 'the work is in the answer');
    assert.strictEqual(w.fix_round.fix.id, r.f2, JSON.stringify(w.fix_round));
    assert.ok(!w.fix_round.fix.handoff, JSON.stringify(w.fix_round));
  });
}

test('filter states done: a refuted review the filter leaves out is still the work row\'s refutation', async (t) => {
  const r = await rig(t, async ({ core, work, review, handBack }) => {
    const x = await work(id());
    const rv = await review(id(), [x], { verdict: 'refuted', summary: 'S', findings: [finding('HIDDEN-BY-FILTER', 'src/h.cjs', 1)] });
    const f = await core.task.fixFromReview({ review_id: rv });
    await handBack(f.id, { branch: 'b', summary: 'DONE' });
    return { x, rv };
  });
  const w = (await read(r.ad, { states: ['done'] })).find((q) => q.id === r.x);
  assert.strictEqual(w.fix_round.refuted.review, r.rv, JSON.stringify(w.fix_round));
  assert.ok(JSON.stringify(w.fix_round).includes('HIDDEN-BY-FILTER'));
});

// C: a hand-made fix (task_create { repairs }, no `answers`) answers the refutations of its work and of its fixes only.
for (const [name, args] of READS) {
  test(`${name}: a hand-made fix of X that also depends on Y does not show Y's refutation on X's row`, async (t) => {
    const r = await rig(t, async ({ core, work, review }) => {
      const x = await work(id()), y = await work(id());
      const rx = await review(id(), [x], { verdict: 'refuted', summary: 'X-SUMMARY', findings: [finding('X-FINDING', 'src/x.cjs', 1)] });
      const ry = await review(id(), [y], { verdict: 'refuted', summary: 'Y-SUMMARY', findings: [finding('Y-FINDING', 'src/y.cjs', 2)] }); // the newer
      const f = id();
      await core.task.create({ id: f, spec: 'fix x', depends_on: [x, y], repairs: x, acceptance: PASS });
      return { x, y, rx, ry };
    });
    const list = await read(r.ad, args([r.x, r.y]));
    const fr = list.find((q) => q.id === r.x).fix_round;
    assert.strictEqual(fr.refuted.review, r.rx, JSON.stringify(fr));
    assert.ok(!JSON.stringify(fr).includes('Y-FINDING'), JSON.stringify(fr));
    assert.ok(!list.find((q) => q.id === r.y).fix_round, 'Y has no fix');
  });
}

test('a hand-made second fix of X answers the refutation of X\'s first fix', async (t) => {
  const r = await rig(t, async ({ core, work, review, handBack }) => {
    const x = await work(id());
    const r0 = await review(id(), [x], { verdict: 'refuted', summary: 'S0', findings: [finding('ROUND-ONE', 'src/x.cjs', 1)] });
    const f1 = await core.task.fixFromReview({ review_id: r0 });
    await handBack(f1.id, { branch: 'b', summary: 'F1' });
    const r1 = await review(id(), [f1.id], { verdict: 'refuted', summary: 'S1', findings: [finding('ROUND-TWO', 'src/x.cjs', 2)] });
    const f2 = id();
    await core.task.create({ id: f2, spec: 'fix the fix', depends_on: [f1.id], repairs: x, acceptance: PASS });
    return { x, r1, f2 };
  });
  const fr = (await read(r.ad, { task_ids: [r.x] })).find((q) => q.id === r.x).fix_round;
  assert.strictEqual(fr.fix.id, r.f2, JSON.stringify(fr));
  assert.strictEqual(fr.refuted.review, r.r1, JSON.stringify(fr));
});

// One overall verdict over two tasks: the row of X lists the findings that concern X (finding-scope.cjs), as the core's fix spec does, not those naming only Y's files.
for (const [name, args] of READS) {
  test(`${name}: a single verdict over two tasks leaves a finding that names only the other task's files off the row`, async (t) => {
    const r = await rig(t, async ({ core, review, handBack }) => {
      const owned = async (tid, file) => { await core.task.create({ id: tid, spec: `work ${tid}`, files_owned: [file], acceptance: PASS }); await handBack(tid, { branch: 'b', summary: 'H' }); return tid; };
      const x = await owned(id(), 'src/x.cjs'), y = await owned(id(), 'src/y.cjs');
      const rv = await review(id(), [x, y], { verdict: 'refuted', summary: 'S', findings: [finding('X-OWN', 'src/x.cjs', 1), finding('Y-ONLY', 'src/y.cjs', 2), { severity: 'blocking', title: 'NO-PATH' }] });
      await core.task.fixFromReview({ review_id: rv, repairs: x });
      return { x };
    });
    const s = JSON.stringify((await read(r.ad, args([r.x]))).find((q) => q.id === r.x).fix_round.refuted);
    assert.ok(s.includes('X-OWN') && s.includes('NO-PATH') && !s.includes('Y-ONLY'), s);
  });
}
