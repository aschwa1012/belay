'use strict';
require('../helpers/tmp.cjs');
// release-eval-home-no-tree.test.cjs -- a worker whose folder is its home folder (<data>/workers/<id>/home) is in no tree. A task of its own that has no tree
// is therefore not judged in the home (git there would find the project's main checkout, and a green check would be about the wrong tree): the check does
// not run, the hand-back is not passed, the failure is recorded and the answer names the remedy. A folder that is not a home is judged as before
// (release-eval-task-tree.test.cjs).

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const RE = require('../../src/run/release-eval.cjs');
const TT = require('../../src/run/task-tree.cjs');

const test = guarded(nodeTest);
// The check writes ran.txt in its working directory and passes: if it ever runs, ran.txt says where.
const WRITES = { commands: [{ argv: [process.execPath, '-e', "require('fs').writeFileSync('ran.txt', process.cwd()); process.exit(0)"], timeout_ms: 20000 }] };

test('a home worker\'s tree-less task is not evaluated in the home: no check runs, the hand-back is not passed, the remedy is named', async () => {
  const e = await M.env({ label: 'rel-home-no-tree' });
  try {
    const home = path.join(e.dir, 'workers', 'builder', 'home').split(path.sep).join('/'); fs.mkdirSync(home, { recursive: true });
    const t = await e.orch.task.create({ spec: 'work with no tree', acceptance: WRITES, files_owned: [] });
    const w = await e.worker('builder', home);
    const a = await e.orch.task.assign({ task_id: t.id, worker_id: 'builder' });
    await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    const row = { id: 'builder', substrate: 'claude-code', worktree: home, turns: 1, releaseIds: { turn: 1, ids: [t.id] } };
    const out = await RE.startRelease(row, { core: e.h }).promise;
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].error, 'E_NO_TREE', JSON.stringify(out));
    assert.match(out[0].message, /task_assign it to a worker in a tree/);
    assert.ok(!fs.existsSync(path.join(home, 'ran.txt')), 'the check did not run in the home');
    const after = await M.rowOf(e, t.id);
    assert.notStrictEqual(after.state, 'done', 'the hand-back is not passed');
    assert.ok(!after.results || after.results.passed !== true);
    assert.strictEqual(await TT.treeFor(e.h, t.id, home, row), null);
  } finally { await e.close(); }
});
