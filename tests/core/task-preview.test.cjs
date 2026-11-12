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
  BATCH.seam.afterTree = async (i) => { // the real call B holds v-review and has made its first tree
    if (i !== 0 || during !== null) return;
    await P;
    const c = await orch.task.create({ preview: true, ...review() });
    during = c.tasks ? c.tasks[0].id : JSON.stringify(c);
    try { real = await orch.task.create(review()); } catch (e) { real = { error: e.code, message: e.message }; }
  };
  let b; try { b = await orch.task.create({ tasks: [review({ worktree: true })] }); } catch (e) { b = { error: e.code, message: e.message }; }
  BATCH.seam.afterTree = null;
  assert.strictEqual(pDone.tasks[0].id, 'v-review', 'the preview named the id the real call then took');
  assert.strictEqual(during, 'v-review-2', 'B still holds v-review, so a later call is told v-review-2');
  assert.strictEqual(real.id, 'v-review-2', `a real create made while B holds v-review takes the next one: ${JSON.stringify(real)}`);
  assert.ok(b.tasks && b.tasks[0].id === 'v-review', `B was not refused because of the preview: ${JSON.stringify(b)}`);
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
