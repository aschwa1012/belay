'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// The panel's rebind after /resume: what a re-read of belay-run.json may bind. Pure functions of fetch.ts. A missing file never binds or
// unbinds, an invalid file is an error state, and a fixed watch that differs from the live file is replaced by the file's own watch.
const test = require('node:test');
const assert = require('node:assert');
const { loadPanelModule } = require('./load-ts.cjs');

let F;
test.before(async () => { F = await loadPanelModule('fetch'); });

const fileOf = (o) => JSON.stringify({ role: 'orchestrator', run_id: 'r-2', data_dir: 'C:/d/.belay', belay_cli: 'C:/x/belay.cjs', node: 'C:/n/node.exe', ...o });
const OLD = { runId: 'r-1', dataDir: 'C:/d/.belay', cli: 'C:/x/belay.cjs', node: 'C:/n/node.exe', orchDir: null, error: null, fixed: true };

test('rebindDue: null or fixed, not unwatched, throttled; a watch the person chose is never due', () => {
  assert.strictEqual(F.rebindDue(null, false, 1000, 0), true);
  assert.strictEqual(F.rebindDue(null, false, 1500, 1000), false);
  assert.strictEqual(F.rebindDue(null, false, 1000 + F.REBIND_EVERY_MS, 1000), true);
  assert.strictEqual(F.rebindDue(null, false, 500, 1000), true);
  assert.strictEqual(F.rebindDue(OLD, false, 9999, 0), true);
  assert.strictEqual(F.rebindDue({ ...OLD, fixed: false }, false, 9999, 0), false);
  assert.strictEqual(F.rebindDue(null, true, 9999, 0), false);
});

test('a null watch binds to exactly what the file says, fixed', () => {
  const next = F.rebindTarget(null, F.parseRunFile(fileOf({})));
  assert.deepStrictEqual(next, { runId: 'r-2', dataDir: 'C:/d/.belay', cli: 'C:/x/belay.cjs', node: 'C:/n/node.exe', orchDir: null, error: null, fixed: true });
});

test('a fixed watch of an earlier run is replaced by the file, and the same run is left alone', () => {
  assert.strictEqual(F.rebindTarget(OLD, F.parseRunFile(fileOf({}))).runId, 'r-2');
  assert.strictEqual(F.rebindTarget(OLD, F.parseRunFile(fileOf({ run_id: 'r-1' }))), null);
});

test('a missing file binds nothing and unbinds nothing', () => {
  assert.strictEqual(F.rebindTarget(null, null), null);
  assert.strictEqual(F.rebindTarget(OLD, null), null);
});

test('a failed or half-written read keeps a good bound watch, and binds an error only where nothing is bound', () => {
  const bad = [{ error: 'belay-run.json could not be read' }, F.parseRunFile('{"role":"orchestrator","run_')];
  for (const rf of bad) {
    assert.strictEqual(F.rebindTarget(OLD, rf), null);
    assert.ok(F.rebindTarget(null, rf).error);
  }
  const ERR = F.rebindTarget(null, bad[0]);
  assert.strictEqual(F.rebindTarget(ERR, F.parseRunFile(fileOf({}))).runId, 'r-2'); // a good read replaces an error state
});

test('an invalid file is an error state, never a partial binding', () => {
  for (const text of ['{nope', JSON.stringify({ role: 'orchestrator', run_id: 'r-2' }), fileOf({ role: 'coder' })]) {
    const next = F.rebindTarget(null, F.parseRunFile(text));
    assert.ok(next.error, text);
    assert.strictEqual(next.fixed, true);
    assert.strictEqual(next.runId, null);
    assert.strictEqual(next.dataDir, null);
  }
});
