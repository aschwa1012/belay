'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// done-wake-id.test.cjs — the interactive wake id is `<run>:<worker_id>:<event>:<turn>:<seq>` (wake-pipe.cjs wakeId) and the mod skips an id it has
// delivered (core.mjs decide). The done wake used to carry seq null, so every done state of a run had one id and only the first was told.
// The real decide is loaded with a dynamic import of core.mjs (the same way review-wake.test.cjs does).

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { wakeId } = require('../../src/run/wake-pipe.cjs');
const { wakeOf } = require('../../src/run/done-wake.cjs');

const mod = () => import(pathToFileURL(path.join(__dirname, '..', '..', 'src', 'mod', 'hooks', 'wake', 'core.mjs')).href);
const done = (key) => wakeOf('run-1', { key, text: 'belay: done', summary: {} });
const line = (ev) => JSON.stringify({ id: wakeId('run-1', ev), text: ev.text });

test('two different done states of one run get two ids and the mod submits both', async () => {
  const M = await mod();
  const a = done('int-1@7'), b = done('int-2@12');
  assert.notStrictEqual(wakeId('run-1', a), wakeId('run-1', b));
  const delivered = new Set();
  const first = M.parseLine(line(a));
  assert.strictEqual(M.decide(first, delivered), 'submit');
  delivered.add(first.id);
  assert.strictEqual(M.decide(M.parseLine(line(b)), delivered), 'submit', 'a later done state is told');
});

test('a tasks-keyed done state (nothing integrated) also changes its id with the key', () => {
  assert.notStrictEqual(wakeId('run-1', done('tasks@9')), wakeId('run-1', done('tasks@14')));
});

test('the same done state computed twice, or by a restarted publisher, has one id and is delivered once', async () => {
  const M = await mod();
  const id1 = wakeId('run-1', done('int-1@7')), id2 = wakeId('run-1', done('int-1@7'));
  assert.strictEqual(id1, id2);
  const delivered = new Set([M.parseLine(line(done('int-1@7'))).id]);
  assert.strictEqual(M.decide(M.parseLine(line(done('int-1@7'))), delivered), 'skip');
});

// The key itself (done-wake.cjs doneOf): added work without an integrate in a run whose plans integrate is a new done state; a cleanup write is not.
const { doneOf } = require('../../src/run/done-wake.cjs');
const RUN = 'r1';
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const NOINT = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter' };
const work = (id, over = {}) => ({ id, seq: 10, run_id: RUN, state: 'done', policy: PLAN, policy_rev: 1, depends_on: [], repairs: null, lease: null, acceptance: { commands: [] }, review: { review_id: `R-${id}`, state: 'holds' }, integration: { state: 'merged' }, results: { trigger: 'release', executable: true, passed: true, checks: [] }, ...over });
const review = (id, of) => ({ id, seq: 11, run_id: RUN, state: 'done', policy: null, depends_on: [of], repairs: null, lease: null, acceptance: { verdict: true }, results: { trigger: 'release', executable: true, passed: true, checks: [{ kind: 'verdict', executable: true, passed: true }] }, handoff: { by: 'rv' } });
const merged = (over = {}) => ({ id: 'i1', seq: 20, run_id: RUN, state: 'merged', passed: true, into_branch: `belay/integrate/${RUN}`, head_sha: '0123456789abcdef', ...over });
const snap = (over = {}) => ({ runId: RUN, tasks: [work('A'), review('R-A', 'A')], integrations: [merged()], steps: [], ...over });

test('added work with no integrate, newest integration unchanged: a new done key', () => {
  const a = doneOf(snap());
  const c = doneOf(snap({ tasks: [work('A'), review('R-A', 'A'), work('C', { policy: NOINT, integration: null }), review('R-C', 'C')] }));
  assert.ok(a && c);
  assert.notStrictEqual(a.key, c.key);
});

test('a cleanup write (rows appended, seqs moved) leaves the done key and wake id unchanged', () => {
  const a = doneOf(snap());
  const b = doneOf(snap({ tasks: [work('A', { seq: 30 }), review('R-A', 'A')], integrations: [merged({ seq: 25 })] }));
  assert.strictEqual(a.key, b.key);
  assert.strictEqual(wakeId(RUN, wakeOf(RUN, a)), wakeId(RUN, wakeOf(RUN, b)));
});
