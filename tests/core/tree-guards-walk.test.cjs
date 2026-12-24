'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// tree-guards-walk.test.cjs — the removal's walk finds every link, reads every entry once, lets the event loop turn and refuses what
// it cannot read; a link whose folder is not in the tree is refused before its unlink.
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
// Replaces a read for one test: `before(path)` runs first.
function onRead(t, name, before) {
  const real = T.io[name];
  T.io[name] = (p, ...a) => { before(String(p)); return real(p, ...a); };
  t.after(() => { T.io[name] = real; });
}

test('the walk lstats each entry once, finds a stray link without going into it, and leaves out a recorded one', async (t) => {
  const { r, out } = tree(t);
  fs.writeFileSync(path.join(out, 'theirs.txt'), 'x');
  for (const n of ['a/rec', 'c/stray']) fs.symlinkSync(out, path.join(r, n), 'junction');
  const seen = [];
  onRead(t, 'lstatSync', (p) => seen.push(p));
  const found = await T.strayLinks(r, [{ path: path.join(r, 'a', 'rec') }]);
  assert.deepEqual(found.map((x) => path.relative(r, x.path).split('\\').join('/')), ['c/stray']);
  assert.equal(seen.length, 9, 'the 7 entries and the 2 links, nothing behind them');
});

test('the walk gives the event loop a turn when the disk is slow, so the store keeps answering', async (t) => {
  const { r } = tree(t);
  // A clock the reads move: every lstat takes 50 ms by it.
  let now = 1000, turns = 0, on = true;
  t.mock.method(Date, 'now', () => now);
  onRead(t, 'lstatSync', () => { now += 50; });
  t.after(() => { on = false; });
  const turn = () => { turns++; if (on) setImmediate(turn); };
  setImmediate(turn);
  await T.strayLinks(r, []);
  assert.ok(turns >= 6, `${turns} turns over 7 entries`);
});

test('a directory the walk cannot read refuses', async (t) => {
  const { r } = tree(t);
  onRead(t, 'readdirSync', (p) => { if (p.endsWith('/c')) throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
  await assert.rejects(T.strayLinks(r, []), (e) => e.code === 'E_PRECONDITION' && e.detail.walk_failed === true);
});

test('a link reached through another link is not the tree\'s and is refused; one in the tree passes', (t) => {
  const { r, out } = tree(t);
  fs.mkdirSync(path.join(out, 'pkg'));
  for (const p of [path.join(out, 'pkg', 'theirs'), path.join(r, 'a', 'own')]) fs.symlinkSync(out, p, 'junction');
  fs.symlinkSync(path.join(out, 'pkg'), path.join(r, 'c', 'pkg'), 'junction'); // stands for a link Node reports as a plain folder
  const check = T.treeCheck(r);
  check(path.join(r, 'a', 'own'));
  assert.throws(() => check(path.join(r, 'c', 'pkg', 'theirs')), (e) => e.code === 'E_PRECONDITION' && /not to its place in the tree/.test(e.message));
});
