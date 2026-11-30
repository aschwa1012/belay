'use strict';
// review-left-no-clear.test.cjs -- a reviewer that left something in the tree stays an author whatever happens to that one path afterwards. "The path holds the
// original again" does not show the reviewer's text is gone: it can sit in the index, be copied to another path, or be committed later. Each case below was
// once settled as cleared and then let the reviewer judge a head that held its text. Real core, real git; the core and the pre-check must agree.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { fixture } = require('./review-scene.cjs');
const { decide } = require('../../src/core/review-left.cjs');

const F = fixture();
const { git, put, commitAll } = F;
const REV = 'REVIEWER TEXT\n';
before(() => F.setup());
after(() => F.teardown());
const takeFix = (wt) => { put(wt, 'b.txt', 'fix\n'); git(wt, 'add', 'b.txt'); git(wt, 'commit', '-q', '-m', 'fix'); };
const stageThenRestore = (wt) => { put(wt, 'a.txt', REV); git(wt, 'add', 'a.txt'); put(wt, 'a.txt', 'one\n'); }; // the text is staged, the working file is the committed content
const NAMED = /left a\.txt in the tree of /;

test('staged text, a related release that commits nothing, then an ordinary commit that carries the index: refused at every step', async () => {
  const s = await F.scene('nc-staged', { act: stageThenRestore });
  const f1 = await F.fixBy(s, 'nc-staged-1', null); // a stopped or reassigned fixer, a sharer: a release with no commit
  assert.ok(!(await F.orch.task.get({ task_id: s.r1.id })).handoff.tree.left_settled, 'a release with no commit writes no clearing settlement');
  assert.ok(await F.mayReview(s, f1), 'still an author after the release that committed nothing');
  const f2 = await F.fixBy(s, 'nc-staged-2', takeFix);
  assert.strictEqual(git(s.wt, 'show', 'HEAD:a.txt'), REV.trim(), 'the staged text is in the judged head');
  const err = await F.mayReview(s, f2);
  assert.ok(err);
  assert.match(err.message, NAMED);
  // The naming of the commit has one wall-clock deadline in the product: on a slow host it can run out, and the refusal then says no commit is known. Either
  // wording refuses; a commit that is named must be the one that carried the index. The naming itself is checked below without a deadline.
  const head = git(s.wt, 'rev-parse', 'HEAD');
  const m = /and (?:commit ([0-9a-f]{12}) took it|no commit is known to have taken it)/.exec(err.message);
  assert.ok(m, `the refusal says what took the path: ${err.message}`);
  if (m[1]) assert.strictEqual(m[1], head.slice(0, 12), 'the commit named is the one that carried the index');
  assert.deepStrictEqual(await decide((await F.orch.task.get({ task_id: s.r1.id })).handoff.tree), [{ path: 'a.txt', commit: head }], 'without a deadline the commit that carried the index is named');
});

test('a file the reviewer left, renamed by the builder and committed under another name: refused', async () => {
  const s = await F.scene('nc-rename', { act: (wt) => put(wt, 'probe.txt', REV) });
  const f = await F.fixBy(s, 'nc-rename', (wt) => { fs.renameSync(path.join(wt, 'probe.txt'), path.join(wt, 'kept.txt')); put(wt, 'a.txt', 'fixed\n'); return commitAll(wt, 'fix, keep the probe'); });
  assert.strictEqual(git(s.wt, 'show', 'HEAD:kept.txt'), REV.trim());
  const err = await F.mayReview(s, f);
  assert.ok(err);
  assert.match(err.message, /left probe\.txt in the tree of /);
});

test('a tracked edit the reviewer left, copied by the builder to a new file with the original restored: refused', async () => {
  const s = await F.scene('nc-copy', { act: (wt) => put(wt, 'a.txt', REV) });
  const f = await F.fixBy(s, 'nc-copy', (wt) => { fs.copyFileSync(path.join(wt, 'a.txt'), path.join(wt, 'c.txt')); git(wt, 'checkout', '--', 'a.txt'); return commitAll(wt, 'fix'); });
  assert.strictEqual(git(s.wt, 'show', 'HEAD:c.txt'), REV.trim());
  const err = await F.mayReview(s, f);
  assert.ok(err);
  assert.match(err.message, NAMED);
  assert.match(err.message, /no commit is known to have taken it/, 'no commit touched a.txt: it says so and does not clear');
});

test('a hand-back whose later releases name no commit is never written as settled with an empty list, even with the path back to the original', async () => {
  const s = await F.scene('nc-empty', { act: (wt) => put(wt, 'a.txt', REV) });
  await F.fixBy(s, 'nc-empty-1', (wt) => git(wt, 'checkout', '--', 'a.txt')); // the path holds the original again: the cleared state of the earlier code
  assert.strictEqual(git(s.wt, 'status', '--porcelain', '--', 'a.txt'), '', 'a.txt is the committed content again');
  const f2 = await F.fixBy(s, 'nc-empty-2', (wt) => { put(wt, 'q.txt', 'q\n'); git(wt, 'add', 'q.txt'); git(wt, 'commit', '-q', '-m', 'unrelated'); });
  const row = await F.orch.task.get({ task_id: s.r1.id });
  assert.strictEqual(row.handoff.tree.author, 'left');
  assert.strictEqual(row.handoff.tree.left_settled, undefined);
  assert.ok(await F.mayReview(s, f2), 'still refused');
});
