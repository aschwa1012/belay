'use strict';
// review-tree-index.test.cjs -- the index is part of what a reviewer may have written. `git commit` commits the index, so text a reviewer staged is in the next
// commit whatever its working file holds; a hand-back that compared working files only read "back to the committed state" and let the reviewer judge a head
// holding its own text. A path is noise only when the working file AND the index entry are the same at the grant and at the hand-back.
const { test: nodeTest, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { fixture } = require('./review-scene.cjs');
const { guarded } = require('./worktree-helpers.cjs');
const test = guarded(nodeTest); // a longer hang guard than the runner's 60 s; see guarded
const { classify } = require('../../src/core/review-tree.cjs');
const { decide } = require('../../src/core/review-left.cjs');

const F = fixture();
const { git, put, commitAll, verdictOf } = F;
const REV = 'REVIEWER TEXT\n';
before(() => F.setup());
after(() => F.teardown());
const takeFix = (wt) => { put(wt, 'b.txt', 'fix\n'); git(wt, 'add', 'b.txt'); git(wt, 'commit', '-q', '-m', 'fix'); }; // adds b.txt only: it commits the index as it finds it

test('text staged over a builder leftover, the working file put back: left, and the builder\'s ordinary commit takes it, so the reviewer is refused', async () => {
  const s = await F.scene('idx-over', {
    leftover: (wt) => put(wt, 'a.txt', 'builder leftover\n'), // an unstaged builder edit at the grant
    act: (wt) => { put(wt, 'a.txt', REV); git(wt, 'add', 'a.txt'); put(wt, 'a.txt', 'builder leftover\n'); }, // stages its text, writes the leftover back
  });
  const t = verdictOf(s.first).detail.tree;
  assert.strictEqual(t.changed, true);
  assert.strictEqual(t.author, 'left', 'the staged text is not hidden by the working file');
  assert.deepStrictEqual(t.left.map((i) => i.path), ['a.txt']);
  const f = await F.fixBy(s, 'idx-over', takeFix);
  assert.strictEqual(git(s.wt, 'show', 'HEAD:a.txt'), REV.trim(), 'the reviewer\'s text is in the judged head');
  const err = await F.mayReview(s, f);
  assert.ok(err, 'refused');
  assert.strictEqual(err.code, 'E_SELF_REVIEW');
  // The naming of the commit has one wall-clock deadline in the product: on a slow host it can run out, and the refusal then says no commit is known. Either
  // wording refuses; a commit that is named must be the one that carried the index. The naming itself is checked below without a deadline.
  const head = git(s.wt, 'rev-parse', 'HEAD');
  const m = /left a\.txt in the tree of .*, and (?:commit ([0-9a-f]{12}) took it|no commit is known to have taken it)/.exec(err.message);
  assert.ok(m, `the refusal names the left path: ${err.message}`);
  if (m[1]) assert.strictEqual(m[1], head.slice(0, 12), 'the commit named is the one that carried the index');
  assert.deepStrictEqual(await decide((await F.orch.task.get({ task_id: s.r1.id })).handoff.tree), [{ path: 'a.txt', commit: head }], 'without a deadline the commit that carried the index is named');
});

test('text staged in the index on a clean tree, the working file put back: left, not none, and a path the reviewer left unsettled is an author', async () => {
  const s = await F.scene('idx-clean', { act: (wt) => { put(wt, 'a.txt', REV); git(wt, 'add', 'a.txt'); put(wt, 'a.txt', 'one\n'); } });
  const t = verdictOf(s.first).detail.tree;
  assert.strictEqual(t.author, 'left');
  assert.deepStrictEqual(t.left.map((i) => i.path), ['a.txt']);
  const committed = git(s.wt, 'rev-parse', 'HEAD:a.txt');
  assert.match(t.left[0].index, /^100644 [0-9a-f]{40,64}$/, 'the index entry is kept, with its mode');
  assert.match(t.left[0].blob, /^[0-9a-f]{40,64}$/, 'the working file is read too');
  assert.ok(!t.left[0].index.endsWith(committed), 'the index holds something other than the committed blob');
  assert.ok(await F.mayReview(s, await F.fixBy(s, 'idx-clean', takeFix)), 'refused');
});

test('a new file the reviewer staged, its working file put back to the builder\'s untracked leftover: left (only the index differs)', async () => {
  const s = await F.scene('idx-new', {
    leftover: (wt) => put(wt, 'n.txt', 'builder leftover\n'), // untracked at the grant
    act: (wt) => { put(wt, 'n.txt', REV); git(wt, 'add', 'n.txt'); put(wt, 'n.txt', 'builder leftover\n'); },
  });
  const t = verdictOf(s.first).detail.tree;
  assert.strictEqual(t.author, 'left', 'the working file is what it was at the grant, the index entry is new');
  assert.deepStrictEqual(t.left.map((i) => i.path), ['n.txt']);
  assert.match(t.left[0].index, /^100644 [0-9a-f]{40,64}$/);
  assert.ok(await F.mayReview(s, await F.fixBy(s, 'idx-new', takeFix)), 'refused');
});

test('a mode-only index change over a builder leftover (update-index --cacheinfo): left, because a commit carries the mode', async () => {
  const s = await F.scene('idx-mode', {
    leftover: (wt) => put(wt, 'a.txt', 'builder leftover\n'),
    act: (wt) => { const sha = git(wt, 'ls-files', '-s', 'a.txt').split(/\s+/)[1]; git(wt, 'update-index', '--cacheinfo', `100755,${sha},a.txt`); }, // the blob stays the same
  });
  const t = verdictOf(s.first).detail.tree;
  assert.strictEqual(t.author, 'left');
  assert.match(t.left[0].index, /^100755 /);
  const f = await F.fixBy(s, 'idx-mode', takeFix);
  assert.match(git(s.wt, 'ls-tree', 'HEAD', 'a.txt'), /^100755 /, 'the mode is in the judged head');
  assert.ok(await F.mayReview(s, f), 'refused');
});

test('an index-only rewrite of a partly staged path (git apply --cached over MM): the signature is unchanged, the content is not: left, and the tree reads changed', async () => {
  const patch = path.join(F.dir, 'rev.patch');
  fs.writeFileSync(patch, 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-staged\n+REVIEWER TEXT\n');
  const s = await F.scene('idx-apply', {
    leftover: (wt) => { put(wt, 'a.txt', 'staged\n'); git(wt, 'add', 'a.txt'); put(wt, 'a.txt', 'staged\nand more unstaged\n'); }, // MM: a builder's partial staging
    act: (wt) => git(wt, 'apply', '--cached', patch), // only the index: the working file, its size and mtime are untouched
  });
  const v = verdictOf(s.first).detail;
  assert.strictEqual(v.tree.author, 'left');
  assert.strictEqual(v.tree.changed, true, 'the tree did differ while the reviewer judged');
  assert.strictEqual(v.tree_changed, true);
  assert.deepStrictEqual(v.tree.changed_paths, ['a.txt']);
  const f = await F.fixBy(s, 'idx-apply', takeFix);
  assert.strictEqual(git(s.wt, 'show', 'HEAD:a.txt'), REV.trim(), 'the reviewer\'s text is in the judged head');
  assert.ok(await F.mayReview(s, f), 'refused');
});

test('a partly staged path the reviewer did not touch: none, and a re-review is allowed', async () => {
  const s = await F.scene('idx-mm', { leftover: (wt) => { put(wt, 'a.txt', 'staged\n'); git(wt, 'add', 'a.txt'); put(wt, 'a.txt', 'staged\nand more unstaged\n'); } });
  const v = verdictOf(s.first).detail;
  assert.strictEqual(v.tree.author, 'none');
  assert.strictEqual(v.tree_changed, false);
  assert.strictEqual(await F.mayReview(s, await F.fixBy(s, 'idx-mm', (wt) => { put(wt, 'b.txt', 'x\n'); git(wt, 'add', 'b.txt'); git(wt, 'commit', '-q', '-m', 'fix'); })), null);
});

test('the live misfire stays fixed: working file AND index back to the committed state, HEAD unmoved, is none and the reviewer may re-review', async () => {
  const s = await F.scene('idx-back', { act: (wt) => { put(wt, 'a.txt', REV); git(wt, 'add', 'a.txt'); git(wt, 'checkout', 'HEAD', '--', 'a.txt'); } });
  const v = verdictOf(s.first).detail;
  assert.strictEqual(v.tree.head_moved, false);
  assert.strictEqual(v.tree.author, 'none');
  assert.strictEqual(await F.mayReview(s, await F.fixBy(s, 'idx-back', (wt) => { put(wt, 'a.txt', 'fixed\n'); return commitAll(wt, 'fix'); })), null);
});

test('a leftover the builder staged, rewritten with the same content by the reviewer: noise, because working file and index are the same at both snapshots', async () => {
  const s = await F.scene('idx-noise', {
    leftover: (wt) => { put(wt, 'a.txt', 'two\n'); git(wt, 'add', 'a.txt'); },
    act: (wt) => { put(wt, 'a.txt', 'two\n'); const t = new Date(Date.now() + 60000); fs.utimesSync(path.join(wt, 'a.txt'), t, t); },
  });
  const v = verdictOf(s.first).detail;
  assert.strictEqual(v.tree_changed, true, 'the signature changed');
  assert.strictEqual(v.tree.author, 'none');
  assert.strictEqual(await F.mayReview(s, await F.fixBy(s, 'idx-noise', (wt) => { put(wt, 'a.txt', 'fixed\n'); return commitAll(wt, 'fix'); })), null);
});

test('classify: a path that could not be hashed is unknown even with the same signature and index entry (no carve-out)', () => {
  const idx = { 'l': '120000 ' + 'a'.repeat(40) };
  const g = { blobs: { l: null }, index: idx, entries: { l: ' M 4 1' } };
  const same = classify(g, { blobs: { l: null }, index: idx, entries: { l: ' M 4 1' } });
  assert.strictEqual(same.kept, true);
  assert.strictEqual(same.unknown, true);
});

test('classify: a snapshot that kept no index (an older lease) rules nothing out; an index entry that cannot be read is unknown', () => {
  const h = 'a'.repeat(40), blobs = { 'a.txt': h };
  assert.strictEqual(classify({ blobs }, { blobs }).unknown, true, 'no index on either snapshot');
  assert.strictEqual(classify({ blobs, index: { 'a.txt': h } }, { blobs }).unknown, true, 'none at the hand-back');
  const quiet = { flagged: [], stash: 'absent' };
  assert.strictEqual(classify({ blobs, index: { 'a.txt': h }, ...quiet }, { blobs, index: { 'a.txt': h }, ...quiet }).unknown, false);
  const bad = classify({ blobs, index: { 'a.txt': h } }, { blobs, index: { 'a.txt': null } });
  assert.strictEqual(bad.unknown, true);
  assert.deepStrictEqual(bad.left, [{ path: 'a.txt', blob: h, index: null }]);
  const moved = classify({ blobs, index: { 'a.txt': h } }, { blobs, index: { 'a.txt': 'b'.repeat(40) } });
  assert.deepStrictEqual(moved.left.map((i) => i.path), ['a.txt'], 'same working file, different index entry: left');
});
