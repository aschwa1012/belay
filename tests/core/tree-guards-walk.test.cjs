'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// tree-guards-walk.test.cjs — the removal guard reads every entry of a tree once (lstat), and the check just before git, which
// catches a link made after the first walk, looks only at what the first walk had not seen.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const T = require('../../src/core/tree-guards.cjs');

function tree(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-guards-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const r = path.join(root, 'tree'), out = path.join(root, 'elsewhere');
  fs.mkdirSync(path.join(r, 'a', 'b'), { recursive: true });
  fs.mkdirSync(path.join(r, 'c'));
  fs.mkdirSync(out);
  for (const f of ['a/1.txt', 'a/b/2.txt', 'c/3.txt', '4.txt']) fs.writeFileSync(path.join(r, f), 'x');
  return { r, out };
}
function counting(t) {
  const calls = { lstat: [], readdir: [] };
  const { lstatSync, readdirSync } = T.io;
  T.io.lstatSync = (p, ...a) => { calls.lstat.push(String(p)); return lstatSync(p, ...a); };
  T.io.readdirSync = (p, ...a) => { calls.readdir.push(String(p)); return readdirSync(p, ...a); };
  t.after(() => { T.io.lstatSync = lstatSync; T.io.readdirSync = readdirSync; });
  return calls;
}

test('the first walk lstats each entry once and the late check lstats none of them again', (t) => {
  const { r } = tree(t);
  const calls = counting(t);
  const first = T.strayLinks(r, []);
  assert.equal(calls.lstat.length, 7, 'a, a/b, a/1.txt, a/b/2.txt, c, c/3.txt, 4.txt: each once');
  const before = calls.lstat.length;
  assert.deepEqual(T.lateLinks(r, [], first), []);
  assert.equal(calls.lstat.length, before, 'nothing already seen is lstat-ed again');
});

test('a link added after the first walk is refused: in a listed directory, swapped for a directory, and inside a new directory', (t) => {
  const { r, out } = tree(t);
  const first = T.strayLinks(r, []);
  fs.symlinkSync(out, path.join(r, 'a', 'late1'), 'junction');
  fs.rmSync(path.join(r, 'c'), { recursive: true });
  fs.symlinkSync(out, path.join(r, 'c'), 'junction'); // a seen directory replaced by a link
  fs.mkdirSync(path.join(r, 'new', 'deep'), { recursive: true });
  fs.symlinkSync(out, path.join(r, 'new', 'deep', 'late2'), 'junction');
  const late = T.lateLinks(r, [], first).map((x) => x.path.split('/').slice(-3).join('/')).sort();
  assert.ok(late.some((p) => p.endsWith('a/late1')) && late.some((p) => p.endsWith('deep/late2')) && late.some((p) => p.endsWith('/c')), late.join(','));
  assert.ok(fs.existsSync(path.join(out)), 'nothing was followed');
});

test('a recorded junction is not stray, and an unreadable directory in the late check refuses', (t) => {
  const { r, out } = tree(t);
  const j = path.join(r, 'a', 'rec');
  fs.symlinkSync(out, j, 'junction');
  const first = T.strayLinks(r, [{ path: j }]);
  assert.deepEqual(first, []);
  assert.deepEqual(T.lateLinks(r, [{ path: j }], first), []);
  const { readdirSync } = T.io;
  T.io.readdirSync = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
  t.after(() => { T.io.readdirSync = readdirSync; });
  assert.throws(() => T.lateLinks(r, [{ path: j }], first), (e) => e.code === 'E_PRECONDITION' && e.detail.walk_failed === true);
});

