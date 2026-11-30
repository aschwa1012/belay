'use strict';
require('../helpers/tmp.cjs'); // every test process gets its own spawn register and tmp cleanup (tests/helpers/tmp.cjs), however it is run
// task-preview.test.cjs — task.create { preview: true } at the core: it holds no id and releases none (a preview of an id another call holds must not
// free it), a preview with no id given writes no sequence value, the answer carries what the create annotates (existing, reason), and only the
// refusals a create raises on purpose come back as data.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo } = require('./worktree-helpers.cjs');
const { openCore } = core('index.cjs');
const BATCH = core('methods-task-batch.cjs');
const PREVIEW = core('task-preview.cjs');
const { err } = core('errors.cjs');

let dir, orch, repo;
before(async () => {
  process.env.BELAY_TEST_SEAMS = '1';
  dir = sandbox();
  repo = makeRepo(dir);
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
  await orch.task.create({ id: 'v', spec: 'work v', acceptance: { files_within_owned: true } });
});
after(async () => { delete process.env.BELAY_TEST_SEAMS; BATCH.seam.afterTree = null; await orch.shutdownOwner(); await orch.close(); cleanup(dir); });

const review = (extra = {}) => ({ spec: 'review v', acceptance: { verdict: true, handoff: { required: ['verdict'] } }, depends_on: ['v'], ...extra });

test('a preview that finishes while a real call holds the id it also derived does not release that hold', async () => {
  let pDone;
  const P = orch.task.create({ preview: true, ...review({ worktree: true }) }).then((x) => { pDone = x; return x; });
  let during = null, real = null;
  // B's first item is a sibling with its own tree, so the seam after that tree runs while B holds v-review and before belay/v-review exists:
  // P finishes there whatever the speed of git, and cannot see B's branch (seen on a slow runner: P was checked after it and answered E_EXISTS).
  BATCH.seam.afterTree = async (i) => { // the real call B holds v-review and has made its first tree (v-sib's)
    if (i !== 0 || during !== null) return;
    await P;
    const c = await orch.task.create({ preview: true, ...review() });
    during = c.tasks ? c.tasks[0].id : JSON.stringify(c);
    try { real = await orch.task.create(review()); } catch (e) { real = { error: e.code, message: e.message }; }
  };
  let b; try { b = await orch.task.create({ tasks: [{ id: 'v-sib', spec: 'sibling of v', acceptance: { files_within_owned: true }, worktree: true }, review({ worktree: true })] }); } catch (e) { b = { error: e.code, message: e.message }; }
  BATCH.seam.afterTree = null;
  assert.strictEqual(pDone.tasks[0].id, 'v-review', 'the preview named the id the real call then took');
  assert.strictEqual(during, 'v-review-2', 'B still holds v-review, so a later call is told v-review-2');
  assert.strictEqual(real.id, 'v-review-2', `a real create made while B holds v-review takes the next one: ${JSON.stringify(real)}`);
  assert.ok(b.tasks && b.tasks[1].id === 'v-review', `B was not refused because of the preview: ${JSON.stringify(b)}`);
});

test('a preview with no id given writes nothing, not even a sequence value, and generated ids are null', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const { withCopy } = core('copy-read.cjs');
  const seq = () => withCopy(`${dir}/data`, async (copy) => { const db = new DatabaseSync(copy); try { return db.prepare("SELECT name, seq FROM sqlite_sequence ORDER BY name").all(); } catch { return []; } finally { db.close(); } });
  const before = await seq();
  const out = await orch.task.create({ preview: true, spec: 'no id given', acceptance: { files_within_owned: true }, files_owned: ['n.txt'] });
  assert.strictEqual(out.tasks[0].id, null, 'belay would generate the id, so the preview does not name one');
  assert.deepStrictEqual(await seq(), before, 'the autoincrement sequences are unchanged');
  assert.strictEqual((await orch.task.list({})).tasks.filter((t) => t.spec === 'no id given').length, 0);
});

test('the preview answer keeps what the create annotates on a row (existing, reason) and makes no tree for a collapsed review', () => {
  const shaped = { id: 'w-review', spec: 's', acceptance: {}, existing: true, reason: 'a standing review judges this', start: 'now', side_by_side: ['x'], future_fact: 7, policy: null, agents: { builders: 0 } };
  const out = PREVIEW.answer({ store: { p: () => ({ get: () => null }) } }, shaped, [{ id: 'w-review', tree: 'HEAD' }], true);
  const t = out.tasks[0];
  assert.deepStrictEqual([t.existing, t.reason, t.start, t.future_fact, t.tree], [true, 'a standing review judges this', 'now', 7, false]);
  assert.ok(!('spec' in t) && !('acceptance' in t), 'the row columns are not repeated');
});

