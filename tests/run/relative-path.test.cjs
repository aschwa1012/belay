'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// relative-path.test.cjs — a path is normalised before the under-root test: a path under the worktree is worktree-relative, a path outside stays absolute.

const test = require('node:test');
const assert = require('node:assert');
const { relativeTo } = require('../../src/run/relative-path.cjs');

test('a path is normalised before the under-root test', () => {
  const root = 'C:/T/wt';
  assert.strictEqual(relativeTo('C:/T/wt/../wt2/x.js', root), 'C:/T/wt2/x.js', 'a dot-dot escape stays absolute');
  assert.strictEqual(relativeTo('C:/T/wt/src/../a.js', root), 'a.js');
  assert.strictEqual(relativeTo('./a.js', root), 'a.js');
  assert.strictEqual(relativeTo('src/./b.js', root), 'src/b.js');
  assert.strictEqual(relativeTo('\\\\?\\C:\\T\\wt\\src\\c.js', root), 'src/c.js', 'a long-path prefix is dropped');
  assert.strictEqual(relativeTo('\\\\?\\C:\\T\\other\\c.js', root), 'C:/T/other/c.js');
  assert.strictEqual(relativeTo('C:/T/wt/', root), '.');
});