test('a seen name re-made as a real directory holding a link is refused: a file, a recorded junction removed meanwhile, a stray link removed meanwhile', (t) => {
  const { r, out } = tree(t);
  const rec = path.join(r, 'a', 'rec'), stray = path.join(r, 'c', 'stray');
  fs.symlinkSync(out, rec, 'junction');
  fs.symlinkSync(out, stray, 'junction');
  const first = T.strayLinks(r, [{ path: rec }]);
  assert.equal(first.length, 1, 'the stray link is found by the first walk');
  // what removeTree does between the walks, then something re-making the names as real directories
  fs.rmdirSync(rec); fs.rmdirSync(stray);
  fs.rmSync(path.join(r, '4.txt'));
  for (const d of [rec, stray, path.join(r, '4.txt')]) { fs.mkdirSync(d); fs.symlinkSync(out, path.join(d, 'late'), 'junction'); }
  const late = T.lateLinks(r, [{ path: rec }], first).map((x) => x.path);
  assert.equal(late.length, 3, late.join(','));
  for (const d of ['a/rec/late', 'c/stray/late', '4.txt/late']) assert.ok(late.some((p) => p.endsWith(d)), `${d} in ${late.join(',')}`);
});

test('a seen directory swapped for a junction is reported once and its target outside the tree is never read', (t) => {
  const { r, out } = tree(t);
  const target = path.join(path.dirname(out), 'target');
  fs.mkdirSync(target);
  fs.mkdirSync(path.join(out, 'outsub'));
  fs.symlinkSync(target, path.join(out, 'outlink'), 'junction'); // links that live outside the tree
  fs.symlinkSync(target, path.join(out, 'outsub', 'deeplink'), 'junction');
  const first = T.strayLinks(r, []);
  fs.rmSync(path.join(r, 'c'), { recursive: true });
  fs.symlinkSync(out, path.join(r, 'c'), 'junction');
  const calls = counting(t);
  const late = T.lateLinks(r, [], first).map((x) => x.path);
  assert.deepEqual(late.map((p) => path.relative(r, p).split('\\').join('/')), ['c']);
  assert.ok(![...calls.readdir, ...calls.lstat].some((p) => p.split('\\').join('/').includes('/c/')), `read through the junction: ${calls.readdir.concat(calls.lstat).join(',')}`);
});

test('a real directory at a RECORDED junction path, re-made as that junction before the late check, is not read through', (t) => {
  const { r, out } = tree(t);
  const target = path.join(path.dirname(out), 'target');
  fs.mkdirSync(target);
  fs.mkdirSync(path.join(out, 'outsub'));
  fs.symlinkSync(target, path.join(out, 'outlink'), 'junction'); // links that live outside the tree
  fs.symlinkSync(target, path.join(out, 'outsub', 'deeplink'), 'junction');
  const rec = path.join(r, 'a', 'rec');
  fs.mkdirSync(rec);
  const recorded = [{ path: rec }];
  const first = T.strayLinks(r, recorded); // a real directory at the first walk, as an install re-making node_modules leaves it
  fs.rmSync(rec, { recursive: true });
  fs.symlinkSync(out, rec, 'junction'); // the recorded junction is back
  const calls = counting(t);
  assert.deepEqual(T.lateLinks(r, recorded, first), [], 'a recorded link is not stray, and what lies behind it is not the tree\'s');
  const through = [...calls.readdir, ...calls.lstat].filter((p) => p.split('\\').join('/').includes('/a/rec/'));
  assert.deepEqual(through, [], 'nothing under the junction was read');
});

test('a seen directory replaced by a plain file is not a refusal and not a link', (t) => {
  const { r } = tree(t);
  const first = T.strayLinks(r, []);
  fs.rmSync(path.join(r, 'a'), { recursive: true });
  fs.writeFileSync(path.join(r, 'a'), 'now a file');
  assert.deepEqual(T.lateLinks(r, [], first), []);
});

test('a seen link that is still a link and recorded is not refused', (t) => {
  const { r, out } = tree(t);
  const rec = path.join(r, 'a', 'rec');
  fs.symlinkSync(out, rec, 'junction');
  const first = T.strayLinks(r, [{ path: rec }]);
  assert.deepEqual(T.lateLinks(r, [{ path: rec }], first), []);
});
