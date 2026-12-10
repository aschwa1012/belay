'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
const { test } = require('node:test');
const assert = require('node:assert');
const rows = require('../../src/core/rows.cjs');
const { workTreeOf } = require('../../src/core/work-tree.cjs');

const live = (path) => ({ path });
const home = (id) => `C:/data/workers/${id}/home`;

test('a home reviewer resolves to the one tree of the work it reviews', () => {
  const tasks = {
    a: { id: 'a', worktree: live('C:/trees/a') },
    b: { id: 'b', worktree: live('C:/trees/b') },
    gone: { id: 'gone', worktree: { path: 'C:/trees/gone', removed_at: 1 } },
    one: { id: 'one', depends_on: ['a', 'gone'] },
    two: { id: 'two', depends_on: ['a', 'b'] },
  };
  const orig = rows.current;
  rows.current = (store, kind, id) => (kind === 'task' ? tasks[id] || null : null);
  try {
    assert.equal(workTreeOf({}, { id: 'w1', task_id: 'one', worktree: home('w1') }), 'C:/trees/a');
    assert.equal(workTreeOf({}, { id: 'w2', task_id: 'two', worktree: home('w2') }), null);
  } finally { rows.current = orig; }
});
