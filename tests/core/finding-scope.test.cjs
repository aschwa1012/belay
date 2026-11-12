'use strict';
require('../helpers/tmp.cjs');
// finding-scope.test.cjs — which findings of a review over several tasks a task carries (finding-scope.cjs): the ones naming a path in its files or tree,
// and the ones naming no path or a path no covered task owns; never fewer than all findings across the covered tasks, and a review of one task is untouched.

const { test } = require('node:test');
const assert = require('node:assert');
const FS = require('../../src/core/finding-scope.cjs');

const A = { id: 'A', files_owned: ['src/a', 'notes/a.md'] };
const B = { id: 'B', files_owned: ['src/b'], worktree: { path: 'C:/trees/b' } };
const F = (over) => ({ severity: 'blocking', note: 'n', ...over });

test('a path is read from file, path, location or where, with a trailing :line or :line:col removed', () => {
  assert.strictEqual(FS.pathOf(F({ file: 'src/a/x.js:12' })), 'src/a/x.js');
  assert.strictEqual(FS.pathOf(F({ path: 'src\\a\\x.js:12:3' })), 'src/a/x.js');
  assert.strictEqual(FS.pathOf(F({ location: 'src/a/x.js' })), 'src/a/x.js');
  assert.strictEqual(FS.pathOf(F({ where: 'src/a/x.js:7-9' })), 'src/a/x.js');
  assert.strictEqual(FS.pathOf(F({})), null);
  assert.strictEqual(FS.pathOf('a bare string'), null);
});

test('files go to the task that owns them, by owned path or by worktree; the rest go to every task', () => {
  const fs = [F({ file: 'src/a/x.js' }), F({ file: 'src/b/y.js' }), F({ file: 'C:/trees/b/lib/z.js' }), F({ note: 'no path' }), F({ file: 'elsewhere/q.js' }), F({ file: 'notes/a.md:4' })];
  const forA = FS.scope(fs, [A, B], A), forB = FS.scope(fs, [A, B], B);
  assert.deepStrictEqual(forA.findings.map((f) => f.file || f.note), ['src/a/x.js', 'no path', 'elsewhere/q.js', 'notes/a.md:4']);
  assert.deepStrictEqual(forB.findings.map((f) => f.file || f.note), ['src/b/y.js', 'C:/trees/b/lib/z.js', 'no path', 'elsewhere/q.js']);
  assert.deepStrictEqual([forA.others, forB.others], [2, 2]);
  const seen = new Set([...forA.findings, ...forB.findings]);
  assert.strictEqual(seen.size, fs.length, 'no finding is dropped: every one reaches at least one task');
});

test('a review of one task is not scoped, and the header is empty', () => {
  const fs = [F({ file: 'src/b/y.js' }), F({ note: 'x' })];
  const s = FS.scope(fs, [A], A);
  assert.deepStrictEqual([s.findings.length, s.others, s.n], [2, 0, 1]);
  assert.strictEqual(FS.header({ id: 'R' }, [A], A, s), '');
});

test('the header names the review, the count, the task, and what was left out; a task nothing concerns is told so', () => {
  const s = FS.scope([F({ file: 'src/b/y.js' })], [A, B], A);
  const h = FS.header({ id: 'R1' }, [A, B], A, s);
  assert.match(h, /^Review R1 judged 2 tasks \(A, B\); this task is A\./);
  assert.match(h, /1 finding names only files of the other task and is not quoted here/);
  assert.match(h, /No finding concerns this task's files/);
});

test('a field that names two tasks\' files reaches both; a path with spaces is read whole; words that are not paths do not scope', () => {
  const two = F({ where: 'src/a/x.cjs:3 and src/b/y.cjs:9' });
  assert.ok(FS.pathsOf(two).includes('src/a/x.cjs') && FS.pathsOf(two).includes('src/b/y.cjs'), 'each path of the field is read');
  assert.deepStrictEqual(FS.scope([two], [A, B], A).findings, [two]);
  assert.deepStrictEqual(FS.scope([two], [A, B], B).findings, [two], 'the union over every path in the field');
  const spaced = F({ file: 'C:/trees/b/My Docs/z.js' });
  assert.deepStrictEqual(FS.scope([spaced], [A, B], A).findings, [], 'owned by B alone, read whole');
  assert.deepStrictEqual(FS.scope([spaced], [A, B], B).findings, [spaced]);
  const prose = F({ location: 'the second loop' });
  assert.deepStrictEqual(FS.pathsOf(prose), ['the second loop'], 'the whole field is tried, and no word of it is path-like');
  assert.deepStrictEqual(FS.scope([prose], [A, B], A).findings, [prose], 'owned by nobody: goes to every task');
  assert.deepStrictEqual(FS.scope([F({ file: 'src/a/x.cjs, then src/b/y.cjs.' })], [A, B], B).findings.length, 1, 'commas and a closing full stop');
});

test('the three classes are named once, in the words the fix, the follow-up and the re-review all use', () => {
  assert.match(FS.CONCERN, /naming a path in its files or tree, .*naming no path, .*naming a path no covered task owns/);
  const s = FS.scope([F({ file: 'src/b/y.js' })], [A, B], A);
  assert.ok(FS.header({ id: 'R1' }, [A, B], A, s).includes(FS.CONCERN));
});