test('only a refusal a create raises on purpose is data; a fault is raised, and a git refusal carries no argv, cwd or stderr', () => {
  for (const code of ['E_ARGS', 'E_NOT_FOUND', 'E_FILES_OVERLAP', 'E_EXISTS', 'E_PRECONDITION', 'E_BUSY']) assert.strictEqual(PREVIEW.refusalOf(err(code, 'x')).refused.code, code);
  for (const code of ['E_INTERNAL', 'E_TIMEOUT', 'E_UNKNOWN']) assert.strictEqual(PREVIEW.refusalOf(err(code, 'x')), null, code);
  assert.strictEqual(PREVIEW.refusalOf(err('E_GIT', 'timed out', { timed_out: true, argv: ['git'] })), null, 'a git run that timed out is a fault');
  const g = PREVIEW.refusalOf(err('E_GIT', 'bad ref', { argv: ['git', 'x'], cwd: '/r', stderr: 'fatal', exit_code: 128, timed_out: false })).refused;
  assert.deepStrictEqual(Object.keys(g).sort(), ['code', 'message']);
  assert.strictEqual(PREVIEW.refusalOf(null), null);
});

// A build `share` label: tasks on one label are one builder, queued in turn; a spawn id two tasks name without a label is refused as a real create refuses it.
const bitem = (id, policy) => ({ id, spec: `work ${id}`, acceptance: { files_within_owned: true }, files_owned: [`${id}.txt`], policy });
const lab = (label, extra = {}) => ({ build: { spawn: { agent_type: 'coder', ...extra }, share: label } });

test('a preview of tasks on one build label counts one builder, shows the queue, and agrees with the real create', async () => {
  const batch = { tasks: [bitem('pb1', lab('pool')), bitem('pb2', lab('pool')), bitem('pb3', lab('pool')), bitem('pc1', lab('other'))] };
  const pre = await orch.task.create({ preview: true, ...batch });
  assert.ok(!pre.refused, JSON.stringify(pre.refused));
  assert.strictEqual(pre.agents.builders, 2, 'two labels, two builders');
  assert.deepStrictEqual(pre.tasks.map((t) => t.start.replace(/\(.*\)/, '()')), ['now', 'after builder share pool is free ()', 'after builder share pool is free ()', 'now']);
  assert.match(pre.tasks[2].start, /ahead of it: pb1, pb2\)/);
  assert.deepStrictEqual(pre.tasks.map((t) => t.build_share), [{ label: 'pool', builder: null }, { label: 'pool', builder: null }, { label: 'pool', builder: null }, { label: 'other', builder: null }]);
  const real = await orch.task.create(batch);
  assert.deepStrictEqual(real.agents, pre.agents, 'the real create counts what the preview counted');
  assert.deepStrictEqual(real.tasks.map((t) => t.start), pre.tasks.map((t) => t.start));
});

test('a preview of a spawn id two tasks name without a label is refused, as the real create is; the same id under one label is one builder', async () => {
  const dup = { build: { spawn: { agent_type: 'coder', worker_id: 'bld-small' } } };
  const pre = await orch.task.create({ preview: true, tasks: [bitem('pd1', dup), bitem('pd2', dup)] });
  assert.strictEqual(pre.refused.code, 'E_ARGS');
  assert.match(pre.refused.message, /worker_id bld-small is also named by task pd1/);
  await assert.rejects(() => orch.task.create({ tasks: [bitem('pd1', dup), bitem('pd2', dup)] }), (e) => e.code === 'E_ARGS' && /worker_id bld-small is also named by task pd1/.test(e.message));
  assert.strictEqual((await orch.task.list({})).tasks.filter((t) => t.id === 'pd1' || t.id === 'pd2').length, 0, 'nothing was written');
  const ok = await orch.task.create({ preview: true, tasks: [bitem('pd1', lab('s', { worker_id: 'bld-small' })), bitem('pd2', lab('s', { worker_id: 'bld-small' }))] });
  assert.ok(!ok.refused, JSON.stringify(ok.refused));
  assert.strictEqual(ok.agents.builders, 1);
  const mixed = await orch.task.create({ preview: true, tasks: [bitem('pd1', lab('s')), bitem('pd2', { build: { spawn: { agent_type: 'tester' }, share: 's' } })] });
  assert.match(mixed.refused.message, /share s is also on task pd1 with agent_type coder, not tester/);
});
